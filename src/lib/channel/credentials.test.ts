import { describe, it, expect } from 'vitest';
import { inspect } from 'node:util';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  CREDENTIAL_REF_ENV_PATTERN,
  CREDENTIAL_REF_VAULT_PATTERN,
  ENV_CREDENTIAL_ALLOWLIST,
  parseCredentialRef,
  resolveCredential,
} from './credentials';
import { Secret } from './secret';

const TOKEN = 'EAAG-token-de-prueba-que-no-es-real-1234567890';

describe('Secret — no se filtra por accidente', () => {
  const s = new Secret(TOKEN);

  it('reveal() es la única salida del valor', () => {
    expect(s.reveal()).toBe(TOKEN);
  });

  it('String, plantilla, JSON e inspect imprimen [redacted]', () => {
    expect(String(s)).toBe('[redacted]');
    expect(`${s}`).toBe('[redacted]');
    expect(JSON.stringify({ token: s })).toBe('{"token":"[redacted]"}');
    expect(inspect(s)).toBe('[redacted]');
    expect(inspect({ anidado: { s } })).not.toContain(TOKEN);
  });

  it('el valor no es una propiedad enumerable', () => {
    expect(Object.keys(s)).toEqual([]);
    expect(JSON.stringify(Object.entries(s))).not.toContain(TOKEN);
  });

  it('rechaza vacío sin incluir el valor en el error', () => {
    expect(() => new Secret('')).toThrow('secret:empty');
    expect(() => new Secret('   ')).toThrow('secret:empty');
  });
});

describe('parseCredentialRef', () => {
  it('env: con prefijo de proveedor', () => {
    expect(parseCredentialRef('env:META_SYSTEM_USER_TOKEN')).toEqual({
      backend: 'env',
      name: 'META_SYSTEM_USER_TOKEN',
    });
    expect(parseCredentialRef('env:KAPSO_API_KEY')).toEqual({ backend: 'env', name: 'KAPSO_API_KEY' });
  });

  it('vault:', () => {
    expect(parseCredentialRef('vault:tenant-abc.meta')).toEqual({
      backend: 'vault',
      name: 'tenant-abc.meta',
    });
  });

  it('rechaza cualquier variable que no sea de un proveedor', () => {
    for (const ref of [
      'env:SUPABASE_SERVICE_ROLE_KEY',
      'env:OPENAI_API_KEY',
      'env:TELEGRAM_BOT_TOKEN',
      'env:R2_SECRET_ACCESS_KEY',
      'env:DASHBOARD_SESSION_SECRET',
    ]) {
      expect(parseCredentialRef(ref), ref).toBeNull();
    }
  });

  it('rechaza formas raras', () => {
    for (const ref of [
      '',
      'META_SYSTEM_USER_TOKEN',
      'env:',
      'env:meta_system_user_token',
      'env: META_SYSTEM_USER_TOKEN',
      'env:META_SYSTEM_USER_TOKEN ',
      'env:META_SYSTEM-USER',
      'vault:',
      'vault:../secreto',
      'vault:Mayus',
      'https://evil.example/token',
      'EAAG-token-pegado-directamente',
      null,
      undefined,
      42,
    ]) {
      expect(parseCredentialRef(ref), String(ref)).toBeNull();
    }
  });
});

describe('paridad con el CHECK de la base', () => {
  const sql = readFileSync(
    fileURLToPath(
      new URL(
        '../../../sandbox/meta-cloud/supabase/migrations/20261205100300_whatsapp_channel.sql',
        import.meta.url,
      ),
    ),
    'utf8',
  );

  it('las dos expresiones del código están, literalmente, en el CHECK', () => {
    const env = CREDENTIAL_REF_ENV_PATTERN.source.replace('((?:META|KAPSO)', '(META|KAPSO)').replace(
      '{1,64})$',
      '{1,64}$',
    );
    const vault = CREDENTIAL_REF_VAULT_PATTERN.source.replace('([a-z0-9]', '[a-z0-9]').replace(
      '{0,127})$',
      '{0,127}$',
    );
    expect(sql).toContain(`credential_ref ~ '${env}'`);
    expect(sql).toContain(`credential_ref ~ '${vault}'`);
  });
});

describe('resolveCredential — lista blanca y fail-closed', () => {
  const env = { META_SYSTEM_USER_TOKEN: TOKEN };

  it('resuelve la credencial permitida como Secret', () => {
    const r = resolveCredential('env:META_SYSTEM_USER_TOKEN', env);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.secret).toBeInstanceOf(Secret);
      expect(r.secret.reveal()).toBe(TOKEN);
    }
  });

  it('la lista blanca es cerrada y pequeña', () => {
    expect([...ENV_CREDENTIAL_ALLOWLIST]).toEqual(['META_SYSTEM_USER_TOKEN']);
  });

  /**
   * Forma válida para el CHECK, pero no autorizada: una fila no puede hacer
   * que se envíe el secreto de webhook de Kapso como Bearer a Meta.
   */
  it('un env: válido pero no permitido se rechaza', () => {
    const envConTodo = {
      ...env,
      KAPSO_WEBHOOK_SECRET: 'secreto-kapso',
      KAPSO_API_KEY: 'clave-kapso',
    } as Record<string, string>;
    expect(resolveCredential('env:KAPSO_WEBHOOK_SECRET', envConTodo)).toEqual({
      ok: false,
      reason: 'not_allowlisted',
    });
    expect(resolveCredential('env:KAPSO_API_KEY', envConTodo)).toEqual({
      ok: false,
      reason: 'not_allowlisted',
    });
    expect(resolveCredential('env:META_APP_SECRET', envConTodo)).toEqual({
      ok: false,
      reason: 'not_allowlisted',
    });
  });

  it('una variable ajena al proveedor ni siquiera parsea', () => {
    const envConTodo = { ...env, SUPABASE_SERVICE_ROLE_KEY: 'service-role' } as Record<string, string>;
    expect(resolveCredential('env:SUPABASE_SERVICE_ROLE_KEY', envConTodo)).toEqual({
      ok: false,
      reason: 'invalid_ref',
    });
  });

  it('sin referencia, vacía o ausente en el entorno', () => {
    expect(resolveCredential(null, env)).toEqual({ ok: false, reason: 'missing_ref' });
    expect(resolveCredential(undefined, env)).toEqual({ ok: false, reason: 'missing_ref' });
    expect(resolveCredential('', env)).toEqual({ ok: false, reason: 'missing_ref' });
    expect(resolveCredential('env:META_SYSTEM_USER_TOKEN', {})).toEqual({
      ok: false,
      reason: 'not_configured',
    });
    expect(resolveCredential('env:META_SYSTEM_USER_TOKEN', { META_SYSTEM_USER_TOKEN: '   ' })).toEqual({
      ok: false,
      reason: 'not_configured',
    });
  });

  it('vault: todavía no está implementado, y lo dice', () => {
    expect(resolveCredential('vault:tenant-abc', env)).toEqual({
      ok: false,
      reason: 'unsupported_backend',
    });
  });

  it('ningún resultado de error contiene el valor', () => {
    for (const ref of ['env:KAPSO_API_KEY', 'vault:x', 'basura', null]) {
      expect(JSON.stringify(resolveCredential(ref, env))).not.toContain(TOKEN);
    }
  });
});
