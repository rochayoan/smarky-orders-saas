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
 * apunte al HOST Y AL PUERTO del contenedor de pruebas. Un descuido de copiar y
 * pegar no puede acabar escribiendo en la base del negocio, ni en el Postgres
 * local de otro proyecto.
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
 * Puerto del contenedor de pruebas de La Fija. CONSTANTE, no configurable.
 *
 * Que no salga del entorno es la mitad de la protección. Un `PGLOCAL_PORT`
 * leído de `process.env` reproduciría exactamente el descuido que la puerta
 * existe para impedir: la misma línea que apunta la URL a otro sitio podría
 * apuntar también el puerto, y la comprobación se validaría contra sí misma.
 *
 * El valor es el que documentan los tres evals y el `docker run` de la
 * cabecera. Si algún día cambia el contenedor, se cambia aquí y en esa línea,
 * a la vista, no por variable de entorno.
 */
export const PGLOCAL_PORT = '55432';

/** Los cuatro hosts que significan «esta máquina». */
const HOSTS_LOCALES = ['localhost', '127.0.0.1', '::1', '[::1]'] as const;

/**
 * ¿La URL apunta a la base LOCAL DE PRUEBAS?
 *
 * Dos condiciones, y las dos por lista blanca. Una lista negra («que no
 * contenga supabase.co») deja pasar cualquier host que alguien no anticipó, y
 * aquí el coste de equivocarse es escribir en la base de un negocio real.
 *
 * ── El host ────────────────────────────────────────────────────────────────
 *
 * Cuatro literales exactos. La lista blanca también cierra la ofuscación de IP:
 * `postgres://2130706433/db` ES 127.0.0.1 para el sistema operativo, pero no
 * coincide con ningún literal y se rechaza.
 *
 * ── El puerto ──────────────────────────────────────────────────────────────
 *
 * `localhost` no basta. Esta máquina puede tener varios Postgres escuchando —el
 * stack de Supabase de otro proyecto en 54322, uno del sistema en 5432, un
 * pooler en 6543— y todos son «locales». Escribir en cualquiera de ellos sigue
 * siendo escribir donde no toca.
 *
 * `URL.port` devuelve `''` cuando la URL no declara puerto, así que una URL sin
 * puerto se rechaza sola: no se asume 5432 ni ningún otro por defecto. Exigir
 * el puerto EXPLÍCITO es deliberado — quien lo escribe está eligiendo destino.
 */
export function esLocal(url: string): boolean {
  if (url === '') return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (!HOSTS_LOCALES.includes(u.hostname as (typeof HOSTS_LOCALES)[number])) return false;
  return u.port === PGLOCAL_PORT;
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
