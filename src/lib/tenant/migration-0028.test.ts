import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Verificación ESTÁTICA del contrato de 0028_supabase_hardening.sql (Fase 2A.1).
 *
 * 0028 es una migración de PRIVILEGIOS, `search_path` e índice. Lo que este test
 * fija es justo eso y sus límites: que no reescribe el cuerpo de ninguna
 * función, que no toca datos ni estructura, que el `search_path` elegido es el
 * que NO rompe los pedidos, y que la revocación incluye a `public` —sin lo cual
 * sería decorativa—.
 *
 * Lo que este test NO puede decir: si el event trigger `ensure_rls` sigue
 * disparando después de revocar. Eso es comportamiento del motor y se comprueba
 * contra la base, no leyendo un archivo.
 */

const RAIZ_MIGRACIONES = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const ARCHIVO = '0028_supabase_hardening.sql';

const sql = readFileSync(join(RAIZ_MIGRACIONES, ARCHIVO), 'utf8');
/** Sin comentarios de línea: se verifica el DDL, no la documentación. */
const code = sql.replace(/--[^\n]*/g, '');
/** Espacios colapsados: inmune al formato y a CRLF/LF. */
const flat = code.replace(/\s+/g, ' ');

/** Las trece tablas heredadas más las cinco del tenant core. */
const TABLAS_EXISTENTES = [
  'menu_items',
  'orders',
  'order_items',
  'webhook_events',
  'menu_sessions',
  'order_notifications',
  'agent_conversations',
  'agent_messages',
  'agent_runs',
  'agent_control_events',
  'menu_send_deliveries',
  'payment_proofs',
  'payment_attempts',
  'tenants',
  'profiles',
  'memberships',
  'locations',
] as const;

describe('0028 — forma y alcance del archivo', () => {
  it('existe exactamente un archivo 0028_ y es este', () => {
    const todas = readdirSync(RAIZ_MIGRACIONES).filter((f) => f.endsWith('.sql'));
    expect(todas.filter((f) => f.startsWith('0028_'))).toEqual([ARCHIVO]);
  });

  it('es UNA sola transacción explícita: begin; ... commit;', () => {
    expect(code).toMatch(/^\s*begin;/);
    expect(code.trimEnd()).toMatch(/commit;$/);
    expect(flat.match(/\bbegin;/g) ?? []).toHaveLength(1);
    expect(flat.match(/\bcommit;/g) ?? []).toHaveLength(1);
  });

  it('documenta que NO se ejecuta automáticamente y que va después de 0027', () => {
    expect(sql).toContain('NO ejecutar automáticamente');
    expect(sql).toMatch(/0027/);
  });

  it('no crea, altera ni borra ninguna TABLA', () => {
    expect(code).not.toMatch(/create table/i);
    expect(code).not.toMatch(/alter table/i);
    expect(code).not.toMatch(/drop table/i);
    for (const tabla of TABLAS_EXISTENTES) {
      expect(code).not.toContain(`public.${tabla}`);
    }
  });

  it('no toca datos: cero insert, update o delete', () => {
    expect(code).not.toMatch(/\binsert\s+into\b/i);
    expect(code).not.toMatch(/\bupdate\s+public\./i);
    expect(code).not.toMatch(/\bdelete\s+from\b/i);
  });

  it('no crea ni reemplaza NINGUNA función: solo las altera', () => {
    // El punto entero de usar ALTER FUNCTION: el cuerpo no se transcribe aquí,
    // así que no puede divergir del que fijó 0001.
    expect(code).not.toMatch(/create (or replace )?function/i);
    expect(code).not.toMatch(/drop function/i);
  });

  it('no crea RPC, vistas, secuencias, policies ni triggers', () => {
    expect(code).not.toMatch(/create (or replace )?view/i);
    expect(code).not.toMatch(/create sequence/i);
    expect(code).not.toMatch(/create policy/i);
    expect(code).not.toMatch(/create (event )?trigger/i);
    expect(code).not.toMatch(/grant execute/i);
  });

  it('no concede NADA: es una migración que solo quita privilegios', () => {
    expect(code).not.toMatch(/\bgrant\b/i);
  });
});

/**
 * EL CONTRATO EXACTO DEL search_path, Y POR QUÉ ES ESTE Y NO OTRO.
 *
 * En la misma línea de `next_order_number()` conviven DOS resoluciones que no
 * se protegen igual:
 *
 *   `nextval(...)`       FUNCIÓN de pg_catalog → a salvo, porque pg_catalog se
 *                        busca implícitamente y PRIMERO mientras no se nombre.
 *   `'order_number_seq'` SECUENCIA, o sea RELACIÓN → y para relaciones, si
 *                        `pg_temp` NO aparece en el path, Postgres lo busca
 *                        implícitamente y PRIMERO, por delante de `public`.
 *
 * Por eso `search_path = public` a secas dejaba el hueco: una secuencia
 * temporal llamada `order_number_seq` capturaba la referencia, y esa función es
 * el DEFAULT de `orders.order_number`. Nombrar `pg_temp` AL FINAL lo mueve de
 * «primero por omisión» a «último por decisión».
 *
 * Orden efectivo exigido:   pg_catalog → public → pg_temp
 */
const SEARCH_PATH_ESPERADO = 'set search_path = public, pg_temp;';

describe('0028 — search_path de las dos funciones de 0001', () => {
  it('fija `public, pg_temp` en set_updated_at() vía ALTER, sin tocar el cuerpo', () => {
    expect(flat).toContain(`alter function public.set_updated_at() ${SEARCH_PATH_ESPERADO}`);
  });

  it('fija `public, pg_temp` en next_order_number() vía ALTER, sin tocar el cuerpo', () => {
    expect(flat).toContain(`alter function public.next_order_number() ${SEARCH_PATH_ESPERADO}`);
  });

  it('son exactamente DOS ALTER FUNCTION, ni uno más', () => {
    expect(flat.match(/alter function /g) ?? []).toHaveLength(2);
  });

  it('las DOS asignaciones son exactamente `public, pg_temp`', () => {
    const asignaciones = flat.match(/set search_path = [^;]+;/g) ?? [];
    expect(asignaciones).toHaveLength(2);
    for (const a of asignaciones) {
      expect(a).toBe(SEARCH_PATH_ESPERADO);
    }
  });

  /**
   * Los cuatro valores que el contrato tiene que RECHAZAR. Se comprueban por
   * separado para que, si alguno vuelve, el fallo diga cuál.
   */
  it('rechaza `public` a secas: pg_temp quedaría implícitamente PRIMERO', () => {
    expect(flat).not.toMatch(/set search_path = public;/);
  });

  it("rechaza `''`: rompería la resolución de order_number_seq y los pedidos", () => {
    expect(flat).not.toMatch(/set search_path = '';/);
    expect(flat).not.toMatch(/set search_path = ;/);
  });

  it('rechaza `pg_temp, public`: el orden importa, pg_temp va AL FINAL', () => {
    expect(flat).not.toContain('set search_path = pg_temp, public;');
    for (const a of flat.match(/set search_path = [^;]+;/g) ?? []) {
      const valor = a.replace('set search_path = ', '').replace(';', '');
      const partes = valor.split(',').map((s) => s.trim());
      expect(partes[partes.length - 1]).toBe('pg_temp');
    }
  });

  it('rechaza la AUSENCIA de pg_temp en cualquiera de las dos', () => {
    const asignaciones = flat.match(/set search_path = [^;]+;/g) ?? [];
    expect(asignaciones).toHaveLength(2);
    for (const a of asignaciones) {
      expect(a).toContain('pg_temp');
      expect(a).toContain('public');
    }
  });

  it('no nombra pg_catalog: Postgres ya lo busca primero de forma implícita', () => {
    // Nombrarlo explícitamente en otra posición lo SACARÍA de su prioridad
    // implícita, que es justo lo que protege a now(), lpad() y nextval().
    for (const a of flat.match(/set search_path = [^;]+;/g) ?? []) {
      expect(a).not.toContain('pg_catalog');
    }
  });
});

describe('0028 — rls_auto_enable(): revocar sin romper el event trigger', () => {
  it('revoca de public, anon y authenticated', () => {
    for (const rol of ['public', 'anon', 'authenticated']) {
      expect(flat).toContain(`revoke all on function public.rls_auto_enable() from ${rol};`);
    }
  });

  /**
   * Sin `public` la revocación sería DECORATIVA: `=X/postgres` en el ACL
   * significa que el pseudo-rol PUBLIC tiene EXECUTE, y PUBLIC incluye a `anon`
   * y `authenticated`. Quitárselo a los dos nominalmente mientras PUBLIC lo
   * conserva los deja exactamente igual de capaces.
   */
  it('incluir `public` es obligatorio, no opcional', () => {
    expect(flat).toContain('revoke all on function public.rls_auto_enable() from public;');
  });

  it('NO redefine ni borra la función: es un objeto de la plataforma', () => {
    expect(code).not.toMatch(/create (or replace )?function public\.rls_auto_enable/i);
    expect(code).not.toMatch(/drop function public\.rls_auto_enable/i);
    // Y tampoco le cambia el search_path: ya trae `pg_catalog` de fábrica.
    expect(flat).not.toMatch(/alter function public\.rls_auto_enable/);
  });

  it('NO toca el event trigger `ensure_rls`', () => {
    expect(code).not.toMatch(/ensure_rls/i);
    expect(code).not.toMatch(/drop event trigger/i);
    expect(code).not.toMatch(/alter event trigger/i);
  });

  it('la revocación va guardada: una función de plataforma ausente no rompe la migración', () => {
    expect(flat).toMatch(/do \$\$ begin if exists \(/);
    expect(flat).toContain("p.proname = 'rls_auto_enable'");
    expect(flat).toContain('raise notice');
  });

  it('service_role conserva su EXECUTE (fuera del alcance de esta fase)', () => {
    expect(flat).not.toContain('rls_auto_enable() from service_role');
  });

  it('son exactamente TRES revokes, todos sobre rls_auto_enable()', () => {
    const revokes = flat.match(/revoke [^;]*;/g) ?? [];
    expect(revokes).toHaveLength(3);
    for (const r of revokes) {
      expect(r).toContain('public.rls_auto_enable()');
    }
  });
});

describe('0028 — índice de respaldo de la FK compuesta', () => {
  it('crea (tenant_id, location_id) en whatsapp_connections', () => {
    expect(flat).toContain(
      'create index ix_whatsapp_connections_location ' +
        'on public.whatsapp_connections (tenant_id, location_id);',
    );
  });

  it('el orden de las columnas es (tenant_id, location_id), no al revés', () => {
    // Es el orden de la FK compuesta; invertirlo no respaldaría la comprobación.
    expect(flat).not.toContain('(location_id, tenant_id)');
  });

  it('NO es parcial: previsibilidad total para respaldar una FK', () => {
    const idx = (flat.match(/create index [^;]*;/g) ?? [])[0] ?? '';
    expect(idx).not.toMatch(/ where /);
  });

  /**
   * SIN `if not exists`, y es deliberado.
   *
   * La inspección previa confirmó que el nombre está libre. Siendo eso un
   * hecho, `if not exists` no daría idempotencia: daría SILENCIO. Si el nombre
   * apareciera ocupado al aplicar, sería por un índice ajeno —quizá sobre otras
   * columnas—, y continuar dejaría la FK sin el respaldo que creemos tener.
   * Preferimos el 42P07 y que la transacción revierta.
   */
  it('NO lleva `if not exists`: una colisión de nombre debe fallar, no callar', () => {
    const indices = flat.match(/create (unique )?index [^;]*;/g) ?? [];
    expect(indices).toHaveLength(1);
    expect(indices[0]).not.toContain('if not exists');
  });

  it('es el ÚNICO índice que crea, y no es único', () => {
    const indices = flat.match(/create (unique )?index [^;]*;/g) ?? [];
    expect(indices).toHaveLength(1);
    expect(indices[0]).not.toContain('unique');
  });

  it('no borra ningún índice existente de 0027', () => {
    expect(code).not.toMatch(/drop index/i);
    expect(code).not.toContain('ix_whatsapp_connections_tenant');
    expect(code).not.toContain('uq_whatsapp_connections_phone_number_id');
  });
});

describe('2A.1 — config.toml: el seed no se ejecuta solo', () => {
  const configPath = fileURLToPath(new URL('../../../supabase/config.toml', import.meta.url));

  it('[db.seed] enabled = false', () => {
    const cfg = readFileSync(configPath, 'utf8').replace(/\r\n/g, '\n');
    const bloque = cfg.slice(cfg.indexOf('[db.seed]'));
    const enabled = /^enabled\s*=\s*(\w+)/m.exec(bloque)?.[1];
    expect(enabled).toBe('false');
  });

  it('seed.sql NO se borra: sigue existiendo y sigue referenciado', () => {
    // Se evita su ejecución automática, no su existencia: es el bootstrap
    // documentado de un entorno vacío.
    const seedPath = fileURLToPath(new URL('../../../supabase/seed.sql', import.meta.url));
    expect(readFileSync(seedPath, 'utf8').length).toBeGreaterThan(0);
    const cfg = readFileSync(configPath, 'utf8');
    expect(cfg).toContain('./seed.sql');
  });

  it('.temp sigue ignorado por git', () => {
    const gi = readFileSync(
      fileURLToPath(new URL('../../../supabase/.gitignore', import.meta.url)),
      'utf8',
    ).replace(/\r\n/g, '\n');
    expect(gi.split('\n').map((l) => l.trim())).toContain('.temp');
  });
});
