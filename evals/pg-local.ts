import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Client, Pool } from 'pg';

/**
 * POSTGRES LOCAL PARA LOS EVALS DE CONCURRENCIA (5D.9J §7).
 *
 * ── Por qué hace falta una base de verdad ──────────────────────────────────
 *
 * `migration-9j.test.ts` lee el SQL y comprueba que la estructura correcta está
 * escrita: que el bloque `BEGIN…EXCEPTION` envuelve los dos INSERT, que el
 * índice vivo cubre los dos estados, que el lock va antes de la decisión. Eso
 * demuestra que el texto dice lo que queremos.
 *
 * Lo que NO puede demostrar es lo que Postgres HACE con ese texto cuando dos
 * transacciones llegan a la vez. Que una subtransacción deshace el intento
 * junto con el comprobante, que el 23505 del índice vivo lo atrapa el handler
 * interno y no el externo, que el advisory lock serializa de verdad — todo eso
 * es comportamiento del motor, y un test estático solo puede describirlo.
 *
 * ── NUNCA contra Production ────────────────────────────────────────────────
 *
 * Estos evals ESCRIBEN: crean pedidos, comprobantes e intentos, y ejercitan las
 * RPC de decisión. Por eso la conexión NO se lee de `SUPABASE_URL` —la variable
 * que usa el smoke read-only— sino de una propia, y además se comprueba que
 * apunte a un host local. Un descuido de copiar y pegar no puede acabar
 * escribiendo en la base del negocio.
 *
 * ── Cómo se levanta ────────────────────────────────────────────────────────
 *
 *     docker run -d --name la-fija-pg -e POSTGRES_PASSWORD=postgres \
 *       -p 55432:5432 postgres:17-alpine
 *
 *     PGLOCAL_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres \
 *       npm run eval:payment-attempts
 *
 * Sin `PGLOCAL_URL`, los casos se SALTAN en vez de fallar — mismo criterio que
 * el resto de evals del proyecto.
 */

const RAIZ = fileURLToPath(new URL('../', import.meta.url));

export const PGLOCAL_URL = process.env.PGLOCAL_URL ?? '';

/**
 * ¿La URL apunta a una base LOCAL?
 *
 * Fail-closed y por lista blanca de hosts, no por lista negra de dominios: una
 * lista negra («que no contenga supabase.co») deja pasar cualquier host que
 * alguien no anticipó, y aquí el coste de equivocarse es escribir en la base de
 * un negocio real.
 */
export function esLocal(url: string): boolean {
  if (url === '') return false;
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

export const disponible = esLocal(PGLOCAL_URL);

/**
 * Roles y extensiones que las migraciones dan por hechos.
 *
 * Supabase los trae de fábrica; un `postgres:17-alpine` desnudo, no. Se crean
 * aquí y NO se tocan las migraciones: cambiar una migración para que corra en
 * un contenedor de pruebas sería adaptar producción al test.
 */
const BOOTSTRAP = `
  create extension if not exists pgcrypto;

  do $$
  begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then
      create role anon nologin noinherit;
    end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then
      create role authenticated nologin noinherit;
    end if;
    if not exists (select 1 from pg_roles where rolname = 'service_role') then
      create role service_role nologin noinherit bypassrls;
    end if;
  end $$;

  -- ══ MODELAR EL DEFAULT ACL DE SUPABASE ════════════════════════════════════
  --
  -- Un Postgres desnudo NO se parece a Supabase en esto, y la diferencia se
  -- llevó por delante una comprobación de seguridad entera.
  --
  -- Supabase concede EXECUTE **nominalmente** a anon/authenticated/service_role
  -- sobre cada función nueva del schema public. En un Postgres limpio esos roles
  -- solo heredan EXECUTE a través de PUBLIC, así que un simple
  -- \`revoke ... from public\` los dejaba sin privilegio y cualquier test de
  -- privilegios efectivos habría pasado — mientras Production quedaba abierta.
  --
  -- Reproducirlo aquí es lo que convierte esa comprobación en una prueba.
  alter default privileges in schema public
    grant execute on functions to anon, authenticated, service_role;
`;

/** Las migraciones, en orden numérico. El orden ES el contrato. */
export function migraciones(): Array<{ nombre: string; sql: string }> {
  const dir = join(RAIZ, 'supabase/migrations');
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => ({ nombre: f, sql: readFileSync(join(dir, f), 'utf8') }));
}

/**
 * Deja la base con TODAS las migraciones aplicadas, incluida 0023.
 *
 * Se aplica el esquema entero y no solo 0020–0023: las nuevas dependen de
 * `orders`, `order_notifications` y `payment_proofs`, y probarlas sobre un
 * esquema recortado a mano probaría un esquema que no existe en ningún sitio.
 *
 * `hasta` permite parar antes —el catch-up de 0023 se ejercita aparte, sobre
 * una base que todavía tiene el puente.
 */
export async function prepararEsquema(url: string, hasta = '0023'): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(BOOTSTRAP);
    for (const { nombre, sql } of migraciones()) {
      if (nombre.slice(0, 4) > hasta) break;
      try {
        await client.query(sql);
      } catch (e) {
        throw new Error(`migración ${nombre}: ${(e as Error).message}`);
      }
    }
  } finally {
    await client.end();
  }
}

/** ¿Ya está el esquema puesto? Evita reaplicarlo en cada archivo de eval. */
export async function esquemaListo(url: string): Promise<boolean> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query<{ existe: boolean }>(
      `select to_regclass('public.payment_attempts') is not null as existe`,
    );
    return rows[0]?.existe === true;
  } finally {
    await client.end();
  }
}

/**
 * Pool para los evals. `max` alto a propósito: la concurrencia se prueba con
 * conexiones DE VERDAD, no simulando paralelismo dentro de una sola.
 */
export function crearPool(url: string): Pool {
  return new Pool({ connectionString: url, max: 8 });
}
