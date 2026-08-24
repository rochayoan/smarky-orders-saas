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
}

/**
 * Envío de texto Y de archivos.
 *
 * Se declara aparte de `AlertSender` a propósito: las alertas técnicas (0007)
 * solo mandan texto y no deben heredar una superficie que no usan ni un
 * transporte que puede subir 8 MB. `AlertSender` queda EXACTAMENTE como estaba.
 */
export interface TelegramMediaSender {
  sendText(text: string, timeoutMs?: number): Promise<TelegramOutcome>;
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

    const form = new FormData();
    form.set('chat_id', creds.chatId);
    if (input.caption !== '') form.set('caption', input.caption);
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
    async sendText(text: string, requestedTimeoutMs?: number): Promise<TelegramOutcome> {
      const creds = credentials();
      if (creds === null) return { kind: 'permanent', code: 'config_missing' };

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
          body: JSON.stringify({
            chat_id: creds.chatId,
            text,
            disable_web_page_preview: true,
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
