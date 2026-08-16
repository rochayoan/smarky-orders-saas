import { verifyHmacSha256 } from '@/lib/security/compare';
import { normalizePhone } from '@/lib/phone';
import { extractMessageContext, isBatchedPayload, parseNfmReply } from '@/lib/flow/nfm';
import { parseLocationMessage } from '@/lib/flow/location-message';
import { isMenuTriggerMessage, isOutboundMessage, extractTextBody } from './menu-trigger';
import { isMenuIntent } from './menu-intent';
import { isOutboundEventName, parseOutboundEvent } from '@/lib/orders/notifications/outbound-event';
import {
  processOutboundEvent,
  type OutboundReconciliationStore,
} from '@/lib/orders/notifications/outbound-webhook';
import { log } from '@/lib/log';
import { parseKapsoProvenance } from '@/lib/kapso/channel/provenance';
import type { ProvenanceMessage } from '@/lib/kapso/channel/provenance';
import type { AgentChannelPort, HumanTakeoverResult } from '@/lib/agent/core/types';
import type { ConfirmOrderInput, ConfirmOrderResult } from '@/lib/orders/confirm';
import type { EnsureLocationResult } from '@/lib/orders/location';
import type { AttachLocationInput, AttachLocationResult } from '@/lib/orders/attach-location';
import type { DispatchMenuResult, MenuSendReason } from '@/lib/menu/dispatch';

/**
 * Webhook de Kapso — seguridad, idempotencia y procesamiento de `nfm_reply`
 * y `location` (Fases 3.1 + 3.2 + 3.3A/B). Módulo puro (sin `server-only`): el
 * acceso a datos y la lógica de negocio se inyectan para probar sin base de datos.
 *
 * Fuera de alcance aquí: mensaje final "ubicación recibida", Kapso Function,
 * flow.json, Workflow.
 */

export const KAPSO_SUPPORTED_EVENT = 'whatsapp.message.received';
export const KAPSO_PAYLOAD_VERSION = 'v2';

export interface WebhookHeaders {
  signature: string | null;
  version: string | null;
  event: string | null;
  idempotencyKey: string | null;
}

export interface InsertProcessingInput {
  event_id: string;
  event_name: string;
  message_id: string | null;
  payload: unknown;
}

export type WebhookEventStatus = 'received' | 'processing' | 'processed' | 'failed';

export interface WebhookEventStore {
  findByKey(key: string): Promise<{ id: string; status: WebhookEventStatus } | null>;
  insertProcessing(
    input: InsertProcessingInput,
  ): Promise<{ id: string } | { duplicate: true }>;
  claimFailedForRetry(id: string): Promise<boolean>;
  markProcessed(id: string): Promise<void>;
  markFailed(id: string, errorMessage: string): Promise<void>;
}

/** Confirmador de pedidos inyectado (la implementación real usa Supabase). */
export type ConfirmOrder = (input: ConfirmOrderInput) => Promise<ConfirmOrderResult>;

/** Solicitud de ubicación inyectada (la implementación real usa Supabase + Kapso). */
export type EnsureLocationRequest = (orderId: string) => Promise<EnsureLocationResult>;

/** Asociación de ubicación entrante inyectada (la implementación real usa Supabase). */
export type AttachOrderLocation = (input: AttachLocationInput) => Promise<AttachLocationResult>;

/** Datos mínimos para responder el CTA URL del menú por el mismo número. */
export interface SendMenuCtaInput {
  /** Teléfono del remitente, solo dígitos. */
  toDigits: string;
  /** phone_number_id del evento entrante; `null` = usar el del entorno. */
  phoneNumberId: string | null;
  /** wamid del mensaje entrante (source_message_id), para idempotencia. */
  sourceMessageId: string;
  /**
   * Con qué autoridad se pide el menú (Fase 6D.2F.5A). Lo decide ESTE módulo a
   * partir de qué detector disparó, nunca un parámetro que venga de fuera.
   */
  reason: MenuSendReason;
}

/**
 * Envío del CTA "Ver menú" inyectado. La implementación real es el Shared Menu
 * Dispatch, que reclama el envío en `menu_send_deliveries` antes de llamar a
 * Kapso; por eso el resultado ya no es el del transporte sino el del despacho.
 */
export type SendMenuCta = (input: SendMenuCtaInput) => Promise<DispatchMenuResult>;

/**
 * Cotización de delivery dinámico inyectada (Fase 6D.2C). La implementación real
 * (server-only) consulta Mapbox, calcula la tarifa y aplica la cotización o marca
 * failed / out_of_coverage. NUNCA lanza: devuelve un resultado tipado que aquí se
 * ignora (el webhook ya respondió por la ubicación). Solo se invoca para pedidos
 * que siguen `awaiting_location` tras adjuntar el GPS (delivery dinámico).
 */
export type QuoteDynamicDelivery = (orderId: string) => Promise<unknown>;

/**
 * Fallo real al enviar la solicitud de ubicación: el caller marca el evento
 * `failed` (reintentable) y responde 500. El mensaje solo lleva el código de
 * error tipado (nunca teléfono, API keys ni bodies).
 */
export class LocationRequestError extends Error {
  constructor(code: string) {
    super(`location_request_failed:${code}`);
    this.name = 'LocationRequestError';
  }
}

/**
 * `attachLocation` devolvió `concurrent_update`: la carrera de guardado no
 * terminó en un estado estable (ni ganó esta ejecución ni se observó una
 * ubicación ya adjuntada al releer). Se trata como fallo TRANSITORIO, no
 * determinista: el caller marca el evento `failed` (reintentable vía el mismo
 * mecanismo failed → processing ya implementado) y responde 500. El mensaje no
 * lleva coordenadas ni datos sensibles.
 */
export class LocationAttachRetryError extends Error {
  constructor() {
    super('location_attach_failed:concurrent_update');
    this.name = 'LocationAttachRetryError';
  }
}

/**
 * Fallo real al enviar el CTA "Ver menú": mismo criterio que
 * `LocationRequestError` — el evento queda `failed` (reintentable) y se
 * responde 500, para que Kapso reintente. El mensaje solo lleva el código
 * de error tipado (nunca teléfono, API key ni body).
 *
 * Desde 6D.2F.5A el reintento ya no vuelve a enviar: `menu_send_deliveries`
 * guarda un claim por `source_message_id`, así que el reproceso encuentra la
 * fila y responde `duplicate`. El 500 sigue existiendo para que el evento
 * quede reintentable y termine cerrándose, no para repetir el efecto.
 */
export class MenuCtaSendError extends Error {
  constructor(code: string) {
    super(`menu_cta_send_failed:${code}`);
    this.name = 'MenuCtaSendError';
  }
}

export interface WebhookResult {
  status: number;
  body: Record<string, unknown>;
  outcome:
    | 'invalid_signature'
    | 'unsupported_version'
    | 'unsupported_batch'
    | 'ignored'
    | 'missing_idempotency_key'
    | 'duplicate'
    | 'in_progress'
    | 'processed'
    | 'failed';
}

export interface HandleKapsoWebhookParams {
  rawBody: string;
  headers: WebhookHeaders;
  secret: string;
  store: WebhookEventStore;
  confirmOrder: ConfirmOrder;
  ensureLocationRequest: EnsureLocationRequest;
  attachOrderLocation: AttachOrderLocation;
  sendMenuCta: SendMenuCta;
  /**
   * Cotización de delivery dinámico (Fase 6D.2C). Opcional: sin ella el webhook
   * solo guarda el GPS (comportamiento previo) y no cotiza. La cotización real es
   * server-only y nunca lanza.
   */
  quoteDynamicDelivery?: QuoteDynamicDelivery;
  /**
   * Store de reconciliación outbound (Fase 5.2D.5C). Opcional: si no se inyecta,
   * los eventos salientes de Kapso se ignoran con 200 (comportamiento previo),
   * de modo que el resto del webhook sigue funcionando sin cambios.
   */
  outbound?: OutboundReconciliationStore;
  /**
   * Agent Core: persistencia de historial y human takeover (Fase 6D.2F.2B).
   * Opcional: sin él, el webhook conserva EXACTAMENTE el comportamiento previo
   * (ni se persiste historial ni se pausa nada). Es el interruptor de apagado.
   * NO implica OpenAI: en esta fase el agente no responde.
   */
  agentChannel?: AgentChannelPort;
}

const DUPLICATE: WebhookResult = {
  status: 200,
  body: { ok: true, duplicate: true },
  outcome: 'duplicate',
};

const IN_PROGRESS: WebhookResult = {
  status: 200,
  body: { ok: true, in_progress: true },
  outcome: 'in_progress',
};

function tryParseJson(raw: string): unknown {
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/** Cuerpo de respuesta operativa temporal (no se envían mensajes por Kapso aún). */
function confirmationBody(confirm: ConfirmOrderResult): Record<string, unknown> {
  switch (confirm.result) {
    case 'confirmed':
    case 'already_confirmed':
      return {
        ok: true,
        handled: 'nfm_reply',
        order_id: confirm.order.id,
        order_number: confirm.order.order_number,
        status: confirm.order.status,
        result: confirm.result,
      };
    case 'already_confirmed_by_another_message':
      return {
        ok: true,
        handled: 'nfm_reply',
        order_id: confirm.order.id,
        order_number: confirm.order.order_number,
        status: confirm.order.status,
        result: 'conflict',
      };
    case 'conflict':
      return { ok: true, handled: 'nfm_reply', result: 'conflict' };
    // Rechazos deterministas (no reintentar): se marcan processed, no failed.
    case 'not_found':
    case 'flow_token_mismatch':
    case 'phone_mismatch':
    case 'empty_order':
      return { ok: false, handled: 'nfm_reply', result: 'rejected', reason: confirm.result };
  }
}

/**
 * Cuerpo de respuesta para la asociación de ubicación (sin coordenadas/teléfono).
 *
 * `concurrent_update` queda EXCLUIDO del tipo: es un fallo transitorio y se
 * lanza como `LocationAttachRetryError` antes de llegar aquí (ver
 * `processMessage`), nunca se mapea a una respuesta 200.
 */
function locationBody(
  attach: Exclude<AttachLocationResult, { result: 'concurrent_update' }>,
): Record<string, unknown> {
  switch (attach.result) {
    case 'attached':
    case 'already_attached':
      return {
        ok: true,
        handled: 'location',
        order_id: attach.order.id,
        order_number: attach.order.order_number,
        status: attach.order.status,
        result: attach.result,
      };
    case 'location_conflict':
      return { ok: true, handled: 'location', result: 'conflict' };
    // Rechazos deterministas (no reintentar): se marcan processed, no failed.
    case 'not_found':
    case 'phone_mismatch':
    case 'invalid_status':
      return { ok: false, handled: 'location', result: 'rejected', reason: attach.result };
  }
}

/**
 * Cuerpo EXACTO que devuelve `processMessage` cuando ningún flujo determinístico
 * se hizo cargo del mensaje: ni el trigger del menú, ni la intención de menú, ni
 * una ubicación, ni un `nfm_reply`.
 *
 * Es la única puerta por la que puede entrar el Agent Core (Fase 6D.2F.3), y la
 * comprobación se hace contra ESTA constante en vez de repetir las condiciones
 * determinísticas en otro sitio. Duplicarlas abriría la puerta a que el agente y
 * el pipeline discreparan sobre quién atiende un mensaje — y entonces
 * TESTMENU9842 o una ubicación podrían acabar contestadas por el modelo.
 */
const DETERMINISTIC_DECLINED = { ok: true, handled: 'ignored', result: 'ignored' } as const;

/** ¿El pipeline determinístico declinó este mensaje? */
function deterministicDeclined(body: Record<string, unknown>): boolean {
  return (
    body.handled === DETERMINISTIC_DECLINED.handled &&
    body.result === DETERMINISTIC_DECLINED.result
  );
}

/**
 * Procesa el mensaje recibido. Devuelve el body a responder. Lanza solo ante
 * fallos reales (confirmador, envío de solicitud de ubicación o asociación de
 * ubicación) → el caller marca el evento `failed` (reintentable).
 */
async function processMessage(
  ctx: {
    message: Record<string, unknown> | undefined;
    conversationPhone: string | null;
    from: string | null;
    phoneNumberId: string | null;
  },
  deps: {
    confirmOrder: ConfirmOrder;
    ensureLocationRequest: EnsureLocationRequest;
    attachOrderLocation: AttachOrderLocation;
    sendMenuCta: SendMenuCta;
    quoteDynamicDelivery?: QuoteDynamicDelivery;
  },
): Promise<Record<string, unknown>> {
  const { message, conversationPhone, from } = ctx;
  const { confirmOrder, ensureLocationRequest, attachOrderLocation } = deps;

  // Acceso al menú: se consume aquí y no continúa hacia nfm_reply, ubicación ni
  // creación de pedidos. Activa por (a) intención natural del cliente
  // (`isMenuIntent`, Fase 6D.2E) o (b) el trigger QA interno `TESTMENU9842`. La
  // negación y el filtrado de salientes ya viven en cada detector.
  const menuIntentBody = isOutboundMessage(message) ? null : extractTextBody(message);
  if (isMenuTriggerMessage(message) || (menuIntentBody !== null && isMenuIntent(menuIntentBody))) {
    // Destinatario = remitente del mensaje (`message.from`); el teléfono de la
    // conversación queda como respaldo si el mensaje no lo trae.
    const toDigits = normalizePhone(from ?? conversationPhone ?? '');
    if (!toDigits) {
      // Sin destinatario no hay nada que reintentar: rechazo determinista.
      return { ok: false, handled: 'menu_cta', result: 'invalid', reason: 'missing_phone' };
    }

    // source_message_id = wamid del mensaje entrante (message.id).
    // Requerido para idempotencia: reintento = mismo message.id → mismo token → misma sesión.
    const sourceMessageId = typeof message?.id === 'string' ? message.id : null;
    if (!sourceMessageId) {
      // Sin message_id, no hay forma de garantizar idempotencia: rechazo determinista.
      return { ok: false, handled: 'menu_cta', result: 'invalid', reason: 'missing_message_id' };
    }

    const sent = await deps.sendMenuCta({
      toDigits,
      phoneNumberId: ctx.phoneNumberId,
      sourceMessageId,
      // El trigger de QA se distingue de la petición real del cliente: misma
      // acción, distinta procedencia, y en el ledger se ve cuál fue cuál.
      reason: isMenuTriggerMessage(message) ? 'qa_trigger' : 'explicit_request',
    });

    if (sent.result === 'failed' || sent.result === 'send_unknown') {
      // Igual que antes: evento failed + 500 para permitir el reintento de
      // Kapso. Lo que cambia es que ahora ese reintento es SEGURO — encuentra
      // el claim y responde `duplicate` en vez de mandar un segundo CTA.
      throw new MenuCtaSendError(sent.error);
    }

    // `duplicate` = este WAMID ya se procesó. `blocked_recent` = la política lo
    // detuvo. Ninguno es un fallo del webhook: el evento queda procesado.
    return { ok: true, handled: 'menu_cta', result: sent.result };
  }

  // Ubicación entrante (Fase 3.3B): se comprueba antes que nfm_reply porque
  // `location` no es un mensaje `interactive`.
  if (message?.type === 'location') {
    const parsedLocation = parseLocationMessage(message);
    if (!parsedLocation.ok) {
      // 'not_location' no debería ocurrir aquí (ya filtramos por type), pero se
      // trata igual que un payload inválido: no reintentar.
      return { ok: false, handled: 'location', result: 'invalid', reason: parsedLocation.reason };
    }

    const phoneDigits = normalizePhone(conversationPhone ?? from ?? '');
    const attach = await attachOrderLocation({
      contextId: parsedLocation.data.contextId,
      customerPhoneDigits: phoneDigits,
      latitude: parsedLocation.data.latitude,
      longitude: parsedLocation.data.longitude,
      address: parsedLocation.data.address ?? null,
      name: parsedLocation.data.name ?? null,
    });

    if (attach.result === 'concurrent_update') {
      // Fallo transitorio: el evento queda failed y puede reclamarse de nuevo.
      throw new LocationAttachRetryError();
    }

    // 6D.2C: si tras adjuntar el pedido sigue `awaiting_location`, es un delivery
    // dinámico (legacy pasa a `confirmed`). Se cotiza con Mapbox. La cotización
    // nunca lanza y su resultado no altera la respuesta de la ubicación: un
    // reenvío de GPS con quote='failed' vuelve a cotizar (el orquestador decide
    // por el estado del pedido, no por "primera vez"). quoted/out_of_coverage no
    // recotizan.
    if (
      (attach.result === 'attached' || attach.result === 'already_attached') &&
      attach.order.status === 'awaiting_location' &&
      deps.quoteDynamicDelivery
    ) {
      await deps.quoteDynamicDelivery(attach.order.id);
    }

    return locationBody(attach);
  }

  const parsed = parseNfmReply(message);

  if (!parsed.ok) {
    if (parsed.reason === 'not_nfm') {
      // Tipos de mensaje aún no soportados: procesados e ignorados.
      return { ...DETERMINISTIC_DECLINED };
    }
    // missing / invalid_json / invalid_shape: payload inválido, no reintentar.
    return { ok: false, handled: 'nfm_reply', result: 'invalid', reason: parsed.reason };
  }

  const messageId = typeof message?.id === 'string' ? message.id : null;
  if (!messageId) {
    return { ok: false, handled: 'nfm_reply', result: 'invalid', reason: 'missing_message_id' };
  }

  const phoneDigits = normalizePhone(conversationPhone ?? from ?? '');
  const confirm = await confirmOrder({
    orderDraftId: parsed.data.order_draft_id,
    flowToken: parsed.data.flow_token,
    customerPhoneDigits: phoneDigits,
    sourceMessageId: messageId,
  });

  const body = confirmationBody(confirm);

  // Fase 3.3A: solicitud de ubicación para delivery. Se decide SOLO por el
  // estado guardado del pedido (awaiting_location), nunca por datos del Flow.
  const needsLocation =
    (confirm.result === 'confirmed' || confirm.result === 'already_confirmed') &&
    confirm.order.status === 'awaiting_location';

  if (needsLocation) {
    const loc = await ensureLocationRequest(confirm.order.id);

    if (loc.result === 'send_failed') {
      // Sin wamid inventado; el pedido queda awaiting_location y el evento
      // quedará failed para reintentar el envío.
      throw new LocationRequestError(loc.error);
    }
    if (loc.result === 'requested') {
      return { ...body, result: 'location_requested' };
    }
    if (loc.result === 'already_requested') {
      // Idempotente: no se volvió a llamar a Kapso. Si esta ejecución fue la que
      // confirmó, reporta location_requested; si fue un reproceso, mantiene
      // already_confirmed con el mismo estado del pedido.
      return confirm.result === 'confirmed' ? { ...body, result: 'location_requested' } : body;
    }
    // 'not_applicable': el estado cambió entremedio; responder lo confirmado.
  }

  return body;
}

/**
 * Cuerpo de respuesta del human takeover. Sin teléfono, sin wamid y sin el
 * contenido del mensaje: solo el desenlace de cada paso idempotente.
 */
function takeoverBody(result: HumanTakeoverResult): Record<string, unknown> {
  if (result.result === 'rejected') {
    return { ok: false, handled: 'human_takeover', result: 'invalid', reason: result.reason };
  }
  return {
    ok: true,
    handled: 'human_takeover',
    result: result.pause, // 'paused' | 'already_paused'
    message: result.message, // 'inserted' | 'duplicate'
    control_event: result.controlEvent, // 'inserted' | 'duplicate'
  };
}

/** Desenlace saneado del registro de historial entrante. */
type InboundHistoryOutcome = 'persisted' | 'duplicate' | 'rejected';

/**
 * Fallo REAL al persistir el historial entrante del cliente: el evento queda
 * `failed` (reintentable) y se responde 500, igual que `LocationRequestError`.
 */
export class AgentHistoryPersistError extends Error {
  constructor(cause: string) {
    super(`agent_history_persist_failed:${cause}`);
    this.name = 'AgentHistoryPersistError';
  }
}

/**
 * Persiste el entrante del cliente ANTES de cualquier efecto determinístico, y
 * PROPAGA si falla (fail-before-side-effect).
 *
 * Por qué propagar y no tragarse el error: el requisito del Agent Foundation es
 * que TODO mensaje real del cliente quede en el historial. Continuar tras un
 * fallo procesaría el mensaje y lo perdería para siempre, porque nadie vuelve a
 * pasar por aquí. Se prefiere no procesarlo y reintentar.
 *
 * Por qué es seguro propagar aquí: en este punto lo único escrito es la fila de
 * `webhook_events` — que es justamente el mecanismo de reintento — y no se ha
 * confirmado ningún pedido, ni enviado el CTA del menú, ni adjuntado GPS, ni
 * cotizado delivery: todo eso vive dentro de `processMessage`, que aún no ha
 * corrido. No se inventa ningún reintento nuevo: el error viaja al `catch` de
 * siempre → `markFailed` → 500 → Kapso reentrega → `claimFailedForRetry`.
 *
 * Por qué la reejecución no duplica: el UNIQUE parcial sobre
 * `agent_messages.provider_message_id` (0014) convierte el reintento en
 * `duplicate`, y `processMessage` ya era idempotente de antes.
 *
 * `rejected` (sin teléfono resoluble) NO propaga: es determinista y reintentarlo
 * no lo arreglaría nunca; se responde y se sigue, como el resto de rechazos
 * deterministas del webhook.
 */
async function persistInbound(
  channel: AgentChannelPort,
  message: ProvenanceMessage,
): Promise<InboundHistoryOutcome> {
  try {
    const persisted = await channel.persistCustomerInbound(message);
    return persisted.result === 'rejected' ? 'rejected' : persisted.result;
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown';
    log.error('agent_history_persist_failed', { reason });
    throw new AgentHistoryPersistError(reason);
  }
}

/**
 * Ejecuta el turno del agente sin poder tumbar un resultado determinístico ya
 * conseguido.
 *
 * La asimetría con `persistInbound` es DELIBERADA, y depende de dónde está cada
 * uno en el pipeline:
 *
 *   · `persistInbound` corre ANTES de cualquier efecto. Si falla, propagar es
 *     gratis y correcto: nada ocurrió todavía y el reintento recupera el
 *     mensaje para el historial.
 *   · el turno del agente corre DESPUÉS de que el pipeline haya resuelto el
 *     mensaje. Devolver 500 marcaría como `failed` un evento que se atendió
 *     bien, y el reintento tampoco arreglaría nada: el run ya está reclamado
 *     por su WAMID, así que la segunda pasada se detendría en `duplicate` sin
 *     llegar a responder. Se registra el fallo y se sigue.
 */
async function runAgentTurnSafely(
  channel: AgentChannelPort,
  message: ProvenanceMessage,
): Promise<string> {
  try {
    const turn = await channel.runAgentTurn!(message);
    return turn.result === 'skipped' ? `skipped:${turn.reason}` : turn.result;
  } catch (error) {
    log.error('agent_turn_failed', {
      reason: error instanceof Error ? error.message : 'unknown',
    });
    return 'error';
  }
}

/**
 * Valida y registra un webhook de Kapso; si es `nfm_reply`, confirma el pedido.
 */
export async function handleKapsoWebhook(
  params: HandleKapsoWebhookParams,
): Promise<WebhookResult> {
  const {
    rawBody,
    headers,
    secret,
    store,
    confirmOrder,
    ensureLocationRequest,
    attachOrderLocation,
    sendMenuCta,
  } = params;

  // 1. Firma HMAC SHA-256 sobre el body crudo (comparación en tiempo constante).
  if (!secret || !verifyHmacSha256(rawBody, headers.signature ?? '', secret)) {
    return { status: 401, body: { error: 'invalid_signature' }, outcome: 'invalid_signature' };
  }

  // 2. Versión del payload.
  if (headers.version !== KAPSO_PAYLOAD_VERSION) {
    return {
      status: 400,
      body: { error: 'unsupported_version' },
      outcome: 'unsupported_version',
    };
  }

  const payload = tryParseJson(rawBody);

  // 3. Batch (buffering activado) = mala configuración. No lo procesamos; se
  // responde 422 para que la entrega falle visiblemente en Kapso (no silencioso).
  if (isBatchedPayload(payload)) {
    return {
      status: 422,
      body: { ok: false, error: 'unsupported_batch' },
      outcome: 'unsupported_batch',
    };
  }

  // 4. Eventos que procesamos: whatsapp.message.received (entrante) y, si hay
  // store de reconciliación inyectado, los cuatro salientes (Fase 5.2D.5C). El
  // resto se ignora con 200. Sin `outbound`, los salientes también se ignoran.
  // 6D.2F.2B: el human takeover viaja en `whatsapp.message.sent`, que ya es uno
  // de los cuatro salientes. Se admite también cuando solo está inyectado el
  // Agent Core, para que la pausa funcione aunque la reconciliación no esté.
  const isReceived = headers.event === KAPSO_SUPPORTED_EVENT;
  const isOutbound =
    isOutboundEventName(headers.event) &&
    (params.outbound != null || params.agentChannel != null);
  if (!isReceived && !isOutbound) {
    return { status: 200, body: { ok: true, ignored: true }, outcome: 'ignored' };
  }
  // Tras el guard, el evento es uno de los soportados: no puede ser null.
  const eventName = headers.event as string;

  // 5. Idempotency key obligatorio.
  const key = headers.idempotencyKey ?? '';
  if (!key) {
    return {
      status: 400,
      body: { error: 'missing_idempotency_key' },
      outcome: 'missing_idempotency_key',
    };
  }

  // Contexto según el tipo de evento. El `message_id` idempotente es el wamid
  // entrante (received) o el saliente (outbound).
  const ctx = isReceived ? extractMessageContext(payload) : null;
  const outboundParsed = isReceived ? null : parseOutboundEvent(headers.event, payload);
  const messageId = isReceived
    ? ctx!.messageId
    : outboundParsed!.ok
      ? outboundParsed!.event.externalMessageId
      : null;

  // 6. Idempotencia por estado.
  const existing = await store.findByKey(key);
  let rowId: string;

  if (existing) {
    if (existing.status === 'processed') return DUPLICATE;
    if (existing.status === 'failed') {
      const claimed = await store.claimFailedForRetry(existing.id);
      if (!claimed) return IN_PROGRESS;
      rowId = existing.id;
    } else {
      return IN_PROGRESS; // 'processing' / 'received'
    }
  } else {
    const inserted = await store.insertProcessing({
      event_id: key,
      event_name: eventName,
      message_id: messageId,
      payload,
    });
    if ('duplicate' in inserted) return IN_PROGRESS;
    rowId = inserted.id;
  }

  // 7. Procesamiento -> processed | failed.
  try {
    // 6D.2F.2B — Procedencia ANTES de bifurcar entrante/saliente. Sin el Agent
    // Core inyectado no se calcula siquiera: coste cero y comportamiento previo.
    const provenance = params.agentChannel
      ? parseKapsoProvenance(headers.event, payload)
      : null;

    // Human takeover: intercepta el saliente humano antes de que la ruta normal
    // lo descarte como `no_order_number` (reconciliación) o `ignored`.
    if (provenance?.kind === 'human_outbound') {
      const takeover = await params.agentChannel!.handleHumanTakeover(provenance.message);
      await store.markProcessed(rowId);
      return {
        status: 200,
        body: takeoverBody(takeover),
        outcome: 'processed',
      };
    }

    let body: Record<string, unknown>;
    if (isReceived) {
      // Historial: se persiste ANTES de decidir nada y con independencia del
      // estado de pausa (una conversación pausada sigue registrándose). Si falla,
      // se propaga y `processMessage` NO llega a ejecutarse: ver `persistInbound`.
      const history =
        provenance?.kind === 'customer_inbound'
          ? await persistInbound(params.agentChannel!, provenance.message)
          : null;

      body = await processMessage(ctx!, {
        confirmOrder,
        ensureLocationRequest,
        attachOrderLocation,
        sendMenuCta,
        quoteDynamicDelivery: params.quoteDynamicDelivery,
      });

      // Solo aparece cuando el Agent Core está inyectado: sin él, los cuerpos de
      // respuesta son byte a byte los de antes de 6D.2F.2B.
      if (history !== null) body = { ...body, agent_history: history };

      // 6D.2F.3 — El agente habla SOLO donde el pipeline determinístico declinó.
      // Por construcción no puede interceptar TESTMENU9842, la intención de
      // menú, una ubicación ni un `nfm_reply`: esos ya devolvieron su propio
      // cuerpo y ni siquiera se llega aquí.
      if (
        provenance?.kind === 'customer_inbound' &&
        params.agentChannel?.runAgentTurn &&
        deterministicDeclined(body)
      ) {
        const turn = await runAgentTurnSafely(params.agentChannel, provenance.message);
        body = { ...body, agent_turn: turn };
      }
    } else if (params.outbound) {
      const outboundResult = await processOutboundEvent(outboundParsed!, params.outbound);
      body = outboundResult as unknown as Record<string, unknown>;
    } else {
      // Saliente admitido solo por el Agent Core y que no era humano
      // (cloud_api o ciclo de vida): sin store de reconciliación no hay nada
      // que hacer con él.
      body = { ok: true, handled: 'ignored', result: 'ignored' };
    }
    await store.markProcessed(rowId);
    return { status: 200, body, outcome: 'processed' };
  } catch (error) {
    // Solo fallos reales de procesamiento/infra vuelven a `failed` (reintentable).
    await store.markFailed(rowId, error instanceof Error ? error.message : 'unknown');
    return { status: 500, body: { error: 'internal_error' }, outcome: 'failed' };
  }
}
