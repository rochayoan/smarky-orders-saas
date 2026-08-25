import { CALLBACK_TOKEN_MAX_BYTES } from './callback-token';

/**
 * PARSEO ESTRICTO DEL UPDATE DE TELEGRAM (Fase 6D.3.C) — lógica pura.
 *
 * Recibe `unknown` y devuelve una unión discriminada. Nunca lanza: esto corre
 * en un webhook público al que puede llegar cualquier cosa, y una excepción
 * aquí sería un 500 que Telegram reintentaría en bucle.
 *
 * ── Se COPIA lo que hace falta, nunca el objeto ─────────────────────────────
 *
 * El update trae mucho más de lo que necesitamos: nombre y usuario de quien
 * pulsó, el mensaje entero, el chat entero. Nada de eso entra en el resultado.
 * Arrastrar el objeto de Telegram por el resto del flujo es como acaban un
 * `username` en un log y un `first_name` en un mensaje de error.
 */

/**
 * Cómo se puede editar el mensaje del botón.
 *
 *   caption       lleva archivo adjunto; su texto es un `caption`.
 *   text          mensaje de solo texto (la degradación de `deliverStaffNotice`).
 *   inaccessible  Telegram no da el contenido. Se puede tocar el teclado, pero
 *                 no reescribir el cuerpo sin inventárselo.
 */
export type CallbackMessageKind = 'caption' | 'text' | 'inaccessible';

/** Lo MÍNIMO para decidir y para poder enseñar el resultado. */
export interface TelegramCallback {
  /** Opaco: se manda de vuelta tal cual, sin recortar ni normalizar. */
  callbackQueryId: string;
  telegramUserId: number;
  /** Puede ser negativo: los grupos y supergrupos lo son. */
  chatId: number;
  messageId: number;
  callbackData: string;
  messageKind: CallbackMessageKind;
  /** El cuerpo actual, solo cuando existe. `null` si es inaccesible. */
  messageBody: string | null;
}

export type CallbackParse =
  | { ok: true; callback: TelegramCallback }
  /** No es un callback: otro tipo de update, o basura. Se ignora en silencio. */
  | { ok: false; reason: 'not_callback' }
  /** Es un callback pero le falta algo o algo no encaja. */
  | { ok: false; reason: 'malformed' }
  /**
   * Callback de un teclado INLINE (`inline_message_id`), no de un mensaje del
   * chat. No lo emitimos nosotros y no tiene `message` que editar, así que se
   * rechaza aparte para poder contarlo en el log.
   */
  | { ok: false; reason: 'inline' };

const UTF8 = new TextEncoder();

function objeto(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Entero representable. Vale negativo: el chat de un grupo lo es. */
function entero(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

/** Entero representable y ESTRICTAMENTE positivo. Ids de usuario y de mensaje. */
function enteroPositivo(value: unknown): number | null {
  const n = entero(value);
  return n !== null && n > 0 ? n : null;
}

/**
 * Analiza un update y extrae lo justo.
 *
 * El orden de las comprobaciones importa poco para la seguridad —la
 * autorización vive en la ruta— pero mucho para el diagnóstico: distinguir
 * «esto no era un callback» de «era un callback roto» es la diferencia entre
 * un update de otro tipo y alguien probando formas.
 */
export function parseCallbackUpdate(update: unknown): CallbackParse {
  const raiz = objeto(update);
  if (raiz === null) return { ok: false, reason: 'not_callback' };

  const cq = objeto(raiz.callback_query);
  if (cq === null) return { ok: false, reason: 'not_callback' };

  // Un callback de teclado inline no tiene mensaje en el chat que podamos
  // editar, y nosotros no emitimos ninguno. Fuera antes de mirar nada más.
  if (cq.inline_message_id !== undefined) return { ok: false, reason: 'inline' };

  // OPACO: sin `trim`, sin tope inventado. Telegram lo documenta como String y
  // no promete formato; poner reglas propias sobre lo que emite la fuente de
  // verdad solo puede convertir un formato nuevo en un fallo nuestro.
  const callbackQueryId = cq.id;
  if (typeof callbackQueryId !== 'string' || callbackQueryId === '') {
    return { ok: false, reason: 'malformed' };
  }

  const from = objeto(cq.from);
  const telegramUserId = from === null ? null : enteroPositivo(from.id);
  if (telegramUserId === null) return { ok: false, reason: 'malformed' };

  const callbackData = cq.data;
  if (typeof callbackData !== 'string' || callbackData === '') {
    return { ok: false, reason: 'malformed' };
  }
  // El mismo tope que impone Telegram al enviarlo, medido igual: en BYTES.
  if (UTF8.encode(callbackData).length > CALLBACK_TOKEN_MAX_BYTES) {
    return { ok: false, reason: 'malformed' };
  }

  const message = objeto(cq.message);
  if (message === null) return { ok: false, reason: 'malformed' };

  const messageId = enteroPositivo(message.message_id);
  if (messageId === null) return { ok: false, reason: 'malformed' };

  const chat = objeto(message.chat);
  const chatId = chat === null ? null : entero(chat.id);
  if (chatId === null) return { ok: false, reason: 'malformed' };

  // `date === 0` es el marcador de `InaccessibleMessage` en la Bot API: el
  // mensaje existe y se puede referenciar, pero su contenido no viene. Se
  // comprueba ANTES que `caption`/`text` porque en ese caso no habrá ninguno.
  const inaccesible = message.date === 0;
  let messageKind: CallbackMessageKind = 'inaccessible';
  let messageBody: string | null = null;

  if (!inaccesible) {
    if (typeof message.caption === 'string') {
      messageKind = 'caption';
      messageBody = message.caption;
    } else if (typeof message.text === 'string') {
      messageKind = 'text';
      messageBody = message.text;
    }
    // Sin `caption` ni `text` no hay cuerpo que reescribir, así que se trata
    // como inaccesible aunque el mensaje sí lo esté: para lo que hacemos aquí
    // —enseñar el resultado— la consecuencia es la misma.
  }

  return {
    ok: true,
    callback: {
      callbackQueryId,
      telegramUserId,
      chatId,
      messageId,
      callbackData,
      messageKind,
      messageBody,
    },
  };
}
