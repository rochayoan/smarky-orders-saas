/**
 * CANAL WHATSAPP — vocabulario compartido por todos los proveedores.
 *
 * Módulo PURO: sin red, sin entorno, sin base de datos.
 *
 * Cada lista de este archivo tiene un gemelo en un CHECK de la migración
 * `20261205100300_whatsapp_channel.sql`. `providers.test.ts` exige que
 * coincidan: si una cambia sola, el código aceptaría valores que la base
 * rechaza (o al revés), y ese desajuste se descubriría en Production con un
 * 23514 en vez de en un test.
 */

/**
 * Proveedores soportados. El proveedor es un dato de la CONEXIÓN, nunca del
 * deployment ni del evento: no existe un proveedor por defecto.
 *
 *   kapso       BSP sobre WhatsApp Cloud API (el canal actual de Production)
 *   meta_cloud  WhatsApp Cloud API directa (Graph API, app propia de Meta)
 */
export const WHATSAPP_PROVIDERS = ['kapso', 'meta_cloud'] as const;
export type WhatsAppProviderId = (typeof WHATSAPP_PROVIDERS)[number];

export function isWhatsAppProviderId(valor: unknown): valor is WhatsAppProviderId {
  return typeof valor === 'string' && (WHATSAPP_PROVIDERS as readonly string[]).includes(valor);
}

/** `whatsapp_messages.direction` */
export const MESSAGE_DIRECTIONS = ['inbound', 'outbound'] as const;
export type MessageDirection = (typeof MESSAGE_DIRECTIONS)[number];

/**
 * `whatsapp_messages.message_type`. Lo que el proveedor entregue fuera de esta
 * lista se normaliza a `unsupported`: se guarda (con su payload) para que la
 * conversación no tenga huecos, pero no se interpreta.
 */
export const MESSAGE_TYPES = [
  'text',
  'template',
  'image',
  'audio',
  'video',
  'document',
  'sticker',
  'location',
  'contacts',
  'interactive',
  'button',
  'reaction',
  'unsupported',
] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];

export function toMessageType(valor: unknown): MessageType {
  return typeof valor === 'string' && (MESSAGE_TYPES as readonly string[]).includes(valor)
    ? (valor as MessageType)
    : 'unsupported';
}

/**
 * `whatsapp_messages.status`.
 *
 *   received                       todo ENTRANTE, y ningún saliente
 *   pending                        saliente registrado, aún no aceptado
 *   sent → delivered → read        saliente aceptado (con WAMID)
 *   failed                         saliente rechazado (con error)
 */
export const MESSAGE_STATUSES = ['pending', 'sent', 'delivered', 'read', 'failed', 'received'] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

/** Estados de entrega que un proveedor puede notificar para un saliente. */
export const DELIVERY_STATUSES = ['sent', 'delivered', 'read', 'failed'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];
