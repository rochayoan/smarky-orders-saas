import type { DeliveryType, OrderStatus } from '@/types';
import { buildConfirmationText, type NotifyItem } from './notify-text';

/**
 * Orquestador de notificaciones del checkout web (Fase 5.2D.2) — módulo puro.
 *
 * No importa Supabase ni Kapso: depende de `NotificationStore` y
 * `NotificationSender` inyectados (la implementación real vive en `service.ts`).
 * Toda la información del pedido —incluidos teléfono y phone_number_id— proviene
 * del store (la base de datos), nunca de parámetros externos.
 *
 * Garantía central: NUNCA lanza hacia el caller. Cualquier error inesperado del
 * store o del sender se traduce a un resultado tipado y seguro.
 */

export type NotificationType = 'confirmation' | 'location_request';
export type NotificationStatus = 'pending' | 'sending' | 'sent' | 'failed';

/** Vista del pedido necesaria para notificar, ya resuelta desde la base. */
export interface LoadedOrder {
  id: string;
  order_number: string;
  customer_phone: string;
  customer_name: string | null;
  delivery_type: DeliveryType;
  status: OrderStatus;
  subtotal_amount: number;
  delivery_amount: number;
  total_amount: number;
  /** Proviene de menu_sessions vía orders.menu_session_id. */
  phone_number_id: string;
  location_request_message_id: string | null;
  items: NotifyItem[];
}

export type ClaimResult =
  | { claimed: true; notificationId: string; claimToken: string }
  | { claimed: false; status?: NotificationStatus; reason?: string };

/** Resultado sanitizado de un envío: solo `ok` + wamid o un código de error corto. */
export type SendResult = { ok: true; wamid: string } | { ok: false; error: string };

/**
 * Acceso a datos y a las RPC de 0004. La implementación real usa Supabase con
 * `service_role`. Los métodos pueden lanzar ante fallos de infraestructura; el
 * orquestador los captura.
 */
export interface NotificationStore {
  initialize(orderId: string): Promise<void>;
  loadOrder(orderId: string): Promise<LoadedOrder | null>;
  claim(orderId: string, notificationType: NotificationType): Promise<ClaimResult>;
  markConfirmationSent(notificationId: string, claimToken: string, wamid: string): Promise<boolean>;
  markLocationSent(notificationId: string, claimToken: string, wamid: string): Promise<boolean>;
  markFailed(notificationId: string, claimToken: string, errorCode: string): Promise<boolean>;
}

/**
 * Envío por Kapso. La implementación real fija el copy web de la ubicación.
 *
 * `orderNumber` viaja hasta el sender porque el copy de la solicitud de
 * ubicación lo incluye: es el token que permite reconciliar el saliente con su
 * notificación cuando un envío queda ambiguo.
 */
export interface NotificationSender {
  sendText(phone: string, text: string, phoneNumberId: string): Promise<SendResult>;
  sendLocationRequest(
    phone: string,
    phoneNumberId: string,
    orderNumber: string,
  ): Promise<SendResult>;
}

export type ConfirmationOutcome =
  | 'sent'
  | 'already_sent'
  | 'in_progress'
  | 'failed'
  | 'not_initialized';

export type LocationOutcome =
  | 'sent'
  | 'already_sent'
  | 'in_progress'
  | 'failed'
  | 'not_applicable'
  | 'blocked';

export type DispatchReason = 'invalid_order' | 'missing_items' | 'persistence_error';

export interface DispatchResult {
  ok: boolean;
  orderId: string;
  confirmation: ConfirmationOutcome;
  locationRequest: LocationOutcome;
  /** Presente solo cuando el dispatch no pudo procesarse (carga o infra). */
  reason?: DispatchReason;
}

function makeResult(
  orderId: string,
  confirmation: ConfirmationOutcome,
  locationRequest: LocationOutcome,
  reason?: DispatchReason,
): DispatchResult {
  const ok =
    !reason &&
    (confirmation === 'sent' || confirmation === 'already_sent') &&
    (locationRequest === 'sent' ||
      locationRequest === 'already_sent' ||
      locationRequest === 'not_applicable');
  return reason
    ? { ok, orderId, confirmation, locationRequest, reason }
    : { ok, orderId, confirmation, locationRequest };
}

/** Traduce un claim NO otorgado a un outcome de confirmación. */
function confirmationFromDeniedClaim(claim: Extract<ClaimResult, { claimed: false }>): ConfirmationOutcome {
  if (claim.status === 'sent') return 'already_sent';
  if (claim.status === 'sending') return 'in_progress';
  if (claim.reason === 'not_initialized') return 'not_initialized';
  return 'in_progress';
}

/** Traduce un claim NO otorgado a un outcome de ubicación. */
function locationFromDeniedClaim(claim: Extract<ClaimResult, { claimed: false }>): LocationOutcome {
  if (claim.status === 'sent') return 'already_sent';
  if (claim.status === 'sending') return 'in_progress';
  if (claim.reason === 'not_initialized') return 'not_applicable';
  return 'in_progress';
}

/** `true` si el pedido ya tiene registrada una solicitud de ubicación. */
function hasLocationRequest(order: LoadedOrder): boolean {
  return (order.location_request_message_id ?? '').trim() !== '';
}

/**
 * Ejecuta un envío aislando cualquier excepción inesperada del sender.
 *
 * Un throw del sender NO es un fallo de persistencia: se clasifica como
 * `network_error` y nunca expone el mensaje original.
 */
async function safeSend(send: () => Promise<SendResult>): Promise<SendResult> {
  try {
    return await send();
  } catch {
    return { ok: false, error: 'network_error' };
  }
}

/**
 * Marca el fallo sin propagar: si el propio cierre falla, la fila queda
 * `sending` y se recuperará cuando su claim quede stale.
 */
async function safeMarkFailed(
  store: NotificationStore,
  notificationId: string,
  claimToken: string,
  errorCode: string,
): Promise<void> {
  try {
    await store.markFailed(notificationId, claimToken, errorCode);
  } catch {
    // Recuperable por reclamo stale; nunca se propaga.
  }
}

async function processConfirmation(
  store: NotificationStore,
  sender: NotificationSender,
  order: LoadedOrder,
  text: string,
): Promise<ConfirmationOutcome> {
  const claim = await store.claim(order.id, 'confirmation');
  // Si el claim ya aparece 'sent', no se reenvía el texto.
  if (!claim.claimed) return confirmationFromDeniedClaim(claim);

  const sent = await safeSend(() =>
    sender.sendText(order.customer_phone, text, order.phone_number_id),
  );
  if (!sent.ok) {
    await safeMarkFailed(store, claim.notificationId, claim.claimToken, sent.error);
    return 'failed';
  }

  const marked = await store.markConfirmationSent(claim.notificationId, claim.claimToken, sent.wamid);
  // Si el cierre no aplicó (carrera / token perdido), no se afirma 'sent'.
  return marked ? 'sent' : 'in_progress';
}

async function processLocationRequest(
  store: NotificationStore,
  sender: NotificationSender,
  order: LoadedOrder,
): Promise<LocationOutcome> {
  const claim = await store.claim(order.id, 'location_request');
  if (!claim.claimed) return locationFromDeniedClaim(claim);

  const sent = await safeSend(() =>
    sender.sendLocationRequest(order.customer_phone, order.phone_number_id, order.order_number),
  );
  if (!sent.ok) {
    await safeMarkFailed(store, claim.notificationId, claim.claimToken, sent.error);
    return 'failed';
  }

  const marked = await store.markLocationSent(claim.notificationId, claim.claimToken, sent.wamid);
  return marked ? 'sent' : 'in_progress';
}

/**
 * Carga el pedido, valida y procesa confirmación (+ ubicación en delivery).
 * Envuelto en un único try/catch: cualquier error se reporta como
 * `persistence_error` sin propagarse.
 */
async function dispatch(
  store: NotificationStore,
  sender: NotificationSender,
  orderId: string,
): Promise<DispatchResult> {
  try {
    const order = await store.loadOrder(orderId);
    if (!order) return makeResult(orderId, 'not_initialized', 'not_applicable', 'invalid_order');

    // Teléfono y phone_number_id SOLO desde la base; no pueden estar vacíos.
    // `order_number` también es obligatorio: va dentro del copy de la solicitud
    // de ubicación y es la clave para reconciliar envíos ambiguos.
    if (
      order.customer_phone.trim() === '' ||
      order.phone_number_id.trim() === '' ||
      order.order_number.trim() === ''
    ) {
      return makeResult(orderId, 'not_initialized', 'not_applicable', 'invalid_order');
    }

    // pickup solo confirmado; delivery esperando ubicación o ya confirmado
    // (la ubicación ya llegó por el webhook).
    const validStatus =
      (order.delivery_type === 'pickup' && order.status === 'confirmed') ||
      (order.delivery_type === 'delivery' &&
        (order.status === 'awaiting_location' || order.status === 'confirmed'));
    if (!validStatus) {
      return makeResult(orderId, 'not_initialized', 'not_applicable', 'invalid_order');
    }

    // Delivery ya confirmado SIN solicitud registrada: estado inconsistente (la
    // ubicación no pudo llegar sin una solicitud previa). No se envía nada.
    if (
      order.delivery_type === 'delivery' &&
      order.status === 'confirmed' &&
      !hasLocationRequest(order)
    ) {
      return makeResult(orderId, 'not_initialized', 'not_applicable', 'invalid_order');
    }

    const built = buildConfirmationText({
      order_number: order.order_number,
      delivery_type: order.delivery_type,
      subtotal_amount: order.subtotal_amount,
      total_amount: order.total_amount,
      items: order.items,
    });
    if (!built.ok) {
      return makeResult(orderId, 'not_initialized', 'not_applicable', 'missing_items');
    }

    const confirmation = await processConfirmation(store, sender, order, built.text);

    // pickup: nunca se reclama ni envía location_request.
    if (order.delivery_type !== 'delivery') {
      return makeResult(orderId, confirmation, 'not_applicable');
    }

    // delivery: la ubicación solo procede si la confirmación quedó enviada.
    if (confirmation !== 'sent' && confirmation !== 'already_sent') {
      return makeResult(orderId, confirmation, 'blocked');
    }

    // Delivery ya confirmado CON solicitud registrada: la ubicación ya llegó por
    // el webhook. Estado terminal: no se reclama ni se envía otra solicitud.
    if (order.status === 'confirmed') {
      return makeResult(orderId, confirmation, 'already_sent');
    }

    const locationRequest = await processLocationRequest(store, sender, order);
    return makeResult(orderId, confirmation, locationRequest);
  } catch {
    return makeResult(orderId, 'failed', 'not_applicable', 'persistence_error');
  }
}

/**
 * Inicializa las notificaciones y luego las procesa. Se usará solo para checkout
 * `created:true` y para el reintento interno explícito.
 */
export async function initializeAndDispatch(
  store: NotificationStore,
  sender: NotificationSender,
  orderId: string,
): Promise<DispatchResult> {
  try {
    await store.initialize(orderId);
  } catch {
    return makeResult(orderId, 'failed', 'not_applicable', 'persistence_error');
  }
  return dispatch(store, sender, orderId);
}

/**
 * Procesa únicamente notificaciones ya existentes (NO inicializa). Se usará para
 * checkout `created:false`, de modo que un reintento nunca cree filas nuevas para
 * pedidos que no las tenían.
 */
export function dispatchExisting(
  store: NotificationStore,
  sender: NotificationSender,
  orderId: string,
): Promise<DispatchResult> {
  return dispatch(store, sender, orderId);
}
