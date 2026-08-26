import { deliveryLocationLines, singleLine, whatsappChatLink } from './telegram-format';

/**
 * Alerta al personal cuando un delivery queda pendiente de cotización manual
 * (Subfase C) — módulo PURO.
 *
 * NO envía nada: solo arma el texto. El transporte es el `AlertSender` de
 * Telegram que ya existe, el mismo que usan las alertas internas del flujo de
 * cotización, sin tocar su configuración ni su autorización por membresía.
 *
 * == Por qué es una alerta de TEXTO y no lleva botones ========================
 *
 * Los botones de confirmar/rechazar pertenecen al flujo de COMPROBANTES: van
 * firmados, viajan con un `callback_data` acotado y su webhook decide sobre un
 * `payment_attempt`. Aquí no hay pago que decidir —hay un precio que poner—, y
 * colgarle esos botones mezclaría dos episodios distintos sobre el mismo
 * mensaje. La acción vive en el dashboard, y el texto lo dice.
 *
 * Por eso tampoco hay `callback_data`, ni token, ni secreto de ningún tipo en
 * este mensaje: no hay nada que firmar.
 */

export interface PendingManualAlertInput {
  orderNumber: string;
  customerName: string | null;
  customerPhone: string;
  distanceMeters: number;
  subtotalAmount: number | null;
  /**
   * Modalidad del pedido. Esta alerta solo nace en deliveries dinámicos, pero
   * el dato viaja igual para que la regla «ubicación solo en delivery» la
   * decida el formateador compartido y no una suposición de este módulo.
   */
  deliveryType: string;
  /**
   * Las MISMAS coordenadas con las que se midió la distancia, tal y como están
   * guardadas en el pedido. No se vuelve a consultar a Mapbox ni se geocodifica
   * nada: si la distancia se pudo calcular, estos dos números ya estaban ahí.
   */
  latitude: number | null;
  longitude: number | null;
}

/** Primera línea, y la que distingue esta alerta de las de pago de un vistazo. */
export const PENDING_MANUAL_ALERT_TITLE = '🛵 Delivery pendiente de cotización';

/** Instrucción explícita: la acción NO está en Telegram. */
export const PENDING_MANUAL_ALERT_CTA = 'Define la tarifa en el dashboard.';

/** `17500` → `'17.5 km (17500 m)'`. Los metros crudos van para no perder precisión. */
function formatDistance(meters: number): string {
  if (!Number.isFinite(meters)) return 'desconocida';
  const km = (meters / 1000).toFixed(1);
  return `${km} km (${Math.trunc(meters)} m)`;
}

/** `80` → `'Bs 80.00'`. `null` no se inventa: se dice que no está. */
function formatMoney(amount: number | null): string {
  if (amount === null || !Number.isFinite(amount)) return 'no disponible';
  return `Bs ${amount.toFixed(2)}`;
}

/**
 * Arma el texto de la alerta.
 *
 * El nombre del cliente pasa por `singleLine`, el mismo saneador que usan las
 * alertas de pago: un salto de línea o un nombre kilométrico no pueden romper
 * el formato ni empujar el resto del mensaje fuera de la vista.
 */
export function buildPendingManualAlert(input: PendingManualAlertInput): string {
  const cliente = input.customerName === null ? 'sin nombre' : singleLine(input.customerName, 80);
  const chat = whatsappChatLink(input.customerPhone);

  // Bloque de ubicación: vacío si el pedido no es delivery o si alguna
  // coordenada falta o no es fiable. La alerta sale igual de completa sin él.
  const ubicacion = deliveryLocationLines({
    deliveryType: input.deliveryType,
    latitude: input.latitude,
    longitude: input.longitude,
  });

  const lines = [
    PENDING_MANUAL_ALERT_TITLE,
    '',
    `Pedido: ${singleLine(input.orderNumber, 40)}`,
    `Cliente: ${cliente}`,
    `Distancia: ${formatDistance(input.distanceMeters)}`,
    `Subtotal: ${formatMoney(input.subtotalAmount)}`,
    // El separador va DENTRO del bloque condicional: sin ubicación no queda un
    // hueco doble en el mensaje.
    ...(ubicacion.length > 0 ? ['', ...ubicacion] : []),
    '',
    PENDING_MANUAL_ALERT_CTA,
  ];

  // El enlace al chat solo si el constructor seguro lo acepta: un teléfono que
  // no pasa su validación no se pega crudo en el mensaje.
  if (chat !== null) lines.push(`Chat: ${chat}`);

  return lines.join('\n');
}
