import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Verificación ESTÁTICA de `supabase/bootstrap/initial-location-connection.sql`
 * (Fase 2C.0).
 *
 * Este script crea las dos filas que permiten que el resolver de 2C.1 resuelva
 * un canal real. Lo que este test fija son sus dos mitades peligrosas: que cree
 * EXACTAMENTE lo que debe —una sede, un canal, colgados del tenant correcto— y
 * que no invente NADA: ni tenant por defecto, ni UUID literal, ni número de
 * teléfono versionado, ni los dos campos que no constan.
 *
 * Lo que este test NO puede decir: si el `phone_number_id` que se sustituya al
 * aplicar es el correcto. Eso no lo puede saber un test estático — lo comprueban
 * el gate previo al apply y el postflight contra la base.
 */

const RAIZ = fileURLToPath(new URL('../../../supabase/', import.meta.url));
const DIRECTORIO = join(RAIZ, 'bootstrap');
const ARCHIVO = 'initial-location-connection.sql';

const sql = readFileSync(join(DIRECTORIO, ARCHIVO), 'utf8');
/** Sin comentarios de línea: se verifica el DDL/DML, no la documentación. */
const code = sql.replace(/--[^\n]*/g, '');
/** Espacios colapsados: inmune al formato y a CRLF/LF. */
const flat = code.replace(/\s+/g, ' ').toLowerCase();

const cuenta = (re: RegExp) => (flat.match(re) ?? []).length;

const MARCADOR_NOMBRE = '__LOCATION_NAME__';
const MARCADOR_PHONE = '__KAPSO_PHONE_NUMBER_ID__';

describe('2C.0 — el archivo y su sitio', () => {
  it('existe en supabase/bootstrap/', () => {
    expect(existsSync(join(DIRECTORIO, ARCHIVO))).toBe(true);
    expect(sql.length).toBeGreaterThan(0);
  });

  it('no está corrupto: sin bytes NUL', () => {
    expect(sql).not.toContain('\0');
  });

  /**
   * Son DATOS de un restaurante concreto, no esquema. En `migrations/` haría
   * que cada entorno nuevo naciera con la sede de La Fija dentro.
   *
   * Se fija que no consuma número de migración —ni con su nombre ni renombrado
   * con prefijo (`0031_initial_location_connection.sql`)—. NO se fija que un
   * número concreto siga libre: `0031` será la siguiente migración legítima, y
   * este test no puede romperse el día que exista (mismo criterio que el test
   * de `initial-tenant.sql` con `0029`).
   */
  it('NO vive en supabase/migrations/ ni consume número de migración', () => {
    const migraciones = readdirSync(join(RAIZ, 'migrations')).filter((f) => f.endsWith('.sql'));
    expect(migraciones).not.toContain(ARCHIVO);
    expect(
      migraciones.filter((f) => /location[-_]connection|initial[-_]location/i.test(f)),
    ).toEqual([]);
    expect(existsSync(join(RAIZ, 'migrations', ARCHIVO))).toBe(false);
  });

  /** Todo o nada: un fallo a mitad no puede dejar una sede huérfana. */
  it('es una única transacción explícita', () => {
    expect((code.match(/^\s*begin;/gm) ?? []).length).toBe(1);
    expect((code.match(/^\s*commit;/gm) ?? []).length).toBe(1);
    expect(code.indexOf('begin;')).toBeLessThan(code.indexOf('commit;'));
    expect(flat).not.toContain('rollback');
    expect(flat).not.toContain('savepoint');
  });
});

describe('2C.0 — escribe exactamente dos filas', () => {
  it('hay exactamente dos INSERT', () => {
    expect(cuenta(/insert into /g)).toBe(2);
  });

  it('las tablas son locations y whatsapp_connections, en ese orden', () => {
    const tablas = [...code.matchAll(/insert\s+into\s+public\.(\w+)/gi)].map((m) =>
      m[1].toLowerCase(),
    );
    expect(tablas).toEqual(['locations', 'whatsapp_connections']);
  });

  it('no escribe en ninguna otra tabla', () => {
    for (const tabla of [
      'tenants',
      'memberships',
      'profiles',
      'orders',
      'menu_items',
      'menu_sessions',
      'payment_proofs',
      'payment_attempts',
      'agent_conversations',
      'webhook_events',
    ]) {
      expect(flat).not.toMatch(new RegExp(`insert\\s+into\\s+public\\.${tabla}\\b`));
    }
  });

  /** Un bootstrap que actualiza o borra ya no es un bootstrap. */
  it('cero UPDATE, cero DELETE, cero UPSERT', () => {
    expect(flat).not.toMatch(/\bupdate\s+public\./);
    expect(flat).not.toMatch(/\bdelete\s+from\b/);
    expect(flat).not.toMatch(/\bmerge\s+into\b/);
    expect(flat).not.toContain('on conflict');
    expect(flat).not.toContain('truncate');
  });

  /** Esto son datos. El esquema ya lo fijaron 0027 y 0030. */
  it('cero DDL de esquema', () => {
    expect(flat).not.toMatch(/\bcreate\s+(table|index|function|trigger|type|policy)/);
    expect(flat).not.toMatch(/\balter\s+table\b/);
    expect(flat).not.toMatch(/\bdrop\b/);
    expect(flat).not.toMatch(/\badd\s+column\b/);
  });

  it('cero grants y cero RLS', () => {
    expect(flat).not.toMatch(/\bgrant\b/);
    expect(flat).not.toMatch(/\brevoke\b/);
    expect(flat).not.toContain('row level security');
    expect(flat).not.toContain('policy');
  });
});

describe('2C.0 — el tenant se resuelve por slug, nunca se adivina', () => {
  it('resuelve por slug la-fija', () => {
    expect(flat).toContain("slug = 'la-fija'");
  });

  /** Un UUID literal ataría el archivo a una base concreta. */
  it('no contiene NINGÚN UUID literal', () => {
    expect(sql).not.toMatch(/'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'/i);
  });

  /** En particular, no el del tenant que existe hoy en Production. */
  it('no contiene el UUID del tenant de Production', () => {
    expect(sql).not.toContain('34c9d34a');
  });

  /**
   * «El primero» o «el único» eligen al azar el día que haya dos restaurantes.
   * El slug es la identidad estable.
   */
  it('no cae al primer/único tenant por orden ni por límite', () => {
    expect(flat).not.toMatch(/from\s+public\.tenants\s+limit/);
    expect(flat).not.toMatch(/order\s+by[^;]*limit\s+1/);
    expect(flat).not.toContain('offset');
  });

  it('los ids los genera la base, no el script', () => {
    expect(flat).not.toMatch(/insert\s+into\s+public\.locations\s*\([^)]*\bid\b/);
    expect(flat).not.toMatch(/insert\s+into\s+public\.whatsapp_connections\s*\([^)]*[^_]\bid\b/);
    expect(flat).not.toContain('gen_random_uuid()');
  });
});

describe('2C.0 — la sede', () => {
  it('se inserta con tenant_id, name, is_primary y status', () => {
    const m = code.match(/insert\s+into\s+public\.locations\s*\(([^)]*)\)/i);
    expect(m).not.toBeNull();
    const cols = m![1]
      .split(',')
      .map((c) => c.trim().toLowerCase())
      .sort();
    expect(cols).toEqual(['is_primary', 'name', 'status', 'tenant_id']);
  });

  it('is_primary = true y status = active, explícitos', () => {
    expect(flat).toMatch(/'__location_name__', true, 'active'/);
  });

  it('el nombre viene del marcador, no inventado', () => {
    expect(sql).toContain(MARCADOR_NOMBRE);
  });
});

describe('2C.0 — la conexión', () => {
  it('se inserta con las cinco columnas previstas', () => {
    const m = code.match(/insert\s+into\s+public\.whatsapp_connections\s*\(([^)]*)\)/i);
    expect(m).not.toBeNull();
    const cols = m![1]
      .split(',')
      .map((c) => c.trim().toLowerCase())
      .sort();
    expect(cols).toEqual(['location_id', 'phone_number_id', 'provider', 'status', 'tenant_id']);
  });

  it('provider kapso y status connected, explícitos', () => {
    expect(flat).toMatch(/'kapso', '__kapso_phone_number_id__', 'connected'/);
  });

  /** El resolver de 2C.1 solo admite `connected`; `pending` no resolvería. */
  it('nunca queda en pending', () => {
    expect(flat).not.toMatch(/,\s*'pending'\s*\)?/);
    expect(flat).not.toMatch(/status.*=.*'pending'/);
  });

  it('el phone_number_id viene del marcador', () => {
    expect(sql).toContain(MARCADOR_PHONE);
  });

  /**
   * `returning` ata la conexión a la sede RECIÉN creada. Con dos `insert`
   * sueltos quedaría colgada de «la sede primaria que hubiera».
   */
  it('el location_id sale de la fila recién creada (CTE + returning)', () => {
    expect(flat).toContain('returning id, tenant_id');
    expect(flat).toMatch(/with\s+sede\s+as\s*\(/);
    expect(flat).toContain('select sede.tenant_id, sede.id');
  });

  /** Sin evidencia de sus valores, se quedan NULL. */
  it('no inventa provider_customer_id ni display_phone_number', () => {
    const m = code.match(/insert\s+into\s+public\.whatsapp_connections\s*\(([^)]*)\)/i);
    expect(m![1]).not.toMatch(/provider_customer_id/i);
    expect(m![1]).not.toMatch(/display_phone_number/i);
  });
});

describe('2C.0 — los valores de Production no se versionan', () => {
  it('los dos marcadores están presentes', () => {
    expect(sql).toContain(MARCADOR_NOMBRE);
    expect(sql).toContain(MARCADOR_PHONE);
  });

  /**
   * El `phone_number_id` de Kapso es una cadena de dígitos larga. Si apareciera
   * una en el archivo, alguien habría sustituido el marcador y versionado el
   * valor real.
   */
  it('no hay ninguna cadena de dígitos larga que parezca un phone_number_id', () => {
    expect(sql).not.toMatch(/'\d{9,}'/);
  });

  /** El bootstrap no es runtime: no lee el entorno ni conoce secretos. */
  it('no menciona variables de entorno ni secretos', () => {
    for (const prohibido of [
      'KAPSO_PHONE_NUMBER_ID"',
      'KAPSO_API_KEY',
      'SUPABASE_SERVICE_ROLE_KEY',
      'process.env',
      'current_setting(',
      'SERVICE_ROLE',
      'Bearer ',
    ]) {
      expect(sql).not.toContain(prohibido);
    }
  });

  it('no contiene la palabra la-fija como nombre de sede inventado', () => {
    // El slug SÍ aparece (es la identidad del tenant). Lo que no puede aparecer
    // es un nombre de sede escrito a mano en el insert.
    const insertLoc = code.match(/insert\s+into\s+public\.locations[\s\S]*?returning/i)![0];
    expect(insertLoc).toContain(MARCADOR_NOMBRE);
    expect(insertLoc).not.toMatch(/'(sucursal|central|principal|casa matriz|la fija)'/i);
  });
});

describe('2C.0 — guardas antes de escribir', () => {
  it('aborta si los marcadores llegan sin sustituir', () => {
    expect(flat).toMatch(/like '%\\_\\_%'/);
    expect(flat).toContain('conserva marcadores sin sustituir');
  });

  it('exige 30 migraciones con la última 0030', () => {
    expect(flat).toContain('v_migraciones <> 30');
    expect(flat).toContain("v_ultima <> '0030'");
  });

  it('exige exactamente un tenant la-fija y que esté activo', () => {
    expect(flat).toContain('v_tenants <> 1');
    expect(flat).toContain("v_status <> 'active'");
  });

  it('exige que no haya ya sede ni conexión', () => {
    expect(flat).toContain('v_locations <> 0');
    expect(flat).toContain('v_wa <> 0');
  });

  /** Sin esto, un canal duplicado saldría como un 23505 que no explica nada. */
  it('exige que el phone_number_id no esté ya dado de alta', () => {
    expect(flat).toContain('where phone_number_id = v_phone');
    expect(flat).toContain('v_dup <> 0');
  });

  it('rechaza valores vacíos o solo-espacios', () => {
    expect(flat).toContain('btrim(v_nombre)');
    expect(flat).toContain('btrim(v_phone)');
  });

  /** `phone_number_id` es un identificador, no una cantidad. */
  it('no hace coerción numérica del phone_number_id', () => {
    expect(flat).not.toMatch(/v_phone::(bigint|integer|numeric)/);
    expect(flat).not.toMatch(/to_number\s*\(/);
    expect(flat).not.toMatch(/cast\s*\(\s*v_phone/);
  });

  it('las guardas abortan de verdad: hay raise exception', () => {
    expect(cuenta(/raise exception/g)).toBeGreaterThanOrEqual(10);
  });
});

describe('2C.0 — asserts antes del commit', () => {
  it('verifica que quedó 1 sede y 1 conexión', () => {
    expect(flat).toContain('v_locations <> 1 or v_wa <> 1');
  });

  it('verifica que ambas cuelgan del tenant resuelto por slug', () => {
    expect(flat).toContain('v_loc_tenant <> v_tenant_id');
    expect(flat).toContain('v_wa_tenant <> v_tenant_id');
  });

  it('verifica que la conexión apunta a la sede recién creada', () => {
    expect(flat).toContain('v_wa_loc is distinct from v_loc_id');
  });

  it('verifica el phone_number_id EXACTO, no «alguno no vacío»', () => {
    expect(flat).toContain('v_wa_phone is distinct from v_esperado');
  });

  it('verifica provider kapso y status connected', () => {
    expect(flat).toContain("v_wa_provider <> 'kapso'");
    expect(flat).toContain("v_wa_status <> 'connected'");
  });

  it('verifica que no se rellenaron los campos sin evidencia', () => {
    expect(flat).toContain('v_wa_cust is not null or v_wa_display is not null');
  });

  it('verifica que nada más se movió', () => {
    expect(flat).toContain('v_tenants <> 1');
    expect(flat).toContain('v_migraciones <> 30');
    expect(flat).toContain('v_dominio <> 0');
  });

  /** El mensaje de error no puede publicar el canal entero. */
  it('los mensajes solo exponen los últimos 4 del teléfono', () => {
    expect(flat).toContain('right(v_phone, 4)');
    expect(cuenta(/right\(/g)).toBeGreaterThanOrEqual(3);
  });
});
