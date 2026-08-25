import 'server-only';

/**
 * Transporte de alertas Telegram — server-only (Fase 5.2D.5E.2).
 *
 * ÚNICA responsabilidad: enviar un texto por la API HTTPS de Telegram y traducir
 * la respuesta a un resultado CLASIFICADO. No conoce pedidos, notificaciones ni
 * persistencia. El token y el chat_id son server-side; jamás se registran ni se
 * devuelven. Sin credenciales, NO hace fetch: falla de forma local y segura.
 */

/** Resultado clasificado de un intento de envío. Sin datos crudos de Telegram. */
export type TelegramOutcome =
  /** Telegram confirmó el envío (HTTP 200 + ok:true). */
  | { kind: 'sent' }
  /** Error permanente (400/403/404): reintentar no ayuda por sí solo. */
  | { kind: 'permanent'; code: string }
  /** Límite de tasa (429): reprogramar respetando retry_after si es válido. */
  | { kind: 'rate_limited'; retryAfterSeconds?: number }
  /** Transitorio (5xx/timeout/red): reprogramar con backoff. */
  | { kind: 'transient'; code: string }
  /** Respuesta ilegible o ok:false sin clasificación: no marcar enviada. */
  | { kind: 'invalid' };

export interface TelegramConfig {
  botToken: string;
  chatId: string;
  /** Override opcional (tests). Por defecto la API oficial. */
  baseUrl?: string;
  timeoutMs?: number;
}

/** Respuesta mínima que el transporte necesita del `fetch`. */
export interface TelegramResponse {
  readonly status: number;
  json(): Promise<unknown>;
}
export type TelegramFetch = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<TelegramResponse>;

export interface TelegramDeps {
  fetch?: TelegramFetch;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface AlertSender {
  send(text: string): Promise<TelegramOutcome>;
}

const DEFAULT_BASE_URL = 'https://api.telegram.org';
const DEFAULT_TIMEOUT_MS = 10_000;

// ── Envío de MEDIOS (Fase 6D.2F.5D.9L.2) ────────────────────────────────────

/**
 * Timeout de un envío con archivo adjunto. ÚNICA fuente de verdad.
 *
 * Más corto que los 10 s del default porque este envío corre DENTRO de la
 * invocación que acaba de capturar un comprobante, y esa invocación ya tiene
 * dueño: el cliente esperando su acuse. El presupuesto del webhook lo suma.
 *
 * Que un archivo de hasta 8 MB quepa en 5 s no está garantizado con una subida
 * lenta; ese caso termina en `transient` y el aviso se pierde, que es
 * exactamente el modo de fallo aceptado — nunca un aviso duplicado ni una
 * captura revertida.
 */
export const TELEGRAM_MEDIA_TIMEOUT_MS = 5_000;

/** Tope de `caption` en la API de Telegram. `sendMessage` admite 4096; esto no. */
export const TELEGRAM_CAPTION_MAX_CHARS = 1024;

// ── TECLADOS INLINE (Fase 6D.3.A) ───────────────────────────────────────────

/**
 * Esta subfase TRANSPORTA teclados; no los construye ni los firma.
 *
 * `callback_data` entra y sale como una cadena OPACA: aquí se comprueba que
 * quepa en el tope de Telegram y nada más. Quién la genera, qué significa y con
 * qué se firma es de la subfase que viene, y mezclarlo dejaría la clave de
 * firma dentro del módulo que sube archivos de clientes.
 */

/** Tope de `callback_data`. Telegram mide BYTES UTF-8, no caracteres. */
export const TELEGRAM_CALLBACK_DATA_MAX_BYTES = 64;

/** Tope del texto de `answerCallbackQuery`. */
export const TELEGRAM_CALLBACK_ANSWER_MAX_CHARS = 200;

/**
 * Timeout por defecto de las operaciones de callback.
 *
 * Tan corto como el de medios, y por una razón parecida: estas llamadas son
 * JSON de unos cientos de bytes que corren dentro de un webhook obligado a
 * contestar rápido. Si una tarda cinco segundos, esperar más no la arregla.
 */
export const TELEGRAM_CALLBACK_TIMEOUT_MS = 5_000;

/**
 * Timeout de la consulta de membresía (Fase 6D.3.E). MÁS CORTO que el resto.
 *
 * Es lo primero que corre y ocurre en TODAS las pulsaciones, así que su coste
 * se suma al de todo lo que venga después. Tres segundos es lo mínimo razonable
 * para un GET a la Bot API y lo máximo que conviene anteponer a un ACK: hasta
 * que `answerCallbackQuery` sale, el cliente de quien pulsó sigue girando.
 *
 * ── Lo que este número NO garantiza ─────────────────────────────────────────
 *
 * NO hace que el webhook quepa en su `maxDuration`. Las ramas que deciden
 * llaman además a la RPC `decide_payment_attempt` y al aviso de WhatsApp, y
 * ninguna de las dos tiene techo demostrado aquí: la RPC va por el cliente de
 * Supabase, sin `AbortSignal`, y el envío de Kapso trae su propio plazo, más
 * largo que este. Sumar solo los timeouts de Telegram y concluir que el
 * conjunto cabe sería una cuenta incompleta.
 *
 * El presupuesto extremo a extremo es un problema abierto y se trata aparte.
 * Lo que sí depende de esta constante es que la verificación no se eternice, y
 * eso está probado por comportamiento en `telegram.test.ts`.
 */
export const TELEGRAM_MEMBERSHIP_TIMEOUT_MS = 3_000;

/**
 * Un botón: SOLO texto y `callback_data`.
 *
 * Telegram admite muchos más campos —`url`, `web_app`, `switch_inline_query`,
 * `pay`— y ninguno hace falta. Dejarlos fuera del tipo no es minimalismo: un
 * botón `url` en el aviso del mostrador sería un enlace pulsable por error, y
 * `switch_inline_query` reenvía contenido a otro chat. Lo que no se puede
 * expresar no se puede mandar por descuido.
 */
export interface TelegramInlineButton {
  text: string;
  /** Cadena opaca para este transporte. Máximo 64 bytes UTF-8. */
  callbackData: string;
}

/** Filas de botones. Un array VACÍO quita el teclado: es el marcador oficial. */
export interface TelegramInlineKeyboard {
  inlineKeyboard: readonly (readonly TelegramInlineButton[])[];
}

const SIN_BOTONES: readonly (readonly TelegramInlineButton[])[] = Object.freeze([]);

/**
 * El teclado que no existe: así se quitan los botones de un mensaje ya enviado.
 *
 * Se nombra en vez de escribir `{ inlineKeyboard: [] }` en cada sitio porque a
 * mitad de una llamada eso parece un olvido, y esto dice lo que hace.
 */
export const TELEGRAM_KEYBOARD_REMOVED: TelegramInlineKeyboard = Object.freeze({
  inlineKeyboard: SIN_BOTONES,
});

/** La forma EXACTA que viaja a Telegram. No entra nada más. */
interface SerializedInlineKeyboard {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
}

const UTF8 = new TextEncoder();

/**
 * Traduce el teclado al formato de Telegram, o `null` si no es utilizable.
 *
 * Construye objetos NUEVOS con exactamente dos campos por botón. No copia el
 * que le dan ni lo extiende: aunque llegara uno con `url` o `pay` —TypeScript
 * solo caza los campos de más en literales, no en un valor que ya existía— no
 * hay camino por el que puedan acabar en la petición.
 *
 * `[]` se acepta y significa «quita el teclado». `[[]]` se rechaza: no
 * significa nada, y dejarlo pasar mandaría un mensaje sin los botones que quien
 * llama cree haber puesto, sin que nada fallara.
 */
function serializeInlineKeyboard(
  keyboard: TelegramInlineKeyboard,
): SerializedInlineKeyboard | null {
  const filas: unknown = (keyboard as { inlineKeyboard?: unknown } | null)?.inlineKeyboard;
  if (!Array.isArray(filas)) return null;

  const salida: SerializedInlineKeyboard['inline_keyboard'] = [];

  for (const filaCruda of filas as unknown[]) {
    if (!Array.isArray(filaCruda) || filaCruda.length === 0) return null;

    const botones: Array<{ text: string; callback_data: string }> = [];
    for (const crudo of filaCruda as unknown[]) {
      if (typeof crudo !== 'object' || crudo === null) return null;
      const b = crudo as { text?: unknown; callbackData?: unknown };

      const text = typeof b.text === 'string' ? b.text.trim() : '';
      // El dato NO se recorta: es opaco, y recortarlo lo corrompería.
      const data = typeof b.callbackData === 'string' ? b.callbackData : '';

      if (text === '' || data === '') return null;
      if (UTF8.encode(data).length > TELEGRAM_CALLBACK_DATA_MAX_BYTES) return null;

      botones.push({ text, callback_data: data });
    }
    salida.push(botones);
  }

  return { inline_keyboard: salida };
}

/** ¿Es un `message_id` de Telegram? Entero positivo y representable. */
function isValidMessageId(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/**
 * Recorta el texto de `answerCallbackQuery` al tope de Telegram.
 *
 * Se NORMALIZA en vez de rechazar, y la diferencia importa: este texto es la
 * única forma de parar el reloj que gira en el cliente de quien pulsó. Un
 * rechazo dejaría el botón girando hasta que Telegram se cansara; un aviso
 * recortado se lee igual de bien.
 *
 * El corte respeta los pares sustitutos: partir un emoji por la mitad produce
 * un carácter de reemplazo justo al final del mensaje.
 */
export function fitCallbackAnswerText(text: string): string {
  if (text.length <= TELEGRAM_CALLBACK_ANSWER_MAX_CHARS) return text;
  const corte = text.slice(0, TELEGRAM_CALLBACK_ANSWER_MAX_CHARS);
  const ultimo = corte.charCodeAt(corte.length - 1);
  const esMitadDeUnPar = ultimo >= 0xd800 && ultimo <= 0xdbff;
  return esMitadDeUnPar ? corte.slice(0, -1) : corte;
}

/**
 * Lo que el transporte necesita del `fetch` para texto Y multipart.
 *
 * `body` admite las dos formas porque el mismo emisor manda las dos, y un tipo
 * por cada una obligaría a un cast en el punto donde más importa no tenerlo.
 */
export type TelegramMediaFetch = (
  url: string,
  init: {
    method: 'POST';
    headers?: Record<string, string>;
    body: string | FormData;
    signal: AbortSignal;
  },
) => Promise<TelegramResponse>;

export interface TelegramMediaDeps {
  fetch?: TelegramMediaFetch;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface TelegramMediaInput {
  /** Texto que acompaña al archivo. Quien llama garantiza el tope de 1024. */
  caption: string;
  bytes: Uint8Array;
  filename: string;
  mimeType: string;
  /**
   * Teclado opcional (6D.3.A).
   *
   * Va en el MISMO objeto que el archivo a propósito. La cadena de degradación
   * pasa este objeto entero de `sendPhoto` a `sendDocument`, así que el teclado
   * la acompaña sin que nadie tenga que acordarse de volver a pasarlo — y
   * «acordarse» es exactamente como se pierden los botones en el segundo salto.
   *
   * Ausente ⇒ la petición es la de siempre, byte a byte.
   */
  replyMarkup?: TelegramInlineKeyboard;
}

/**
 * Envío de texto Y de archivos.
 *
 * Se declara aparte de `AlertSender` a propósito: las alertas técnicas (0007)
 * solo mandan texto y no deben heredar una superficie que no usan ni un
 * transporte que puede subir 8 MB. `AlertSender` queda EXACTAMENTE como estaba.
 */
export interface TelegramMediaSender {
  /**
   * El teclado va de TERCERO y no dentro de un objeto de opciones porque el
   * consumidor actual llama `sendText(texto, techo)` y esa forma no puede
   * cambiar en esta subfase. Un parámetro opcional al final no la toca.
   */
  sendText(
    text: string,
    timeoutMs?: number,
    replyMarkup?: TelegramInlineKeyboard,
  ): Promise<TelegramOutcome>;
  /** JPEG, PNG y WEBP. Telegram recomprime y descarta metadatos. */
  sendPhoto(input: TelegramMediaInput, timeoutMs?: number): Promise<TelegramOutcome>;
  /** PDF y GIF: se conservan tal cual, sin recompresión ni animación. */
  sendDocument(input: TelegramMediaInput, timeoutMs?: number): Promise<TelegramOutcome>;
}

/**
 * Techo efectivo de UN envío (Fase 6D.2F.5D.9L.2).
 *
 * El `timeoutMs` por llamada solo puede ACORTAR el de la configuración, nunca
 * alargarlo. La dirección no es un detalle: quien llama lo calcula desde lo que
 * le queda de invocación, y si pudiera subirlo, un cálculo optimista arriba se
 * convertiría aquí en una petición que sobrevive a la propia invocación.
 *
 * Un valor no finito o no positivo se ignora en vez de anular el envío: esta
 * función decide CUÁNTO se espera, no SI se envía. Esa decisión es de quien
 * llama, y mezclarlas escondería un «no se envió» dentro del transporte.
 */
function effectiveTimeoutMs(configuredMs: number, requestedMs: number | undefined): number {
  if (requestedMs === undefined || !Number.isFinite(requestedMs) || requestedMs <= 0) {
    return configuredMs;
  }
  return Math.min(configuredMs, requestedMs);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Traduce una respuesta HTTP de Telegram al desenlace clasificado.
 *
 * Una sola implementación para texto y para medios: si divergieran, un 429 de
 * `sendPhoto` podría acabar clasificado como permanente y el fallback mandaría
 * un segundo mensaje por algo que solo hacía falta reintentar.
 */
async function classifyTelegramResponse(res: TelegramResponse): Promise<TelegramOutcome> {
  const status = res.status;

  if (status === 200) {
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return { kind: 'invalid' };
    }
    const rec = asRecord(body);
    if (rec && rec.ok === true) return { kind: 'sent' };
    return { kind: 'invalid' };
  }

  if (status === 429) {
    let retryAfter: number | undefined;
    try {
      const rec = asRecord(await res.json());
      const params = rec ? asRecord(rec.parameters) : null;
      const ra = params?.retry_after;
      if (typeof ra === 'number' && Number.isFinite(ra) && ra >= 0 && ra <= 86400) {
        retryAfter = Math.floor(ra);
      }
    } catch {
      // sin retry_after válido: se reprograma con el backoff por defecto
    }
    return { kind: 'rate_limited', retryAfterSeconds: retryAfter };
  }

  if (status >= 400 && status <= 499) return { kind: 'permanent', code: `http_${status}` };
  if (status >= 500 && status <= 599) return { kind: 'transient', code: `http_${status}` };
  // Cualquier otro estado inesperado: ilegible, no marcar enviada.
  return { kind: 'invalid' };
}

/**
 * Un POST con cuerpo JSON, con su timeout y su clasificación (6D.3.A).
 *
 * Lo usan SOLO las operaciones nuevas. `send` y `sendText` se quedan como
 * estaban: reescribirlas para pasar por aquí no cambiaría lo que mandan, pero
 * metería en el diff de esta subfase las dos funciones que hoy sostienen todas
 * las alertas en producción.
 */
async function postJson(
  url: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
  io: {
    fetch: TelegramMediaFetch;
    setTimer: (cb: () => void, ms: number) => unknown;
    clearTimer: (handle: unknown) => void;
  },
): Promise<TelegramOutcome> {
  const controller = new AbortController();
  const timer = io.setTimer(() => controller.abort(), timeoutMs);

  let res: TelegramResponse;
  try {
    res = await io.fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch {
    io.clearTimer(timer);
    return { kind: 'transient', code: controller.signal.aborted ? 'timeout' : 'network_error' };
  }
  io.clearTimer(timer);

  return classifyTelegramResponse(res);
}

/**
 * Crea un `AlertSender` respaldado por Telegram. `fetch` es inyectable para
 * pruebas sin red. Con token o chat_id vacíos devuelve `permanent` SIN hacer fetch.
 */
export function createTelegramAlertSender(
  config: TelegramConfig,
  deps: TelegramDeps = {},
): AlertSender {
  const doFetch = deps.fetch ?? ((url, init) => fetch(url, init) as unknown as Promise<TelegramResponse>);
  const setTimer = deps.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    async send(text: string): Promise<TelegramOutcome> {
      const token = (config.botToken ?? '').trim();
      const chatId = (config.chatId ?? '').trim();
      // Sin credenciales: fallo local seguro, CERO fetch.
      if (token === '' || chatId === '') {
        return { kind: 'permanent', code: 'config_missing' };
      }

      const controller = new AbortController();
      const timer = setTimer(() => controller.abort(), timeoutMs);

      let res: TelegramResponse;
      try {
        res = await doFetch(`${baseUrl}/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
          signal: controller.signal,
        });
      } catch {
        clearTimer(timer);
        // Timeout o error de red: transitorio.
        return { kind: controller.signal.aborted ? 'transient' : 'transient', code: controller.signal.aborted ? 'timeout' : 'network_error' };
      }
      clearTimer(timer);

      return classifyTelegramResponse(res);
    },
  };
}

/**
 * Crea un emisor capaz de mandar texto Y archivos (Fase 6D.2F.5D.9L.2).
 *
 * ── Sin dependencias nuevas ────────────────────────────────────────────────
 *
 * `FormData`, `Blob` y `fetch` son nativos del runtime de Node del proyecto. Un
 * cliente HTTP con soporte multipart no aporta nada que estas tres no den ya, y
 * añadiría superficie a una ruta que sube archivos de clientes.
 *
 * ── El archivo NUNCA viaja por URL ─────────────────────────────────────────
 *
 * Telegram admite pasar una URL en vez del archivo, y sería más barato. No se
 * usa: la URL de un comprobante es una credencial de acceso al archivo de un
 * cliente, y darla a un tercero es publicarla. Van los bytes.
 */
export function createTelegramMediaSender(
  config: TelegramConfig,
  deps: TelegramMediaDeps = {},
): TelegramMediaSender {
  const doFetch =
    deps.fetch ?? ((url, init) => fetch(url, init) as unknown as Promise<TelegramResponse>);
  const setTimer = deps.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = config.timeoutMs ?? TELEGRAM_MEDIA_TIMEOUT_MS;

  function credentials(): { token: string; chatId: string } | null {
    const token = (config.botToken ?? '').trim();
    const chatId = (config.chatId ?? '').trim();
    return token === '' || chatId === '' ? null : { token, chatId };
  }

  async function post(
    method: 'sendPhoto' | 'sendDocument',
    field: 'photo' | 'document',
    input: TelegramMediaInput,
    requestedTimeoutMs?: number,
  ): Promise<TelegramOutcome> {
    const creds = credentials();
    // Sin credenciales: fallo local seguro, CERO fetch y CERO bytes en memoria.
    if (creds === null) return { kind: 'permanent', code: 'config_missing' };

    // El teclado se valida ANTES de construir el FormData: un teclado mal
    // formado no puede costar la copia de 8 MB de un comprobante.
    let markup: SerializedInlineKeyboard | null = null;
    if (input.replyMarkup !== undefined) {
      markup = serializeInlineKeyboard(input.replyMarkup);
      if (markup === null) return { kind: 'permanent', code: 'invalid_reply_markup' };
    }

    const form = new FormData();
    form.set('chat_id', creds.chatId);
    if (input.caption !== '') form.set('caption', input.caption);
    // En multipart `reply_markup` viaja como CADENA JSON: es lo que exige la
    // API, y es la razón de que el serializador devuelva un objeto plano.
    if (markup !== null) form.set('reply_markup', JSON.stringify(markup));
    // `Blob` sobre una copia de los bytes: `Uint8Array` puede ser una vista de un
    // buffer mayor, y pasarlo tal cual subiría de más.
    form.set(
      field,
      new Blob([input.bytes.slice()], { type: input.mimeType }),
      input.filename,
    );

    const controller = new AbortController();
    const timer = setTimer(() => controller.abort(), effectiveTimeoutMs(timeoutMs, requestedTimeoutMs));

    let res: TelegramResponse;
    try {
      res = await doFetch(`${baseUrl}/bot${creds.token}/${method}`, {
        method: 'POST',
        // Sin `Content-Type` a mano: el runtime le pone su boundary al FormData.
        body: form,
        signal: controller.signal,
      });
    } catch {
      clearTimer(timer);
      // DESCONOCIDO, no fallido: el cuerpo pudo llegar entero antes del corte.
      // Quien llama NO puede mandar un segundo mensaje tras esto.
      return { kind: 'transient', code: controller.signal.aborted ? 'timeout' : 'network_error' };
    }
    clearTimer(timer);

    return classifyTelegramResponse(res);
  }

  return {
    async sendText(
      text: string,
      requestedTimeoutMs?: number,
      replyMarkup?: TelegramInlineKeyboard,
    ): Promise<TelegramOutcome> {
      const creds = credentials();
      if (creds === null) return { kind: 'permanent', code: 'config_missing' };

      let markup: SerializedInlineKeyboard | null = null;
      if (replyMarkup !== undefined) {
        markup = serializeInlineKeyboard(replyMarkup);
        if (markup === null) return { kind: 'permanent', code: 'invalid_reply_markup' };
      }

      const controller = new AbortController();
      const timer = setTimer(
        () => controller.abort(),
        effectiveTimeoutMs(timeoutMs, requestedTimeoutMs),
      );

      let res: TelegramResponse;
      try {
        res = await doFetch(`${baseUrl}/bot${creds.token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // Sin teclado el `spread` no añade nada y el cuerpo queda EXACTAMENTE
          // como antes de esta subfase, clave por clave y en el mismo orden.
          body: JSON.stringify({
            chat_id: creds.chatId,
            text,
            disable_web_page_preview: true,
            ...(markup !== null ? { reply_markup: markup } : {}),
          }),
          signal: controller.signal,
        });
      } catch {
        clearTimer(timer);
        return { kind: 'transient', code: controller.signal.aborted ? 'timeout' : 'network_error' };
      }
      clearTimer(timer);

      return classifyTelegramResponse(res);
    },

    sendPhoto: (input, requestedTimeoutMs) =>
      post('sendPhoto', 'photo', input, requestedTimeoutMs),
    sendDocument: (input, requestedTimeoutMs) =>
      post('sendDocument', 'document', input, requestedTimeoutMs),
  };
}


// ── EDICIÓN Y RESPUESTA A CALLBACKS (Fase 6D.3.A) ───────────────────────────

/**
 * Las cuatro operaciones que necesita un mensaje con botones DESPUÉS de
 * enviarlo. Interfaz aparte por el mismo motivo que `TelegramMediaSender` se
 * separó de `AlertSender`: quien contesta un callback no necesita —ni debe
 * heredar— un transporte capaz de subir 8 MB.
 *
 * El `chat_id` NO es parámetro de ninguna: sale de la configuración, igual que
 * en `sendPhoto`. Así un mensaje solo puede editarse en el chat configurado, y
 * el escalón que compara el chat entrante con el nuestro deja de poder saltarse
 * por un descuido de cableado.
 */
export interface TelegramCallbackSender {
  /** Mensaje con archivo adjunto: su texto es un `caption`. */
  editMessageCaption(
    input: TelegramEditCaptionInput,
    timeoutMs?: number,
  ): Promise<TelegramOutcome>;
  /** Mensaje de solo texto: el de la degradación final. */
  editMessageText(input: TelegramEditTextInput, timeoutMs?: number): Promise<TelegramOutcome>;
  /** Cambia SOLO los botones y deja el contenido intacto. */
  editMessageReplyMarkup(
    input: TelegramEditReplyMarkupInput,
    timeoutMs?: number,
  ): Promise<TelegramOutcome>;
  /** Para el reloj que gira en el cliente de quien pulsó. */
  answerCallbackQuery(
    input: TelegramAnswerCallbackInput,
    timeoutMs?: number,
  ): Promise<TelegramOutcome>;
}

export interface TelegramEditCaptionInput {
  messageId: number;
  /**
   * Puede ir vacío: Telegram lo admite y significa quitar el caption.
   *
   * EL TOPE DE 1024 LO GARANTIZA QUIEN LLAMA (`TELEGRAM_CAPTION_MAX_CHARS`).
   * El transporte no lo valida ni lo recorta, igual que `sendPhoto`.
   *
   * Pasarse no degrada con elegancia: Telegram responde 400, aquí sale como
   * `permanent` y la edición NO ocurre. En la subfase C eso significa que la
   * decisión queda invisible en el grupo aunque esté escrita en la base.
   *
   * Por eso la subfase C tiene que pasar el caption por `fitCaption` DESPUÉS de
   * añadirle el estado y la advertencia de WhatsApp, nunca antes: lo que se
   * añade al final es justo lo que puede desbordar el tope.
   */
  caption: string;
  /**
   * OJO con omitirlo: en una edición, Telegram interpreta la ausencia de
   * `reply_markup` como «quita el teclado». Para quitarlo a propósito, pasa
   * `TELEGRAM_KEYBOARD_REMOVED` y que se lea en el sitio de la llamada.
   */
  replyMarkup?: TelegramInlineKeyboard;
}

export interface TelegramEditTextInput {
  messageId: number;
  /**
   * No puede ir vacío: Telegram rechaza un mensaje sin texto.
   *
   * EL TOPE DE 4096 LO GARANTIZA QUIEN LLAMA. El transporte no valida ni
   * recorta, y el modo de fallo es el mismo que el del caption: pasarse es un
   * 400, la edición no ocurre, y la subfase C debe recortar antes de llamar.
   */
  text: string;
  replyMarkup?: TelegramInlineKeyboard;
}

export interface TelegramEditReplyMarkupInput {
  messageId: number;
  /** Obligatorio: es lo único que hace esta llamada. */
  replyMarkup: TelegramInlineKeyboard;
}

export interface TelegramAnswerCallbackInput {
  /** Identificador OPACO de Telegram. Se manda tal cual; no se transforma. */
  callbackQueryId: string;
  /** Se recorta al tope de Telegram; nunca hace fallar la respuesta. */
  text?: string;
  /** `true` = modal que hay que cerrar. Ausente o `false` = aviso pasajero. */
  showAlert?: boolean;
}

/**
 * ¿Es un `callback_query_id` utilizable?
 *
 * Dos condiciones y ninguna más: que sea cadena y que no esté vacía.
 *
 * La versión anterior le ponía además un tope de 64 caracteres y prohibía los
 * espacios. Las dos reglas eran INVENTADAS. La Bot API documenta
 * `CallbackQuery.id` como `String` sin máximo; el 64 es el tope de
 * `callback_data`, un campo distinto, y colarse de uno a otro es exactamente el
 * error que se cometió.
 *
 * El precio de aquella cota no era teórico: un id que no pasara el filtro se
 * quedaba sin respuesta, y sin respuesta el reloj sigue girando en el cliente
 * de quien pulsó. Poner una regla propia sobre lo que emite la fuente de verdad
 * solo puede convertir un formato nuevo en un fallo nuestro.
 *
 * El valor es OPACO: no se recorta, no se normaliza y se manda tal cual llegó.
 */
function isValidCallbackQueryId(value: string): boolean {
  return typeof value === 'string' && value !== '';
}

/**
 * Crea el emisor de operaciones de callback (Fase 6D.3.A).
 *
 * Comparte con los otros dos emisores lo que ya estaba probado: el mismo
 * `credentials()` fail-closed, el mismo `effectiveTimeoutMs` —un techo por
 * llamada solo puede ACORTAR—, y la misma `classifyTelegramResponse`, así que
 * un 429 aquí es `rate_limited` y no un rechazo permanente.
 *
 * Ninguna de las cuatro devuelve nada de Telegram salvo el desenlace
 * clasificado. En particular NO devuelve el `message_id`: esta fase no lo
 * persiste, y no hacen falta porque el propio callback trae el mensaje.
 */
export function createTelegramCallbackSender(
  config: TelegramConfig,
  deps: TelegramMediaDeps = {},
): TelegramCallbackSender {
  const doFetch =
    deps.fetch ?? ((url, init) => fetch(url, init) as unknown as Promise<TelegramResponse>);
  const io = {
    fetch: doFetch,
    setTimer: deps.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms)),
    clearTimer:
      deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>)),
  };
  const baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = config.timeoutMs ?? TELEGRAM_CALLBACK_TIMEOUT_MS;

  function credentials(): { token: string; chatId: string } | null {
    const token = (config.botToken ?? '').trim();
    const chatId = (config.chatId ?? '').trim();
    return token === '' || chatId === '' ? null : { token, chatId };
  }

  /**
   * Todo lo común a las tres ediciones: credenciales, `message_id` y teclado.
   *
   * Devuelve el error YA clasificado o los datos listos. Los tres códigos son
   * constantes de una lista cerrada: ninguno lleva el valor que lo provocó, así
   * que un `callback_data` o un chat no pueden salir por un mensaje de error.
   */
  function preparar(
    messageId: number,
    replyMarkup: TelegramInlineKeyboard | undefined,
    markupObligatorio: boolean,
  ):
    | { ok: true; chatId: string; token: string; markup: SerializedInlineKeyboard | null }
    | { ok: false; outcome: TelegramOutcome } {
    const creds = credentials();
    if (creds === null) {
      return { ok: false, outcome: { kind: 'permanent', code: 'config_missing' } };
    }
    if (!isValidMessageId(messageId)) {
      return { ok: false, outcome: { kind: 'permanent', code: 'invalid_message_id' } };
    }

    let markup: SerializedInlineKeyboard | null = null;
    if (replyMarkup !== undefined) {
      markup = serializeInlineKeyboard(replyMarkup);
      if (markup === null) {
        return { ok: false, outcome: { kind: 'permanent', code: 'invalid_reply_markup' } };
      }
    } else if (markupObligatorio) {
      return { ok: false, outcome: { kind: 'permanent', code: 'invalid_reply_markup' } };
    }

    return { ok: true, chatId: creds.chatId, token: creds.token, markup };
  }

  return {
    async editMessageCaption(input, requestedTimeoutMs) {
      const p = preparar(input.messageId, input.replyMarkup, false);
      if (!p.ok) return p.outcome;

      return postJson(
        `${baseUrl}/bot${p.token}/editMessageCaption`,
        {
          chat_id: p.chatId,
          message_id: input.messageId,
          caption: input.caption,
          ...(p.markup !== null ? { reply_markup: p.markup } : {}),
        },
        effectiveTimeoutMs(timeoutMs, requestedTimeoutMs),
        io,
      );
    },

    async editMessageText(input, requestedTimeoutMs) {
      const p = preparar(input.messageId, input.replyMarkup, false);
      if (!p.ok) return p.outcome;
      // Telegram rechaza un texto vacío. Se para aquí para que el desenlace sea
      // el mismo con y sin red, en vez de un `http_400` que parece de Telegram.
      if (input.text.trim() === '') return { kind: 'permanent', code: 'invalid_text' };

      return postJson(
        `${baseUrl}/bot${p.token}/editMessageText`,
        {
          chat_id: p.chatId,
          message_id: input.messageId,
          text: input.text,
          // Bot API 7.0 sustituyó `disable_web_page_preview` por esto. Se
          // estrena aquí porque esta función es NUEVA: no hay compatibilidad
          // que preservar, adoptar el campo moderno no tiene riesgo —la API es
          // del lado servidor y siempre está al día— y copiar el obsoleto solo
          // habría propagado la deuda. `sendText` se queda como está: es
          // preexistente y su cuerpo no puede cambiar.
          link_preview_options: { is_disabled: true },
          ...(p.markup !== null ? { reply_markup: p.markup } : {}),
        },
        effectiveTimeoutMs(timeoutMs, requestedTimeoutMs),
        io,
      );
    },

    async editMessageReplyMarkup(input, requestedTimeoutMs) {
      const p = preparar(input.messageId, input.replyMarkup, true);
      if (!p.ok) return p.outcome;

      return postJson(
        `${baseUrl}/bot${p.token}/editMessageReplyMarkup`,
        {
          chat_id: p.chatId,
          message_id: input.messageId,
          reply_markup: p.markup,
        },
        effectiveTimeoutMs(timeoutMs, requestedTimeoutMs),
        io,
      );
    },

    async answerCallbackQuery(input, requestedTimeoutMs) {
      const creds = credentials();
      if (creds === null) return { kind: 'permanent', code: 'config_missing' };

      // Sin `trim` y sin `?? ''`: el id viaja EXACTAMENTE como llegó. Un
      // `undefined` no es cadena y lo rechaza la propia comprobación.
      const id = input.callbackQueryId;
      if (!isValidCallbackQueryId(id)) {
        return { kind: 'permanent', code: 'invalid_callback_query_id' };
      }

      const texto = input.text === undefined ? '' : fitCallbackAnswerText(input.text);

      return postJson(
        `${baseUrl}/bot${creds.token}/answerCallbackQuery`,
        {
          callback_query_id: id,
          // Los dos opcionales se OMITEN cuando no aportan: un `text: ''` y un
          // `show_alert: false` son los valores por defecto de Telegram, y
          // mandarlos solo engorda el cuerpo y el diff de las pruebas.
          ...(texto !== '' ? { text: texto } : {}),
          ...(input.showAlert === true ? { show_alert: true } : {}),
        },
        effectiveTimeoutMs(timeoutMs, requestedTimeoutMs),
        io,
      );
    },
  };
}

// ── MEMBRESÍA DEL SUPERGRUPO (Fase 6D.3.E) ──────────────────────────────────

/**
 * Los estados de `ChatMember` que significan «está dentro AHORA».
 *
 * `restricted` está en la lista pero NO autoriza por sí solo: un usuario
 * silenciado sigue siendo miembro, y uno que se fue mientras tenía una
 * restricción activa conserva ese mismo `status` con `is_member: false`. El
 * campo que separa los dos casos es `is_member`, no el estado.
 */
export type TelegramMemberStatus = 'creator' | 'administrator' | 'member' | 'restricted';

/**
 * Pertenencia YA clasificada y saneada. Nunca lleva nada del cuerpo de Telegram.
 *
 * Los tres casos son DISTINTOS a propósito, y confundirlos es el fallo que este
 * tipo existe para impedir:
 *
 *   member       Telegram respondió y dice que sí.
 *   not_member   Telegram respondió y dice que no. Rechazo VERIFICADO.
 *   unverified   no lo sabemos. Ni autoriza ni afirma que la persona esté fuera.
 *
 * Un error de red es `unverified`, jamás `member`. Y tampoco `not_member`: a
 * quien no pudimos verificar no se le dice que no pertenece al grupo, porque
 * probablemente sí pertenece y el problema es nuestro.
 */
export type TelegramMembership =
  | { kind: 'member'; status: TelegramMemberStatus }
  | {
      kind: 'not_member';
      /** Vocabulario CERRADO. Nunca el `status` crudo que vino en la respuesta. */
      reason: 'left' | 'kicked' | 'restricted_not_member' | 'unknown_status';
    }
  | { kind: 'unverified'; code: string };

export interface TelegramMembershipChecker {
  /**
   * ¿Pertenece esta persona al chat CONFIGURADO?
   *
   * El `chat_id` no es parámetro: sale de la configuración, igual que en el
   * emisor de callbacks. Así la pregunta no se puede hacer sobre un chat que
   * venga en el update, que es exactamente la forma de que alguien se autorice
   * a sí mismo desde un grupo suyo.
   */
  check(userId: number, timeoutMs?: number): Promise<TelegramMembership>;
}

/**
 * Traduce el cuerpo de `getChatMember` al veredicto saneado.
 *
 * PRIVADA a propósito: la única forma de llegar aquí es haber hecho la consulta
 * de verdad. Exportarla permitiría a otro módulo «clasificar» un objeto que se
 * inventó él mismo, y eso es una autorización sin Telegram de por medio.
 *
 * Un `status` que no conocemos se trata como NO miembro —fail-closed—, y se
 * registra como `unknown_status` sin copiar la cadena recibida: un valor nuevo
 * de Telegram no tiene por qué acabar en nuestros logs.
 */
function classifyChatMember(body: unknown): TelegramMembership {
  const raiz = asRecord(body);
  if (raiz === null || raiz.ok !== true) return { kind: 'unverified', code: 'not_ok' };

  const miembro = asRecord(raiz.result);
  if (miembro === null) return { kind: 'unverified', code: 'unreadable' };

  const status = miembro.status;
  if (typeof status !== 'string') return { kind: 'unverified', code: 'unreadable' };

  if (status === 'creator' || status === 'administrator' || status === 'member') {
    return { kind: 'member', status };
  }

  // El único estado ambiguo de la API: mismo `status` para dentro y para fuera.
  if (status === 'restricted') {
    return miembro.is_member === true
      ? { kind: 'member', status: 'restricted' }
      : { kind: 'not_member', reason: 'restricted_not_member' };
  }

  if (status === 'left') return { kind: 'not_member', reason: 'left' };
  if (status === 'kicked') return { kind: 'not_member', reason: 'kicked' };
  return { kind: 'not_member', reason: 'unknown_status' };
}

/**
 * Crea el verificador de membresía (Fase 6D.3.E).
 *
 * Comparte con los otros emisores exactamente lo que ya estaba probado: el
 * mismo fail-closed sin credenciales, el mismo `effectiveTimeoutMs` y la misma
 * `classifyTelegramResponse`, de modo que un 429 aquí no se confunde con un
 * rechazo permanente ni con una respuesta de Telegram que diga que no.
 *
 * La diferencia con los demás: aquí SÍ hace falta el cuerpo de la respuesta, no
 * solo su desenlace. Por eso el 200 se lee aparte y todo lo que no es 200 se
 * delega en la clasificación de siempre, que en esta superficie colapsa entera
 * a `unverified`: sea 403, 429 o 500, lo que no sabemos no autoriza.
 */
export function createTelegramMembershipChecker(
  config: TelegramConfig,
  deps: TelegramMediaDeps = {},
): TelegramMembershipChecker {
  const doFetch =
    deps.fetch ?? ((url, init) => fetch(url, init) as unknown as Promise<TelegramResponse>);
  const setTimer = deps.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimer =
    deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = config.timeoutMs ?? TELEGRAM_MEMBERSHIP_TIMEOUT_MS;

  return {
    async check(userId, requestedTimeoutMs): Promise<TelegramMembership> {
      const token = (config.botToken ?? '').trim();
      const chatId = (config.chatId ?? '').trim();
      // Sin credenciales: fallo local seguro, CERO fetch. Y `unverified`, no
      // `not_member`: que a nosotros nos falte una variable no dice nada sobre
      // si esa persona está en el grupo.
      if (token === '' || chatId === '') return { kind: 'unverified', code: 'config_missing' };

      // El id ya viene validado por el parseo del update. Se vuelve a mirar
      // porque de aquí sale un cuerpo HTTP: un `NaN` acabaría serializado como
      // `null` y Telegram respondería sobre otra cosa.
      if (!Number.isSafeInteger(userId) || userId <= 0) {
        return { kind: 'unverified', code: 'invalid_user_id' };
      }

      const controller = new AbortController();
      const timer = setTimer(
        () => controller.abort(),
        effectiveTimeoutMs(timeoutMs, requestedTimeoutMs),
      );

      let res: TelegramResponse;
      try {
        // La URL lleva SOLO base y token. El usuario va en el cuerpo JSON:
        // nada de lo que llega en el callback se concatena a una ruta.
        res = await doFetch(`${baseUrl}/bot${token}/getChatMember`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, user_id: userId }),
          signal: controller.signal,
        });
      } catch {
        clearTimer(timer);
        return {
          kind: 'unverified',
          code: controller.signal.aborted ? 'timeout' : 'network_error',
        };
      }
      clearTimer(timer);

      if (res.status !== 200) {
        const outcome = await classifyTelegramResponse(res);
        return {
          kind: 'unverified',
          code:
            outcome.kind === 'permanent' || outcome.kind === 'transient'
              ? outcome.code
              : outcome.kind,
        };
      }

      let body: unknown;
      try {
        body = await res.json();
      } catch {
        return { kind: 'unverified', code: 'unreadable' };
      }

      return classifyChatMember(body);
    },
  };
}
