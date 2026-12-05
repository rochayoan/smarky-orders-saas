/**
 * VENTANA DE ATENCIÓN AL CLIENTE de WhatsApp — 24 horas.
 *
 * Un mensaje libre (texto) solo puede enviarse si el cliente escribió en las
 * últimas 24 h; fuera de ella solo valen plantillas aprobadas. La regla es de
 * WhatsApp, no de un proveedor: vale igual para Kapso y para Meta directo.
 *
 * Gemela de `channel_window_open` en `20261205100500_channel_outbound.sql`.
 * La que MANDA es la de SQL: se evalúa con el reloj de la base, en la misma
 * transacción que registra el saliente. Esta sirve para la interfaz (mostrar
 * «ventana cerrada» antes de intentar) y para los dobles de prueba.
 */

export const CUSTOMER_SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Abierta si el último entrante es ESTRICTAMENTE posterior a `now − 24 h`. */
export function isCustomerServiceWindowOpen(lastInboundAt: Date | null, now: Date): boolean {
  return lastInboundAt !== null && lastInboundAt.getTime() > now.getTime() - CUSTOMER_SERVICE_WINDOW_MS;
}

/** ¿Este tipo de mensaje necesita la ventana abierta? */
export function requiresOpenWindow(kind: 'text' | 'template'): boolean {
  return kind !== 'template';
}
