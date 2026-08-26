import type { DeliveryPricing, DeliveryQuoteStatus, DeliveryType, OrderStatus } from '@/types';
import type { MapboxDistanceResult } from './mapbox';
import { feeForMeters } from './fee';

/**
 * Orquestador de cotización dinámica (Subfase C — contrato v2) — módulo PURO.
 *
 * NO importa Supabase, Mapbox ni Kapso: todo llega por `QuoteOrchestratorDeps`.
 * NO define tarifa (usa `./fee`) ni arma URLs de Mapbox (eso es `./mapbox`). Es
 * la pieza que, tras guardarse el GPS de un delivery dinámico, decide entre:
 *   - 0–16 000 m              → apply_delivery_quote_v2 → confirmación + QR;
 *   - > 16 000 m              → mark_delivery_quote_result_v2('pending_manual')
 *                               → aviso al cliente SIN QR + alerta al personal;
 *   - fallo técnico de Mapbox → mark_delivery_quote_result_v2('failed', null).
 *
 * == 'out_of_coverage' ya NO se produce =====================================
 *
 * Ni por distancia ni por ninguna otra vía: la RPC v2 lo rechaza de plano, y
 * este orquestador no tiene rama que lo pida. Una distancia > 16 km significa
 * «sí repartimos, lo cotiza una persona», no «no repartimos ahí». El valor
 * sobrevive solo en pedidos históricos y en las RPC v1, intactas.
 *
 * == Distancia válida > 16 km SIEMPRE gana ==================================
 *
 * `failed` queda reservado al fallo REAL del proveedor de rutas, donde no hay
 * distancia que registrar. Nunca se degrada un pedido lejano a `failed`, y
 * nunca se inventa una distancia para poder cotizarlo.
 *
 * GARANTÍA: nunca lanza hacia el caller (el webhook). Cualquier error se traduce
 * a un `QuoteOutcome` tipado y seguro. NUNCA registra el token de Mapbox.
 */

/** Vista mínima del pedido necesaria para cotizar (resuelta desde la base). */
export interface QuoteOrderRow {
  id: string;
  order_number: string;
  delivery_type: DeliveryType;
  delivery_pricing: DeliveryPricing | null;
  delivery_quote_status: DeliveryQuoteStatus | null;
  status: OrderStatus;
  delivery_latitude: number | null;
  delivery_longitude: number | null;
  customer_phone: string;
  phone_number_id: string;
  /** Para la alerta al personal; nunca viaja al cliente. */
  customer_name: string | null;
  /** Para la alerta al personal: lo que ya debe el pedido sin delivery. */
  subtotal_amount: number | null;
}

/** Resultado de `apply_delivery_quote_v2` (0025), ya saneado. */
export type QuoteApplyResult = { result: 'applied' | 'already_applied' | 'conflict' | 'error' };

/** Resultado de `mark_delivery_quote_result_v2` (0025), ya saneado. */
export type QuoteMarkResult = { result: 'applied' | 'already_applied' | 'conflict' | 'error' };

/**
 * Destinos que la v2 admite. `out_of_coverage` NO está y no debe volver: la RPC
 * lo rechaza, así que pedirlo sería un error de programación, no una opción.
 */
export type QuoteMarkStatus = 'failed' | 'pending_manual';

/** Datos de la alerta al personal cuando un pedido queda pendiente de cotizar. */
export interface PendingManualAlert {
  orderId: string;
  orderNumber: string;
  customerName: string | null;
  customerPhone: string;
  distanceMeters: number;
  subtotalAmount: number | null;
  /** Siempre 'delivery' aquí; viaja para que la regla la aplique el formateador. */
  deliveryType: DeliveryType;
  /**
   * Las MISMAS coordenadas que se acaban de usar para medir la distancia. Se
   * reenvían desde la fila ya cargada: la alerta no dispara ninguna consulta
   * extra ni vuelve a llamar a Mapbox.
   */
  latitude: number | null;
  longitude: number | null;
}

export interface QuoteOrchestratorDeps {
  /** Carga el pedido (GPS + estado de pricing + destinatario). `null` si no existe. */
  loadForQuote(orderId: string): Promise<QuoteOrderRow | null>;
  /**
   * Distancia de ruta real La Fija → destino. La implementación server-only ya
   * conoce el origen (RESTAURANT_LAT/LNG) y el token; aquí solo llega el destino.
   */
  getDistanceMeters(destination: { lat: number; lng: number }): Promise<MapboxDistanceResult>;
  /** `apply_delivery_quote_v2(order, distance, amount)`. */
  applyQuote(
    orderId: string,
    distanceMeters: number,
    deliveryAmount: number,
  ): Promise<QuoteApplyResult>;
  /** `mark_delivery_quote_result_v2(order, status, distance)`. */
  markQuoteResult(
    orderId: string,
    status: QuoteMarkStatus,
    distanceMeters: number | null,
  ): Promise<QuoteMarkResult>;
  /**
   * Aviso al cliente de que su delivery se está cotizando a mano. Texto puro,
   * SIN QR y sin total: todavía no existe.
   */
  sendPendingManualMessage(order: QuoteOrderRow): Promise<void>;
  /** Alerta al personal para que ponga precio desde el dashboard. */
  alertPendingManual(alert: PendingManualAlert): Promise<void>;
  /** Habilita/dispara la confirmación tras una cotización válida (durable + directo). */
  dispatchConfirmation(orderId: string): Promise<void>;
  /** Alerta interna best-effort (opcional): fallos de auth del proveedor de rutas. */
  alert?(text: string): Promise<void>;
}

export type QuoteOutcome =
  | { result: 'quoted'; distanceMeters: number; amount: number; apply: 'applied' | 'already_applied' }
  | { result: 'pending_manual'; distanceMeters: number; mark: QuoteMarkResult['result'] }
  | { result: 'failed'; error: string }
  | { result: 'conflict' }
  | { result: 'skipped'; reason: string }
  | { result: 'error' };

/**
 * Errores de Mapbox que SÍ ameritan un reintento inmediato (transitorios). El
 * resto (auth, sin ruta, respuesta inválida, coordenadas inválidas) no se
 * reintenta: reintentar no cambiaría el resultado.
 */
const TRANSIENT_MAPBOX_ERRORS: ReadonlySet<string> = new Set([
  'timeout',
  'network_error',
  'http_5xx',
  'http_error',
]);

/** Máximo 1 intento inicial + 1 reintento inmediato, solo para errores transitorios. */
async function distanceWithRetry(
  deps: QuoteOrchestratorDeps,
  destination: { lat: number; lng: number },
): Promise<MapboxDistanceResult> {
  const first = await deps.getDistanceMeters(destination);
  if (first.ok) return first;
  if (TRANSIENT_MAPBOX_ERRORS.has(first.error)) {
    return deps.getDistanceMeters(destination);
  }
  return first;
}

function validDestination(order: QuoteOrderRow): { lat: number; lng: number } | null {
  const { delivery_latitude: lat, delivery_longitude: lng } = order;
  if (
    typeof lat !== 'number' ||
    typeof lng !== 'number' ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng)
  ) {
    return null;
  }
  return { lat, lng };
}

/** Ejecuta un efecto best-effort sin propagar (mensajes/alertas nunca tumban la cotización). */
async function safe(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch {
    // Best-effort: un fallo aquí no revierte la cotización ya persistida.
  }
}

async function safeAlert(deps: QuoteOrchestratorDeps, text: string): Promise<void> {
  if (!deps.alert) return;
  const alert = deps.alert;
  await safe(() => alert(text));
}

/**
 * Cotiza (o marca el resultado de) un delivery dinámico. Idempotente y seguro
 * ante reenvíos: relee el pedido y decide por `delivery_pricing` / `status` /
 * `delivery_quote_status`, NO por "es la primera ubicación". Un pedido ya
 * `quoted` o `pending_manual` no se recotiza.
 */
export async function quoteDynamicOrder(
  deps: QuoteOrchestratorDeps,
  orderId: string,
): Promise<QuoteOutcome> {
  try {
    const order = await deps.loadForQuote(orderId);
    if (!order) return { result: 'skipped', reason: 'order_not_found' };

    // Solo delivery dinámico.
    if (order.delivery_type !== 'delivery' || order.delivery_pricing !== 'dynamic') {
      return { result: 'skipped', reason: 'not_dynamic' };
    }
    // Solo mientras espera ubicación (quoted ya confirmó; nada que hacer).
    if (order.status !== 'awaiting_location') {
      return { result: 'skipped', reason: 'not_awaiting_location' };
    }
    // Solo estados pre-cotización. quoted / pending_manual / out_of_coverage
    // (histórico) NO se recotizan: un pedido que ya espera precio humano no
    // vuelve a la vía automática por un reenvío del webhook.
    if (
      order.delivery_quote_status !== 'pending' &&
      order.delivery_quote_status !== 'failed'
    ) {
      return { result: 'skipped', reason: 'not_quotable' };
    }

    const destination = validDestination(order);
    if (!destination) return { result: 'skipped', reason: 'missing_gps' };

    // 1. Distancia real por calle (con 1 reintento para transitorios).
    const distance = await distanceWithRetry(deps, destination);
    if (!distance.ok) {
      // FALLO TÉCNICO REAL: no hay distancia, así que no hay nada que cotizar
      // ni a mano. Se marca 'failed' con distancia null — jamás se inventa una.
      await deps.markQuoteResult(orderId, 'failed', null);
      if (distance.error === 'http_401' || distance.error === 'http_403') {
        // Config de Mapbox rota: no se reintenta a ciegas; se alerta a staff.
        await safeAlert(deps, `delivery_quote_auth_error order=${order.order_number}`);
      }
      return { result: 'failed', error: distance.error };
    }

    // 2. Tarifa / techo automático (fee.ts es la autoridad de negocio).
    const fee = feeForMeters(distance.distanceMeters);
    if (!fee.ok) {
      if (fee.reason === 'manual_quote') {
        // > 16 km: el pedido sigue VIVO esperando precio humano. No se rechaza,
        // no se cancela, no se convierte en out_of_coverage y NO se envía el QR.
        const mark = await deps.markQuoteResult(
          orderId,
          'pending_manual',
          distance.distanceMeters,
        );
        // Aviso y alerta SOLO en la transición REAL (applied), nunca en
        // already_applied ni conflict: es lo que impide que un reenvío mande un
        // segundo WhatsApp y una segunda alerta por el mismo episodio.
        if (mark.result === 'applied') {
          // Los dos son best-effort e INDEPENDIENTES: que Telegram falle no
          // puede dejar al cliente sin aviso, ni al revés. Y ninguno revierte
          // el `pending_manual` ya persistido.
          await safe(() => deps.sendPendingManualMessage(order));
          await safe(() =>
            deps.alertPendingManual({
              orderId: order.id,
              orderNumber: order.order_number,
              customerName: order.customer_name,
              customerPhone: order.customer_phone,
              distanceMeters: distance.distanceMeters,
              subtotalAmount: order.subtotal_amount,
              deliveryType: order.delivery_type,
              // Las de la FILA, que son las que `destination` acaba de usar.
              latitude: order.delivery_latitude,
              longitude: order.delivery_longitude,
            }),
          );
        }
        return {
          result: 'pending_manual',
          distanceMeters: distance.distanceMeters,
          mark: mark.result,
        };
      }
      // invalid_distance no debería ocurrir (Mapbox da entero ≥ 0); se trata
      // como fallo técnico, nunca como pending_manual: sin distancia fiable no
      // hay nada que cotizar a mano.
      await deps.markQuoteResult(orderId, 'failed', null);
      return { result: 'failed', error: 'invalid_distance' };
    }

    // 3. Cotización automática: apply atómico (money guard re-valida la banda).
    const apply = await deps.applyQuote(orderId, distance.distanceMeters, fee.amount);
    if (apply.result === 'applied' || apply.result === 'already_applied') {
      // La claim SQL sigue siendo la barrera atómica; esto es el disparo rápido.
      await safe(() => deps.dispatchConfirmation(orderId));
      return {
        result: 'quoted',
        distanceMeters: distance.distanceMeters,
        amount: fee.amount,
        apply: apply.result,
      };
    }
    // conflict / error: una cotización cerrada nunca se pisa y no se confirma aquí.
    return { result: 'conflict' };
  } catch {
    // Defensa final: el orquestador nunca propaga hacia el webhook.
    return { result: 'error' };
  }
}
