/**
 * MODELO DE VISTA de la consola — módulo PURO (seguro en cliente).
 *
 * Traduce filas del canal a lo que la persona tiene que ver para decidir, y
 * sobre todo a lo que NO tiene que hacer: reenviar un mensaje que quizá ya
 * llegó.
 *
 * ── Los estados de entrega que se muestran ──────────────────────────────────
 *
 *   received    entrante
 *   sending     saliente `pending`, sin WAMID, reciente: el envío está en curso
 *   unknown     saliente `pending`, sin WAMID, y ya pasó el tiempo en el que el
 *               envío tenía que haber terminado. El proveedor no contestó
 *               (timeout, 5xx) o el proceso murió: PUEDE HABER LLEGADO.
 *   sent · delivered · read · failed   lo que dijo el proveedor
 *
 * `unknown` no es un estado de la base: es una lectura. Un `pending` sin WAMID
 * más viejo que `UNKNOWN_DELIVERY_AFTER_MS` no puede seguir en vuelo, porque
 * el envío entero (registrar + Graph API con timeout de 10 s + registrar
 * WAMID con sus reintentos) termina mucho antes.
 */

import type { MessageStatus } from '@/lib/channel/providers';
import { CUSTOMER_SERVICE_WINDOW_MS, isCustomerServiceWindowOpen } from '@/lib/channel/window';

/** Holgado respecto del timeout de envío (10 s) más los reintentos de registro. */
export const UNKNOWN_DELIVERY_AFTER_MS = 60_000;

export type DeliveryState = 'received' | 'sending' | 'unknown' | 'sent' | 'delivered' | 'read' | 'failed';

export interface ConsoleMessageRow {
  readonly id: string;
  readonly direction: 'inbound' | 'outbound';
  readonly status: MessageStatus;
  readonly providerMessageId: string | null;
  readonly messageType: string;
  readonly body: string | null;
  readonly templateName: string | null;
  readonly errorCode: string | null;
  readonly messageTimestamp: string;
  readonly createdAt: string;
}

export function deliveryState(m: ConsoleMessageRow, nowMs: number): DeliveryState {
  if (m.direction === 'inbound') return 'received';
  if (m.status === 'pending') {
    if (m.providerMessageId !== null) return 'sent';
    const edad = nowMs - Date.parse(m.createdAt);
    return Number.isFinite(edad) && edad < UNKNOWN_DELIVERY_AFTER_MS ? 'sending' : 'unknown';
  }
  if (m.status === 'received') return 'received';
  return m.status;
}

/** ¿El estado es uno en el que NO se sabe si el cliente lo recibió? */
export function isUnresolvedDelivery(state: DeliveryState): boolean {
  return state === 'sending' || state === 'unknown';
}

/**
 * ¿Hay que pedir confirmación antes de enviar otro mensaje?
 *
 * Sí cuando el ÚLTIMO saliente de la conversación no tiene desenlace: si la
 * persona reescribe lo mismo «porque no se fue», el cliente puede recibirlo
 * dos veces. Basta con mirar el último: en cuanto sale otro, el riesgo de
 * duplicar el anterior ya fue asumido explícitamente.
 */
export function lastOutboundNeedsAcknowledgment(
  messages: readonly ConsoleMessageRow[],
  nowMs: number,
): { readonly required: boolean; readonly messageId: string | null; readonly state: DeliveryState | null } {
  let ultimo: ConsoleMessageRow | null = null;
  for (const m of messages) {
    if (m.direction !== 'outbound') continue;
    if (!ultimo || Date.parse(m.createdAt) >= Date.parse(ultimo.createdAt)) ultimo = m;
  }
  if (!ultimo) return { required: false, messageId: null, state: null };
  const state = deliveryState(ultimo, nowMs);
  return { required: isUnresolvedDelivery(state), messageId: ultimo.id, state };
}

export interface WindowView {
  readonly open: boolean;
  /** Milisegundos hasta que cierra; 0 si está cerrada. */
  readonly remainingMs: number;
}

export function windowView(lastInboundAt: string | null, nowMs: number): WindowView {
  const last = lastInboundAt ? new Date(lastInboundAt) : null;
  const valida = last && !Number.isNaN(last.getTime()) ? last : null;
  const open = isCustomerServiceWindowOpen(valida, new Date(nowMs));
  return {
    open,
    remainingMs: open && valida ? valida.getTime() + CUSTOMER_SERVICE_WINDOW_MS - nowMs : 0,
  };
}

/** `3 h 20 min`, `45 min`, `menos de 1 min`. */
export function formatRemaining(ms: number): string {
  if (ms <= 0) return '0 min';
  const min = Math.floor(ms / 60_000);
  if (min < 1) return 'menos de 1 min';
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h > 0 ? `${h} h ${m} min` : `${m} min`;
}

/** Texto de una línea para la lista y el hilo. */
export function messagePreview(m: Pick<ConsoleMessageRow, 'body' | 'messageType' | 'templateName'>): string {
  if (m.body && m.body.trim() !== '') return m.body;
  if (m.messageType === 'template' && m.templateName) return `Plantilla «${m.templateName}»`;
  const etiquetas: Record<string, string> = {
    image: 'Imagen',
    audio: 'Audio',
    video: 'Video',
    document: 'Documento',
    sticker: 'Sticker',
    location: 'Ubicación',
    contacts: 'Contacto',
    unsupported: 'Mensaje no soportado',
  };
  return etiquetas[m.messageType] ?? 'Mensaje';
}

/** Solo VISUAL: `+54 9 11 0000-0001` no; se muestra `+5491100000001`. */
export function formatWaId(waId: string): string {
  return /^[0-9]{6,20}$/.test(waId) ? `+${waId}` : waId;
}

const HORA = new Intl.DateTimeFormat('es-BO', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'America/La_Paz' });
const DIA = new Intl.DateTimeFormat('es-BO', { day: '2-digit', month: 'short', timeZone: 'America/La_Paz' });

export function formatMessageTime(iso: string, nowMs: number): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const mismoDia = DIA.format(t) === DIA.format(nowMs);
  return mismoDia ? HORA.format(t) : `${DIA.format(t)} ${HORA.format(t)}`;
}
