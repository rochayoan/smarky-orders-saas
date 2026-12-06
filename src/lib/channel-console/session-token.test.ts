import { describe, it, expect } from 'vitest';
import { CONSOLE_SESSION_TTL_MS, createConsoleSessionToken, verifyConsoleSessionToken } from './session-token';
import { T_A, T_B, U_1 } from './__fixtures__/fake-db';

const SECRET = 's'.repeat(40);
const OTRO = 'o'.repeat(40);
const NOW = 1_800_000_000_000;
const tok = () => createConsoleSessionToken({ userId: U_1, tenantId: T_A }, SECRET, NOW);

describe('token de sesión de la consola', () => {
  it('ida y vuelta: usuario, tenant y expiración', () => {
    expect(verifyConsoleSessionToken(tok(), SECRET, NOW + 1)).toEqual({
      userId: U_1,
      tenantId: T_A,
      expMs: NOW + CONSOLE_SESSION_TTL_MS,
    });
  });

  it('caduca', () => {
    expect(verifyConsoleSessionToken(tok(), SECRET, NOW + CONSOLE_SESSION_TTL_MS)).toBeNull();
  });

  it('otro secreto no lo valida', () => {
    expect(verifyConsoleSessionToken(tok(), OTRO, NOW)).toBeNull();
  });

  it('cambiar el tenant invalida la firma (no se puede saltar de negocio)', () => {
    const manipulado = tok().replace(T_A, T_B);
    expect(manipulado).not.toBe(tok());
    expect(verifyConsoleSessionToken(manipulado, SECRET, NOW)).toBeNull();
  });

  it('alargar la expiración invalida la firma', () => {
    const p = tok().split('.');
    p[3] = String(Number(p[3]) + 1_000_000);
    expect(verifyConsoleSessionToken(p.join('.'), SECRET, NOW)).toBeNull();
  });

  it('rechaza basura y versiones desconocidas', () => {
    for (const t of [null, undefined, '', 'x', 'v1.a.b.c.d', `v2.${U_1}.${T_A}.9999999999999.${'0'.repeat(64)}`]) {
      expect(verifyConsoleSessionToken(t, SECRET, NOW)).toBeNull();
    }
  });

  it('no firma con secretos débiles ni claims que no son UUID', () => {
    expect(() => createConsoleSessionToken({ userId: U_1, tenantId: T_A }, 'corto', NOW)).toThrow(/weak_secret/);
    expect(() => createConsoleSessionToken({ userId: 'x', tenantId: T_A }, SECRET, NOW)).toThrow(/invalid_claims/);
    expect(verifyConsoleSessionToken(tok(), 'corto', NOW)).toBeNull();
  });
});
