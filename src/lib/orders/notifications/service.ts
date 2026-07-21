import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { DeliveryType, OrderStatus } from '@/types';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { getKapsoClient } from '@/lib/kapso/client';
import { buildWebLocationRequestBodyText } from '@/lib/kapso/messages';
import type { KapsoClient } from '@/lib/kapso/transport';
import { NOTIFICATION_SEND_TIMEOUT_MS } from './retry-policy';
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
    return {
      claimed: false,
      status: typeof d.status === 'string' ? (d.status as NotificationStatus) : undefined,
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
