/**
 * CONFIGURACIÓN DEL CALLBACK (Fase 6D.3.C) — lógica pura, fail-closed.
 *
 * ── Por qué es un módulo y no cuatro líneas dentro de la ruta ───────────────
 *
 * Porque decide si la superficie está ABIERTA. El mínimo del secreto HMAC, el
 * alfabeto que Telegram admite en el header y la independencia entre secretos
 * son reglas de seguridad con casos borde, y enterradas en un handler no se
 * pueden probar de una en una.
 *
 * ── Ya no dice QUIÉN puede decidir (6D.3.E) ────────────────────────────────
 *
 * Hasta la subfase D esto guardaba una lista de ids autorizados. La lista se
 * eliminó entera: quién puede decidir lo responde Telegram con la membresía
 * ACTUAL del supergrupo, en cada pulsación. Una lista en una variable de
 * entorno describe el grupo tal como era el día que alguien la escribió, y
 * quien se va del grupo seguía autorizado hasta que un humano se acordara.
 *
 * Lo que queda aquí decide si HAY superficie; quién la usa se pregunta después.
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

export interface CallbackConfig {
  botToken: string;
  /**
   * Como CADENA: se compara con `String(chat.id)` y así no hay precisión que perder.
   *
   * Es el chat del GRUPO, y desde 6D.3.E también el chat cuya membresía se
   * consulta. Nunca es el id de una persona: un `user_id` no es negativo y no
   * sale jamás de aquí, sino de `callback_query.from.id`.
   */
  chatId: string;
  webhookSecret: string;
  callbackSecret: string;
}

/** Las variables que hacen falta. Se pide el objeto, nunca `process.env`. */
export interface CallbackEnv {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_CALLBACK_SECRET?: string;
}

/**
 * Lee la configuración completa, o `null` si falta o no encaja cualquier pieza.
 *
 * Nada de lo que devuelve debe acabar en un log: son las cuatro credenciales de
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

  return { botToken, chatId, webhookSecret, callbackSecret };
}
