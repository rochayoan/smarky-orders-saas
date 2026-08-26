import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client, type Pool } from 'pg';
import { PGLOCAL_URL, crearPool, disponible, migraciones, prepararEsquema } from './pg-local';

/**
 * TARIFA v2 Y COTIZACIÓN MANUAL, CONTRA POSTGRES DE VERDAD (Subfase B).
 *
 * ── Por qué no basta leer el SQL ───────────────────────────────────────────
 *
 * `migration-0025.test.ts` demuestra que el archivo DICE lo correcto: que las
 * tres funciones son SECURITY INVOKER, que hay un solo begin/commit, que el
 * rollback vive dentro de un comentario. Eso hace falta y sigue haciendo falta.
 *
 * Lo que no puede demostrar es lo que el MOTOR hace:
 *
 *   · que `numeric(10,2)` redondea un tercer decimal en silencio —el motivo
 *     entero de que la RPC lo compruebe— y que la comprobación lo atrapa;
 *   · que `'NaN'::numeric > 0` es VERDADERO en Postgres, así que un NaN pasaría
 *     el «monto positivo» si no se rechazara aparte;
 *   · que `for update` serializa de verdad a dos operadores pulsando a la vez;
 *   · que el CHECK sustituido admite exactamente cinco valores;
 *   · que anon y authenticated NO pueden ejecutar, con el ACL de Supabase
 *     modelado —no con el de un Postgres desnudo, que daría un falso verde—.
 *
 * Cada una de esas es una afirmación sobre PostgreSQL, y la única forma honesta
 * de sostenerla es ejecutándola.
 *
 * ── Dos bases, porque hay dos preguntas ────────────────────────────────────
 *
 *   la_fija_tariff_pre    0001–0024 — lo que hay HOY en Production
 *   la_fija_tariff_post   0001–0025 — lo que habría tras aplicar la migración
 *
 * La PRE no es decorado: es lo que permite afirmar que 0025 AÑADE y no cambia,
 * comparando el cuerpo y el ACL de las v1 a los dos lados.
 *
 * ── NUNCA contra Production ────────────────────────────────────────────────
 *
 * La conexión sale de `PGLOCAL_URL` —no de `SUPABASE_URL`— y `esLocal` exige
 * host de la lista blanca Y el puerto 55432 del contenedor. Sin ella, todo se
 * salta en vez de fallar, igual que el resto de evals.
 *
 * ── Cómo se ejecuta ────────────────────────────────────────────────────────
 *
 *     docker run -d --name la-fija-pg -e POSTGRES_PASSWORD=postgres \
 *       -p 55432:5432 postgres:17-alpine
 *
 *     PGLOCAL_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres \
 *       npm run eval:delivery-tariff
 */

const activo = disponible ? describe : describe.skip;

const BASE_PRE = 'la_fija_tariff_pre';
const BASE_POST = 'la_fija_tariff_post';

/** LA TARIFA APROBADA. Banda k cubre ((k-1)*1000, k*1000]; la 1 incluye el 0. */
const TARIFA = [10, 12, 14, 16, 18, 20, 23, 26, 28, 30, 33, 36, 39, 42, 45, 48] as const;

const FIRMA_V2_APPLY = 'public.apply_delivery_quote_v2(uuid, integer, numeric)';
const FIRMA_V2_MARK = 'public.mark_delivery_quote_result_v2(uuid, text, integer)';
const FIRMA_MANUAL = 'public.apply_manual_delivery_quote(uuid, numeric)';

let pool: Pool;
let urlPre = '';
let urlPost = '';
let contador = 0;

function telefono(): string {
  contador += 1;
  return `5917${String(2_000_000 + contador).slice(-7)}`;
}

/** 64 hexadecimales en minúscula: la forma que exigen los CHECK del esquema. */
function hex64(semilla: string): string {
  return semilla
    .split('')
    .map((ch) => (ch.charCodeAt(0) % 16).toString(16))
    .join('')
    .padEnd(64, '0')
    .slice(0, 64);
}

async function crearBase(nombre: string, hasta: string): Promise<string> {
  const admin = new Client({ connectionString: PGLOCAL_URL });
  await admin.connect();
  try {
    await admin.query(`drop database if exists ${nombre} with (force)`);
    await admin.query(`create database ${nombre}`);
  } finally {
    await admin.end();
  }
  const u = new URL(PGLOCAL_URL);
  u.pathname = `/${nombre}`;
  const url = u.toString();
  await prepararEsquema(url, hasta);
  return url;
}

/** El SQL de 0025 tal cual está en el repositorio. */
function sql0025(): string {
  const m = migraciones().find((x) => x.nombre.startsWith('0025'));
  if (!m) throw new Error('falta la migración 0025');
  return m.sql;
}

/**
 * El rollback DOCUMENTADO, extraído del propio archivo entre sus marcadores.
 *
 * Se ejecuta lo que el comentario dice, no una copia retecleada en el test: si
 * alguien edita el bloque y lo deja inservible, esto se pone en rojo.
 */
function rollbackDocumentado(): string {
  const m = sql0025().match(/\[\[ROLLBACK-SQL\]\]([\s\S]*?)\[\[\/ROLLBACK-SQL\]\]/);
  if (!m) throw new Error('0025 no declara el bloque [[ROLLBACK-SQL]]');
  return m[1];
}

async function enTransaccion<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const c = (await pool.connect()) as unknown as Client & { release(): void };
  try {
    await c.query('begin');
    return await fn(c);
  } finally {
    await c.query('rollback');
    c.release();
  }
}

/** Ejecuta algo que DEBE fallar y devuelve el error, dejando la tx utilizable. */
async function rechazo(
  c: Client,
  sql: string,
  params: unknown[] = [],
): Promise<{ code: string; message: string }> {
  await c.query('savepoint intento');
  try {
    await c.query(sql, params);
  } catch (e) {
    await c.query('rollback to savepoint intento');
    const err = e as { code?: string; message?: string };
    return { code: err.code ?? '', message: err.message ?? '' };
  }
  await c.query('rollback to savepoint intento');
  throw new Error('se esperaba un rechazo y la operación fue aceptada');
}

interface OrdenCreada {
  order_id: string;
  order_number: string;
  status: string;
}

/** Menú mínimo + sesión vigente: lo que las RPC de creación exigen. */
async function sembrarSesion(c: Client, precio = 40): Promise<{ sessionId: string; code: string }> {
  const phone = telefono();
  contador += 1;
  const code = `TV${String(contador).padStart(3, '0')}`;
  await c.query(
    `insert into public.menu_items (code, name, category, price, is_active)
     values ($1, 'Silpancho', 'plato', $2, true)`,
    [code, precio],
  );
  const { rows } = await c.query<{ id: string }>(
    `insert into public.menu_sessions
       (source_message_id, token_hash, customer_phone, phone_number_id, expires_at)
     values ($1, $2, $3, 'pnid-test', now() + interval '1 hour')
     returning id`,
    [`wamid.TARIFF_${phone}`, hex64(`tok${phone}`), phone],
  );
  return { sessionId: rows[0].id, code };
}

/** Un pedido nuevo por la vía viva (v3, QR obligatorio desde 0024). */
async function crearPedido(
  c: Client,
  deliveryType: 'delivery' | 'pickup',
  precio = 40,
): Promise<OrdenCreada> {
  const { sessionId, code } = await sembrarSesion(c, precio);
  const { rows } = await c.query<{ r: OrdenCreada }>(
    `select public.create_order_web_v3($1,$2,$3,$4,$5::jsonb,$6,$7) as r`,
    [
      sessionId,
      'Ana Quispe',
      deliveryType,
      null,
      JSON.stringify([{ code, quantity: 2 }]),
      hex64(`fp${sessionId}${deliveryType}`),
      'qr',
    ],
  );
  return rows[0].r;
}

/** Deja el pedido en `pending_manual` con la distancia indicada. */
async function aPendingManual(c: Client, orderId: string, metros: number): Promise<void> {
  await c.query(`select public.mark_delivery_quote_result_v2($1, 'pending_manual', $2)`, [
    orderId,
    metros,
  ]);
}

async function fila(c: Client, orderId: string) {
  const { rows } = await c.query(
    `select status, delivery_quote_status, delivery_amount::text as delivery_amount,
            subtotal_amount::text as subtotal_amount, total_amount::text as total_amount,
            delivery_distance_meters, confirmed_at
       from public.orders where id = $1`,
    [orderId],
  );
  return rows[0];
}

beforeAll(async () => {
  if (!disponible) return;
  urlPre = await crearBase(BASE_PRE, '0024');
  urlPost = await crearBase(BASE_POST, '0025');
  pool = crearPool(urlPost);
}, 300_000);

afterAll(async () => {
  if (pool) await pool.end();
});

// ═══════════════════════════════════════════════════════════════════════════
// 1 · PRE vs POST — la migración AÑADE, no cambia
// ═══════════════════════════════════════════════════════════════════════════

activo('0025 · 1 — PRE no tiene nada de esto', () => {
  it('PRE no conoce las tres RPC nuevas', async () => {
    const c = new Client({ connectionString: urlPre });
    await c.connect();
    try {
      const { rows } = await c.query<{ n: string }>(
        `select p.proname as n from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
          where ns.nspname='public'
            and p.proname in ('apply_delivery_quote_v2','mark_delivery_quote_result_v2','apply_manual_delivery_quote')`,
      );
      expect(rows).toEqual([]);
    } finally {
      await c.end();
    }
  });

  it('PRE RECHAZA pending_manual: el CHECK todavía no lo admite', async () => {
    const c = new Client({ connectionString: urlPre });
    await c.connect();
    try {
      await c.query('begin');
      const orden = await crearPedido(c, 'delivery');
      const err = await rechazo(
        c,
        `update public.orders set delivery_quote_status='pending_manual' where id=$1`,
        [orden.order_id],
      );
      expect(err.code).toBe('23514'); // check_violation
      expect(err.message).toContain('orders_delivery_quote_status_check');
      await c.query('rollback');
    } finally {
      await c.end();
    }
  });
});

activo('0025 · 2 — las RPC v1 quedan INTACTAS', () => {
  it('mismo cuerpo en PRE y POST, byte a byte', async () => {
    const cPre = new Client({ connectionString: urlPre });
    const cPost = new Client({ connectionString: urlPost });
    await cPre.connect();
    await cPost.connect();
    try {
      const sql = `select p.proname, p.prosrc, p.prosecdef, p.proconfig::text, p.proacl::text
                     from pg_proc p join pg_namespace n on n.oid=p.pronamespace
                    where n.nspname='public'
                      and p.proname in ('apply_delivery_quote','mark_delivery_quote_result')
                    order by p.proname`;
      const pre = (await cPre.query(sql)).rows;
      const post = (await cPost.query(sql)).rows;

      expect(pre).toHaveLength(2);
      // Cuerpo, seguridad, search_path Y permisos: los cuatro idénticos.
      expect(post).toEqual(pre);
    } finally {
      await cPre.end();
      await cPost.end();
    }
  });
});

activo('0025 · 3 — POST crea exactamente tres RPC', () => {
  it('las tres, con su firma exacta', async () => {
    const c = new Client({ connectionString: urlPost });
    await c.connect();
    try {
      const { rows } = await c.query<{ f: string }>(
        `select p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as f
           from pg_proc p join pg_namespace n on n.oid=p.pronamespace
          where n.nspname='public'
            and p.proname in ('apply_delivery_quote_v2','mark_delivery_quote_result_v2','apply_manual_delivery_quote')
          order by 1`,
      );
      expect(rows.map((r) => r.f)).toEqual([
        'apply_delivery_quote_v2(p_order_id uuid, p_distance_meters integer, p_delivery_amount numeric)',
        'apply_manual_delivery_quote(p_order_id uuid, p_delivery_amount numeric)',
        'mark_delivery_quote_result_v2(p_order_id uuid, p_status text, p_distance_meters integer)',
      ]);
    } finally {
      await c.end();
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 2 · LA TARIFA — las 16 bandas y sus fronteras, contra el motor
// ═══════════════════════════════════════════════════════════════════════════

activo('0025 · 4 y 5 — las 16 bandas y todas las fronteras', () => {
  /** Cotiza y devuelve lo que quedó GUARDADO, no lo que devolvió la RPC. */
  async function cotizar(metros: number, monto: number) {
    return enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'delivery');
      const { rows } = await c.query<{ r: { result: string; delivery_amount: string } }>(
        `select public.apply_delivery_quote_v2($1,$2,$3) as r`,
        [orden.order_id, metros, monto],
      );
      const guardada = await fila(c, orden.order_id);
      return { rpc: rows[0].r, guardada };
    });
  }

  for (let banda = 1; banda <= 16; banda += 1) {
    const bajo = banda === 1 ? 0 : (banda - 1) * 1000 + 1;
    const alto = banda * 1000;
    const bs = TARIFA[banda - 1];

    it(`banda ${banda}: ${bajo}–${alto} m → Bs ${bs}, en los dos extremos`, async () => {
      for (const metros of [bajo, alto]) {
        const { rpc, guardada } = await cotizar(metros, bs);
        expect(rpc.result, `${metros} m`).toBe('applied');
        expect(Number(guardada.delivery_amount), `${metros} m`).toBe(bs);
        expect(guardada.delivery_quote_status, `${metros} m`).toBe('quoted');
        expect(guardada.status, `${metros} m`).toBe('confirmed');
        expect(guardada.delivery_distance_meters, `${metros} m`).toBe(metros);
      }
    });
  }

  it('el salto de banda ocurre EXACTAMENTE en el metro 1001, 2001, …', async () => {
    // La frontera es lo único que un off-by-one rompería sin que nada más falle.
    for (let banda = 2; banda <= 16; banda += 1) {
      const ultimo = (banda - 1) * 1000; // banda anterior
      const primero = ultimo + 1; // banda actual
      const previa = await cotizar(ultimo, TARIFA[banda - 2]);
      const actual = await cotizar(primero, TARIFA[banda - 1]);
      expect(previa.rpc.result, `${ultimo}`).toBe('applied');
      expect(actual.rpc.result, `${primero}`).toBe('applied');
    }
  });

  it('15999 y 16000 cotizan Bs 48; 16001 exige cotización manual', async () => {
    for (const m of [15_999, 16_000]) {
      const { rpc } = await cotizar(m, 48);
      expect(rpc.result, `${m}`).toBe('applied');
    }
    await enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'delivery');
      const err = await rechazo(c, `select public.apply_delivery_quote_v2($1,$2,$3)`, [
        orden.order_id,
        16_001,
        48,
      ]);
      expect(err.message).toContain('manual quote');
      // Y NO se escribió nada.
      const f = await fila(c, orden.order_id);
      expect(f.delivery_quote_status).toBe('pending');
      expect(Number(f.delivery_amount)).toBe(0);
    });
  });

  it('una distancia mucho mayor tampoco cotiza automáticamente', async () => {
    await enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'delivery');
      const err = await rechazo(c, `select public.apply_delivery_quote_v2($1,$2,$3)`, [
        orden.order_id,
        45_000,
        48,
      ]);
      expect(err.message).toContain('manual quote');
    });
  });

  it('distancia negativa, nula o no entera se rechazan', async () => {
    await enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'delivery');
      const neg = await rechazo(c, `select public.apply_delivery_quote_v2($1,$2,$3)`, [
        orden.order_id,
        -1,
        10,
      ]);
      expect(neg.message).toContain('non-negative');

      const nula = await rechazo(c, `select public.apply_delivery_quote_v2($1,null,$2)`, [
        orden.order_id,
        10,
      ]);
      expect(nula.message).toContain('non-negative');

      // No entera: el propio tipo integer la rechaza antes de entrar.
      const frac = await rechazo(c, `select public.apply_delivery_quote_v2($1,$2::numeric,$3)`, [
        orden.order_id,
        1500.5,
        12,
      ]);
      expect(frac.code).not.toBe('');
    });
  });
});

activo('0025 · 6 — un importe manipulado se rechaza', () => {
  it('el money guard compara contra la TABLA, no contra lo que llega', async () => {
    await enTransaccion(async (c) => {
      // 5 000 m son Bs 18. Se intenta colar Bs 10 (la banda 1) y Bs 48 (la 16).
      for (const falso of [10, 17.99, 20, 48, 0]) {
        const orden = await crearPedido(c, 'delivery');
        const err = await rechazo(c, `select public.apply_delivery_quote_v2($1,$2,$3)`, [
          orden.order_id,
          5_000,
          falso,
        ]);
        expect(err.message, `Bs ${falso}`).toContain('does not match tariff');
        const f = await fila(c, orden.order_id);
        expect(f.delivery_quote_status, `Bs ${falso}`).toBe('pending');
      }
    });
  });

  it('la tarifa VIEJA ya no se acepta: 5 000 m eran Bs 14 y ahora son Bs 18', async () => {
    await enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'delivery');
      const err = await rechazo(c, `select public.apply_delivery_quote_v2($1,$2,$3)`, [
        orden.order_id,
        5_000,
        14,
      ]);
      expect(err.message).toContain('does not match tariff');
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 3 · PENDING_MANUAL
// ═══════════════════════════════════════════════════════════════════════════

activo('0025 · 7 — más de 16 km queda pending_manual, NO out_of_coverage', () => {
  it('escribe el estado y la distancia REAL, y NO toca el dinero', async () => {
    await enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'delivery');
      const { rows } = await c.query<{ r: { result: string; delivery_quote_status: string } }>(
        `select public.mark_delivery_quote_result_v2($1,'pending_manual',$2) as r`,
        [orden.order_id, 21_864],
      );
      expect(rows[0].r.result).toBe('applied');
      expect(rows[0].r.delivery_quote_status).toBe('pending_manual');

      const f = await fila(c, orden.order_id);
      expect(f.delivery_quote_status).toBe('pending_manual');
      expect(f.delivery_distance_meters).toBe(21_864);
      // NO es una cotización: el dinero no se toca y el pedido no se confirma.
      expect(Number(f.delivery_amount)).toBe(0);
      expect(Number(f.total_amount)).toBe(Number(f.subtotal_amount));
      expect(f.status).toBe('awaiting_location');
      expect(f.confirmed_at).toBeNull();
    });
  });

  it('pending_manual exige distancia > 16000', async () => {
    await enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'delivery');
      for (const m of [16_000, 5_000, 0]) {
        const err = await rechazo(c, `select public.mark_delivery_quote_result_v2($1,'pending_manual',$2)`, [
          orden.order_id,
          m,
        ]);
        expect(err.message, `${m}`).toContain('> 16000');
      }
      const sinDistancia = await rechazo(
        c,
        `select public.mark_delivery_quote_result_v2($1,'pending_manual',null)`,
        [orden.order_id],
      );
      expect(sinDistancia.message).toContain('requires distance_meters');
    });
  });

  it('repetirlo con la MISMA distancia es already_applied — no duplica avisos', async () => {
    await enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'delivery');
      const uno = await c.query<{ r: { result: string } }>(
        `select public.mark_delivery_quote_result_v2($1,'pending_manual',$2) as r`,
        [orden.order_id, 20_000],
      );
      const dos = await c.query<{ r: { result: string } }>(
        `select public.mark_delivery_quote_result_v2($1,'pending_manual',$2) as r`,
        [orden.order_id, 20_000],
      );
      expect(uno.rows[0].r.result).toBe('applied');
      // Quien llama solo avisa en 'applied': esto es lo que impide el segundo
      // WhatsApp y la segunda alerta ante un webhook repetido.
      expect(dos.rows[0].r.result).toBe('already_applied');
    });
  });

  it('con distancia distinta es conflict, y no se pisa la guardada', async () => {
    await enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'delivery');
      await aPendingManual(c, orden.order_id, 20_000);
      const { rows } = await c.query<{ r: { result: string } }>(
        `select public.mark_delivery_quote_result_v2($1,'pending_manual',$2) as r`,
        [orden.order_id, 31_000],
      );
      expect(rows[0].r.result).toBe('conflict');
      expect((await fila(c, orden.order_id)).delivery_distance_meters).toBe(20_000);
    });
  });

  it('pending_manual no retrocede: por encima de 16000 los otros destinos se rechazan', async () => {
    await enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'delivery');
      await aPendingManual(c, orden.order_id, 20_000);

      // Ya no llegan a la guarda de conflict: el techo los corta antes.
      for (const destino of ['failed', 'out_of_coverage']) {
        const err = await rechazo(
          c,
          `select public.mark_delivery_quote_result_v2($1,$2,$3)`,
          [orden.order_id, destino, 20_001],
        );
        expect(err.message, destino).toMatch(/admits only pending_manual|not reachable in v2/);
      }
      expect((await fila(c, orden.order_id)).delivery_quote_status).toBe('pending_manual');
    });
  });

  it('un pedido HISTÓRICO en out_of_coverage sigue reconociéndose: conflict, no crash', async () => {
    await enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'delivery');
      // La v2 ya no puede escribirlo, así que se siembra por la vía v1 —que es
      // exactamente como llegó a existir en los pedidos que ya lo llevan—.
      await c.query(`select public.mark_delivery_quote_result($1,'out_of_coverage',$2)`, [
        orden.order_id,
        19_000,
      ]);
      const { rows } = await c.query<{ r: { result: string } }>(
        `select public.mark_delivery_quote_result_v2($1,'failed',null) as r`,
        [orden.order_id],
      );
      expect(rows[0].r.result).toBe('conflict');
      expect((await fila(c, orden.order_id)).delivery_quote_status).toBe('out_of_coverage');
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 3-bis · EL TECHO DE 16 000 m GOBIERNA EL DESENLACE
//
// La matriz completa de `mark_delivery_quote_result_v2`. Es la prueba de que la
// regla comercial vive en la BASE y no solo en el código que la llama: por
// encima de 16 000 m el único destino admitido es 'pending_manual', y cada
// rechazo deja la fila exactamente como estaba.
// ═══════════════════════════════════════════════════════════════════════════

/** Instantánea de todo lo que un rechazo no puede haber tocado. */
async function instantanea(c: Client, orderId: string) {
  const { rows } = await c.query(
    `select status, delivery_quote_status, delivery_amount::text as delivery_amount,
            subtotal_amount::text as subtotal_amount, total_amount::text as total_amount,
            delivery_distance_meters, confirmed_at, updated_at
       from public.orders where id = $1`,
    [orderId],
  );
  return JSON.stringify(rows[0]);
}

activo('0025 · 7-bis — matriz distancia × destino', () => {
  const BAJO = [15_999, 16_000] as const;
  const ALTO = [16_001, 17_000, 18_000, 18_001, 19_000] as const;

  it('por debajo del techo, pending_manual se sigue rechazando', async () => {
    await enTransaccion(async (c) => {
      for (const m of BAJO) {
        const orden = await crearPedido(c, 'delivery');
        const antes = await instantanea(c, orden.order_id);
        const err = await rechazo(
          c,
          `select public.mark_delivery_quote_result_v2($1,'pending_manual',$2)`,
          [orden.order_id, m],
        );
        expect(err.message, `${m}`).toContain('pending_manual requires distance_meters > 16000');
        expect(await instantanea(c, orden.order_id), `${m}`).toBe(antes);
      }
    });
  });

  it('por debajo del techo, failed conserva su significado de fallo real', async () => {
    await enTransaccion(async (c) => {
      for (const m of BAJO) {
        const orden = await crearPedido(c, 'delivery');
        const { rows } = await c.query<{ r: { result: string; delivery_quote_status: string } }>(
          `select public.mark_delivery_quote_result_v2($1,'failed',$2) as r`,
          [orden.order_id, m],
        );
        expect(rows[0].r.result, `${m}`).toBe('applied');
        expect(rows[0].r.delivery_quote_status, `${m}`).toBe('failed');
      }
    });
  });

  it('por encima del techo, pending_manual se admite', async () => {
    await enTransaccion(async (c) => {
      for (const m of ALTO) {
        const orden = await crearPedido(c, 'delivery');
        const { rows } = await c.query<{ r: { result: string; delivery_quote_status: string } }>(
          `select public.mark_delivery_quote_result_v2($1,'pending_manual',$2) as r`,
          [orden.order_id, m],
        );
        expect(rows[0].r.result, `${m}`).toBe('applied');
        expect(rows[0].r.delivery_quote_status, `${m}`).toBe('pending_manual');
        const f = await fila(c, orden.order_id);
        expect(f.delivery_distance_meters, `${m}`).toBe(m);
        // Sigue sin ser una cotización: ni dinero ni QR.
        expect(Number(f.delivery_amount), `${m}`).toBe(0);
        expect(f.status, `${m}`).toBe('awaiting_location');
      }
    });
  });

  it('por encima del techo, failed se rechaza y no deja rastro', async () => {
    await enTransaccion(async (c) => {
      for (const m of ALTO) {
        const orden = await crearPedido(c, 'delivery');
        const antes = await instantanea(c, orden.order_id);
        const err = await rechazo(c, `select public.mark_delivery_quote_result_v2($1,'failed',$2)`, [
          orden.order_id,
          m,
        ]);
        expect(err.message, `${m}`).toContain('admits only pending_manual');
        expect(await instantanea(c, orden.order_id), `${m}`).toBe(antes);
      }
    });
  });

  it('por encima del techo, out_of_coverage se rechaza y no deja rastro', async () => {
    await enTransaccion(async (c) => {
      for (const m of ALTO) {
        const orden = await crearPedido(c, 'delivery');
        const antes = await instantanea(c, orden.order_id);
        const err = await rechazo(
          c,
          `select public.mark_delivery_quote_result_v2($1,'out_of_coverage',$2)`,
          [orden.order_id, m],
        );
        expect(err.message, `${m}`).toContain('not reachable in v2');
        expect(await instantanea(c, orden.order_id), `${m}`).toBe(antes);
      }
    });
  });

  it('out_of_coverage se rechaza a CUALQUIER distancia, también por debajo', async () => {
    await enTransaccion(async (c) => {
      for (const m of [0, 5_000, 15_999, 16_000, 17_000, 19_000]) {
        const orden = await crearPedido(c, 'delivery');
        const antes = await instantanea(c, orden.order_id);
        const err = await rechazo(
          c,
          `select public.mark_delivery_quote_result_v2($1,'out_of_coverage',$2)`,
          [orden.order_id, m],
        );
        expect(err.message, `${m}`).toContain('not reachable in v2');
        // Y JAMÁS con el mensaje del umbral v1.
        expect(err.message, `${m}`).not.toContain('18000');
        expect(await instantanea(c, orden.order_id), `${m}`).toBe(antes);
      }
    });
  });

  it('el QR no se habilita en ninguna celda de la matriz', async () => {
    await enTransaccion(async (c) => {
      for (const m of ALTO) {
        for (const destino of ['pending_manual', 'failed', 'out_of_coverage']) {
          const orden = await crearPedido(c, 'delivery');
          // Savepoint: dos de los tres destinos lanzan, y sin él el primer
          // rechazo abortaría la transacción y el resto de la matriz.
          await c.query('savepoint qr');
          try {
            await c.query(`select public.mark_delivery_quote_result_v2($1,$2,$3)`, [
              orden.order_id,
              destino,
              m,
            ]);
            await c.query('release savepoint qr');
          } catch {
            await c.query('rollback to savepoint qr');
          }
          const f = await fila(c, orden.order_id);
          // 'quoted' es lo único que abre claim_order_notification (0013).
          expect(f.delivery_quote_status, `${destino}@${m}`).not.toBe('quoted');
          expect(Number(f.delivery_amount), `${destino}@${m}`).toBe(0);
          expect(Number(f.total_amount), `${destino}@${m}`).toBe(Number(f.subtotal_amount));
        }
      }
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 4 · COTIZACIÓN MANUAL
// ═══════════════════════════════════════════════════════════════════════════

activo('0025 · 8 y 9 — quién NO puede cotizarse a mano', () => {
  it('Pickup no puede: no es delivery', async () => {
    await enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'pickup');
      const err = await rechazo(c, `select public.apply_manual_delivery_quote($1,$2)`, [
        orden.order_id,
        30,
      ]);
      expect(err.message).toContain('not delivery');
      const f = await fila(c, orden.order_id);
      expect(Number(f.delivery_amount)).toBe(0);
    });
  });

  it('Delivery de 16 000 m o menos no puede: ahí manda la tabla', async () => {
    await enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'delivery');
      // Sin distancia todavía.
      const sin = await rechazo(c, `select public.apply_manual_delivery_quote($1,$2)`, [
        orden.order_id,
        30,
      ]);
      expect(sin.message).toContain('> 16000');

      // Y con una distancia dentro de cobertura, tampoco.
      await c.query(`select public.apply_delivery_quote_v2($1,$2,$3)`, [orden.order_id, 5_000, 18]);
      const dentro = await rechazo(c, `select public.apply_manual_delivery_quote($1,$2)`, [
        orden.order_id,
        30,
      ]);
      expect(dentro.message).toContain('> 16000');
      expect(Number((await fila(c, orden.order_id)).delivery_amount)).toBe(18);
    });
  });

  it('un pedido que NO está en pending_manual falla cerrado', async () => {
    await enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'delivery');
      await c.query(
        `update public.orders set delivery_distance_meters = 20000 where id = $1`,
        [orden.order_id],
      );
      const err = await rechazo(c, `select public.apply_manual_delivery_quote($1,$2)`, [
        orden.order_id,
        30,
      ]);
      expect(err.message).toContain('not pending_manual');
      const f = await fila(c, orden.order_id);
      expect(Number(f.delivery_amount)).toBe(0);
      expect(f.status).toBe('awaiting_location');
    });
  });
});

activo('0025 · 10 — el contrato del monto', () => {
  async function conMonto(monto: string) {
    return enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'delivery');
      await aPendingManual(c, orden.order_id, 20_000);
      const err = await rechazo(c, `select public.apply_manual_delivery_quote($1,$2::numeric)`, [
        orden.order_id,
        monto,
      ]);
      const f = await fila(c, orden.order_id);
      return { err, f };
    });
  }

  async function aceptado(monto: string) {
    return enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'delivery');
      await aPendingManual(c, orden.order_id, 20_000);
      const { rows } = await c.query<{ r: { result: string } }>(
        `select public.apply_manual_delivery_quote($1,$2::numeric) as r`,
        [orden.order_id, monto],
      );
      return { rpc: rows[0].r, f: await fila(c, orden.order_id) };
    });
  }

  it('0 y negativos se rechazan', async () => {
    for (const m of ['0', '0.00', '-1', '-0.01']) {
      const { err, f } = await conMonto(m);
      expect(err.message, m).toContain('greater than zero');
      expect(f.delivery_quote_status, m).toBe('pending_manual');
    }
  });

  it('0.01 es válido; 500.00 es válido', async () => {
    for (const m of ['0.01', '500', '500.00', '499.99']) {
      const { rpc, f } = await aceptado(m);
      expect(rpc.result, m).toBe('applied');
      expect(Number(f.delivery_amount), m).toBe(Number(m));
    }
  });

  it('500.01 supera el máximo', async () => {
    const { err, f } = await conMonto('500.01');
    expect(err.message).toContain('maximum');
    expect(f.delivery_quote_status).toBe('pending_manual');
  });

  it('tres decimales se rechazan — la columna los REDONDEARÍA en silencio', async () => {
    // Este es el caso que justifica la comprobación: numeric(10,2) acepta
    // 12.005 y guarda 12.01 sin error. La RPC lo ataja antes.
    for (const m of ['12.005', '30.123', '0.001']) {
      const { err, f } = await conMonto(m);
      expect(err.message, m).toContain('2 decimals');
      expect(f.delivery_quote_status, m).toBe('pending_manual');
    }
  });

  it('el redondeo silencioso de numeric(10,2) es REAL — por eso hace falta', async () => {
    await enTransaccion(async (c) => {
      const { rows } = await c.query<{ v: string }>(`select (12.005::numeric(10,2))::text as v`);
      // Si esto dejara de redondear, la comprobación de la RPC sobraría.
      expect(Number(rows[0].v)).toBe(12.01);
    });
  });

  it('NaN se rechaza — y `NaN > 0` es VERDADERO en Postgres', async () => {
    await enTransaccion(async (c) => {
      const { rows } = await c.query<{ v: boolean }>(`select ('NaN'::numeric > 0) as v`);
      // La premisa del guard, comprobada: sin el chequeo explícito, un NaN
      // habría pasado el «monto positivo».
      expect(rows[0].v).toBe(true);
    });

    const { err, f } = await conMonto('NaN');
    expect(err.message).toContain('finite');
    expect(f.delivery_quote_status).toBe('pending_manual');
  });

  it('Infinity y -Infinity se rechazan', async () => {
    for (const m of ['Infinity', '-Infinity']) {
      const { err, f } = await conMonto(m);
      expect(err.message, m).toContain('finite');
      expect(f.delivery_quote_status, m).toBe('pending_manual');
    }
  });

  it('NULL se rechaza', async () => {
    await enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'delivery');
      await aPendingManual(c, orden.order_id, 20_000);
      const err = await rechazo(c, `select public.apply_manual_delivery_quote($1,null)`, [
        orden.order_id,
      ]);
      expect(err.message).toContain('required');
    });
  });
});

activo('0025 · 11 y 12 — el total y los tres desenlaces', () => {
  it('total = subtotal + delivery, calculado por la BASE', async () => {
    await enTransaccion(async (c) => {
      // 2 unidades × Bs 40 = Bs 80 de subtotal.
      const orden = await crearPedido(c, 'delivery', 40);
      await aPendingManual(c, orden.order_id, 20_000);
      await c.query(`select public.apply_manual_delivery_quote($1,$2::numeric)`, [
        orden.order_id,
        '55.50',
      ]);

      const f = await fila(c, orden.order_id);
      expect(Number(f.subtotal_amount)).toBe(80);
      expect(Number(f.delivery_amount)).toBe(55.5);
      expect(Number(f.total_amount)).toBe(135.5);
      expect(f.delivery_quote_status).toBe('quoted');
      expect(f.status).toBe('confirmed');
      expect(f.confirmed_at).not.toBeNull();
    });
  });

  it('applied → already_applied → already_applied, sin volver a escribir', async () => {
    await enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'delivery', 40);
      await aPendingManual(c, orden.order_id, 20_000);

      const uno = await c.query<{ r: { result: string; total_amount: string } }>(
        `select public.apply_manual_delivery_quote($1,$2::numeric) as r`,
        [orden.order_id, '45.00'],
      );
      expect(uno.rows[0].r.result).toBe('applied');
      const confirmado = (await fila(c, orden.order_id)).confirmed_at;

      // El caso del CORTE: el proceso murió antes de mandar el QR y se repite.
      for (const intento of [1, 2]) {
        expect(intento).toBeGreaterThan(0);
        const otra = await c.query<{ r: Record<string, unknown> }>(
          `select public.apply_manual_delivery_quote($1,$2::numeric) as r`,
          [orden.order_id, '45.00'],
        );
        expect(otra.rows[0].r.result).toBe('already_applied');
        // Y trae lo que la Subfase C necesita para REANUDAR el envío del QR.
        expect(Object.keys(otra.rows[0].r).sort()).toEqual([
          'delivery_amount',
          'delivery_distance_meters',
          'delivery_quote_status',
          'order_id',
          'order_number',
          'result',
          'status',
          'total_amount',
        ]);
        expect(otra.rows[0].r.status).toBe('confirmed');
        expect(Number(otra.rows[0].r.total_amount)).toBe(125);
      }

      // `confirmed_at` no se movió: coalesce protege el instante original.
      expect((await fila(c, orden.order_id)).confirmed_at).toEqual(confirmado);
    });
  });

  it('un monto DISTINTO sobre una tarifa aplicada es conflict y no la pisa', async () => {
    await enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'delivery', 40);
      await aPendingManual(c, orden.order_id, 20_000);
      await c.query(`select public.apply_manual_delivery_quote($1,$2::numeric)`, [
        orden.order_id,
        '45.00',
      ]);

      const { rows } = await c.query<{ r: { result: string } }>(
        `select public.apply_manual_delivery_quote($1,$2::numeric) as r`,
        [orden.order_id, '90.00'],
      );
      expect(rows[0].r.result).toBe('conflict');

      const f = await fila(c, orden.order_id);
      expect(Number(f.delivery_amount)).toBe(45);
      expect(Number(f.total_amount)).toBe(125);
    });
  });

  it('pedido inexistente → P1001, igual que las RPC vigentes', async () => {
    await enTransaccion(async (c) => {
      const err = await rechazo(
        c,
        `select public.apply_manual_delivery_quote('00000000-0000-4000-8000-000000000000'::uuid, 30)`,
      );
      expect(err.code).toBe('P1001');
      expect(err.message).toContain('order not found');
    });
  });
});

activo('0025 · 13 — concurrencia REAL: dos operadores a la vez', () => {
  it('`for update` serializa: se aplica UN monto, el otro ve el resultado', async () => {
    // Fuera de `enTransaccion`: la concurrencia se prueba con conexiones de
    // verdad, no simulando paralelismo dentro de una sola.
    const setup = await pool.connect();
    let orderId = '';
    try {
      const orden = await crearPedido(setup as unknown as Client, 'delivery', 40);
      orderId = orden.order_id;
      await aPendingManual(setup as unknown as Client, orderId, 20_000);
    } finally {
      setup.release();
    }

    const intento = async (monto: string) => {
      const c = await pool.connect();
      try {
        const { rows } = await c.query<{ r: { result: string } }>(
          `select public.apply_manual_delivery_quote($1,$2::numeric) as r`,
          [orderId, monto],
        );
        return rows[0].r.result;
      } finally {
        c.release();
      }
    };

    const [a, b] = await Promise.all([intento('45.00'), intento('90.00')]);
    const resultados = [a, b].sort();

    // Uno aplica; el otro NO puede aplicar un segundo monto. Cuál gana depende
    // del planificador y no importa: lo que importa es que solo hay un ganador.
    expect(resultados.filter((r) => r === 'applied')).toHaveLength(1);
    expect(resultados.filter((r) => r === 'conflict')).toHaveLength(1);

    const c = await pool.connect();
    try {
      const f = await fila(c as unknown as Client, orderId);
      expect(f.delivery_quote_status).toBe('quoted');
      expect([45, 90]).toContain(Number(f.delivery_amount));
      expect(Number(f.total_amount)).toBe(80 + Number(f.delivery_amount));
    } finally {
      c.release();
    }
  });

  it('dos mark concurrentes producen un solo `applied`', async () => {
    const setup = await pool.connect();
    let orderId = '';
    try {
      const orden = await crearPedido(setup as unknown as Client, 'delivery');
      orderId = orden.order_id;
    } finally {
      setup.release();
    }

    const marcar = async () => {
      const c = await pool.connect();
      try {
        const { rows } = await c.query<{ r: { result: string } }>(
          `select public.mark_delivery_quote_result_v2($1,'pending_manual',$2) as r`,
          [orderId, 25_000],
        );
        return rows[0].r.result;
      } finally {
        c.release();
      }
    };

    const res = (await Promise.all([marcar(), marcar(), marcar()])).sort();
    // Es lo que garantiza UN aviso al cliente y UNA alerta a Telegram.
    expect(res.filter((r) => r === 'applied')).toHaveLength(1);
    expect(res.filter((r) => r === 'already_applied')).toHaveLength(2);
  });
});

activo('0025 · 14 — ningún error deja escritura parcial', () => {
  it('el rechazo del monto no altera NADA de la fila', async () => {
    await enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'delivery', 40);
      await aPendingManual(c, orden.order_id, 20_000);
      const antes = await fila(c, orden.order_id);

      for (const m of ['0', '500.01', '12.005', 'NaN', 'Infinity']) {
        await rechazo(c, `select public.apply_manual_delivery_quote($1,$2::numeric)`, [
          orden.order_id,
          m,
        ]);
      }

      expect(await fila(c, orden.order_id)).toEqual(antes);
    });
  });

  it('el rechazo del money guard no altera NADA de la fila', async () => {
    await enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'delivery');
      const antes = await fila(c, orden.order_id);
      await rechazo(c, `select public.apply_delivery_quote_v2($1,$2,$3)`, [
        orden.order_id,
        5_000,
        99,
      ]);
      expect(await fila(c, orden.order_id)).toEqual(antes);
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 5 · ESQUEMA, SEGURIDAD Y PERMISOS
// ═══════════════════════════════════════════════════════════════════════════

activo('0025 · 15 — el CHECK, con exactamente cinco estados', () => {
  it('un solo CHECK, con su nombre original y los cinco valores', async () => {
    const c = new Client({ connectionString: urlPost });
    await c.connect();
    try {
      const { rows } = await c.query<{ conname: string; def: string }>(
        `select con.conname, pg_get_constraintdef(con.oid) as def
           from pg_constraint con
          where con.conrelid='public.orders'::regclass and con.contype='c'
            and pg_get_constraintdef(con.oid) like '%delivery_quote_status%'`,
      );
      // NO se añadió un segundo CHECK equivalente.
      expect(rows).toHaveLength(1);
      expect(rows[0].conname).toBe('orders_delivery_quote_status_check');
      for (const v of ['pending', 'quoted', 'failed', 'out_of_coverage', 'pending_manual']) {
        expect(rows[0].def, v).toContain(`'${v}'`);
      }
    } finally {
      await c.end();
    }
  });

  it('acepta los cinco y NULL; rechaza cualquier otro', async () => {
    await enTransaccion(async (c) => {
      const orden = await crearPedido(c, 'delivery');
      for (const v of ['pending', 'quoted', 'failed', 'out_of_coverage', 'pending_manual']) {
        await c.query(`update public.orders set delivery_quote_status=$1 where id=$2`, [
          v,
          orden.order_id,
        ]);
      }
      await c.query(`update public.orders set delivery_quote_status=null where id=$1`, [
        orden.order_id,
      ]);

      const err = await rechazo(
        c,
        `update public.orders set delivery_quote_status='inventado' where id=$1`,
        [orden.order_id],
      );
      expect(err.code).toBe('23514');
    });
  });
});

activo('0025 · 16, 17 y 18 — seguridad y permisos efectivos', () => {
  it('las tres son SECURITY INVOKER con search_path fijado', async () => {
    const c = new Client({ connectionString: urlPost });
    await c.connect();
    try {
      const { rows } = await c.query<{ proname: string; prosecdef: boolean; cfg: string[] }>(
        `select p.proname, p.prosecdef, p.proconfig as cfg
           from pg_proc p join pg_namespace n on n.oid=p.pronamespace
          where n.nspname='public'
            and p.proname in ('apply_delivery_quote_v2','mark_delivery_quote_result_v2','apply_manual_delivery_quote')
          order by 1`,
      );
      expect(rows).toHaveLength(3);
      for (const r of rows) {
        // NUNCA definer: una RPC de dinero no corre con los privilegios del dueño.
        expect(r.prosecdef, r.proname).toBe(false);
        expect(r.cfg, r.proname).toEqual(['search_path=public']);
      }
    } finally {
      await c.end();
    }
  });

  it('anon, authenticated y PUBLIC NO pueden ejecutarlas', async () => {
    const c = new Client({ connectionString: urlPost });
    await c.connect();
    try {
      for (const firma of [FIRMA_V2_APPLY, FIRMA_V2_MARK, FIRMA_MANUAL]) {
        for (const rol of ['anon', 'authenticated', 'public']) {
          const { rows } = await c.query<{ p: boolean }>(
            `select has_function_privilege($1, $2, 'execute') as p`,
            [rol, firma],
          );
          expect(rows[0].p, `${rol} → ${firma}`).toBe(false);
        }
      }
    } finally {
      await c.end();
    }
  });

  it('service_role SÍ puede ejecutarlas', async () => {
    const c = new Client({ connectionString: urlPost });
    await c.connect();
    try {
      for (const firma of [FIRMA_V2_APPLY, FIRMA_V2_MARK, FIRMA_MANUAL]) {
        const { rows } = await c.query<{ p: boolean }>(
          `select has_function_privilege('service_role', $1, 'execute') as p`,
          [firma],
        );
        expect(rows[0].p, firma).toBe(true);
      }
    } finally {
      await c.end();
    }
  });

  it('el ACL es exactamente el mismo que el de las RPC vigentes', async () => {
    const c = new Client({ connectionString: urlPost });
    await c.connect();
    try {
      const { rows } = await c.query<{ proname: string; acl: string }>(
        `select p.proname, p.proacl::text as acl
           from pg_proc p join pg_namespace n on n.oid=p.pronamespace
          where n.nspname='public'
            and p.proname in ('apply_delivery_quote','apply_delivery_quote_v2',
                              'mark_delivery_quote_result','mark_delivery_quote_result_v2',
                              'apply_manual_delivery_quote')`,
      );
      expect(rows).toHaveLength(5);
      const distintos = new Set(rows.map((r) => r.acl));
      // Las cinco comparten ACL: las nuevas no aflojan nada.
      expect(distintos.size).toBe(1);
    } finally {
      await c.end();
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 6 · ROLLBACK
// ═══════════════════════════════════════════════════════════════════════════

activo('0025 · 19 — el rollback DOCUMENTADO reconstruye el contrato PRE', () => {
  it('ejecutado tal cual está en el archivo, deja la base como 0024', async () => {
    const base = 'la_fija_tariff_rollback';
    const url = await crearBase(base, '0025');
    const c = new Client({ connectionString: url });
    await c.connect();
    try {
      await c.query('begin');
      await c.query(rollbackDocumentado());
      await c.query('commit');

      // Las tres nuevas desaparecieron.
      const { rows: nuevas } = await c.query(
        `select p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
          where n.nspname='public'
            and p.proname in ('apply_delivery_quote_v2','mark_delivery_quote_result_v2','apply_manual_delivery_quote')`,
      );
      expect(nuevas).toEqual([]);

      // Las v1 siguen ahí.
      const { rows: viejas } = await c.query(
        `select p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
          where n.nspname='public'
            and p.proname in ('apply_delivery_quote','mark_delivery_quote_result') order by 1`,
      );
      expect(viejas.map((r) => r.proname)).toEqual([
        'apply_delivery_quote',
        'mark_delivery_quote_result',
      ]);

      // Y el CHECK vuelve a ser EXACTAMENTE el de PRE.
      const def = async (cli: Client) =>
        (
          await cli.query<{ d: string }>(
            `select pg_get_constraintdef(oid) d from pg_constraint
              where conrelid='public.orders'::regclass
                and conname='orders_delivery_quote_status_check'`,
          )
        ).rows[0].d;

      const cPre = new Client({ connectionString: urlPre });
      await cPre.connect();
      try {
        expect(await def(c)).toBe(await def(cPre));
      } finally {
        await cPre.end();
      }
    } finally {
      await c.end();
    }
  }, 300_000);

  it('el rollback NO toca pedidos ni borra datos', async () => {
    const bloque = rollbackDocumentado().toLowerCase();
    for (const prohibido of ['delete from', 'truncate', 'update public.orders']) {
      expect(bloque, prohibido).not.toContain(prohibido);
    }
  });
});
