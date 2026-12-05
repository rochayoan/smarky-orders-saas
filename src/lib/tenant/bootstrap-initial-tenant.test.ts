import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Verificación ESTÁTICA de `supabase/bootstrap/initial-tenant.sql` (Fase 2A.2A).
 *
 * El script escribe UNA fila en Production con `service_role`, que salta RLS.
 * Lo que este test fija no es que funcione —eso lo dirá el postflight contra la
 * base— sino sus LÍMITES: que escriba exactamente una fila, en exactamente una
 * tabla, que no invente un UUID, que no calle ante un estado inesperado y que
 * no toque nada más.
 *
 * Lo que este test NO puede decir: si las guardas identifican de verdad al
 * entorno correcto. Eso depende de contra qué base se ejecute, y por eso las
 * guardas viven también dentro del script y no solo aquí.
 */

const RAIZ = fileURLToPath(new URL('../../../supabase/', import.meta.url));
const DIRECTORIO = join(RAIZ, 'bootstrap');
const ARCHIVO = 'initial-tenant.sql';

const sql = readFileSync(join(DIRECTORIO, ARCHIVO), 'utf8');
/** Sin comentarios de línea: se verifica el DML, no la documentación. */
const code = sql.replace(/--[^\n]*/g, '');
/** Espacios colapsados: inmune al formato y a CRLF/LF. */
const flat = code.replace(/\s+/g, ' ');
/** Minúsculas para las búsquedas de palabra clave. */
const bajo = flat.toLowerCase();

/** Sentencias que este script no puede contener NUNCA. */
const DDL_PROHIBIDO = ['alter', 'create', 'drop', 'truncate', 'grant', 'revoke'];

/** Tablas en las que tiene prohibido escribir. */
const TABLAS_VETADAS = [
  'locations',
  'whatsapp_connections',
  'profiles',
  'memberships',
  'menu_items',
  'orders',
  'order_items',
  'order_notifications',
  'webhook_events',
  'menu_sessions',
  'payment_proofs',
  'payment_attempts',
  'agent_conversations',
  'agent_messages',
  'agent_runs',
  'agent_control_events',
  'menu_send_deliveries',
];

/**
 * Bootstraps conocidos, en orden de aplicación. Lista CERRADA: un archivo nuevo
 * en `supabase/bootstrap/` tiene que añadirse aquí a propósito, con su propio
 * test estático. Lo que se fija no es que este sea el único, sino que no
 * aparezca ninguno sin que nadie lo haya revisado.
 *
 *   initial-tenant.sql               2A.2A — el tenant `la-fija`
 *   initial-location-connection.sql  2C.0  — su sede y su conexión de WhatsApp
 */
const BOOTSTRAPS_CONOCIDOS = ['initial-location-connection.sql', 'initial-tenant.sql'];

describe('2A.2A — el script existe y está donde debe', () => {
  it('vive en supabase/bootstrap/, junto solo a bootstraps conocidos', () => {
    const archivos = readdirSync(DIRECTORIO)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    expect(archivos).toContain(ARCHIVO);
    expect(archivos).toEqual([...BOOTSTRAPS_CONOCIDOS].sort());
  });

  /**
   * El bootstrap son DATOS de un restaurante concreto, no esquema. En
   * `migrations/` haría nacer «La Fija» en todo entorno nuevo, y el segundo
   * restaurante pediría otra migración.
   *
   * Lo que se fija es que el bootstrap viva FUERA de `migrations/` y que no
   * consuma un número de migración — ni con su nombre actual ni renombrado con
   * prefijo (`0029_initial_tenant.sql`). NO se fija que ningún número concreto
   * esté libre: `0029` es la migración de `tenant_id` de la fase 2B.1 y debe
   * existir.
   */
  it('NO está en supabase/migrations/: no consume número de migración', () => {
    const migraciones = readdirSync(join(RAIZ, 'migrations'));
    expect(existsSync(join(DIRECTORIO, ARCHIVO))).toBe(true);
    expect(migraciones).not.toContain(ARCHIVO);
    expect(migraciones.filter((f) => f.includes('initial-tenant'))).toEqual([]);
    expect(migraciones.filter((f) => f.includes('initial_tenant'))).toEqual([]);
    expect(existsSync(join(RAIZ, 'migrations', ARCHIVO))).toBe(false);
  });

  it('es UNA sola transacción explícita: begin; ... commit;', () => {
    expect(flat).toMatch(/^\s*begin;/);
    expect(flat.trimEnd()).toMatch(/commit;$/);
    expect(bajo.match(/\bbegin;/g) ?? []).toHaveLength(1);
    expect(bajo.match(/\bcommit;/g) ?? []).toHaveLength(1);
    expect(bajo).not.toContain('rollback');
  });
});

describe('2A.2A — el único INSERT autorizado', () => {
  it('hay exactamente UN insert into en todo el archivo', () => {
    expect(bajo.match(/insert\s+into/g) ?? []).toHaveLength(1);
  });

  it('ese insert va a public.tenants y nombra sus tres columnas', () => {
    expect(flat).toContain('insert into public.tenants (slug, name, status)');
  });

  it('inserta la-fija / La Fija / active', () => {
    expect(flat).toContain("values ('la-fija', 'La Fija', 'active')");
  });

  /**
   * Un UUID literal ataría el archivo a una base concreta: reproducir el
   * bootstrap en otro entorno obligaría a editarlo, y editar un script de
   * bootstrap es exactamente cuando se cuelan los errores.
   */
  it('NO hardcodea ningún UUID: el id lo pone el default de la tabla', () => {
    expect(code).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    expect(bajo).not.toContain('gen_random_uuid');
    expect(flat).not.toMatch(/insert into public\.tenants \([^)]*\bid\b/);
  });

  /**
   * `on conflict do nothing` no daría idempotencia aquí: daría SILENCIO. Si ya
   * hubiera un tenant, queremos una persona mirando, no un éxito vacío.
   */
  it('NO lleva `on conflict`: un estado inesperado debe gritar, no callar', () => {
    expect(bajo).not.toContain('on conflict');
    expect(bajo).not.toContain('do nothing');
  });

  it.each(TABLAS_VETADAS)('no inserta en %s', (tabla) => {
    expect(bajo).not.toMatch(new RegExp(`insert\\s+into\\s+(public\\.)?${tabla}\\b`));
  });

  it('no crea usuarios de auth: eso es Fase 2C', () => {
    expect(bajo).not.toMatch(/insert\s+into\s+auth\./);
  });
});

describe('2A.2A — lo que el script tiene prohibido hacer', () => {
  it.each(DDL_PROHIBIDO)('no contiene DDL: `%s`', (palabra) => {
    expect(bajo).not.toMatch(new RegExp(`\\b${palabra}\\b`));
  });

  it('no modifica ni borra nada: cero update, cero delete', () => {
    expect(bajo).not.toMatch(/\bupdate\b/);
    expect(bajo).not.toMatch(/\bdelete\b/);
  });

  it('no menciona phone_number_id: la conexión de WhatsApp es de otra fase', () => {
    expect(bajo).not.toContain('phone_number_id');
    expect(bajo).not.toContain('kapso_phone_number_id');
  });

  /**
   * El repo nunca nombra la sucursal. Cualquier nombre aquí sería inventado, y
   * un nombre inventado en una tabla de negocio se queda para siempre.
   */
  it('no inventa un nombre de sucursal', () => {
    for (const inventado of ['santos dumont', 'casa matriz', 'principal', 'sucursal 1']) {
      expect(bajo).not.toContain(inventado);
    }
  });
});

describe('2A.2A — guardas previas: fail-closed', () => {
  /** Sin `raise exception` las comprobaciones serían decorativas. */
  it('aborta de verdad: usa raise exception, no solo raise notice', () => {
    const excepciones = bajo.match(/raise exception/g) ?? [];
    expect(excepciones.length).toBeGreaterThanOrEqual(8);
  });

  it('exige 28 migraciones con última 0028', () => {
    expect(flat).toContain('supabase_migrations.schema_migrations');
    expect(flat).toMatch(/v_migraciones <> 28 or v_ultima <> '0028'/);
  });

  it('exige que 0029 NO esté aplicada: este script va antes', () => {
    expect(flat).toContain("where version = '0029'");
  });

  it('exige el tenant core vacío, las seis tablas', () => {
    for (const tabla of ['tenants', 'locations', 'whatsapp_connections', 'memberships', 'profiles']) {
      expect(flat).toContain(`from public.${tabla};`);
    }
    expect(flat).toContain('from auth.users;');
  });

  it('exige 11 menu_items, los 11 activos', () => {
    expect(flat).toMatch(/v_menu <> 11 or v_menu_activos <> 11/);
    expect(flat).toContain('count(*) filter (where is_active)');
  });

  /** La huella identifica el catálogo: otro restaurante daría otra. */
  it('exige la huella exacta del catálogo de La Fija', () => {
    expect(flat).toContain('6a5ca96410186e95bc94f0684254b7bf');
    expect(flat).toContain("md5(string_agg(code || '#' || price::text || '#' || category");
  });

  it('exige que menu_items todavía NO tenga columna tenant_id', () => {
    expect(flat).toContain("a.attname = 'tenant_id'");
    expect(flat).toContain("to_regclass('public.menu_items')");
  });

  it('exige cero filas en las doce tablas de dominio', () => {
    for (const tabla of TABLAS_VETADAS.filter((t) => t !== 'locations' && t !== 'whatsapp_connections'
      && t !== 'profiles' && t !== 'memberships' && t !== 'menu_items')) {
      expect(flat).toContain(`from public.${tabla})`);
    }
  });

  /**
   * `is_called = false` no es «cero pedidos ahora», es «cero pedidos nunca»:
   * ningún borrado posterior podría falsearlo.
   */
  it('exige order_number_seq sin usar: is_called false y last_value 1', () => {
    expect(flat).toContain('from public.order_number_seq');
    expect(flat).toMatch(/v_seq_llamada is distinct from false/);
    expect(flat).toMatch(/v_seq_valor is distinct from 1/);
  });
});

describe('2A.2A — asserts post-insert, antes del commit', () => {
  it('los asserts van DENTRO de la transacción, no después del commit', () => {
    const posAssert = flat.lastIndexOf('assert fallido');
    const posCommit = flat.lastIndexOf('commit;');
    expect(posAssert).toBeGreaterThan(0);
    expect(posAssert).toBeLessThan(posCommit);
  });

  it('comprueba que queda exactamente 1 tenant', () => {
    expect(flat).toMatch(/v_tenants <> 1/);
  });

  /** Resolver por slug es exactamente lo que hará 0029 con `into strict`. */
  it('resuelve el tenant POR SLUG con into strict, no por «la única fila»', () => {
    expect(flat).toContain('into strict');
    expect(flat).toContain("from public.tenants t where t.slug = 'la-fija'");
  });

  it('comprueba slug, name y status exactos tras insertar', () => {
    expect(flat).toMatch(/v_slug <> 'la-fija' or v_name <> 'La Fija' or v_status <> 'active'/);
  });

  it('comprueba que el core sigue en cero salvo tenants', () => {
    expect(flat).toMatch(
      /v_locations <> 0 or v_wa <> 0 or v_memberships <> 0 or v_profiles <> 0 or v_users <> 0/,
    );
  });

  it('comprueba que menu_items sigue en 11 y el dominio en cero', () => {
    expect(flat).toMatch(/v_menu <> 11/);
    expect(flat).toMatch(/v_dominio <> 0/);
  });

  it('comprueba que la secuencia no se consumió y que sigue habiendo 28 migraciones', () => {
    expect(flat).toMatch(/v_seq_llamada is distinct from false/);
    expect(flat).toMatch(/v_migraciones <> 28/);
  });
});
