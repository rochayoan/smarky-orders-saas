/**
 * WEBHOOK de WhatsApp Cloud API — la lógica entera, sin Next.js ni Supabase.
 *
 * `src/app/api/meta/webhook/route.ts` solo cablea dependencias y delega aquí.
 * Todo lo que importa se prueba con `Request`/`Response` estándar.
 *
 * ── GET: handshake de suscripción ───────────────────────────────────────────
 *
 *   hub.mode=subscribe & hub.verify_token=<el nuestro> & hub.challenge=<eco>
 *   → 200 con el challenge en texto plano. Cualquier otra cosa → 403.
 *
 * ── POST: el orden NO es negociable ─────────────────────────────────────────
 *
 *   1. ¿módulo encendido?                  no → 404, sin leer el cuerpo
 *   2. leer los BYTES, con tope            > 1 MiB → 413
 *   3. verificar la firma sobre esos bytes  mal → 401, sin parsear nada
 *   4. decodificar UTF-8 y parsear JSON     mal → 400
 *   5. normalizar                           sobre ajeno → 200 (no es nuestro)
 *   6. resolver tenant + PERSISTIR          reintentable → 500
 *   7. SOLO ENTONCES 200
 *
 * El 200 significa «está escrito». Si la base no respondió, Meta recibe un
 * 500 y reenvía el lote; las funciones SQL son idempotentes, así que el
 * reenvío no duplica nada. No hay `after()` ni cola en memoria: un ACK antes
 * de escribir perdería el mensaje si la invocación muere después.
 *
 * ── Qué se registra ─────────────────────────────────────────────────────────
 *
 * Códigos y cuentas. Nunca el cuerpo, la firma, el verify token, teléfonos,
 * nombres ni el contenido de un mensaje.
 */

import { safeCompare } from '@/lib/security/compare';
import { ChannelIngestRetryableError, ingestChannelEvents, type IngestDeps } from '../../ingest';
import type { MetaCloudConfig } from './config';
import { MetaCloudConfigError } from './config';
import { createMetaCloudInbound } from './inbound';
import { META_SIGNATURE_HEADER } from './signature';

/** Meta entrega lotes pequeños; 1 MiB es holgado y acota la memoria. */
export const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

/** El challenge se devuelve tal cual: se exige que sea inocuo. */
const CHALLENGE = /^[A-Za-z0-9_-]{1,128}$/;

type Campos = Record<string, unknown>;
export interface ChannelLogger {
  info(message: string, fields?: Campos): void;
  warn(message: string, fields?: Campos): void;
  error(message: string, fields?: Campos): void;
}

export interface MetaWebhookDeps {
  /** Lee la configuración. Puede lanzar `MetaCloudConfigError`. */
  readonly loadConfig: () => MetaCloudConfig;
  /**
   * Resolver y almacén. Se construyen SOLO después de autenticar: una
   * petición sin firma no llega a tocar la base.
   */
  readonly ingestDeps: () => Omit<IngestDeps, 'provider'>;
  readonly logger: ChannelLogger;
}

function respuesta(status: number, cuerpo: string): Response {
  return new Response(cuerpo, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

type ConfigCargada = { ok: true; config: Extract<MetaCloudConfig, { enabled: true }> } | { ok: false; response: Response };

function cargarConfig(deps: MetaWebhookDeps): ConfigCargada {
  let config: MetaCloudConfig;
  try {
    config = deps.loadConfig();
  } catch (error) {
    deps.logger.error('meta_webhook.config_error', {
      code: error instanceof MetaCloudConfigError ? error.code : 'config_unreadable',
      variables: error instanceof MetaCloudConfigError ? error.variables : undefined,
    });
    return { ok: false, response: respuesta(500, 'error') };
  }
  // Apagado: la ruta no existe. Production no define META_*.
  if (!config.enabled) return { ok: false, response: respuesta(404, 'not found') };
  return { ok: true, config };
}

// ── GET ──────────────────────────────────────────────────────────────────────

export function handleMetaWebhookVerification(request: Request, deps: MetaWebhookDeps): Response {
  const cargada = cargarConfig(deps);
  if (!cargada.ok) return cargada.response;

  const params = new URL(request.url).searchParams;
  const mode = params.get('hub.mode');
  const token = params.get('hub.verify_token') ?? '';
  const challenge = params.get('hub.challenge') ?? '';

  if (
    mode === 'subscribe' &&
    safeCompare(token, cargada.config.verifyToken.reveal()) &&
    CHALLENGE.test(challenge)
  ) {
    deps.logger.info('meta_webhook.verified');
    return respuesta(200, challenge);
  }

  deps.logger.warn('meta_webhook.verification_rejected', { mode: mode === 'subscribe' ? mode : 'other' });
  return respuesta(403, 'forbidden');
}

// ── POST ─────────────────────────────────────────────────────────────────────

/** Lee el cuerpo entero sin pasar de `max` bytes. `null` si se pasa. */
async function leerCuerpo(request: Request, max: number): Promise<Uint8Array | null> {
  const declarado = Number(request.headers.get('content-length'));
  if (Number.isFinite(declarado) && declarado > max) return null;

  if (!request.body) return new Uint8Array(0);

  const reader = request.body.getReader();
  const trozos: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    trozos.push(value);
  }

  const cuerpo = new Uint8Array(total);
  let offset = 0;
  for (const t of trozos) {
    cuerpo.set(t, offset);
    offset += t.byteLength;
  }
  return cuerpo;
}

export async function handleMetaWebhookPost(request: Request, deps: MetaWebhookDeps): Promise<Response> {
  const cargada = cargarConfig(deps);
  if (!cargada.ok) return cargada.response;

  const inbound = createMetaCloudInbound(cargada.config);

  // 2. Bytes, con tope.
  const raw = await leerCuerpo(request, MAX_WEBHOOK_BODY_BYTES);
  if (raw === null) {
    deps.logger.warn('meta_webhook.body_too_large');
    return respuesta(413, 'payload too large');
  }

  // 3. Firma, ANTES de interpretar un solo byte.
  const verificacion = inbound.verifyWebhook(raw, {
    [META_SIGNATURE_HEADER]: request.headers.get(META_SIGNATURE_HEADER),
  });
  if (!verificacion.ok) {
    deps.logger.warn('meta_webhook.signature_rejected', { reason: verificacion.reason });
    return respuesta(401, 'unauthorized');
  }

  // 4. Solo ahora se decodifica y se parsea.
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    deps.logger.warn('meta_webhook.invalid_json');
    return respuesta(400, 'bad request');
  }

  // 5. Normalizar.
  const parsed = inbound.parseWebhook(json);
  if (!parsed.ok) {
    // Firmado por Meta pero no es un sobre de WhatsApp: no hay nada que
    // persistir y reenviarlo no cambiaría eso.
    deps.logger.warn('meta_webhook.envelope_ignored', { reason: parsed.reason });
    return respuesta(200, 'ok');
  }

  const parseRejected: Record<string, number> = {};
  for (const r of parsed.rejected) parseRejected[r.reason] = (parseRejected[r.reason] ?? 0) + 1;

  // 6. Persistir. El 200 espera a esto.
  try {
    const resumen = await ingestChannelEvents(parsed.events, {
      provider: inbound.id,
      ...deps.ingestDeps(),
    });
    deps.logger.info('meta_webhook.ingested', {
      events: parsed.events.length,
      parse_rejected: parsed.rejected.length,
      parse_rejected_reasons: parseRejected,
      inserted: resumen.inserted,
      duplicate: resumen.duplicate,
      applied: resumen.applied,
      stale: resumen.stale,
      unknown_message: resumen.unknown_message,
      ignored: resumen.ignored,
      rejected: resumen.rejected,
      rejected_reasons: resumen.rejectedReasons,
    });
  } catch (error) {
    if (error instanceof ChannelIngestRetryableError) {
      deps.logger.error('meta_webhook.persist_failed', {
        reason: error.reason,
        inserted_before_failure: error.partial.inserted,
        applied_before_failure: error.partial.applied,
      });
    } else {
      deps.logger.error('meta_webhook.persist_failed', { reason: 'unexpected_error' });
    }
    // Meta reintenta; la idempotencia hace que el reenvío no duplique.
    return respuesta(500, 'retry');
  }

  // 7. Ahora sí.
  return respuesta(200, 'ok');
}
