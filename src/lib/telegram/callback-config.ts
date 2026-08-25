/**
 * CONFIGURACIÓN DEL CALLBACK (Fase 6D.3.C) — lógica pura, fail-closed.
 *
 * ── Por qué es un módulo y no cuatro líneas dentro de la ruta ───────────────
 *
 * Porque decide QUIÉN puede mover dinero. La lista de usuarios, el mínimo del
 * secreto HMAC y el alfabeto que Telegram admite en el header son reglas de
 * seguridad con casos borde —espacios, duplicados, un elemento inválido entre
 * válidos— y enterradas en un handler no se pueden probar de una en una.
 *
 * No lee `process.env`: recibe el objeto ya validado por `env.ts`, que sigue
 * siendo el único sitio del proyecto que toca el entorno.
 *
 * ── Fail-closed de verdad ──────────────────────────────────────────────────
 *
 * Devuelve `null` ante cualquier defecto, y la ruta traduce ese `null` al mismo
 * 401 genérico que un secreto equivocado. Desde fuera no se distingue «falta
 * una variable» de «el secreto no coincide», que es justo lo que hay que evitar
 * decirle a quien está probando.
 */

/** Alfabeto que Telegram acepta en `secret_token` de `setWebhook`. */
const WEBHOOK_SECRET_OK = /^[A-Za-z0-9_-]{1,256}$/;

/**
 * Mínimo del secreto HMAC. REGLA NUESTRA, no un límite de Telegram.
 *
 * Telegram no interviene en `TELEGRAM_CALLBACK_SECRET`: no lo conoce y no lo
 * valida. Firma los botones que nosotros emitimos, así que su longitud es una
 * política de seguridad propia. 32 caracteres es el suelo por debajo del cual
 * un HMAC-SHA256 deja de aportar lo que se le pide.
 */
export const CALLBACK_SECRET_MIN_CHARS = 32;

/** Id de chat de Telegram: entero decimal, negativo en grupos y supergrupos. */
const CHAT_ID_OK = /^-?[0-9]{1,20}$/;

/** Entero decimal positivo, sin signo ni ceros a la izquierda de más. */
const USER_ID_OK = /^[0-9]{1,19}$/;

export interface CallbackConfig {
  botToken: string;
  /** Como CADENA: se compara con `String(chat.id)` y así no hay precisión que perder. */
  chatId: string;
  webhookSecret: string;
  callbackSecret: string;
  /** Deduplicada. Vacía es imposible: una lista vacía invalida la configuración. */
  allowedUserIds: ReadonlySet<number>;
}

/** Las variables que hacen falta. Se pide el objeto, nunca `process.env`. */
export interface CallbackEnv {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_CALLBACK_SECRET?: string;
  TELEGRAM_ALLOWED_USER_IDS?: string;
}

/**
 * Analiza la lista de usuarios autorizados.
 *
 * Admite espacios ALREDEDOR de cada elemento y nada más. Cada uno tiene que ser
 * un entero decimal positivo y representable en JavaScript.
 *
 * Un solo elemento inválido invalida la lista ENTERA, y no se descarta en
 * silencio. Una lista que se autolimpia es peor que ninguna: un dedo torcido al
 * escribir una coma dejaría autorizada a media plantilla sin que nada avisara.
 */
export function parseAllowedUserIds(raw: string | undefined): ReadonlySet<number> | null {
  if (typeof raw !== 'string') return null;
  const crudo = raw.trim();
  if (crudo === '') return null;

  const ids = new Set<number>();
  for (const parte of crudo.split(',')) {
    const texto = parte.trim();
    if (!USER_ID_OK.test(texto)) return null;

    const id = Number(texto);
    if (!Number.isSafeInteger(id) || id <= 0) return null;

    // El `Set` deduplica solo; repetir un id es redundante, no un error.
    ids.add(id);
  }

  return ids.size === 0 ? null : ids;
}

/**
 * Lee la configuración completa, o `null` si falta o no encaja cualquier pieza.
 *
 * Nada de lo que devuelve debe acabar en un log: son las cinco credenciales de
 * esta superficie juntas en un objeto.
 */
export function readCallbackConfig(env: CallbackEnv): CallbackConfig | null {
  const botToken = (env.TELEGRAM_BOT_TOKEN ?? '').trim();
  if (botToken === '') return null;

  const chatId = (env.TELEGRAM_CHAT_ID ?? '').trim();
  if (!CHAT_ID_OK.test(chatId)) return null;

  // El header viaja por HTTP y Telegram solo admite este alfabeto. Un valor
  // fuera de él haría que `setWebhook` lo rechazara y la ruta quedaría muerta
  // sin explicación, así que se detecta aquí y no en producción.
  const webhookSecret = env.TELEGRAM_WEBHOOK_SECRET ?? '';
  if (!WEBHOOK_SECRET_OK.test(webhookSecret)) return null;

  // NO se recorta ni se normaliza: es material criptográfico y un espacio
  // forma parte de la clave tanto como una letra.
  const callbackSecret = env.TELEGRAM_CALLBACK_SECRET ?? '';
  if (typeof callbackSecret !== 'string' || callbackSecret.length < CALLBACK_SECRET_MIN_CHARS) {
    return null;
  }

  // Independiente del bot token, siempre. Reutilizarlo ataría dos superficies
  // al mismo secreto: rotar una obligaría a rotar la otra, y el token del bot
  // se rota por motivos que no tienen nada que ver con firmar botones.
  if (callbackSecret === botToken) return null;
  if (callbackSecret === webhookSecret) return null;

  const allowedUserIds = parseAllowedUserIds(env.TELEGRAM_ALLOWED_USER_IDS);
  if (allowedUserIds === null) return null;

  return { botToken, chatId, webhookSecret, callbackSecret, allowedUserIds };
}
