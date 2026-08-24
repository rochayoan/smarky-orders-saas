import { deliveryTypeLabel, formatMoney } from '@/lib/dashboard/format';
import { normalizePhone } from '@/lib/phone';
import type { DeliveryType, PaymentMethod } from '@/types';
import type { NotifyItem } from './notify-text';

/**
 * AVISO DE PEDIDO NUEVO POR TELEGRAM (Fase 6D.2F.5D.9L) — módulo PURO.
 *
 * ── Qué problema resuelve ───────────────────────────────────────────────────
 *
 * Hasta aquí, el mostrador se enteraba de un pedido nuevo mirando WhatsApp o el
 * panel. Este aviso lo empuja: cuando el QR de pago sale con éxito, llega un
 * mensaje a Telegram con lo que hace falta para preparar el pedido y un enlace
 * para abrir el chat del cliente.
 *
 * ── Cuándo se manda, y por qué ese momento exacto ──────────────────────────
 *
 * SOLO cuando `mark_order_notification_sent` acaba de ganar el CAS para la
 * confirmación. Ese momento es el único que significa las dos cosas a la vez:
 *
 *     el pedido está completo          (si no, no habría confirmación que enviar)
 *     el QR salió de verdad            (en un pedido `qr`, la confirmación ES el QR)
 *
 * Y es el único que ocurre UNA sola vez por pedido: la RPC exige el
 * `claim_token` del claim, así que solo un proceso puede verla devolver éxito.
 * De ahí sale la idempotencia, sin tabla nueva y sin migración. Un reintento,
 * un webhook duplicado o una reejecución caen en `already_sent`, que no avisa.
 *
 * El precio, dicho sin adornos: esto garantiza COMO MUCHO un aviso, no AL MENOS
 * uno. Si el proceso muere entre el commit y el POST a Telegram, o si Telegram
 * está caído, ese pedido no genera aviso. El modo de fallo es «aviso perdido»,
 * nunca «aviso duplicado» — y perderlo significa enterarse por WhatsApp, que es
 * exactamente como se trabajaba antes de esta fase.
 *
 * ── Solo pedidos con QR ────────────────────────────────────────────────────
 *
 * El mensaje afirma «Pago: QR enviado». Un pedido en efectivo no tiene QR, así
 * que decirlo sería falso; y en lugar de inventar una variante del texto, esos
 * pedidos simplemente no generan aviso. Es una decisión de producto, no una
 * limitación técnica.
 *
 * ── Este módulo no puede romper nada ───────────────────────────────────────
 *
 * Es puro: construye una cadena. No conoce Supabase, ni Kapso, ni el
 * repositorio de pagos, ni el transporte de Telegram. Quien lo llama envuelve
 * el envío para que ni un throw ni un timeout alteren el resultado del QR.
 */

/**
 * Lo mínimo del pedido para redactar el aviso.
 *
 * ESTRUCTURAL y no `LoadedOrder`: así este módulo no se acopla al orquestador
 * de notificaciones, y un `LoadedOrder` real encaja aquí sin conversión.
 */
export interface NewOrderTelegramInput {
  order_number: string;
  customer_name: string | null;
  customer_phone: string;
  delivery_type: DeliveryType;
  payment_method: PaymentMethod | null;
  subtotal_amount: number;
  delivery_amount: number;
  total_amount: number;
  items: readonly NotifyItem[];
}

/**
 * ¿Este pedido genera aviso?
 *
 * Se comprueba aparte de la redacción para que la regla sea legible y testeable
 * por sí sola: quien lea esto no debería tener que deducir la condición leyendo
 * un `if` metido dentro del constructor del texto.
 */
export function shouldNotifyNewOrder(order: Pick<NewOrderTelegramInput, 'payment_method'>): boolean {
  return order.payment_method === 'qr';
}

/**
 * Enlace para abrir el chat del cliente.
 *
 * `wa.me` exige el número en dígitos puros: con `+`, espacios, guiones o
 * paréntesis, el enlace abre WhatsApp con un número vacío. `normalizePhone` es
 * la misma función con la que el resto del sistema compara teléfonos, así que
 * el enlace y el routing no pueden divergir.
 */
export function whatsappChatLink(customerPhone: string): string | null {
  const digits = normalizePhone(customerPhone);
  if (digits === '') return null;
  return `https://wa.me/${digits}`;
}

/**
 * Una línea de texto, sin saltos ni caracteres que rompan el formato.
 *
 * El nombre de un producto o de un cliente sale de datos que escribió una
 * persona; un salto de línea ahí desalinearía el resto del mensaje. No hace
 * falta escapar Markdown porque el transporte NO envía `parse_mode`: para
 * Telegram este texto es literal.
 */
function linea(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

/**
 * Nombre del cliente para el aviso. Un pedido sin nombre conserva la línea con
 * un marcador neutro: la forma fija del mensaje es lo que lo hace escaneable de
 * un vistazo, y una línea que a veces está y a veces no obliga a leerlo entero.
 */
function nombre(value: string | null): string {
  const limpio = linea(value ?? '');
  return limpio === '' ? '—' : limpio;
}

/**
 * Desfase fijo de Bolivia respecto a UTC. Bolivia NO aplica horario de verano
 * desde 1932, así que −04:00 vale todo el año y el fallback de abajo puede ser
 * aritmético en vez de depender de la base de datos de zonas horarias.
 */
const BOLIVIA_UTC_OFFSET_MS = -4 * 60 * 60 * 1000;

/**
 * La hora local de Bolivia, en 24 h.
 *
 * `hour`/`minute` explícitos y `hour12: false` en vez de `timeStyle: 'short'`:
 * aquel deja la elección de 12 o 24 horas al locale, y una actualización de ICU
 * podría cambiar el formato del aviso sin que nadie tocara este archivo.
 *
 * El fallback (5D.9L.1) desplaza el instante −4 h y lee la hora en UTC, que para
 * Bolivia da el MISMO resultado que `Intl`. Antes devolvía UTC tal cual bajo la
 * etiqueta «Hora:», lo que en la práctica es peor que no dar hora: el mostrador
 * leería un valor plausible y equivocado en cuatro horas, sin nada que lo
 * delate.
 */
export function formatBoliviaTime(now: number): string {
  try {
    return new Intl.DateTimeFormat('es-BO', {
      timeZone: 'America/La_Paz',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(now));
  } catch {
    return boliviaTimeFromOffset(now);
  }
}

/** Hora de Bolivia por aritmética, sin `Intl` ni base de zonas. */
function boliviaTimeFromOffset(now: number): string {
  const local = new Date(now + BOLIVIA_UTC_OFFSET_MS);
  const h = local.getUTCHours();
  const m = local.getUTCMinutes();
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 'no disponible';
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Redacta el aviso. NUNCA lanza.
 *
 * `now` es el reloj OPERATIVO —cuándo se avisa— y por eso entra como parámetro:
 * el módulo no consulta el reloj por su cuenta y los tests fijan la hora.
 */
export function buildNewOrderTelegramText(input: NewOrderTelegramInput, now: number): string {
  const productos =
    input.items.length === 0
      ? ['• (sin productos)']
      : input.items.map(
          (i) => `• ${i.quantity} × ${linea(i.product_name_snapshot)}`,
        );

  const lineas: string[] = [
    '🧾 Nuevo pedido',
    '',
    `Pedido: ${linea(input.order_number)}`,
    `Cliente: ${nombre(input.customer_name)}`,
    `Modalidad: ${deliveryTypeLabel(input.delivery_type)}`,
    '',
    'Productos:',
    ...productos,
    '',
    `Subtotal: ${formatMoney(input.subtotal_amount)}`,
  ];

  // El envío solo se nombra cuando lo hay. En un pedido para recoger, una línea
  // «Envío: Bs 0,00» es ruido que hay que leer para descartar.
  if (input.delivery_type === 'delivery') {
    lineas.push(`Envío: ${formatMoney(input.delivery_amount)}`);
  }

  lineas.push(
    `Total: ${formatMoney(input.total_amount)}`,
    '',
    'Pago: QR enviado',
    `Hora: ${formatBoliviaTime(now)}`,
  );

  const enlace = whatsappChatLink(input.customer_phone);
  if (enlace !== null) {
    lineas.push('', '💬 Abrir chat del cliente:', enlace);
  }

  return lineas.join('\n');
}

/**
 * El puerto que consume el orquestador de notificaciones.
 *
 * `notify` NUNCA lanza y no devuelve nada: el resultado del aviso no puede
 * influir en el del QR, así que no se le da a quien llama ninguna forma de
 * ramificar sobre él.
 */
export interface NewOrderTelegramPort {
  notify(order: NewOrderTelegramInput): Promise<void>;
}

/**
 * Envuelve el aviso para que sea IMPOSIBLE que altere el envío del QR.
 *
 * Cuando esto se ejecuta, la confirmación ya está cerrada en la base y el
 * cliente ya recibió su QR. Un fallo aquí solo significa que el mostrador no
 * recibió el empujón; se entera igual por WhatsApp y por el panel.
 *
 * Se hace `await` a propósito, en vez de dejarlo suelto: quien llama corre
 * dentro de `after()`, y una promesa sin esperar puede morir cuando la función
 * serverless termina.
 */
export async function notifyNewOrderSafely(
  port: NewOrderTelegramPort | undefined,
  order: NewOrderTelegramInput,
): Promise<void> {
  if (port === undefined) return;
  if (!shouldNotifyNewOrder(order)) return;
  try {
    await port.notify(order);
  } catch {
    // Silencio deliberado y sin `error.message`: podría traer detalle del
    // cliente HTTP. El puerto real ya no lanza; esto es el cinturón.
  }
}
