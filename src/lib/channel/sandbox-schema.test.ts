import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Verificación ESTÁTICA del sandbox de Meta Cloud API.
 *
 * Fija tres cosas:
 *   1. el sandbox REUTILIZA el esquema de Production sin desviarse de él
 *      (copia literal de 0027, misma `set_updated_at`, misma clave de 0030);
 *   2. el sandbox NO INTERFIERE con la cadena de Production ni con 2C.0
 *      (otro directorio, otra numeración, nada promovido todavía);
 *   3. la migración del canal y el bootstrap respetan el aislamiento por
 *      tenant, no guardan credenciales y no pueden correr en Production.
 */

const RAIZ = fileURLToPath(new URL('../../../', import.meta.url));
const PROD = join(RAIZ, 'supabase');
const PROD_MIG = join(PROD, 'migrations');
const SBX = join(RAIZ, 'sandbox', 'meta-cloud', 'supabase');
const SBX_MIG = join(SBX, 'migrations');
const SBX_BOOT = join(SBX, 'bootstrap', 'demo-tenant-meta-connection.sql');

const leer = (p: string) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
/** Sin comentarios de línea y con espacios colapsados, en minúsculas. */
const plano = (sql: string) => sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').toLowerCase();

const SBX_FILES = readdirSync(SBX_MIG)
  .filter((f) => f.endsWith('.sql'))
  .sort();
const PROD_FILES = readdirSync(PROD_MIG).filter((f) => f.endsWith('.sql'));

const BASE = '20261205100000_sandbox_base.sql';
const CORE = '20261205100100_tenant_core.sql';
const KEY = '20261205100200_connection_tenant_key.sql';
const CANAL = '20261205100300_whatsapp_channel.sql';
const INGESTA = '20261205100400_channel_ingest.sql';
const SALIDA = '20261205100500_channel_outbound.sql';

/** El motor comercial: tablas que el sandbox no debe necesitar ni tocar. */
const TABLAS_COMERCIALES = [
  'menu_items',
  'menu_sessions',
  'orders',
  'order_items',
  'order_notifications',
  'webhook_events',
  'payment_proofs',
  'payment_attempts',
  'agent_conversations',
  'agent_messages',
  'agent_runs',
  'agent_control_events',
  'menu_send_deliveries',
];

describe('sandbox — directorio y numeración propios', () => {
  it('tiene exactamente las seis migraciones previstas, en orden', () => {
    expect(SBX_FILES).toEqual([BASE, CORE, KEY, CANAL, INGESTA, SALIDA]);
  });

  it('versiones de 14 dígitos: imposibles de confundir con `00NN_` de Production', () => {
    for (const f of SBX_FILES) {
      expect(f).toMatch(/^\d{14}_[a-z0-9_]+\.sql$/);
      expect(f).not.toMatch(/^\d{4}_/);
    }
  });

  it('vive fuera de `supabase/`: el CLI de Production no lo ve', () => {
    expect(SBX.startsWith(PROD)).toBe(false);
    for (const f of SBX_FILES) expect(existsSync(join(PROD_MIG, f))).toBe(false);
  });

  it('config.toml propio: otro project_id, otros puertos, sin seed', () => {
    const sbx = leer(join(SBX, 'config.toml'));
    const prod = leer(join(PROD, 'config.toml'));
    const id = (t: string) => t.match(/^project_id\s*=\s*"([^"]+)"/m)?.[1];
    expect(id(sbx)).toBe('smarky-meta-sandbox');
    expect(id(sbx)).not.toBe(id(prod));
    const puertos = (t: string) => [...t.matchAll(/^port\s*=\s*(\d+)/gm)].map((m) => m[1]);
    for (const p of puertos(sbx)) expect(puertos(prod)).not.toContain(p);
    expect(sbx).toMatch(/\[db\.seed\]\s*\n(?:#[^\n]*\n)*enabled = false/);
  });
});

describe('sandbox — no interfiere con Production ni con 2C.0', () => {
  /**
   * 2C.0 exige exactamente 30 migraciones con la última 0030. El módulo del
   * canal se PROMUEVE a `supabase/migrations/` con el siguiente número libre,
   * y solo después de aplicar 2C.0. Promoverlo es un acto deliberado que
   * obliga a actualizar este test.
   */
  it('ninguna migración de Production contiene todavía el módulo del canal', () => {
    for (const f of PROD_FILES) {
      const c = plano(leer(join(PROD_MIG, f)));
      expect(c, f).not.toContain('whatsapp_conversations');
      expect(c, f).not.toContain('whatsapp_messages');
      expect(c, f).not.toContain("'meta_cloud'");
    }
  });

  it('ningún archivo del sandbox modifica tablas del motor comercial', () => {
    for (const f of SBX_FILES) {
      if (f === CORE) continue; // copia literal de 0027; ver abajo
      const c = plano(leer(join(SBX_MIG, f)));
      for (const t of TABLAS_COMERCIALES) {
        expect(c, `${f} → ${t}`).not.toMatch(new RegExp(`\\b(public\\.)?${t}\\b`));
      }
    }
  });
});

describe('sandbox — reutiliza Production sin desviarse', () => {
  it('el tenant core es una copia LITERAL de 0027', () => {
    expect(leer(join(SBX_MIG, CORE))).toBe(leer(join(PROD_MIG, '0027_tenant_core.sql')));
  });

  it('set_updated_at(): cuerpo de 0001 y search_path de 0028', () => {
    const cuerpo = (t: string) =>
      t.match(/as \$\$\s*([\s\S]*?)\s*\$\$;/)?.[1].replace(/\s+/g, ' ').trim();

    const base = leer(join(SBX_MIG, BASE));
    const p0001 = leer(join(PROD_MIG, '0001_init.sql'));
    const p0028 = leer(join(PROD_MIG, '0028_supabase_hardening.sql'));

    const f0001 = p0001.slice(p0001.indexOf('create or replace function set_updated_at()'));
    expect(cuerpo(base)).toBeTruthy();
    expect(cuerpo(base)).toBe(cuerpo(f0001));

    const sp = (t: string) => t.match(/set search_path = ([^;\n]+)/)?.[1].trim();
    const alter0028 = p0028.slice(p0028.indexOf('alter function public.set_updated_at()'));
    expect(sp(base)).toBe('public, pg_temp');
    expect(sp(base)).toBe(sp(alter0028));
  });

  it('la clave (tenant_id, id) es la misma sentencia de 0030', () => {
    const sentencia = /alter table public\.whatsapp_connections\s+add constraint whatsapp_connections_tenant_id_unique unique \(tenant_id, id\);/;
    expect(leer(join(SBX_MIG, KEY))).toMatch(sentencia);
    expect(leer(join(PROD_MIG, '0030_channel_provenance.sql'))).toMatch(sentencia);
  });
});

describe('migración del canal — forma y límites', () => {
  const sql = leer(join(SBX_MIG, CANAL));
  const c = plano(sql);

  it('una sola transacción', () => {
    expect((c.match(/\bbegin;/g) ?? []).length).toBe(1);
    expect((c.match(/\bcommit;/g) ?? []).length).toBe(1);
  });

  it('esquema, no datos: cero DML', () => {
    expect(c).not.toMatch(/\binsert into\b/);
    expect(c).not.toMatch(/\bupdate public\./);
    expect(c).not.toMatch(/\bdelete from\b/);
    expect(c).not.toContain('truncate');
  });

  it('sin policies, sin SECURITY DEFINER, sin DELETE concedido', () => {
    expect(c).not.toContain('create policy');
    expect(c).not.toContain('security definer');
    expect(c).not.toMatch(/grant [^;]*\bdelete\b/);
  });

  it('no guarda credenciales: ninguna columna de token, secreto o contraseña', () => {
    expect(c).not.toMatch(/add column (access_)?token\b/);
    expect(c).not.toMatch(/\b(access_token|app_secret|api_key|password)\s+text/);
    expect(c).toContain('add column credential_ref text');
  });

  it('credential_ref: env: limitado a prefijos de proveedor', () => {
    expect(sql).toContain("'^env:(META|KAPSO)_[A-Z0-9_]{1,64}$'");
    expect(sql).not.toMatch(/credential_ref ~ '\^env:\[/);
  });

  it('multiproveedor: CHECK con los dos y sin proveedor por defecto', () => {
    expect(c).toContain('drop constraint whatsapp_connections_provider_check');
    expect(c).toContain("check (provider in ('kapso', 'meta_cloud'))");
    expect(c).toContain('alter column provider drop default');
  });

  it('una conexión meta_cloud `connected` exige número, WABA y credencial', () => {
    expect(c).toContain('whatsapp_connections_meta_cloud_operable');
    expect(c).toContain(
      'phone_number_id is not null and waba_id is not null and credential_ref is not null',
    );
  });

  describe('aislamiento por tenant', () => {
    for (const tabla of ['whatsapp_conversations', 'whatsapp_messages']) {
      it(`${tabla}: tenant_id NOT NULL desde el primer día`, () => {
        const bloque = c.slice(c.indexOf(`create table public.${tabla}`));
        expect(bloque).toMatch(/^create table public\.\w+ \([^;]*?tenant_id uuid not null references public\.tenants \(id\)/);
      });

      it(`${tabla}: RLS activado y permisos estrechos`, () => {
        expect(c).toContain(`alter table public.${tabla} enable row level security`);
        const revoke = c.indexOf(`revoke all on table public.${tabla} from service_role`);
        const grant = c.indexOf(`grant select, insert, update on table public.${tabla} to service_role`);
        expect(revoke).toBeGreaterThan(0);
        expect(grant).toBeGreaterThan(revoke);
        for (const rol of ['public', 'anon', 'authenticated']) {
          expect(c).toContain(`revoke all on table public.${tabla} from ${rol}`);
        }
      });
    }

    it('la conversación cuelga de un canal DEL MISMO tenant (FK compuesta)', () => {
      expect(c).toContain(
        'foreign key (tenant_id, whatsapp_connection_id) references public.whatsapp_connections (tenant_id, id)',
      );
    });

    it('el mensaje cuelga de conversación + tenant + canal en UNA FK', () => {
      expect(c).toContain('unique (tenant_id, id, whatsapp_connection_id)');
      expect(c).toContain(
        'foreign key (tenant_id, conversation_id, whatsapp_connection_id) references public.whatsapp_conversations (tenant_id, id, whatsapp_connection_id)',
      );
    });

    it('un contacto, una conversación POR CANAL (no global)', () => {
      expect(c).toContain('unique (whatsapp_connection_id, contact_wa_id)');
      expect(c).not.toMatch(/unique \(contact_wa_id\)/);
    });

    it('deduplicación de WAMID por canal, no global', () => {
      expect(c).toContain(
        'on public.whatsapp_messages (whatsapp_connection_id, provider_message_id) where provider_message_id is not null',
      );
    });
  });
});

describe('bootstrap del sandbox — no puede correr en Production', () => {
  const sql = leer(SBX_BOOT);
  const c = plano(sql);

  it('la guarda del motor comercial va ANTES de cualquier escritura', () => {
    const guarda = c.indexOf("to_regclass('public.orders') is not null");
    expect(guarda).toBeGreaterThan(0);
    expect(guarda).toBeLessThan(c.indexOf('insert into'));
    expect(c).toContain("where slug = 'la-fija'");
  });

  it('exige EXACTAMENTE la historia de migraciones del sandbox', () => {
    const ultima = SBX_FILES[SBX_FILES.length - 1].slice(0, 14);
    expect(c).toContain(`v_migraciones <> ${SBX_FILES.length}`);
    expect(c).toContain(`v_ultima <> '${ultima}'`);
  });

  it('una transacción; solo escribe tenants, locations y whatsapp_connections', () => {
    expect((c.match(/\bbegin;/g) ?? []).length).toBe(1);
    expect((c.match(/\bcommit;/g) ?? []).length).toBe(1);
    const tablas = [...c.matchAll(/insert into public\.(\w+)/g)].map((m) => m[1]);
    expect(tablas).toEqual(['tenants', 'locations', 'whatsapp_connections']);
    expect(c).not.toMatch(/\bupdate public\./);
    expect(c).not.toMatch(/\bdelete from\b/);
  });

  it('la conexión es meta_cloud con REFERENCIA a la credencial, nunca la credencial', () => {
    expect(c).toContain("'meta_cloud'");
    expect(c).toContain("'env:meta_system_user_token'");
    expect(sql).not.toMatch(/EAA[A-Za-z0-9]{10,}/); // forma de token de Meta
    expect(sql).not.toContain('Bearer');
  });

  it('identificadores reales fuera del repo: marcadores, sin UUIDs ni ids largos', () => {
    expect(sql).toContain('__META_PHONE_NUMBER_ID__');
    expect(sql).toContain('__META_WABA_ID__');
    // Cadenas largas de dígitos = un id de Meta versionado por error. Las
    // versiones de migración del sandbox (14 dígitos) son la única excepción.
    const largos = [...sql.matchAll(/'(\d{9,})'/g)].map((m) => m[1]);
    const versiones = SBX_FILES.map((f) => f.slice(0, 14));
    expect(largos.filter((d) => !versiones.includes(d))).toEqual([]);
    expect(sql).not.toMatch(/'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'/i);
  });

  it('los errores solo muestran los últimos 4 dígitos', () => {
    expect(c).toContain('right(v_phone, 4)');
    expect(c).not.toMatch(/raise exception '[^']*%'[^;]*, v_phone\)/);
  });
});
