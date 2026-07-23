import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { DeliveryType, OrderStatus } from '@/types';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { getKapsoClient } from '@/lib/kapso/client';
import { buildWebLocationRequestBodyText } from '@/lib/kapso/messages';
import type { KapsoClient } from '@/lib/kapso/transport';
import { NOTIFICATION_SEND_TIMEOUT_MS } from './retry-policy';
import { RECOVERY_STATUSES, type RecoveryStatus } from './recovery-state';
import type { NotificationStateRow, NotificationStatesResult } from './retry-plan';
import {
  dispatchExisting,
  initializeAndDispatch,
  type ClaimResult,
  type DispatchResult,
  type LoadedOrder,
  type NotificationSender,
  type NotificationStatus,
  type NotificationStore,
  type NotificationType,
  type SendResult,
} from './web-notify';

/**
 * Capa server-only de las notificaciones (Fase 5.2D.2).
 *
 * Implementa `NotificationStore` con las CINCO RPC de 0004 y una única consulta
 * de lectura (orders ⨝ menu_sessions ⨝ order_items), y `NotificationSender` con
 * el cliente real de Kapso. El teléfono y el phone_number_id se leen SOLO de la
 * base; nunca llegan como parámetros. Los errores de Supabase se convierten a un
 * error sanitizado (`persistence_error`) sin filtrar detalles.
 */

/** Error sanitizado: nunca lleva mensaje técnico, body, teléfono ni secretos. */
export class NotificationPersistenceError extends Error {
  constructor() {
    super('persistence_error');
    this.name = 'NotificationPersistenceError';
  }
}

/**
 * Relación explícita por la FK de 0003 (`orders_menu_session_id_fk`) y alias
 * fijos para ambos embeds: no se depende de que PostgREST infiera la relación.
 */
export const ORDER_SELECT =
  'id, order_number, customer_phone, customer_name, delivery_type, status, ' +
  'subtotal_amount, delivery_amount, total_amount, menu_session_id, ' +
  'location_request_message_id, ' +
  'menu_session:menu_sessions!orders_menu_session_id_fk ( phone_number_id ), ' +
  'items:order_items ( product_name_snapshot, quantity, subtotal )';

/**
 * Columnas de recuperación de 0005 necesarias para planificar un reintento
 * manual. No incluye claim_token ni datos del destinatario.
 */
export const NOTIFICATION_STATE_SELECT =
  'notification_type, status, attempt_count, max_attempts, next_attempt_at, ' +
  'terminal_at, manual_review_required, last_error_code, last_http_status';

function unwrapToOne(value: unknown): Record<string, unknown> | null {
  // Supabase puede devolver el embed to-one como objeto o como array de uno.
  const v = Array.isArray(value) ? value[0] : value;
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null;
}

function parseClaim(data: unknown): ClaimResult {
  if (typeof data !== 'object' || data === null) throw new NotificationPersistenceError();
  const d = data as Record<string, unknown>;

  if (d.claimed === true) {
    if (typeof d.notification_id !== 'string' || typeof d.claim_token !== 'string') {
      throw new NotificationPersistenceError();
    }
    return { claimed: true, notificationId: d.notification_id, claimToken: d.claim_token };
  }
  if (d.claimed === false) {
    // El status solo se acepta si pertenece al dominio de 0005; cualquier otro
    // valor se descarta en vez de castearse a ciegas, y el `reason` decide.
    const status =
      typeof d.status === 'string' && (RECOVERY_STATUSES as readonly string[]).includes(d.status)
        ? (d.status as NotificationStatus)
        : undefined;
    return {
      claimed: false,
      status,
      reason: typeof d.reason === 'string' ? d.reason : undefined,
    };
  }
  // Forma inesperada: se rechaza de forma segura.
  throw new NotificationPersistenceError();
}

function parseBoolean(data: unknown): boolean {
  if (typeof data !== 'boolean') throw new NotificationPersistenceError();
  return data;
}

/** Store respaldado por Supabase (service_role). El `supabase` se inyecta. */
export function createSupabaseNotificationStore(supabase: SupabaseClient): NotificationStore {
  return {
    async initialize(orderId: string): Promise<void> {
      const { error } = await supabase.rpc('initialize_order_notifications', {
        p_order_id: orderId,
      });
      if (error) throw new NotificationPersistenceError();
    },

    async loadOrder(orderId: string): Promise<LoadedOrder | null> {
      const { data, error } = await supabase
        .from('orders')
        .select(ORDER_SELECT)
        .eq('id', orderId)
        .maybeSingle();
      if (error) throw new NotificationPersistenceError();
      if (!data) return null;

      // El `select` se compone por concatenación, así que PostgREST no puede
      // inferir su forma: se normaliza vía `unknown` y se valida campo a campo.
      const row = data as unknown as Record<string, unknown>;

      // Solo pedidos web: sin sesión no hay phone_number_id que usar.
      if (row.menu_session_id == null) return null;

      const session = unwrapToOne(row.menu_session);
      const phoneNumberId =
        typeof session?.phone_number_id === 'string' ? session.phone_number_id : '';
      if (phoneNumberId.trim() === '') return null;

      const itemsRaw = Array.isArray(row.items) ? row.items : [];
      const items = itemsRaw.map((raw) => {
        const it = raw as Record<string, unknown>;
        return {
          product_name_snapshot: String(it.product_name_snapshot ?? ''),
          quantity: Number(it.quantity ?? 0),
          subtotal: Number(it.subtotal ?? 0),
        };
      });

      return {
        id: String(row.id),
        order_number: String(row.order_number),
        customer_phone: String(row.customer_phone ?? ''),
        customer_name: (row.customer_name as string | null) ?? null,
        delivery_type: row.delivery_type as DeliveryType,
        status: row.status as OrderStatus,
        subtotal_amount: Number(row.subtotal_amount),
        delivery_amount: Number(row.delivery_amount),
        total_amount: Number(row.total_amount),
        phone_number_id: phoneNumberId,
        location_request_message_id: (row.location_request_message_id as string | null) ?? null,
        items,
      };
    },

    async claim(orderId: string, notificationType: NotificationType): Promise<ClaimResult> {
      const { data, error } = await supabase.rpc('claim_order_notification', {
        p_order_id: orderId,
        p_notification_type: notificationType,
      });
      if (error) throw new NotificationPersistenceError();
      return parseClaim(data);
    },

    async markConfirmationSent(
      notificationId: string,
      claimToken: string,
      wamid: string,
    ): Promise<boolean> {
      const { data, error } = await supabase.rpc('mark_order_notification_sent', {
        p_notification_id: notificationId,
        p_claim_token: claimToken,
        p_external_message_id: wamid,
      });
      if (error) throw new NotificationPersistenceError();
      return parseBoolean(data);
    },

    async markLocationSent(
      notificationId: string,
      claimToken: string,
      wamid: string,
    ): Promise<boolean> {
      const { data, error } = await supabase.rpc('mark_location_request_sent', {
        p_notification_id: notificationId,
        p_claim_token: claimToken,
        p_wamid: wamid,
      });
      if (error) throw new NotificationPersistenceError();
      return parseBoolean(data);
    },

    async markFailed(
      notificationId: string,
      claimToken: string,
      errorCode: string,
    ): Promise<boolean> {
      const { data, error } = await supabase.rpc('mark_order_notification_failed', {
        p_notification_id: notificationId,
        p_claim_token: claimToken,
        p_error_code: errorCode,
      });
      if (error) throw new NotificationPersistenceError();
      return parseBoolean(data);
    },
  };
}

/**
 * Lee el estado de recuperación de las notificaciones de un pedido (0005).
 *
 * Solo lectura y sin datos sensibles: no devuelve claim_token, teléfono ni
 * wamid. Alimenta el planificador puro del reintento manual.
 */
export async function loadNotificationStates(
  supabase: SupabaseClient,
  orderId: string,
): Promise<NotificationStatesResult> {
  const { data, error } = await supabase
    .from('order_notifications')
    .select(NOTIFICATION_STATE_SELECT)
    .eq('order_id', orderId);

  if (error) throw new NotificationPersistenceError();

  const raws = (data ?? []) as unknown as Record<string, unknown>[];
  const rows: NotificationStateRow[] = [];
  let unknownStateCount = 0;

  for (const raw of raws) {
    const type = raw.notification_type;
    const status = raw.status;

    // Una fila existente que no sabemos interpretar NO se descarta en silencio:
    // se cuenta, para que el endpoint no la confunda con "pedido sin filas".
    const knownType = type === 'confirmation' || type === 'location_request';
    const knownStatus =
      typeof status === 'string' && (RECOVERY_STATUSES as readonly string[]).includes(status);

    if (!knownType || !knownStatus) {
      unknownStateCount += 1;
      continue;
    }

    const httpStatus = Number(raw.last_http_status);
    rows.push({
      notificationType: type,
      status: status as RecoveryStatus,
      attemptCount: Number(raw.attempt_count ?? 0),
      maxAttempts: Number(raw.max_attempts ?? 5),
      nextAttemptAt: (raw.next_attempt_at as string | null) ?? null,
      terminalAt: (raw.terminal_at as string | null) ?? null,
      manualReviewRequired: raw.manual_review_required === true,
      lastErrorCode: (raw.last_error_code as string | null) ?? null,
      lastHttpStatus: Number.isInteger(httpStatus) ? httpStatus : null,
    });
  }

  return { rows, unknownStateCount };
}

/**
 * Programa un envío para una fila `failed` NO ambigua (`schedule_notification_send`).
 *
 * Necesario porque 0005 solo permite reclamar un `failed` con `next_attempt_at`
 * explícito y vencido. La RPC rechaza por sí misma los ambiguos, terminales, en
 * revisión manual o con intentos agotados: aquí solo se reporta el resultado.
 */
export async function scheduleNotificationSend(
  supabase: SupabaseClient,
  orderId: string,
  notificationType: NotificationType,
): Promise<boolean> {
  const { data, error } = await supabase.rpc('schedule_notification_send', {
    p_order_id: orderId,
    p_notification_type: notificationType,
    p_delay_seconds: 0,
  });
  if (error) throw new NotificationPersistenceError();
  if (typeof data !== 'object' || data === null) throw new NotificationPersistenceError();
  return (data as Record<string, unknown>).scheduled === true;
}

/**
 * Sender respaldado por el cliente real de Kapso (se inyecta). Fija aquí el copy
 * web de la solicitud de ubicación, de modo que el orquestador no conoce textos.
 * Devuelve solo `{ ok, wamid }` o `{ ok:false, error }` con un código corto.
 */
export function createKapsoNotificationSender(kapso: KapsoClient): NotificationSender {
  return {
    async sendText(phone: string, text: string, phoneNumberId: string): Promise<SendResult> {
      const res = await kapso.sendText(phone, text, {
        phoneNumberId,
        timeoutMs: NOTIFICATION_SEND_TIMEOUT_MS,
      });
      return res.ok ? { ok: true, wamid: res.wamid } : { ok: false, error: res.error };
    },

    async sendLocationRequest(
      phone: string,
      phoneNumberId: string,
      orderNumber: string,
    ): Promise<SendResult> {
      const res = await kapso.sendLocationRequest(phone, {
        phoneNumberId,
        // El copy incluye el número de pedido: es el token de reconciliación.
        bodyText: buildWebLocationRequestBodyText(orderNumber),
        timeoutMs: NOTIFICATION_SEND_TIMEOUT_MS,
      });
      return res.ok ? { ok: true, wamid: res.wamid } : { ok: false, error: res.error };
    },
  };
}

function buildDeps(): { store: NotificationStore; sender: NotificationSender } {
  return {
    store: createSupabaseNotificationStore(getSupabaseAdmin()),
    sender: createKapsoNotificationSender(getKapsoClient()),
  };
}

/**
 * Inicializa y despacha (server-only). Uso previsto (fases siguientes): checkout
 * `created:true` y reintento interno explícito. No se usará con `created:false`.
 */
export function initializeAndDispatchWebOrderWhatsApp(orderId: string): Promise<DispatchResult> {
  const { store, sender } = buildDeps();
  return initializeAndDispatch(store, sender, orderId);
}

/**
 * Despacha SOLO notificaciones existentes (server-only). Uso previsto: checkout
 * `created:false`. Nunca inicializa filas nuevas.
 */
export function dispatchExistingWebOrderWhatsApp(orderId: string): Promise<DispatchResult> {
  const { store, sender } = buildDeps();
  return dispatchExisting(store, sender, orderId);
}

/** Lee el estado de recuperación de un pedido (server-only). */
export function loadWebOrderNotificationStates(orderId: string): Promise<NotificationStatesResult> {
  return loadNotificationStates(getSupabaseAdmin(), orderId);
}

/** Programa el envío de una notificación concreta (server-only). */
export function scheduleWebOrderNotificationSend(
  orderId: string,
  notificationType: NotificationType,
): Promise<boolean> {
  return scheduleNotificationSend(getSupabaseAdmin(), orderId, notificationType);
}
