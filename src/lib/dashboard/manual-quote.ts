import type { DeliveryPricing, DeliveryQuoteStatus, DeliveryType, OrderStatus } from '@/types';

/**
 * Cotización manual de delivery desde el dashboard (Subfase C) — módulo PURO.
 *
 * NO importa Supabase ni Next: solo valida el monto y decide si el control debe
 * mostrarse. La Server Action lo usa como puerta previa a
 * `apply_manual_delivery_quote`, y la UI lo usa para decidir visibilidad.
 *
 * La validación de aquí NO sustituye a la de la RPC: la duplica a propósito. La
 * base es la defensa final —es la única que ve la fila bajo `for update`— y
 * esta capa existe para no mandarle basura y para dar un error legible al
 * personal en vez de un mensaje de PostgreSQL.
 */

/** Techo aprobado por el negocio, el mismo que constante `c_max_amount` de la RPC. */
export const MANUAL_QUOTE_MAX_BS = 500;

/** Por debajo del techo automático el precio lo pone la tabla, no una persona. */
export const MANUAL_QUOTE_MIN_DISTANCE_METERS = 16_000;

/**
 * Forma admitida del importe escrito a mano.
 *
 * Un único patrón cierra de golpe cuatro entradas que un `Number()` aceptaría
 * sin rechistar y que aquí son inaceptables porque hablan de dinero:
 *
 *   '1e3'     notación exponencial  → 1000, un cobro que nadie tecleó;
 *   '1,000'   separador de miles    → `Number` da NaN, pero otros parsers no;
 *   '12.005'  tercer decimal        → la columna numeric(10,2) lo redondearía
 *                                     a 12.01 EN SILENCIO;
 *   ' 12 '    espacios              → se rechazan en vez de recortarse, porque
 *                                     recortar es ya interpretar lo que quiso
 *                                     escribir alguien.
 *
 * Hasta 3 dígitos enteros: el techo son 500, así que 4 dígitos jamás es válido.
 */
const IMPORTE_VALIDO = /^(?:0|[1-9]\d{0,2})(?:\.\d{1,2})?$/;

export type ManualAmountParse =
  | { ok: true; amount: number }
  | { ok: false; reason: 'invalid_amount' };

/**
 * Valida y normaliza el importe manual.
 *
 * Acepta el string del formulario o un número ya tipado. NUNCA redondea: un
 * valor con más de dos decimales se RECHAZA, no se ajusta.
 */
export function parseManualAmount(raw: unknown): ManualAmountParse {
  let candidato: number;

  if (typeof raw === 'string') {
    // Obligatorio: la cadena vacía no es "cero", es que no se escribió nada.
    if (raw === '' || !IMPORTE_VALIDO.test(raw)) return { ok: false, reason: 'invalid_amount' };
    candidato = Number(raw);
  } else if (typeof raw === 'number') {
    // NaN e infinitos caen aquí; `Number.isFinite` los excluye a los tres.
    if (!Number.isFinite(raw)) return { ok: false, reason: 'invalid_amount' };
    // Mismo criterio de dos decimales, sin redondear: si difiere, se rechaza.
    if (Number(raw.toFixed(2)) !== raw) return { ok: false, reason: 'invalid_amount' };
    candidato = raw;
  } else {
    return { ok: false, reason: 'invalid_amount' };
  }

  if (!Number.isFinite(candidato)) return { ok: false, reason: 'invalid_amount' };
  if (candidato <= 0) return { ok: false, reason: 'invalid_amount' };
  if (candidato > MANUAL_QUOTE_MAX_BS) return { ok: false, reason: 'invalid_amount' };

  return { ok: true, amount: candidato };
}

/** Lo mínimo que hay que saber del pedido para decidir si se puede cotizar a mano. */
export interface ManualQuoteTarget {
  deliveryType: DeliveryType;
  deliveryPricing: DeliveryPricing | null;
  deliveryQuoteStatus: DeliveryQuoteStatus | null;
  deliveryDistanceMeters: number | null;
  status: OrderStatus;
}

/**
 * ¿Debe mostrarse el control de tarifa manual para este pedido?
 *
 * Las cinco condiciones son las mismas que exige la RPC, en el mismo orden.
 * Mostrar el control cuando la base lo va a rechazar sería ofrecerle al personal
 * un botón que solo puede fallar.
 *
 * Deja fuera, por construcción: Recojo, tarifas automáticas (≤ 16 km), pedidos
 * ya cotizados (`quoted`), cancelados o en cualquier estado que no sea
 * `awaiting_location`, y los históricos con `out_of_coverage` o pricing NULL.
 */
export function canQuoteManually(target: ManualQuoteTarget): boolean {
  if (target.deliveryType !== 'delivery') return false;
  if (target.deliveryPricing !== 'dynamic') return false;
  if (target.deliveryQuoteStatus !== 'pending_manual') return false;
  if (target.status !== 'awaiting_location') return false;

  const d = target.deliveryDistanceMeters;
  if (typeof d !== 'number' || !Number.isFinite(d)) return false;
  return d > MANUAL_QUOTE_MIN_DISTANCE_METERS;
}

/**
 * Desenlaces distinguibles de la acción. Se mantienen separados a propósito:
 * `already_applied` habilita la recuperación del QR y `conflict` NO, así que
 * fundirlos en un genérico "ya estaba" rompería la reanudación.
 */
export type ManualQuoteOutcome =
  | 'applied'
  | 'already_applied'
  | 'conflict'
  | 'not_found'
  | 'unauthorized'
  | 'invalid_amount'
  | 'error';

/** Sobre que devuelve la RPC en `applied` / `already_applied`, ya saneado. */
export interface ManualQuoteApplied {
  orderId: string;
  orderNumber: string;
  deliveryAmount: number;
  totalAmount: number;
  status: string;
  deliveryQuoteStatus: string;
}

export type ManualQuoteResult =
  | { outcome: 'applied' | 'already_applied'; data: ManualQuoteApplied }
  | { outcome: 'conflict'; data: ManualQuoteApplied }
  | { outcome: 'not_found' | 'unauthorized' | 'invalid_amount' | 'error' };
