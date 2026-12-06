/**
 * Token de sesión de la CONSOLA de conversaciones — módulo PURO.
 *
 *     v1.<userId>.<tenantId>.<expMs>.<hmacHex>
 *
 * A diferencia de la cookie del panel (que solo firma una expiración), esta
 * firma QUIÉN es y DE QUÉ NEGOCIO. El tenant sale de aquí y de ningún otro
 * sitio: ninguna acción de la consola acepta un `tenant_id` del cliente.
 *
 * La firma no basta para autorizar: cada petición vuelve a comprobar en la
 * base que la membresía sigue existiendo y que el tenant sigue activo
 * (`authorizeConsoleSession`). Revocar una membresía corta el acceso en la
 * siguiente petición, sin esperar a que caduque la cookie.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export const CONSOLE_COOKIE = 'smarky_console';
export const CONSOLE_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
export const MIN_CONSOLE_SECRET_LENGTH = 32;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VERSION = 'v1';

export interface ConsoleSessionClaims {
  readonly userId: string;
  readonly tenantId: string;
  readonly expMs: number;
}

function firmar(cuerpo: string, secret: string): string {
  // Etiqueta de dominio: el mismo secreto nunca produce una firma válida en
  // otro contexto.
  return createHmac('sha256', secret).update(`smarky-console-session:${cuerpo}`, 'utf8').digest('hex');
}

export function createConsoleSessionToken(
  claims: { userId: string; tenantId: string },
  secret: string,
  nowMs: number,
  ttlMs: number = CONSOLE_SESSION_TTL_MS,
): string {
  const userId = claims.userId.toLowerCase();
  const tenantId = claims.tenantId.toLowerCase();
  if (!UUID.test(userId) || !UUID.test(tenantId)) throw new TypeError('console_session:invalid_claims');
  if (secret.length < MIN_CONSOLE_SECRET_LENGTH) throw new TypeError('console_session:weak_secret');
  const cuerpo = `${VERSION}.${userId}.${tenantId}.${nowMs + ttlMs}`;
  return `${cuerpo}.${firmar(cuerpo, secret)}`;
}

/** Claims si el token es auténtico y vigente; `null` en cualquier otro caso. */
export function verifyConsoleSessionToken(
  token: string | null | undefined,
  secret: string,
  nowMs: number,
): ConsoleSessionClaims | null {
  if (!token || secret.length < MIN_CONSOLE_SECRET_LENGTH) return null;
  const partes = token.split('.');
  if (partes.length !== 5) return null;
  const [version, userId, tenantId, exp, firma] = partes;
  if (version !== VERSION || !UUID.test(userId) || !UUID.test(tenantId)) return null;
  if (!/^\d{1,15}$/.test(exp) || !/^[0-9a-f]{64}$/.test(firma)) return null;

  const esperada = Buffer.from(firmar(`${version}.${userId}.${tenantId}.${exp}`, secret), 'utf8');
  const recibida = Buffer.from(firma, 'utf8');
  if (esperada.length !== recibida.length || !timingSafeEqual(esperada, recibida)) return null;

  const expMs = Number(exp);
  if (expMs <= nowMs) return null;
  return { userId, tenantId, expMs };
}
