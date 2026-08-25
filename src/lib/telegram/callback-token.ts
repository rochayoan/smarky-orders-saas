import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * EL TOKEN QUE VIAJA EN UN BOTÓN (Fase 6D.3.C) — lógica pura.
 *
 * Telegram da 64 BYTES para `callback_data` y ni uno más. Ahí tiene que caber
 * qué se pulsó, sobre qué intento, y una prueba de que el botón lo escribimos
 * nosotros. Este módulo hace exactamente eso y nada más: no lee entorno, no
 * conoce Supabase y no sabe qué es un pago.
 *
 * ── Qué protege la firma, y qué NO ──────────────────────────────────────────
 *
 * `base64url` NO es cifrado. Un miembro del grupo con un cliente modificado
 * puede leer el `callback_data` de un botón y decodificar el `attempt_id`. Se
 * acepta porque ese UUID es un handle, no una autorización —lo mismo vale en el
 * panel, donde viaja al DOM— y porque quien decide se comprueba aparte, contra
 * una lista de usuarios.
 *
 * Lo que la firma sí da es esto: si el secreto del webhook se filtrara, quien
 * pudiera inyectar updates todavía necesitaría un SEGUNDO secreto para
 * referirse a un intento válido. Y, dentro de un mismo token, impide convertir
 * «pedir confirmación» en «confirmado» cambiando una letra, porque la acción
 * entra en el material firmado.
 */

/** Versión del formato. Cambiarla invalida todos los botones ya enviados. */
export const CALLBACK_TOKEN_VERSION = 'p1';

/**
 * Las cinco acciones. Minúscula = pedir confirmación; mayúscula = confirmar.
 *
 * La distinción de caja no es estética: `a` y `A` son dos entradas distintas
 * del HMAC, así que la firma de una nunca sirve para la otra.
 */
export const CALLBACK_ACTIONS = ['a', 'r', 'A', 'R', 'b'] as const;
export type CallbackAction = (typeof CALLBACK_ACTIONS)[number];

/** Tope de Telegram para `callback_data`, en BYTES UTF-8. */
export const CALLBACK_TOKEN_MAX_BYTES = 64;

/** Bytes de HMAC que se conservan. 128 bits sobran para un token de un botón. */
const SIGNATURE_BYTES = 16;

/** Un UUID en base64url sin relleno ocupa 22 caracteres. La firma también. */
const B64_UUID_CHARS = 22;
const B64_SIGNATURE_CHARS = 22;

/** Solo el alfabeto base64url. Sin `+`, sin `/`, sin `=`. */
const B64URL = /^[A-Za-z0-9_-]+$/;

/** UUID canónico con guiones. Se acepta en cualquier caja y se normaliza. */
const UUID_CANONICO =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const UTF8 = new TextEncoder();

function esAccion(value: string): value is CallbackAction {
  return (CALLBACK_ACTIONS as readonly string[]).includes(value);
}

/** El UUID como 16 bytes, o `null` si no es canónico. */
function uuidABytes(attemptId: string): Buffer | null {
  if (typeof attemptId !== 'string' || !UUID_CANONICO.test(attemptId)) return null;
  return Buffer.from(attemptId.replace(/-/g, '').toLowerCase(), 'hex');
}

/** Los 16 bytes de vuelta a UUID canónico en minúsculas. */
function bytesAUuid(bytes: Buffer): string {
  const hex = bytes.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

/**
 * Decodifica base64url EXIGIENDO forma canónica.
 *
 * `Buffer.from(s, 'base64url')` es indulgente: ignora caracteres que no
 * pertenecen al alfabeto y acepta relleno de más. Eso permitiría que dos
 * cadenas distintas decodificaran a los mismos bytes, y con ellas dos tokens
 * distintos con la misma firma válida. Se vuelve a codificar el resultado y se
 * exige que coincida, que es la única forma barata de cerrar esa puerta.
 */
function decodificarB64url(texto: string, bytesEsperados: number): Buffer | null {
  if (!B64URL.test(texto)) return null;
  const bytes = Buffer.from(texto, 'base64url');
  if (bytes.length !== bytesEsperados) return null;
  if (bytes.toString('base64url') !== texto) return null;
  return bytes;
}

/** El material que firma el HMAC: versión, acción y UUID. Nada más. */
function firmar(action: CallbackAction, uuidB64: string, secret: string): string {
  return createHmac('sha256', secret)
    .update(`${CALLBACK_TOKEN_VERSION}.${action}.${uuidB64}`, 'utf8')
    .digest()
    .subarray(0, SIGNATURE_BYTES)
    .toString('base64url');
}

/**
 * Construye el token de un botón, o `null` si la entrada no sirve.
 *
 *     p1.<acción>.<uuid 22>.<firma 22>      →  50 bytes
 *
 * Devuelve `null` en vez de lanzar: quien construye un teclado no debe tener
 * que envolver cada botón en un `try`.
 */
export function buildCallbackToken(
  action: CallbackAction,
  attemptId: string,
  secret: string,
): string | null {
  if (!esAccion(action)) return null;
  if (typeof secret !== 'string' || secret === '') return null;

  const bytes = uuidABytes(attemptId);
  if (bytes === null) return null;

  const uuidB64 = bytes.toString('base64url');
  const token = `${CALLBACK_TOKEN_VERSION}.${action}.${uuidB64}.${firmar(action, uuidB64, secret)}`;

  // Cinturón: si alguna vez el formato creciera, es mejor no mandar botón que
  // mandar uno que Telegram rechaza al enviarlo.
  return UTF8.encode(token).length <= CALLBACK_TOKEN_MAX_BYTES ? token : null;
}

export type CallbackTokenParse =
  | { ok: true; action: CallbackAction; attemptId: string }
  | { ok: false };

/** Un `null` de resultado, para no repetir el objeto en cada rechazo. */
const INVALIDO: CallbackTokenParse = { ok: false };

/**
 * Verifica un token y devuelve la acción y el UUID canónico.
 *
 * NUNCA lanza, ni siquiera con entrada hostil: todo lo que no encaje sale como
 * `{ ok: false }`, sin decir por qué. El motivo no se devuelve a propósito —
 * distinguir «firma mala» de «UUID mal formado» le diría a quien prueba tokens
 * a ciegas por dónde va bien.
 *
 * El UUID se RECONSTRUYE desde los bytes firmados; no se copia del token. Así
 * lo que se decide es siempre lo que se firmó.
 */
export function parseCallbackToken(token: unknown, secret: string): CallbackTokenParse {
  if (typeof token !== 'string' || token === '') return INVALIDO;
  if (typeof secret !== 'string' || secret === '') return INVALIDO;
  if (UTF8.encode(token).length > CALLBACK_TOKEN_MAX_BYTES) return INVALIDO;

  const partes = token.split('.');
  // Exactamente cuatro. Un segmento de más es un token distinto, no un token
  // con adorno: aceptarlo dejaría material sin firmar dentro del dato.
  if (partes.length !== 4) return INVALIDO;

  const [version, accion, uuidB64, firmaB64] = partes;
  if (version !== CALLBACK_TOKEN_VERSION) return INVALIDO;
  if (!esAccion(accion)) return INVALIDO;
  if (uuidB64.length !== B64_UUID_CHARS) return INVALIDO;
  if (firmaB64.length !== B64_SIGNATURE_CHARS) return INVALIDO;

  const uuidBytes = decodificarB64url(uuidB64, 16);
  if (uuidBytes === null) return INVALIDO;

  const recibida = decodificarB64url(firmaB64, SIGNATURE_BYTES);
  if (recibida === null) return INVALIDO;

  const esperada = Buffer.from(firmar(accion, uuidB64, secret), 'base64url');
  // Longitudes ya iguales por construcción; se comprueba igualmente porque
  // `timingSafeEqual` lanza si difieren y aquí no puede lanzar nada.
  if (esperada.length !== recibida.length) return INVALIDO;
  if (!timingSafeEqual(esperada, recibida)) return INVALIDO;

  return { ok: true, action: accion, attemptId: bytesAUuid(uuidBytes) };
}
