/**
 * INGESTA del canal — eventos ya autenticados y normalizados → base.
 *
 * Por cada evento:
 *
 *   1. resolver el tenant por `phoneNumberId` (resolver de 2C.1, memoizado
 *      por canal dentro del lote);
 *   2. escribir con el almacén, que comprueba tenant + conexión + PROVEEDOR en
 *      la misma transacción que escribe.
 *
 * ── Cuándo se lanza (→ 500, Meta reintenta) y cuándo no (→ 200) ─────────────
 *
 *   reintentable  resolver caído, base caída, respuesta imprevista. Se lanza
 *                 `ChannelIngestRetryableError` y NO se sigue con el lote: el
 *                 reenvío traerá el lote entero, y lo ya escrito volverá como
 *                 `duplicate`/`stale`.
 *   terminal      canal desconocido, conexión de otro proveedor, tenant
 *                 suspendido, dato que viola un CHECK. Se cuenta como
 *                 `rejected`, se registra y se sigue: repetir no lo arregla, y
 *                 un 500 haría que Meta lo reenviara durante días.
 *
 * Los estados de PLANTILLA no se persisten: la fuente de verdad de las
 * plantillas es la Graph API (F6 las consulta). Se cuentan como `ignored`.
 *
 * Ningún log de este módulo lleva teléfonos, nombres, cuerpos ni payloads.
 */

import type { TenantContext } from '@/lib/tenant/context';
import {
  TenantResolutionError,
  isRetryableTenantResolution,
} from '@/lib/tenant/resolver';
import type { ChannelEvent } from './provider';
import type { WhatsAppProviderId } from './providers';
import { ChannelStoreError, type ChannelStore } from './store';

export type ResolveTenant = (phoneNumberId: string) => Promise<TenantContext>;

export interface IngestDeps {
  readonly provider: WhatsAppProviderId;
  readonly resolveTenant: ResolveTenant;
  readonly store: ChannelStore;
}

export interface IngestSummary {
  inserted: number;
  duplicate: number;
  applied: number;
  stale: number;
  /** Estado de un saliente cuyo WAMID aún no está registrado: guardado. */
  buffered: number;
  unknown_message: number;
  ignored: number;
  rejected: number;
  /** Motivos de rechazo con su cuenta. Códigos, nunca datos. */
  rejectedReasons: Record<string, number>;
}

/** Hay que responder 500 para que el proveedor reenvíe. */
export class ChannelIngestRetryableError extends Error {
  readonly reason: string;
  /** Lo que llegó a escribirse antes del fallo (para el log). */
  readonly partial: IngestSummary;

  constructor(reason: string, partial: IngestSummary) {
    super(`channel_ingest:retryable:${reason}`);
    this.name = 'ChannelIngestRetryableError';
    this.reason = reason;
    this.partial = partial;
  }
}

function resumenVacio(): IngestSummary {
  return {
    inserted: 0,
    duplicate: 0,
    applied: 0,
    stale: 0,
    buffered: 0,
    unknown_message: 0,
    ignored: 0,
    rejected: 0,
    rejectedReasons: {},
  };
}

function rechazar(resumen: IngestSummary, motivo: string): void {
  resumen.rejected += 1;
  resumen.rejectedReasons[motivo] = (resumen.rejectedReasons[motivo] ?? 0) + 1;
}

type Resolucion = { ok: true; context: TenantContext } | { ok: false; reason: string };

/**
 * Clasifica un fallo: devuelve el motivo terminal, o lanza si es reintentable.
 * Cualquier error que no se reconozca es REINTENTABLE.
 */
function motivoTerminal(error: unknown, resumen: IngestSummary): string {
  if (error instanceof TenantResolutionError && !isRetryableTenantResolution(error.code)) {
    return `tenant_${error.code}`;
  }
  if (error instanceof ChannelStoreError && !error.retryable) {
    return error.reason;
  }
  const motivo =
    error instanceof ChannelStoreError
      ? error.reason
      : error instanceof Error && 'code' in error && typeof error.code === 'string'
        ? error.code
        : 'unexpected_error';
  throw new ChannelIngestRetryableError(motivo, resumen);
}

export async function ingestChannelEvents(
  events: readonly ChannelEvent[],
  deps: IngestDeps,
): Promise<IngestSummary> {
  const resumen = resumenVacio();
  // Una resolución por canal y lote. Se memoiza también el FALLO terminal: un
  // lote de cien mensajes a un canal desconocido es una consulta, no cien.
  const resueltos = new Map<string, Resolucion>();

  const resolver = async (phoneNumberId: string): Promise<Resolucion> => {
    const previo = resueltos.get(phoneNumberId);
    if (previo) return previo;
    let r: Resolucion;
    try {
      r = { ok: true, context: await deps.resolveTenant(phoneNumberId) };
    } catch (error) {
      r = { ok: false, reason: motivoTerminal(error, resumen) };
    }
    resueltos.set(phoneNumberId, r);
    return r;
  };

  // SECUENCIAL a propósito: el orden del lote es el orden de Meta, y un
  // `sent` seguido de `delivered` del mismo mensaje tiene que aplicarse así.
  for (const event of events) {
    if (event.kind === 'template_status') {
      resumen.ignored += 1;
      continue;
    }

    const r = await resolver(event.phoneNumberId);
    if (!r.ok) {
      rechazar(resumen, r.reason);
      continue;
    }

    // Defensa en profundidad: el contexto tiene que ser del canal del evento.
    if (r.context.phoneNumberId !== event.phoneNumberId) {
      rechazar(resumen, 'context_channel_mismatch');
      continue;
    }

    try {
      if (event.kind === 'message') {
        const outcome = await deps.store.recordInbound(r.context, deps.provider, event);
        resumen[outcome] += 1;
      } else {
        const outcome = await deps.store.applyDeliveryStatus(r.context, deps.provider, event);
        resumen[outcome] += 1;
      }
    } catch (error) {
      rechazar(resumen, motivoTerminal(error, resumen));
    }
  }

  return resumen;
}
