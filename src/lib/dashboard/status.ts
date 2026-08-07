/**
 * Máquina de estados operativa del dashboard — módulo PURO (sin server-only,
 * seguro para importar desde componentes cliente).
 *
 * Usa EXCLUSIVAMENTE los estados reales de `orders.status` (migración 0001). No
 * inventa estados ni modifica los valores guardados: solo aporta etiquetas
 * visuales, tonos accesibles y las transiciones operativas permitidas.
 */
import type { OrderStatus, DeliveryType } from '@/types';

/** Tono semántico del badge. La comunicación NUNCA depende solo del color: */
/** siempre se acompaña de la etiqueta de texto (y un punto). */
export type StatusTone =
  | 'gray' | 'amber' | 'blue' | 'indigo' | 'teal' | 'purple' | 'green' | 'red';

export interface StatusMeta {
  label: string;
  tone: StatusTone;
}

/** Etiqueta visual + tono por estado. Los valores internos no cambian. */
export const STATUS_META: Record<OrderStatus, StatusMeta> = {
  draft: { label: 'Borrador', tone: 'gray' },
  awaiting_location: { label: 'Esperando ubicación', tone: 'amber' },
  confirmed: { label: 'Confirmado', tone: 'blue' },
  preparing: { label: 'En preparación', tone: 'indigo' },
  ready: { label: 'Listo', tone: 'teal' },
  on_the_way: { label: 'En camino', tone: 'purple' },
  delivered: { label: 'Entregado', tone: 'green' },
  cancelled: { label: 'Cancelado', tone: 'red' },
};

export function statusLabel(status: OrderStatus): string {
  return STATUS_META[status]?.label ?? status;
}

/** Estados terminales: nunca se degradan ni admiten transición. */
const TERMINAL: ReadonlySet<OrderStatus> = new Set<OrderStatus>(['delivered', 'cancelled']);

export function isTerminalStatus(status: OrderStatus): boolean {
  return TERMINAL.has(status);
}

/**
 * Transiciones operativas permitidas. `ready` depende del tipo de entrega:
 * delivery → `on_the_way`; pickup → `delivered`. Nunca hay saltos hacia atrás
 * ni degradación de un pedido terminal.
 */
export function allowedNextStatuses(
  status: OrderStatus,
  deliveryType: DeliveryType,
): OrderStatus[] {
  switch (status) {
    case 'draft':
      return ['cancelled'];
    case 'awaiting_location':
      // La ubicación llega por WhatsApp; operativamente solo se puede cancelar.
      return ['cancelled'];
    case 'confirmed':
      return ['preparing', 'cancelled'];
    case 'preparing':
      return ['ready', 'cancelled'];
    case 'ready':
      return deliveryType === 'delivery'
        ? ['on_the_way', 'cancelled']
        : ['delivered', 'cancelled'];
    case 'on_the_way':
      return ['delivered', 'cancelled'];
    case 'delivered':
    case 'cancelled':
      return [];
    default:
      return [];
  }
}

export function isValidTransition(
  from: OrderStatus,
  to: OrderStatus,
  deliveryType: DeliveryType,
): boolean {
  return allowedNextStatuses(from, deliveryType).includes(to);
}

export interface OrderAction {
  /** Estado destino de la acción. */
  to: OrderStatus;
  label: string;
  /** `destructive` pide confirmación explícita antes de ejecutarse. */
  destructive: boolean;
}

/** Etiqueta de la acción que lleva a `to` (verbo operativo). */
function actionLabel(to: OrderStatus): string {
  switch (to) {
    case 'preparing': return 'Marcar en preparación';
    case 'ready': return 'Marcar listo';
    case 'on_the_way': return 'Marcar en camino';
    case 'delivered': return 'Marcar entregado';
    case 'cancelled': return 'Cancelar pedido';
    default: return statusLabel(to);
  }
}

/** Acciones operativas disponibles para un pedido, en orden de flujo. */
export function actionsFor(
  status: OrderStatus,
  deliveryType: DeliveryType,
): OrderAction[] {
  return allowedNextStatuses(status, deliveryType).map((to) => ({
    to,
    label: actionLabel(to),
    destructive: to === 'cancelled',
  }));
}

/** ¿La acción hacia `to` requiere confirmación del operador? */
export function actionRequiresConfirmation(to: OrderStatus): boolean {
  return to === 'cancelled';
}

/** Etiqueta contextual (más corta) para la acción PRIMARIA en la tarjeta. */
function primaryActionLabel(to: OrderStatus): string {
  switch (to) {
    case 'preparing': return 'Iniciar preparación';
    case 'ready': return 'Marcar listo';
    case 'on_the_way': return 'En camino';
    case 'delivered': return 'Entregado';
    default: return statusLabel(to);
  }
}

/**
 * Acción PRIMARIA contextual de avance para la tarjeta: la primera transición
 * permitida que NO sea cancelar. Reutiliza exactamente `allowedNextStatuses`
 * (misma lógica/validación); solo cambia la etiqueta visual. `null` si no hay
 * avance (terminal o solo-cancelar).
 */
export function primaryActionFor(
  status: OrderStatus,
  deliveryType: DeliveryType,
): { to: OrderStatus; label: string } | null {
  const next = allowedNextStatuses(status, deliveryType).find((s) => s !== 'cancelled');
  return next ? { to: next, label: primaryActionLabel(next) } : null;
}
