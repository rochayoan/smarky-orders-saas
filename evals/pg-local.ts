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
 * Prefijo de la migración MÁS ALTA del repositorio, leído de la carpeta.
 *
 * Antes de la Subfase C el default de `prepararEsquema` era el literal '0024' y
 * su docstring afirmaba «sigue a la migración más alta». Al entrar 0025 esa
 * afirmación dejó de ser cierta sin que nada se pusiera en rojo: las llamadas
 * sin cutoff seguían preparando un esquema una migración por detrás, en verde y
 * en silencio. Justamente el falso verde que las tres puertas existen para
 * impedir, colado por la puerta de al lado.
 *
 * Derivarlo de `readdirSync` cierra la clase entera de fallo: la próxima
 * migración lo mueve sola y nadie tiene que acordarse de tocar un número.
 */
export function ultimoCutoff(): string {
  const todas = migraciones();
  if (todas.length === 0) {
    throw new Error('ultimoCutoff: no hay migraciones en supabase/migrations.');
  }
  // `migraciones()` ya viene ordenada por nombre y los prefijos son numéricos de
  // ancho fijo, así que el orden lexicográfico y el numérico coinciden.
  return todas[todas.length - 1].nombre.slice(0, 4);
}

/**
 * Deja la base con las migraciones aplicadas hasta `hasta`, INCLUSIVE.
 *
 * Se aplica el esquema entero y no solo las últimas: las nuevas dependen de
 * `orders`, `order_notifications` y `payment_proofs`, y probarlas sobre un
 * esquema recortado a mano probaría un esquema que no existe en ningún sitio.
 *
 * El default sigue a la migración más alta del repositorio, y ahora lo hace DE
 * VERDAD: sale de `ultimoCutoff()`, que lee la carpeta. Que apunte a la última
 * es lo que sostiene la premisa de los evals —lo que interrogan después es la
 * definición que GANA, no la de un archivo concreto—, y mientras fue un literal
 * esa premisa se rompía sola con cada migración nueva.
 *
 * `hasta` permite parar antes —el catch-up de 0023 se ejercita aparte, sobre
 * una base que todavía tiene el puente; y el caso de los pedidos cash
 * históricos necesita sembrar en 0023 y aplicar 0024 encima.
 *
 * ── FALLA CERRADO ──────────────────────────────────────────────────────────
 *
 * Antes de 5D.9N.H, `hasta` era una sugerencia: el bucle recorría, cortaba y
 * volvía sin decir nada. Pedir '0024' con la migración ausente, escribir '0O24'
 * o apuntar a una carpeta incompleta terminaba igual —en silencio y en verde—
 * y el eval interrogaba después un esquema que no era el que creía. Eso ya pasó
 * una vez, así que ahora hay tres puertas y las tres lanzan:
 *
 *   1. destino que no es el contenedor local  → no se conecta siquiera;
 *   2. cutoff que no existe, o que existe más de una vez → no se aplica nada;
 *   3. cutoff que no llegó a aplicarse        → excepción al terminar.
 *
 * Ningún mensaje incluye la URL ni las credenciales: solo prefijos y nombres
 * de archivo.
 */
export async function prepararEsquema(
  url: string,
  // Se evalúa en CADA llamada, así que una migración nueva mueve el default sin
  // que nadie toque este archivo. Un cutoff explícito lo sigue ganando siempre.
  hasta: string = ultimoCutoff(),
): Promise<void> {
  // ── Puerta 1: el destino, ANTES de abrir la conexión ──────────────────────
  //
  // Aplicar 23 migraciones es escribir. La misma lista blanca de host y puerto
  // que gobierna `disponible` gobierna también esto, para que ningún camino
  // —una URL derivada, un parámetro pasado a mano— se salte la puerta.
  if (!esLocal(url)) {
    throw new Error(
      'prepararEsquema: destino rechazado. Las migraciones solo se aplican sobre el ' +
        `contenedor local de pruebas (host de la lista blanca y puerto ${PGLOCAL_PORT}).`,
    );
  }

  // ── Puerta 2: el cutoff tiene que existir, y exactamente una vez ──────────
  const todas = migraciones();
  const objetivo = todas.filter((m) => m.nombre.slice(0, 4) === hasta);
  if (objetivo.length !== 1) {
    const prefijos = todas.map((m) => m.nombre.slice(0, 4)).join(', ');
    throw new Error(
      `prepararEsquema: el cutoff '${hasta}' corresponde a ${objetivo.length} migraciones ` +
        'y tiene que corresponder exactamente a 1. Prefijos disponibles: ' +
        `${prefijos === '' ? '(ninguno)' : prefijos}.`,
    );
  }
  const cutoff = objetivo[0].nombre;

  // ── Aplicar, anotando lo que REALMENTE corrió ─────────────────────────────
  const aplicadas: string[] = [];
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(BOOTSTRAP);
    for (const { nombre, sql } of todas) {
      if (nombre.slice(0, 4) > hasta) break;
      try {
        await client.query(sql);
      } catch (e) {
        throw new Error(`migración ${nombre}: ${(e as Error).message}`);
      }
      aplicadas.push(nombre);
    }
  } finally {
    await client.end();
  }

  // ── Puerta 3: ¿se llegó de verdad? ────────────────────────────────────────
  //
  // La lista sale de las migraciones que no lanzaron, no de la intención. Es lo
  // que separa "pedí 0024" de "0024 corrió".
  if (!aplicadas.includes(cutoff)) {
    throw new Error(
      `prepararEsquema: se pidió llegar hasta ${cutoff} y no se aplicó. Aplicadas: ` +
        `${aplicadas.length === 0 ? '(ninguna)' : aplicadas.join(', ')}.`,
    );
  }
}

/**
 * Pool para los evals. `max` alto a propósito: la concurrencia se prueba con
 * conexiones DE VERDAD, no simulando paralelismo dentro de una sola.
 */
export function crearPool(url: string): Pool {
  return new Pool({ connectionString: url, max: 8 });
}
