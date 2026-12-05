/**
 * TRANSICIONES de estado de un mensaje SALIENTE.
 *
 * Gemela de la cláusula `where` de `channel_apply_delivery_status` en
 * `20261205100400_channel_ingest.sql`. La que MANDA es la de SQL (es la que
 * se ejecuta dentro de la transacción); esta existe para documentarla,
 * probarla sin base y que los dobles de prueba se comporten igual.
 * `channel-ingest-sql.test.ts` exige que las dos coincidan.
 *
 * Los proveedores no garantizan el orden: `read` puede llegar antes que
 * `delivered`, y cualquiera puede llegar dos veces. Por eso un estado solo se
 * aplica si AVANZA, y nada sale de `read` ni de `failed`.
 */

import type { DeliveryStatus, MessageStatus } from './providers';

export const ALLOWED_DELIVERY_TRANSITIONS: Readonly<Record<DeliveryStatus, readonly MessageStatus[]>> = {
  sent: ['pending'],
  delivered: ['pending', 'sent'],
  read: ['pending', 'sent', 'delivered'],
  failed: ['pending', 'sent'],
};

/** ¿Aplicar `siguiente` sobre un saliente en `actual` lo hace avanzar? */
export function canApplyDeliveryStatus(actual: MessageStatus, siguiente: DeliveryStatus): boolean {
  return ALLOWED_DELIVERY_TRANSITIONS[siguiente].includes(actual);
}
