/**
 * CREDENCIALES DE CONEXIÓN — de `credential_ref` al secreto, con lista blanca.
 *
 * Módulo PURO: el entorno se INYECTA (en runtime, `getServerEnv()`); este
 * archivo no lee `process.env`, igual que el resto del proyecto, que solo lo
 * lee desde `src/lib/env/env.ts`.
 *
 * ── Por qué una referencia y no el token en la base ──────────────────────────
 *
 * 0027: «Cuando cada conexión necesite su propio secreto de webhook, ese dato
 * irá a un almacén de secretos y aquí quedará, como mucho, una REFERENCIA».
 * `whatsapp_connections.credential_ref` es esa referencia:
 *
 *   env:META_SYSTEM_USER_TOKEN   variable del deployment (MVP del App Review)
 *   vault:<nombre>               almacén de secretos (Embedded Signup, después)
 *
 * ── Dos barreras, no una ─────────────────────────────────────────────────────
 *
 * 1. La BASE (CHECK `whatsapp_connections_credential_ref_format`) solo admite
 *    `env:` con prefijo de proveedor (`META_`, `KAPSO_`).
 * 2. ESTE módulo solo resuelve los nombres de `ENV_CREDENTIAL_ALLOWLIST`.
 *
 * Sin la segunda, una fila con `env:KAPSO_WEBHOOK_SECRET` —válida para el
 * CHECK— haría que el transporte de Meta enviara el secreto de Kapso como
 * Bearer a la Graph API. Sin la primera, bastaría un error en esta lista. Una
 * fila manipulada nunca debe poder elegir qué secreto del proceso se envía, ni
 * a dónde.
 */

import type { ServerEnv } from '@/lib/env/env';
import { Secret } from './secret';

/** Mismas expresiones que el CHECK de la migración (test de paridad). */
export const CREDENTIAL_REF_ENV_PATTERN = /^env:((?:META|KAPSO)_[A-Z0-9_]{1,64})$/;
export const CREDENTIAL_REF_VAULT_PATTERN = /^vault:([a-z0-9][a-z0-9_.-]{0,127})$/;

/**
 * Variables que una conexión PUEDE referenciar. Lista cerrada y tipada contra
 * `ServerEnv`: un nombre que no exista en el esquema de entorno no compila.
 */
export const ENV_CREDENTIAL_ALLOWLIST = [
  'META_SYSTEM_USER_TOKEN',
] as const satisfies readonly (keyof ServerEnv)[];

export type EnvCredentialName = (typeof ENV_CREDENTIAL_ALLOWLIST)[number];

export type CredentialRef =
  | { readonly backend: 'env'; readonly name: string }
  | { readonly backend: 'vault'; readonly name: string };

/** `null` si la referencia no tiene una forma válida. Nunca lanza. */
export function parseCredentialRef(raw: unknown): CredentialRef | null {
  if (typeof raw !== 'string') return null;
  const env = CREDENTIAL_REF_ENV_PATTERN.exec(raw);
  if (env) return { backend: 'env', name: env[1] };
  const vault = CREDENTIAL_REF_VAULT_PATTERN.exec(raw);
  if (vault) return { backend: 'vault', name: vault[1] };
  return null;
}

export type CredentialResolution =
  | { readonly ok: true; readonly secret: Secret }
  | {
      readonly ok: false;
      readonly reason:
        | 'missing_ref' // la conexión no declara credencial
        | 'invalid_ref' // forma inválida (no debería pasar el CHECK)
        | 'not_allowlisted' // forma válida, nombre no autorizado
        | 'unsupported_backend' // `vault:` todavía no implementado
        | 'not_configured'; // autorizado, pero ausente o vacío en el entorno
    };

function esPermitido(nombre: string): nombre is EnvCredentialName {
  return (ENV_CREDENTIAL_ALLOWLIST as readonly string[]).includes(nombre);
}

/**
 * Resuelve la credencial de una conexión. No lanza y nunca incluye el valor en
 * el resultado de error: los motivos son códigos, aptos para log.
 */
export function resolveCredential(
  rawRef: string | null | undefined,
  env: Partial<Pick<ServerEnv, EnvCredentialName>>,
): CredentialResolution {
  if (rawRef === null || rawRef === undefined || rawRef === '') {
    return { ok: false, reason: 'missing_ref' };
  }

  const ref = parseCredentialRef(rawRef);
  if (!ref) return { ok: false, reason: 'invalid_ref' };

  if (ref.backend === 'vault') return { ok: false, reason: 'unsupported_backend' };

  if (!esPermitido(ref.name)) return { ok: false, reason: 'not_allowlisted' };

  const valor = env[ref.name];
  if (typeof valor !== 'string' || valor.trim() === '') {
    return { ok: false, reason: 'not_configured' };
  }

  return { ok: true, secret: new Secret(valor) };
}
