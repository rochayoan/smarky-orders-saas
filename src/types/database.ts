/**
 * Tipos del modelo de datos de La Fija Orders.
 *
 * Reflejan el esquema definido en `supabase/migrations/0001_init.sql`.
 * Se mantienen a mano en la Fase 1; en fases posteriores pueden
 * regenerarse con `supabase gen types typescript`.
 */

// ── Uniones controladas (deben coincidir con los CHECK del SQL) ──

export const MENU_CATEGORIES = ['plato', 'bebida', 'extra'] as const;
export type MenuCategory = (typeof MENU_CATEGORIES)[number];

export const DELIVERY_TYPES = ['delivery', 'pickup'] as const;
export type DeliveryType = (typeof DELIVERY_TYPES)[number];

/**
 * Método de pago manual (Fase 6D.1). En base es nullable SIN default: los
 * pedidos históricos y los del WhatsApp Flow quedan `NULL` ("pago no
 * registrado"). Solo los pedidos creados desde /menu guardan 'cash' | 'qr'.
 */
export const PAYMENT_METHODS = ['cash', 'qr'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/**
 * Modo de tarificación del envío (Fase 6D.2B). En base es nullable SIN default y
 * lo DERIVA el servidor (`create_order_web_v3`), nunca el cliente:
 *   - `'dynamic'` → pedido delivery que se cotiza con Mapbox + tarifario;
 *   - `null`      → pickup, históricos, WhatsApp Flow y pedidos de `create_order_web_v2`
 *                   (legacy: comportamiento actual sin cotización dinámica).
 */
export const DELIVERY_PRICINGS = ['dynamic'] as const;
export type DeliveryPricing = (typeof DELIVERY_PRICINGS)[number];

/**
 * Estado de la cotización de envío dinámico (Fase 6D.2B). Nullable SIN default:
 *   - `'pending'`         → delivery dinámico esperando ubicación/cotización;
 *   - `'quoted'`          → cotización aplicada (distancia + costo escritos);
 *   - `'failed'`          → fallo técnico de Mapbox (reintentable);
 *   - `'out_of_coverage'` → distancia > 18 km (resolución manual);
 *   - `null`              → no aplica (pickup / legacy / Flow).
 */
export const DELIVERY_QUOTE_STATUSES = ['pending', 'quoted', 'failed', 'out_of_coverage'] as const;
export type DeliveryQuoteStatus = (typeof DELIVERY_QUOTE_STATUSES)[number];

export const ORDER_STATUSES = [
  'draft',
  'awaiting_location',
  'confirmed',
  'preparing',
  'ready',
  'on_the_way',
  'delivered',
  'cancelled',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const WEBHOOK_EVENT_STATUSES = ['received', 'processed', 'failed'] as const;
export type WebhookEventStatus = (typeof WEBHOOK_EVENT_STATUSES)[number];

// ── Filas ──

export interface MenuItem {
  id: string;
  code: string;
  name: string;
  category: MenuCategory;
  price: number;
  is_active: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface Order {
  id: string;
  order_number: string;
  customer_phone: string;
  customer_name: string | null;
  delivery_type: DeliveryType;
  notes: string | null;
  status: OrderStatus;
  subtotal_amount: number;
  delivery_amount: number;
  total_amount: number;
  currency: string;
  flow_token: string | null;
  source_message_id: string | null;
  location_request_message_id: string | null;
  raw_flow_response: unknown | null;
  delivery_latitude: number | null;
  delivery_longitude: number | null;
  delivery_address: string | null;
  delivery_location_name: string | null;
  /** Sesión de menú que originó el pedido (checkout web). `null` en pedidos de WhatsApp Flow. */
  menu_session_id: string | null;
  /** Huella SHA-256 del carrito; distingue reintento de reutilización del enlace. */
  checkout_fingerprint: string | null;
  /** Modo de tarificación del envío (6D.2B). `'dynamic'` o `null` (legacy). */
  delivery_pricing: DeliveryPricing | null;
  /** Estado de la cotización de envío dinámico (6D.2B). `null` en legacy/pickup. */
  delivery_quote_status: DeliveryQuoteStatus | null;
  /** Distancia real de ruta usada para cotizar (m, auditoría). `null` hasta cotizar. */
  delivery_distance_meters: number | null;
  created_at: string;
  updated_at: string;
  confirmed_at: string | null;
}

export interface OrderItem {
  id: string;
  order_id: string;
  menu_item_id: string | null;
  product_code: string;
  product_name_snapshot: string;
  unit_price_snapshot: number;
  quantity: number;
  subtotal: number;
  created_at: string;
}

export interface WebhookEvent {
  id: string;
  event_id: string | null;
  message_id: string | null;
  event_name: string | null;
  payload: unknown | null;
  status: WebhookEventStatus;
  error_message: string | null;
  processed_at: string | null;
  created_at: string;
}

export interface MenuSession {
  id: string;
  source_message_id: string;
  token_hash: string;
  customer_phone: string;
  phone_number_id: string;
  created_at: string;
  expires_at: string;
}
