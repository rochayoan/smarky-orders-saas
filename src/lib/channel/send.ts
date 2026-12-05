/**
 * ENVÍO por el canal — independiente del proveedor.
 *
 *   validar → registrar `pending` → resolver credencial → enviar → registrar desenlace
 *
 * ── Qué decide cada pieza ────────────────────────────────────────────────────
 *
 *   este módulo      el ORDEN, y qué hacer con cada desenlace
 *   la base (RPC)    tenant + conexión + proveedor, ventana de 24 h,
 *                    idempotencia de la petición, estados en espera
 *   el proveedor     solo el HTTP (Meta hoy; Kapso cuando se migre)
 *
 * El llamador da tenant, conexión, destinatario y una clave de petición. NO da
 * el número de envío ni la credencial: los dos salen de la conexión en la base,
 * y la credencial pasa por la lista blanca de `credentials.ts`.
 *
 * ── A lo sumo una vez ────────────────────────────────────────────────────────
 *
 * No hay reintento automático del envío. Si el proveedor no contesta, el
 * saliente queda `pending` y se devuelve `delivery_unknown`: puede haber
 * llegado. Repetir la MISMA `clientRequestId` devuelve `in_progress` en vez de
 * reenviar; enviar de nuevo es una decisión explícita con otra clave.
 *
 * Lo único que se reintenta es registrar el WAMID (`markSent`), que es
 * idempotente: si eso fallara del todo, el mensaje SÍ salió y se devuelve
 * `record_failed` con el WAMID para reconciliarlo.
 */

import type { ServerEnv } from '@/lib/env/env';
import { buildTenantContext } from '@/lib/tenant/context';
import { resolveCredential, type EnvCredentialName } from './credentials';
import type { ChannelLogger } from './logger';
import { UUID_PATTERN, validateOutboundMessage } from './outbound-message';
import type { OutboundRef, OutboundStore } from './outbound-store';
import type { OutboundMessage, WhatsAppOutboundProvider } from './provider';
import type { MessageStatus } from './providers';
import { ChannelStoreError } from './store';

export interface SendMessageRequest {
  readonly tenantId: string;
  readonly connectionId: string;
  /** UUID que el llamador genera UNA vez por intención de envío. */
  readonly clientRequestId: string;
  readonly message: OutboundMessage;
}

export type SendMessageOutcome =
  | {
      readonly ok: true;
      readonly messageId: string;
      readonly providerMessageId: string;
      readonly status: MessageStatus;
      /** `true` si la clave ya se había usado y no se envió nada nuevo. */
      readonly reused: boolean;
    }
  | { readonly ok: false; readonly error: 'invalid_request'; readonly reason: string }
  | { readonly ok: false; readonly error: 'window_closed' }
  | { readonly ok: false; readonly error: 'in_progress'; readonly messageId: string }
  | { readonly ok: false; readonly error: 'previously_failed'; readonly messageId: string }
  | { readonly ok: false; readonly error: 'connection_unavailable'; readonly reason: string }
  | { readonly ok: false; readonly error: 'store_unavailable' }
  | { readonly ok: false; readonly error: 'credential_unavailable'; readonly reason: string; readonly messageId: string }
  | {
      readonly ok: false;
      readonly error: 'provider_rejected';
      readonly messageId: string;
      readonly providerErrorCode: string | null;
    }
  | { readonly ok: false; readonly error: 'delivery_unknown'; readonly messageId: string }
  | {
      readonly ok: false;
      readonly error: 'record_failed';
      readonly messageId: string;
      readonly providerMessageId: string;
    };

export interface SendDeps {
  readonly provider: WhatsAppOutboundProvider;
  readonly store: OutboundStore;
  /** Solo las variables que una conexión puede referenciar. */
  readonly credentials: Partial<Pick<ServerEnv, EnvCredentialName>>;
  readonly logger: ChannelLogger;
  /** Espera entre reintentos de `markSent`. Inyectable para los tests. */
  readonly sleep?: (ms: number) => Promise<void>;
}

const REINTENTOS_MARK_SENT_MS = [200, 800] as const;
const dormir = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Error del almacén → desenlace. Terminal = la conexión no sirve. */
function falloDeAlmacen(error: unknown): SendMessageOutcome {
  if (error instanceof ChannelStoreError && !error.retryable) {
    return { ok: false, error: 'connection_unavailable', reason: error.reason };
  }
  return { ok: false, error: 'store_unavailable' };
}

export async function sendChannelMessage(
  request: SendMessageRequest,
  deps: SendDeps,
): Promise<SendMessageOutcome> {
  const { logger } = deps;
  const provider = deps.provider.id;
  const base = { tenant_id: request.tenantId, connection_id: request.connectionId, provider };

  // ── 1. Validar: nada se registra ni sale si la petición no es enviable ────
  if (!UUID_PATTERN.test(request.tenantId) || !UUID_PATTERN.test(request.connectionId)) {
    return { ok: false, error: 'invalid_request', reason: 'invalid_ids' };
  }
  if (!UUID_PATTERN.test(request.clientRequestId)) {
    return { ok: false, error: 'invalid_request', reason: 'invalid_client_request_id' };
  }
  const valido = validateOutboundMessage(request.message);
  if (!valido.ok) return { ok: false, error: 'invalid_request', reason: valido.reason };

  // ── 2. Registrar `pending` (o encontrar el de la misma clave) ──────────────
  let begin;
  try {
    begin = await deps.store.beginOutbound({
      tenantId: request.tenantId,
      connectionId: request.connectionId,
      provider,
      clientRequestId: request.clientRequestId,
      message: request.message,
    });
  } catch (error) {
    const r = falloDeAlmacen(error);
    logger.warn('channel_send.begin_failed', { ...base, error: r.ok ? undefined : r.error, reason: error instanceof ChannelStoreError ? error.reason : 'unexpected_error' });
    return r;
  }

  if (begin.outcome === 'window_closed') {
    logger.info('channel_send.window_closed', base);
    return { ok: false, error: 'window_closed' };
  }

  if (begin.outcome === 'existing') {
    // Misma clave: NUNCA se envía de nuevo.
    if (begin.providerMessageId !== null) {
      return { ok: true, messageId: begin.messageId, providerMessageId: begin.providerMessageId, status: begin.status, reused: true };
    }
    if (begin.status === 'failed') return { ok: false, error: 'previously_failed', messageId: begin.messageId };
    return { ok: false, error: 'in_progress', messageId: begin.messageId };
  }

  const ref: OutboundRef = {
    tenantId: request.tenantId,
    connectionId: request.connectionId,
    provider,
    messageId: begin.messageId,
  };
  const conMensaje = { ...base, message_id: begin.messageId };

  // Cierra un `pending` que nunca salió. Si la base no responde, queda
  // `pending`: visible, y sin riesgo de duplicar.
  const marcarFallido = async (code: string | null, title: string | null) => {
    try {
      await deps.store.markFailed(ref, code, title);
    } catch (error) {
      logger.error('channel_send.mark_failed_failed', {
        ...conMensaje,
        reason: error instanceof ChannelStoreError ? error.reason : 'unexpected_error',
      });
    }
  };

  // ── 3. Credencial: referencia de la conexión → lista blanca → secreto ──────
  const credencial = resolveCredential(begin.credentialRef, deps.credentials);
  if (!credencial.ok) {
    await marcarFallido('credential_unavailable', null);
    logger.error('channel_send.credential_unavailable', { ...conMensaje, reason: credencial.reason });
    return { ok: false, error: 'credential_unavailable', reason: credencial.reason, messageId: begin.messageId };
  }

  // ── 4. Enviar, con el número de la CONEXIÓN ────────────────────────────────
  let context;
  try {
    context = buildTenantContext({
      tenantId: request.tenantId,
      phoneNumberId: begin.phoneNumberId,
      locationId: begin.locationId,
      connectionId: request.connectionId,
    });
  } catch {
    await marcarFallido('invalid_connection', null);
    logger.error('channel_send.invalid_connection', conMensaje);
    return { ok: false, error: 'connection_unavailable', reason: 'invalid_connection' };
  }

  let resultado;
  try {
    resultado = await deps.provider.send({ context, credential: credencial.secret }, request.message);
  } catch {
    // Un adaptador que lanza en vez de devolver: no se sabe si salió.
    resultado = { ok: false as const, outcome: 'unknown' as const, cause: 'network_error' as const };
  }

  if (!resultado.ok && resultado.outcome === 'rejected') {
    await marcarFallido(resultado.providerErrorCode ?? `http_${resultado.status}`, resultado.providerErrorTitle);
    logger.warn('channel_send.rejected', {
      ...conMensaje,
      http_status: resultado.status,
      provider_error_code: resultado.providerErrorCode,
    });
    return {
      ok: false,
      error: 'provider_rejected',
      messageId: begin.messageId,
      providerErrorCode: resultado.providerErrorCode,
    };
  }

  if (!resultado.ok) {
    // Puede haber salido. Queda `pending`; no se reintenta.
    logger.error('channel_send.delivery_unknown', {
      ...conMensaje,
      cause: resultado.cause,
      http_status: resultado.status,
    });
    return { ok: false, error: 'delivery_unknown', messageId: begin.messageId };
  }

  // ── 5. Registrar el WAMID (idempotente: se reintenta) ──────────────────────
  const sleep = deps.sleep ?? dormir;
  for (let intento = 0; ; intento++) {
    try {
      const status = await deps.store.markSent(ref, resultado.providerMessageId);
      logger.info('channel_send.sent', { ...conMensaje, status });
      return {
        ok: true,
        messageId: begin.messageId,
        providerMessageId: resultado.providerMessageId,
        status,
        reused: false,
      };
    } catch (error) {
      const reintentable = !(error instanceof ChannelStoreError) || error.retryable;
      if (reintentable && intento < REINTENTOS_MARK_SENT_MS.length) {
        await sleep(REINTENTOS_MARK_SENT_MS[intento]);
        continue;
      }
      // El mensaje SALIÓ y no quedó registrado: el WAMID va al log para
      // reconciliarlo a mano. Es un id opaco de Meta, no un dato del cliente.
      logger.error('channel_send.record_failed', {
        ...conMensaje,
        provider_message_id: resultado.providerMessageId,
        reason: error instanceof ChannelStoreError ? error.reason : 'unexpected_error',
      });
      return {
        ok: false,
        error: 'record_failed',
        messageId: begin.messageId,
        providerMessageId: resultado.providerMessageId,
      };
    }
  }
}
