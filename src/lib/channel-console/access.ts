/**
 * AUTORIZACIÓN de la consola — por TENANT, sobre `memberships` (0027).
 *
 * Módulo PURO: recibe el repositorio y la función de login inyectados.
 *
 *   login     credenciales de Supabase Auth → usuario → su ÚNICA membresía
 *             (owner o staff) en un tenant activo → cookie firmada con
 *             usuario + tenant
 *   petición  cookie → firma y vigencia → la membresía SIGUE existiendo y el
 *             tenant SIGUE activo → `ConsoleAccess` con el tenant
 *
 * El tenant de una petición es el de la sesión, punto. Ninguna acción recibe
 * un `tenant_id` del cliente.
 */

import { verifyConsoleSessionToken } from './session-token';
import type { ConsoleRepository } from './repository';
import { ConsoleRepositoryError } from './repository';

export const CONSOLE_ROLES = ['owner', 'staff'] as const;

export type ConsoleAccess =
  | { readonly ok: true; readonly userId: string; readonly tenantId: string; readonly role: string }
  | {
      readonly ok: false;
      readonly reason: 'no_session' | 'invalid_session' | 'membership_revoked' | 'tenant_not_active' | 'unavailable';
    };

export async function authorizeConsoleSession(
  token: string | null | undefined,
  deps: { readonly secret: string; readonly nowMs: number; readonly repo: ConsoleRepository },
): Promise<ConsoleAccess> {
  if (!token) return { ok: false, reason: 'no_session' };
  const claims = verifyConsoleSessionToken(token, deps.secret, deps.nowMs);
  if (!claims) return { ok: false, reason: 'invalid_session' };

  let m;
  try {
    m = await deps.repo.findMembership(claims.userId, claims.tenantId);
  } catch (error) {
    if (error instanceof ConsoleRepositoryError) return { ok: false, reason: 'unavailable' };
    throw error;
  }
  if (!m || !(CONSOLE_ROLES as readonly string[]).includes(m.role)) return { ok: false, reason: 'membership_revoked' };
  if (m.tenantStatus !== 'active') return { ok: false, reason: 'tenant_not_active' };
  return { ok: true, userId: claims.userId, tenantId: claims.tenantId, role: m.role };
}

export type ConsoleLoginOutcome =
  | { readonly ok: true; readonly userId: string; readonly tenantId: string }
  | {
      readonly ok: false;
      readonly reason:
        | 'invalid_input'
        | 'invalid_credentials'
        | 'no_membership'
        | 'multiple_tenants'
        | 'tenant_not_active'
        | 'unavailable';
    };

/** Credenciales → usuario. `null` = credenciales inválidas. Lanza si el servicio no responde. */
export type PasswordSignIn = (email: string, password: string) => Promise<{ userId: string } | null>;

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;

export async function loginWithPassword(
  email: string,
  password: string,
  deps: { readonly signIn: PasswordSignIn; readonly repo: ConsoleRepository },
): Promise<ConsoleLoginOutcome> {
  const correo = email.trim().toLowerCase();
  if (!EMAIL.test(correo) || password.length < 1 || password.length > 256) {
    return { ok: false, reason: 'invalid_input' };
  }

  let usuario;
  try {
    usuario = await deps.signIn(correo, password);
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
  if (!usuario) return { ok: false, reason: 'invalid_credentials' };

  try {
    const memberships = (await deps.repo.listMemberships(usuario.userId)).filter((m) =>
      (CONSOLE_ROLES as readonly string[]).includes(m.role),
    );
    // Sin membresía no hay tenant que elegir. Con varias, elegir una en
    // silencio podría abrir el negocio equivocado: se rechaza hasta que exista
    // un selector explícito.
    if (memberships.length === 0) return { ok: false, reason: 'no_membership' };
    if (memberships.length > 1) return { ok: false, reason: 'multiple_tenants' };

    const tenantId = memberships[0].tenantId;
    const m = await deps.repo.findMembership(usuario.userId, tenantId);
    if (!m) return { ok: false, reason: 'no_membership' };
    if (m.tenantStatus !== 'active') return { ok: false, reason: 'tenant_not_active' };
    return { ok: true, userId: usuario.userId, tenantId };
  } catch (error) {
    if (error instanceof ConsoleRepositoryError) return { ok: false, reason: 'unavailable' };
    throw error;
  }
}
