/**
 * ALMACÉN DEL CANAL — la única puerta de escritura de la ingesta.
 *
 * Cada operación es UNA llamada a una función SQL de
 * `20261205100400_channel_ingest.sql`, que hace en una sola transacción la
 * comprobación de tenant + conexión + proveedor y la escritura idempotente.
 * Este archivo no decide nada de eso: traduce argumentos y CLASIFICA errores.
 *
 * El cliente se INYECTA con una interfaz mínima (`rpc`), así el módulo de
 * canal no importa Supabase y se prueba sin red.
 *
 * ── La clasificación que decide si Meta reintenta ───────────────────────────
 *
 *   ChannelStoreError(retryable: false)  el dato no va a cambiar al repetir:
 *                                        conexión de otro proveedor, canal
 *                                        desconectado, valor que viola un
 *                                        CHECK. Se registra y se confirma.
 *   ChannelStoreError(retryable: true)   red, timeout, 5xx, o un error que no
 *                                        se reconoce. Se responde 500 y Meta
 *                                        reenvía; la idempotencia de las
 *                                        funciones hace inocuo el reenvío.
 *
 * Ante la duda, REINTENTABLE: un reintento de más cuesta una llamada; un
 * terminal de más pierde el mensaje de un cliente.
 */

import type { TenantContext } from '@/lib/tenant/context';
import type { DeliveryStatusEvent, InboundMessageEvent } from './provider';
import type { WhatsAppProviderId } from './providers';

export type InboundRecordOutcome = 'inserted' | 'duplicate';
export type StatusApplyOutcome = 'applied' | 'stale' | 'buffered' | 'unknown_message';

export interface ChannelStore {
  recordInbound(
    context: TenantContext,
    provider: WhatsAppProviderId,
    event: InboundMessageEvent,
  ): Promise<InboundRecordOutcome>;
  applyDeliveryStatus(
    context: TenantContext,
    provider: WhatsAppProviderId,
    event: DeliveryStatusEvent,
  ): Promise<StatusApplyOutcome>;
}

/** Lo único que este módulo necesita de un cliente de Supabase. */
export interface ChannelRpcClient {
  rpc(
    fn: string,
    args: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: { code?: string | null; message?: string | null } | null }>;
}

/** Motivos terminales que las funciones SQL lanzan con nombre propio. */
export const TERMINAL_STORE_REASONS = [
  'channel_connection_not_found',
  'channel_provider_mismatch',
  'channel_connection_not_connected',
  'channel_tenant_not_active',
  'channel_invalid_input',
  'channel_outbound_not_found',
  'channel_outbound_conflict',
] as const;

/**
 * SQLSTATE que no mejoran repitiendo: violaciones de integridad y de tipo.
 *   22xxx  dato inválido (22023 invalid_parameter_value, 22P02 sintaxis…)
 *   23xxx  integridad (23502 not null, 23503 FK, 23514 check)
 * `23505` (unique) NO entra: las funciones lo absorben con `on conflict`, y si
 * aun así llegara sería una carrera que un reintento resuelve como duplicado.
 */
function sqlstateTerminal(code: string): boolean {
  return /^22[0-9A-Z]{3}$/.test(code) || (/^23[0-9A-Z]{3}$/.test(code) && code !== '23505');
}

export class ChannelStoreError extends Error {
  readonly retryable: boolean;
  /** Código corto: motivo con nombre, SQLSTATE o `rpc_failed`. Nunca el mensaje crudo. */
  readonly reason: string;

  constructor(reason: string, retryable: boolean) {
    super(`channel_store:${reason}`);
    this.name = 'ChannelStoreError';
    this.reason = reason;
    this.retryable = retryable;
  }
}

/** Convierte el error de PostgREST en un `ChannelStoreError` clasificado. */
export function classifyRpcError(error: { code?: string | null; message?: string | null }): ChannelStoreError {
  const message = typeof error.message === 'string' ? error.message : '';
  const nombrado = TERMINAL_STORE_REASONS.find((r) => message === r || message.startsWith(`${r}:`));
  if (nombrado) return new ChannelStoreError(nombrado, false);

  const code = typeof error.code === 'string' ? error.code : '';
  if (code !== '' && sqlstateTerminal(code)) return new ChannelStoreError(`sqlstate_${code}`, false);

  return new ChannelStoreError(code !== '' ? `sqlstate_${code}` : 'rpc_failed', true);
}

export async function callChannelRpc(client: ChannelRpcClient, fn: string, args: Record<string, unknown>): Promise<unknown> {
  let resultado: Awaited<ReturnType<ChannelRpcClient['rpc']>>;
  try {
    resultado = await client.rpc(fn, args);
  } catch {
    // Excepción de transporte (fetch rechazado, abort): siempre reintentable.
    throw new ChannelStoreError('rpc_transport', true);
  }
  if (resultado.error) throw classifyRpcError(resultado.error);
  return resultado.data;
}

const INBOUND: readonly string[] = ['inserted', 'duplicate'] satisfies InboundRecordOutcome[];
const STATUS: readonly string[] = ['applied', 'stale', 'buffered', 'unknown_message'] satisfies StatusApplyOutcome[];

export function createRpcChannelStore(client: ChannelRpcClient): ChannelStore {
  return {
    async recordInbound(context, provider, event) {
      const data = await callChannelRpc(client, 'channel_record_inbound_message', {
        p_tenant_id: context.tenantId,
        p_connection_id: context.connectionId,
        p_provider: provider,
        p_provider_message_id: event.providerMessageId,
        p_contact_wa_id: event.contactWaId,
        p_contact_name: event.contactName,
        p_message_type: event.messageType,
        p_body: event.body,
        p_payload: event.payload,
        p_message_timestamp: event.timestamp.toISOString(),
      });
      if (typeof data !== 'string' || !INBOUND.includes(data)) {
        // Respuesta imprevista: no se sabe si escribió. Reintentar es seguro.
        throw new ChannelStoreError('unexpected_response', true);
      }
      return data as InboundRecordOutcome;
    },

    async applyDeliveryStatus(context, provider, event) {
      const data = await callChannelRpc(client, 'channel_apply_delivery_status', {
        p_tenant_id: context.tenantId,
        p_connection_id: context.connectionId,
        p_provider: provider,
        p_provider_message_id: event.providerMessageId,
        p_status: event.status,
        p_status_timestamp: event.timestamp.toISOString(),
        p_error_code: event.error?.code ?? null,
        p_error_title: event.error?.title ?? null,
      });
      if (typeof data !== 'string' || !STATUS.includes(data)) {
        throw new ChannelStoreError('unexpected_response', true);
      }
      return data as StatusApplyOutcome;
    },
  };
}
