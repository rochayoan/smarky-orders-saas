import { z } from 'zod';

/**
 * Construcción de mensajes salientes de Kapso — módulo puro.
 *
 * El payload de `location_request_message` es EXACTAMENTE el confirmado por
 * Kapso Support (no cambiar la forma sin reconfirmar).
 */

export const LOCATION_REQUEST_BODY_TEXT =
  'Por favor comparte tu ubicación actual para coordinar el delivery.';

/**
 * Cuerpo del location_request_message para el checkout WEB (Fase 5.2D).
 *
 * Incluye el `order_number` para que el mensaje sea identificable al reconciliar
 * envíos ambiguos contra `GET /messages` (Fase 5.2D.5A): el número de pedido es
 * el único token que permite emparejar un saliente con su notificación.
 *
 * Es una función separada: el copy por defecto del WhatsApp Flow NO cambia.
 */
export function buildWebLocationRequestBodyText(orderNumber: string): string {
  return `📍 Pedido ${orderNumber}: envíame tu ubicación GPS, por favor, para calcular el costo del envío 😊`;
}

/**
 * Payload exacto del location_request_message (formato Kapso/WhatsApp Cloud).
 *
 * `bodyText` es opcional y solo cambia `interactive.body.text`; cuando se omite
 * (undefined) se conserva EXACTAMENTE el texto del WhatsApp Flow. Si se pasa
 * explícitamente, no puede estar vacío ni ser solo espacios. La forma del
 * payload (`interactive.type = 'location_request_message'`,
 * `action.name = 'send_location'`) no varía. `toDigits` se espera ya normalizado
 * (lo hace el transporte).
 */
export function buildLocationRequestPayload(
  toDigits: string,
  bodyText: string = LOCATION_REQUEST_BODY_TEXT,
) {
  if (bodyText.trim() === '') {
    throw new Error('buildLocationRequestPayload: bodyText must not be empty');
  }
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: toDigits,
    type: 'interactive',
    interactive: {
      type: 'location_request_message',
      body: {
        text: bodyText,
      },
      action: {
        name: 'send_location',
      },
    },
  } as const;
}

/**
 * Payload de un mensaje de texto simple (formato Kapso/WhatsApp Cloud).
 *
 * No incluye `preview_url`: el formato actual de Kapso no lo exige y su omisión
 * deja el comportamiento por defecto de WhatsApp (sin previsualización de enlaces).
 *
 * `toDigits` se espera ya normalizado (lo hace el transporte). `text` se envía
 * verbatim —incluidos saltos de línea— y no puede estar vacío ni ser solo
 * espacios (invariante del emisor, no una condición de runtime).
 */
export function buildTextPayload(toDigits: string, text: string) {
  if (text.trim() === '') {
    throw new Error('buildTextPayload: text must not be empty');
  }
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: toDigits,
    type: 'text',
    text: {
      body: text,
    },
  } as const;
}

// ── Imagen (Fase 6D.1: QR de pago) ────────────────────────────────────────

/**
 * URL pública del QR de pago fijo del restaurante. Es una constante (igual que
 * `MENU_URL`) y NO se deriva de `APP_BASE_URL` a propósito: WhatsApp exige una
 * URL pública https para la imagen, y en local `APP_BASE_URL` valdría
 * `http://localhost:3000`, inaccesible desde el teléfono. Fuente única: si
 * cambia el dominio del deployment, cambiar aquí.
 */
export const PAYMENT_QR_URL = 'https://la-fija-orders.vercel.app/payment/qrfija.png';

/**
 * Texto para el cliente cuando su ubicación queda FUERA de la zona de delivery
 * (> 18 km de ruta real, Fase 6D.2C). Copy corto y neutro; sin kilómetros, sin
 * tarifa, sin detalles de Mapbox. Se envía como texto directo best-effort (NO
 * crea fila en order_notifications) y una sola vez, únicamente cuando
 * `mark_delivery_quote_result` confirma la transición real a out_of_coverage.
 */
export const OUT_OF_COVERAGE_TEXT =
  'Lo sentimos 😔 tu ubicación está fuera de nuestra zona de delivery. ' +
  'Escríbenos y coordinamos una alternativa para tu pedido.';

/**
 * Texto para el cliente cuando su delivery supera el techo automático de 16 km
 * y pasa a `pending_manual` (Subfase C).
 *
 * Lo que este copy NO hace, y es deliberado en cada punto:
 *   - no afirma que el pedido esté confirmado —todavía no lo está—;
 *   - no muestra un total, porque el delivery aún no tiene precio;
 *   - no adjunta el QR ni ninguna imagen: pagar antes de saber el total sería
 *     cobrar un importe que nadie ha calculado;
 *   - no pide volver a compartir la ubicación (la tenemos, y es correcta);
 *   - dice explícitamente que NO hace falta crear otro pedido, que es la
 *     reacción natural de quien no recibe el QR y cree que algo falló.
 *
 * Se envía como texto directo best-effort y UNA sola vez, únicamente cuando
 * `mark_delivery_quote_result_v2` confirma la transición real a
 * `pending_manual` (`applied`). Un reenvío del webhook devuelve
 * `already_applied` y no vuelve a escribir.
 */
export const PENDING_MANUAL_TEXT =
  'Estamos verificando el costo del delivery para tu ubicación. ' +
  'Enseguida te confirmaremos el total y te enviaremos el QR para pagar. ' +
  'No necesitas crear otro pedido.';

/**
 * Payload de un mensaje de imagen por enlace (formato Kapso/WhatsApp Cloud).
 *
 * `imageUrl` debe ser una URL pública https. `caption` viaja verbatim como pie
 * de la imagen (WhatsApp lo admite hasta ~1024 caracteres) y NO puede estar
 * vacío ni ser solo espacios. `toDigits` se espera ya normalizado (lo hace el
 * transporte).
 */
export function buildImagePayload(toDigits: string, imageUrl: string, caption: string) {
  if (imageUrl.trim() === '') {
    throw new Error('buildImagePayload: imageUrl must not be empty');
  }
  if (caption.trim() === '') {
    throw new Error('buildImagePayload: caption must not be empty');
  }
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: toDigits,
    type: 'image',
    image: {
      link: imageUrl,
      caption,
    },
  } as const;
}

// ── CTA URL "Ver menú" (Fase 5.2A) ───────────────────────────────────────

/**
 * Texto del cuerpo del mensaje interactivo con el botón del menú.
 *
 * Dice tres cosas y las tres importan, porque este texto es lo ÚNICO que el
 * cliente lee antes de decidir si toca el botón o sigue escribiendo:
 *
 *   "armá tu pedido acá"   el botón no es un catálogo para mirar: es donde se
 *                          toma la orden. La versión anterior ("mira nuestro
 *                          menú, elige tus productos") sonaba a vitrina, y por
 *                          eso había clientes que volvían al chat a dictar la
 *                          hamburguesa y a mandar su ubicación al agente, que
 *                          no puede hacer nada con ninguna de las dos cosas.
 *   "el delivery se te     lo PRIMERO que pregunta la gente es cuánto sale el
 *    cotiza automática-    envío, y el agente no lo sabe ni puede saberlo: la
 *    mente"                tarifa sale de la distancia real (`lib/delivery`),
 *                          que solo se calcula dentro del flujo del menú.
 *                          Decirlo aquí evita la pregunta en vez de tener que
 *                          contestarla mal.
 *   "sin compromiso"       ver el precio del envío no es haber pedido nada.
 *                          Sin esto, preguntar el costo parecía comprometerse.
 *
 * Se persiste VERBATIM en `agent_messages` como memoria del automatismo (ver
 * `createMenuAutomationMemory`), así que cambiarlo cambia también lo que el
 * agente recuerda haber mandado. Es intencional: el agente debe poder apoyarse
 * en que el cliente ya leyó esta promesa.
 */
export const MENU_CTA_BODY_TEXT =
  '🍔 Armá tu pedido acá: elegís tus productos y el delivery se te cotiza automáticamente, sin compromiso.';

/** Etiqueta del botón (WhatsApp la limita a 20 caracteres). */
export const MENU_CTA_BUTTON_TEXT = 'Ver menú';

/**
 * Imagen de portada del CTA del menú (Fase 6D.2E). Asset local versionado y
 * público (mismo patrón que `PAYMENT_QR_URL`). DEBE ser JPEG/PNG: WhatsApp Cloud
 * NO admite WebP en mensajes tipo imagen (solo stickers). Fuente única: si cambia
 * el dominio del deployment, cambiar aquí.
 */
export const MENU_COVER_URL = 'https://la-fija-orders.vercel.app/menu/menu-cover.jpeg';

/**
 * URL de la tienda. Es una constante y NO se deriva de `APP_BASE_URL` a
 * propósito: WhatsApp exige una URL pública https, y en local `APP_BASE_URL`
 * vale `http://localhost:3000`, que abriría un enlace roto en el teléfono.
 * Si cambia el dominio del deployment, cambiar aquí.
 */
export const MENU_URL = 'https://la-fija-orders.vercel.app/menu';

/**
 * Payload del mensaje interactivo CTA URL con el botón "Ver menú".
 *
 * Fase 5.2B: `url` puede ser dinámico (con sesión) o el valor constante.
 * Fase 6D.2E (Opción A): incluye un `header` de imagen (portada del menú) en el
 * MISMO mensaje interactivo — un solo envío, atómico. `coverImageUrl` es
 * inyectable (default `MENU_COVER_URL`); el `session_token` viaja SOLO en `url`,
 * nunca en el body ni en el header.
 */
export function buildMenuCtaPayload(
  toDigits: string,
  url: string = MENU_URL,
  coverImageUrl: string = MENU_COVER_URL,
) {
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: toDigits,
    type: 'interactive',
    interactive: {
      type: 'cta_url',
      header: {
        type: 'image',
        image: {
          link: coverImageUrl,
        },
      },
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


/**
 * ACUSE DE LECTURA con indicador de escritura (Fase 6D.2F.5C.6).
 *
 * Contrato oficial de Kapso, sobre el MISMO endpoint de mensajes: marcar leído
 * no tiene ruta propia, es otro cuerpo en `/{phone_number_id}/messages`.
 *
 *     { messaging_product, status: 'read', message_id, typing_indicator }
 *
 * ── Por qué van juntos y no en dos llamadas ─────────────────────────────────
 *
 * Porque el contrato los pone en el mismo cuerpo. Separarlos serían dos viajes
 * de red dentro de un turno que ya cuesta ~11 s, para conseguir exactamente lo
 * mismo. Y el orden natural es el correcto: el cliente ve el doble check y los
 * puntos suspensivos a la vez, que es justo lo que ocurre cuando lee una persona.
 *
 * `typing_indicator` se descarta solo —al enviar nosotros el mensaje, o a los
 * ~25 s— así que NO hay que apagarlo. No existe un "stop typing" que se nos
 * pueda quedar colgado si el turno muere a mitad: ese es el motivo por el que
 * esto puede ser best-effort sin dejar basura.
 *
 * `message_id` es el WAMID del ENTRANTE. No lleva `to`: el destinatario se
 * deduce del mensaje que se marca.
 */
export function buildReadWithTypingPayload(inboundWamid: string) {
  if (inboundWamid.trim() === '') {
    throw new Error('buildReadWithTypingPayload: inboundWamid must not be empty');
  }
  return {
    messaging_product: 'whatsapp',
    status: 'read',
    message_id: inboundWamid,
    typing_indicator: {
      type: 'text',
    },
  } as const;
}
