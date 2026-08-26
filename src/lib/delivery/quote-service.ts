import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { getServerEnv } from '@/lib/env/env';
import { getKapsoClient } from '@/lib/kapso/client';
import { PENDING_MANUAL_TEXT } from '@/lib/kapso/messages';
import { createTelegramAlertSender } from '@/lib/alerts/telegram';
import { buildPendingManualAlert } from '@/lib/notifications/pending-manual-alert';
import {
  createKapsoNotificationSender,
  createSupabaseNotificationStore,
} from '@/lib/orders/notifications/service';
import { dispatchSingleNotification } from '@/lib/orders/notifications/web-notify';
import type { DeliveryPricing, DeliveryQuoteStatus, DeliveryType, OrderStatus } from '@/types';
import { getDeliveryConfig } from './config';
import { getDistanceByRoad, type MapboxDistanceResult } from './mapbox';
import {
  quoteDynamicOrder,
  type PendingManualAlert,
  type QuoteApplyResult,
  type QuoteMarkResult,
  type QuoteMarkStatus,
  type QuoteOrchestratorDeps,
  type QuoteOrderRow,
  type QuoteOutcome,
} from './quote-order';

/**
 * Wiring server-only del orquestador de cotización (Subfase C).
 *
 * Ensambla las dependencias reales (Supabase + Mapbox + Kapso + Telegram) para
 * `quoteDynamicOrder`. El token de Mapbox NUNCA se registra: solo lo usa
 * `getDistanceByRoad` internamente. El origen de la ruta (RESTAURANT_LAT/LNG) y
 * el timeout salen de `getDeliveryConfig()`.
 *
 * == CUTOVER v2 =============================================================
 *
 * Este módulo es el ÚNICO punto del código productivo que nombra las RPC de
 * cotización, y desde la Subfase C habla exclusivamente con la pareja v2:
 *
 *   apply_delivery_quote_v2        (tarifa de 16 bandas, techo 16 000 m)
 *   mark_delivery_quote_result_v2  (destinos 'failed' y 'pending_manual')
 *
 * Las v1 —`apply_delivery_quote` y `mark_delivery_quote_result`— siguen
 * existiendo en la base intactas, pero ya no se invocan desde aquí. Hay una
 * prueba arquitectónica que falla si vuelven a aparecer en código productivo.
 */

const QUOTE_ORDER_SELECT =
  'id, order_number, delivery_type, status, delivery_pricing, delivery_quote_status, ' +
  'delivery_latitude, delivery_longitude, customer_phone, customer_name, subtotal_amount, ' +
  'menu_session:menu_sessions!orders_menu_session_id_fk ( phone_number_id )';

function unwrapToOne(value: unknown): Record<string, unknown> | null {
  const v = Array.isArray(value) ? value[0] : value;
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** `numeric` de Postgres llega como string por PostgREST; se normaliza o se descarta. */
function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Resultados válidos de apply/mark; cualquier otro se degrada a 'error' (no confirma). */
const QUOTE_RESULTS: readonly string[] = ['applied', 'already_applied', 'conflict'];

function parseQuoteResult(data: unknown): 'applied' | 'already_applied' | 'conflict' | 'error' {
  const result = asRecord(data)?.result;
  return typeof result === 'string' && QUOTE_RESULTS.includes(result)
    ? (result as 'applied' | 'already_applied' | 'conflict')
    : 'error';
}

/** Alerta interna best-effort: solo si Telegram está configurado. `undefined` si no. */
function buildAlert(): ((text: string) => Promise<void>) | undefined {
  const env = getServerEnv();
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return undefined;
  const sender = createTelegramAlertSender({
    botToken: env.TELEGRAM_BOT_TOKEN,
    chatId: env.TELEGRAM_CHAT_ID,
  });
  return async (text: string) => {
    await sender.send(text);
  };
}

export function createQuoteOrchestratorDeps(
  supabase: SupabaseClient = getSupabaseAdmin(),
): QuoteOrchestratorDeps {
  const kapso = getKapsoClient();
  const store = createSupabaseNotificationStore(supabase);
  const sender = createKapsoNotificationSender(kapso);
  const alert = buildAlert();

  return {
    async loadForQuote(orderId: string): Promise<QuoteOrderRow | null> {
      const { data, error } = await supabase
        .from('orders')
        .select(QUOTE_ORDER_SELECT)
        .eq('id', orderId)
        .maybeSingle();
      if (error) throw new Error(`quote.loadForQuote: ${error.message}`);
      if (!data) return null;

      const row = data as unknown as Record<string, unknown>;
      const session = unwrapToOne(row.menu_session);
      const phoneNumberId =
        typeof session?.phone_number_id === 'string' ? session.phone_number_id : '';

      return {
        id: String(row.id),
        order_number: String(row.order_number),
        delivery_type: row.delivery_type as DeliveryType,
        status: row.status as OrderStatus,
        delivery_pricing: (row.delivery_pricing as DeliveryPricing | null) ?? null,
        delivery_quote_status: (row.delivery_quote_status as DeliveryQuoteStatus | null) ?? null,
        delivery_latitude: (row.delivery_latitude as number | null) ?? null,
        delivery_longitude: (row.delivery_longitude as number | null) ?? null,
        customer_phone: String(row.customer_phone ?? ''),
        phone_number_id: phoneNumberId,
        customer_name: typeof row.customer_name === 'string' ? row.customer_name : null,
        subtotal_amount: asFiniteNumber(row.subtotal_amount),
      };
    },

    async getDistanceMeters(destination): Promise<MapboxDistanceResult> {
      const config = getDeliveryConfig();
      return getDistanceByRoad(
        {
          origin: { lat: config.restaurantLat, lng: config.restaurantLng },
          destination,
        },
        { accessToken: config.mapboxAccessToken, timeoutMs: config.mapboxTimeoutMs },
      );
    },

    async applyQuote(orderId, distanceMeters, deliveryAmount): Promise<QuoteApplyResult> {
      const { data, error } = await supabase.rpc('apply_delivery_quote_v2', {
        p_order_id: orderId,
        p_distance_meters: distanceMeters,
        p_delivery_amount: deliveryAmount,
      });
      // Un RAISE de la RPC (estado no cotizable, money guard, distancia > 16 km)
      // llega como error: se degrada a 'error' → el orquestador no confirma nada.
      if (error) return { result: 'error' };
      return { result: parseQuoteResult(data) };
    },

    async markQuoteResult(
      orderId,
      status: QuoteMarkStatus,
      distanceMeters,
    ): Promise<QuoteMarkResult> {
      const { data, error } = await supabase.rpc('mark_delivery_quote_result_v2', {
        p_order_id: orderId,
        p_status: status,
        p_distance_meters: distanceMeters,
      });
      if (error) return { result: 'error' };
      return { result: parseQuoteResult(data) };
    },

    async sendPendingManualMessage(order: QuoteOrderRow): Promise<void> {
      // Texto directo best-effort: NO crea fila en order_notifications ni amplía
      // notification_type. Sin imagen y sin QR — el total todavía no existe. El
      // orquestador solo lo llama en la transición real a pending_manual.
      await kapso.sendText(order.customer_phone, PENDING_MANUAL_TEXT, {
        phoneNumberId: order.phone_number_id || undefined,
      });
    },

    async alertPendingManual(input: PendingManualAlert): Promise<void> {
      // Sin Telegram configurado no hay alerta, y eso no es un fallo: el pedido
      // ya está en pending_manual y visible en el dashboard.
      if (!alert) return;
      await alert(
        buildPendingManualAlert({
          orderNumber: input.orderNumber,
          customerName: input.customerName,
          customerPhone: input.customerPhone,
          distanceMeters: input.distanceMeters,
          subtotalAmount: input.subtotalAmount,
          deliveryType: input.deliveryType,
          latitude: input.latitude,
          longitude: input.longitude,
        }),
      );
    },

    async dispatchConfirmation(orderId: string): Promise<void> {
      // Envío directo inmediato; la durabilidad la cubre select_due (0011), que
      // descubre la confirmación dinámica una vez el pedido queda 'quoted'.
      await dispatchSingleNotification(store, sender, orderId, 'confirmation');
    },

    alert,
  };
}

/** Cotiza un delivery dinámico ya con GPS (server-only). Nunca lanza. */
export function quoteDynamicDeliveryForOrder(orderId: string): Promise<QuoteOutcome> {
  return quoteDynamicOrder(createQuoteOrchestratorDeps(), orderId);
}
