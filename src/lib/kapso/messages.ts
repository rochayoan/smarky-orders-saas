import { z } from 'zod';

/**
 * Construcción de mensajes salientes de Kapso — módulo puro.
 *
 * El payload de `location_request_message` es EXACTAMENTE el confirmado por
 * Kapso Support (no cambiar la forma sin reconfirmar).
 */

export const LOCATION_REQUEST_BODY_TEXT =
  'Por favor comparte tu ubicación actual para coordinar el delivery.';

/** Payload exacto del location_request_message (formato Kapso/WhatsApp Cloud). */
export function buildLocationRequestPayload(toDigits: string) {
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: toDigits,
    type: 'interactive',
    interactive: {
      type: 'location_request_message',
      body: {
        text: LOCATION_REQUEST_BODY_TEXT,
      },
      action: {
        name: 'send_location',
      },
    },
  } as const;
}

// ── CTA URL "Ver menú" (Fase 5.2A) ───────────────────────────────────────

/** Texto del cuerpo del mensaje interactivo con el botón del menú. */
export const MENU_CTA_BODY_TEXT =
  '🍔 Mira nuestro menú, elige tus productos y arma tu pedido.';

/** Etiqueta del botón (WhatsApp la limita a 20 caracteres). */
export const MENU_CTA_BUTTON_TEXT = 'Ver menú';

/**
 * URL de la tienda. Es una constante y NO se deriva de `APP_BASE_URL` a
 * propósito: WhatsApp exige una URL pública https, y en local `APP_BASE_URL`
 * vale `http://localhost:3000`, que abriría un enlace roto en el teléfono.
 * Si cambia el dominio del deployment, cambiar aquí.
 */
export const MENU_URL = 'https://la-fija-orders.vercel.app/menu';

/**
 * Payload del mensaje interactivo CTA URL, equivalente al que enviaba el nodo
 * *Send Interactive* del Workflow temporal `TEST_MENU_LA_FIJA`.
 *
 * Fase 5.2B: `url` puede ser dinámico (con sesión) o el valor constante.
 */
export function buildMenuCtaPayload(toDigits: string, url: string = MENU_URL) {
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: toDigits,
    type: 'interactive',
    interactive: {
      type: 'cta_url',
      body: {
        text: MENU_CTA_BODY_TEXT,
      },
      action: {
        name: 'cta_url',
        parameters: {
          display_text: MENU_CTA_BUTTON_TEXT,
          url,
        },
      },
    },
  } as const;
}

/**
 * Respuesta exitosa del envío: debe contener el id del mensaje saliente en
 * `messages[0].id` (se guarda en `orders.location_request_message_id`).
 */
export const kapsoSendResponseSchema = z.object({
  messages: z
    .array(z.object({ id: z.string().min(1) }))
    .min(1),
});

export type KapsoSendResponse = z.infer<typeof kapsoSendResponseSchema>;
