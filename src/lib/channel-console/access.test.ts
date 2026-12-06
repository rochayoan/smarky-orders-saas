import { describe, it, expect, vi } from 'vitest';
import { authorizeConsoleSession, loginWithPassword } from './access';
import { createConsoleRepository } from './repository';
import { createConsoleSessionToken } from './session-token';
import { T_A, T_B, U_1, U_2, createFakeDb, tablasBase, type Tablas } from './__fixtures__/fake-db';

const SECRET = 'k'.repeat(48);
const NOW = 1_800_000_000_000;

function repoCon(mutar?: (t: Tablas) => void, failOn?: string) {
  const t = tablasBase();
  mutar?.(t);
  return createConsoleRepository(createFakeDb(t, { failOn }).db);
}

const token = (userId = U_1, tenantId = T_A) => createConsoleSessionToken({ userId, tenantId }, SECRET, NOW);

describe('autorización por petición', () => {
  it('sesión válida con membresía vigente → tenant de la sesión', async () => {
    expect(await authorizeConsoleSession(token(), { secret: SECRET, nowMs: NOW, repo: repoCon() })).toEqual({
      ok: true,
      userId: U_1,
      tenantId: T_A,
      role: 'owner',
    });
  });

  it('sin cookie, firma mala o caducada', async () => {
    const deps = { secret: SECRET, nowMs: NOW, repo: repoCon() };
    expect(await authorizeConsoleSession(null, deps)).toEqual({ ok: false, reason: 'no_session' });
    expect(await authorizeConsoleSession(token() + '0', deps)).toEqual({ ok: false, reason: 'invalid_session' });
    expect(await authorizeConsoleSession(token(), { ...deps, nowMs: NOW + 9 * 3600_000 })).toEqual({
      ok: false,
      reason: 'invalid_session',
    });
  });

  it('una cookie BIEN firmada para un tenant del que el usuario no es miembro no entra', async () => {
    expect(await authorizeConsoleSession(token(U_1, T_B), { secret: SECRET, nowMs: NOW, repo: repoCon() })).toEqual({
      ok: false,
      reason: 'membership_revoked',
    });
  });

  it('revocar la membresía corta el acceso en la siguiente petición', async () => {
    const repo = repoCon((t) => {
      t.memberships = t.memberships.filter((m) => m.user_id !== U_1);
    });
    expect(await authorizeConsoleSession(token(), { secret: SECRET, nowMs: NOW, repo })).toEqual({
      ok: false,
      reason: 'membership_revoked',
    });
  });

  it('roles fuera de owner/staff y tenants no activos', async () => {
    const otroRol = repoCon((t) => {
      t.memberships[0].role = 'viewer';
    });
    expect(await authorizeConsoleSession(token(), { secret: SECRET, nowMs: NOW, repo: otroRol })).toEqual({
      ok: false,
      reason: 'membership_revoked',
    });
    const suspendido = repoCon((t) => {
      t.tenants[0].status = 'suspended';
    });
    expect(await authorizeConsoleSession(token(), { secret: SECRET, nowMs: NOW, repo: suspendido })).toEqual({
      ok: false,
      reason: 'tenant_not_active',
    });
  });

  it('base caída → unavailable (fail-closed)', async () => {
    expect(
      await authorizeConsoleSession(token(), { secret: SECRET, nowMs: NOW, repo: repoCon(undefined, 'memberships') }),
    ).toEqual({ ok: false, reason: 'unavailable' });
  });
});

describe('login', () => {
  it('credenciales válidas y una membresía → usuario + tenant', async () => {
    const signIn = vi.fn(async () => ({ userId: U_1 }));
    expect(await loginWithPassword(' Ana@Ejemplo.com ', 'pw', { signIn, repo: repoCon() })).toEqual({
      ok: true,
      userId: U_1,
      tenantId: T_A,
    });
    expect(signIn).toHaveBeenCalledWith('ana@ejemplo.com', 'pw');
  });

  it('entrada inválida no llama a Auth', async () => {
    const signIn = vi.fn(async () => ({ userId: U_1 }));
    expect(await loginWithPassword('no-correo', 'pw', { signIn, repo: repoCon() })).toEqual({
      ok: false,
      reason: 'invalid_input',
    });
    expect(signIn).not.toHaveBeenCalled();
  });

  it('credenciales malas, Auth caído', async () => {
    expect(await loginWithPassword('a@b.c', 'pw', { signIn: async () => null, repo: repoCon() })).toEqual({
      ok: false,
      reason: 'invalid_credentials',
    });
    expect(
      await loginWithPassword('a@b.c', 'pw', {
        signIn: async () => {
          throw new Error('down');
        },
        repo: repoCon(),
      }),
    ).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('sin membresía o con varias no elige un negocio en silencio', async () => {
    const otro = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    expect(await loginWithPassword('a@b.c', 'pw', { signIn: async () => ({ userId: otro }), repo: repoCon() })).toEqual({
      ok: false,
      reason: 'no_membership',
    });
    const varias = repoCon((t) => {
      t.memberships.push({ user_id: U_2, tenant_id: T_A, role: 'staff' });
    });
    expect(await loginWithPassword('a@b.c', 'pw', { signIn: async () => ({ userId: U_2 }), repo: varias })).toEqual({
      ok: false,
      reason: 'multiple_tenants',
    });
  });

  it('tenant no activo', async () => {
    const repo = repoCon((t) => {
      t.tenants[0].status = 'suspended';
    });
    expect(await loginWithPassword('a@b.c', 'pw', { signIn: async () => ({ userId: U_1 }), repo })).toEqual({
      ok: false,
      reason: 'tenant_not_active',
    });
  });
});
