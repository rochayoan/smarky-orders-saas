import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client, type Pool } from 'pg';
import { PGLOCAL_URL, crearPool, disponible, migraciones, prepararEsquema } from './pg-local';

/**
 * QR OBLIGATORIO, CONTRA POSTGRES DE VERDAD (5D.9N).
 *
 * ── Qué se está probando ───────────────────────────────────────────────────
 *
 * 0024 pone DOS barreras y las dos hacen falta por razones distintas:
 *
 *   create_order_web_v3  rechaza en su VALIDACIÓN 1b, antes del INSERT.
 *   trg_orders_require_qr  rechaza cualquier INSERT, venga de donde venga.
 *
 * Un test de texto sobre el archivo no distinguiría una de otra, y justamente
 * la diferencia entre ambas es el motivo de que existan las dos: el DEFAULT
 * `next_order_number()` consume `nextval('order_number_seq')` al construir la
 * tupla, ANTES de que corran los triggers BEFORE, y las secuencias no se
 * deshacen al hacer rollback. Solo ejecutándolo se ve que v3 no quema números
 * de pedido y que el trigger, llegando después, sí lo haría. Ese contraste está
 * en `1 · EL NÚMERO DE PEDIDO`.
 *
 * ── Base propia y todo reversible ──────────────────────────────────────────
 *
 * Base aparte (`la_fija_qronly`) y cada caso dentro de `begin … rollback`. Los
 * rechazos se aíslan con SAVEPOINT porque un `raise` aborta la transacción y
 * las lecturas posteriores fallarían por eso y no por lo que se quiere medir.
 *
 * El caso de los pedidos históricos NO cabe en ese molde: necesita una base con
 * la cadena hasta 0023, un pedido en efectivo creado cuando eso era legal, y
 * 0024 aplicada ENCIMA. Va en su propia base (`la_fija_qrhist`), y el trigger
 * queda activo todo el tiempo — desactivarlo para fabricar el caso probaría un
 * mundo que no existe.
 *
 * ── NUNCA contra Production ────────────────────────────────────────────────
 *
 * La conexión sale de `PGLOCAL_URL` —no de `SUPABASE_URL`— y `esLocal` exige
 * host local Y el puerto 55432 del contenedor. Sin ella los casos se SALTAN.
 * La puerta en sí se prueba en `pickup-qr.eval.ts`, que corre siempre.
 *
 * ── Cómo se ejecuta ────────────────────────────────────────────────────────
 *
 *     docker run -d --name la-fija-pg -e POSTGRES_PASSWORD=postgres \
 *       -p 55432:5432 postgres:17-alpine
 *
 *     PGLOCAL_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres \
 *       npx vitest run --config vitest.eval.config.ts evals/qr-only.eval.ts
 */

const activo = disponible ? describe : describe.skip;

const BASE = 'la_fija_qronly';
const BASE_HIST = 'la_fija_qrhist';

let pool: Pool;
let urlHist = '';
let contador = 0;

function telefono(): string {
  contador += 1;
  return `5917${String(1_000_000 + contador).slice(-7)}`;
}

/** 64 hexadecimales en minúscula, la forma que exigen los CHECK del esquema. */
function hex64(semilla: string): string {
  return semilla
    .split('')
    .map((c) => c.charCodeAt(0).toString(16).padStart(2, '0'))
    .join('')
    .padEnd(64, '0')
    .slice(0, 64);
}

async function crearBase(nombre: string): Promise<string> {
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
  return u.toString();
}

/** El SQL de 0024 tal cual está en el repositorio. */
function sql0024(): string {
  const m = migraciones().find((x) => x.nombre.startsWith('0024'));
  if (!m) throw new Error('falta la migración 0024');
  return m.sql;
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

/**
 * Ejecuta algo que DEBE fallar y devuelve el error, dejando la transacción
 * utilizable.
 *
 * El SAVEPOINT es lo que permite seguir midiendo después del rechazo: sin él,
 * Postgres deja la transacción abortada y cualquier `select` posterior
 * respondería 25P02 en vez del dato que se quiere comprobar.
 */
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

/** Menú mínimo y sesión vigente: lo que las RPC exigen para entrar. */
async function sembrarSesion(
  c: Client,
  phone: string,
  precio = 40,
): Promise<{ sessionId: string; code: string }> {
  contador += 1;
  const code = `QR${String(contador).padStart(3, '0')}`;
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
    [`wamid.QRONLY_${phone}`, hex64(`tok${phone}`), phone],
  );
  return { sessionId: rows[0].id, code };
}

interface OrdenCreada {
  order_id: string;
  order_number: string;
  status: string;
  payment_method: string;
  created: boolean;
}

const LLAMADA_V3 = `select public.create_order_web_v3($1,$2,$3,$4,$5::jsonb,$6,$7) as r`;
const LLAMADA_V2 = `select public.create_order_web_v2($1,$2,$3,$4,$5::jsonb,$6,$7) as r`;
const LLAMADA_V1 = `select public.create_order_web($1,$2,$3,$4,$5::jsonb,$6) as r`;

function argsV3(
  sessionId: string,
  code: string,
  over: { deliveryType?: string; paymentMethod?: string | null; fingerprint?: string } = {},
): unknown[] {
  return [
    sessionId,
    'Ana Quispe',
    over.deliveryType ?? 'pickup',
    null,
    JSON.stringify([{ code, quantity: 2 }]),
    over.fingerprint ?? hex64(`fp${sessionId}${over.deliveryType ?? 'pickup'}`),
    over.paymentMethod === undefined ? 'qr' : over.paymentMethod,
  ];
}

async function crearConQr(
  c: Client,
  sessionId: string,
  code: string,
  deliveryType = 'pickup',
  fingerprint?: string,
): Promise<OrdenCreada> {
  const { rows } = await c.query<{ r: OrdenCreada }>(
    LLAMADA_V3,
    argsV3(sessionId, code, { deliveryType, fingerprint }),
  );
  return rows[0].r;
}

/** El valor actual de la secuencia de números de pedido. `null` si nunca se usó. */
async function secuencia(c: Client): Promise<string | null> {
  const { rows } = await c.query<{ v: string | null }>(
    `select pg_sequence_last_value('public.order_number_seq'::regclass)::text as v`,
  );
  return rows[0].v;
}

async function conteos(c: Client): Promise<{ orders: number; items: number; notifs: number }> {
  const { rows } = await c.query<{ o: string; i: string; n: string }>(
    `select (select count(*) from public.orders)              as o,
            (select count(*) from public.order_items)         as i,
            (select count(*) from public.order_notifications) as n`,
  );
  return { orders: Number(rows[0].o), items: Number(rows[0].i), notifs: Number(rows[0].n) };
}

beforeAll(async () => {
  if (!disponible) return;

  const url = await crearBase(BASE);
  await prepararEsquema(url); // cadena completa vigente, incluida la migración más alta
  pool = crearPool(url);

  // La base de los pedidos históricos se queda EN 0023 por ahora: el caso 7
  // siembra el pedido en efectivo y solo después aplica 0024.
  urlHist = await crearBase(BASE_HIST);
  await prepararEsquema(urlHist, '0023');
}, 240_000);

afterAll(async () => {
  if (pool) await pool.end();
});

// ══════════════════════════════════════════════════════════════════════════
// 1 · EL NÚMERO DE PEDIDO — por qué hacen falta LAS DOS barreras
// ══════════════════════════════════════════════════════════════════════════

activo('5D.9N · 1 — v3 rechaza ANTES de reservar order_number', () => {
  it('un intento con cash por v3 no consume la secuencia', async () => {
    await enTransaccion(async (c) => {
      const s = await sembrarSesion(c, telefono());

      const antes = await secuencia(c);
      const err = await rechazo(c, LLAMADA_V3, argsV3(s.sessionId, s.code, { paymentMethod: 'cash' }));
      const despues = await secuencia(c);

      expect(err.code).toBe('22023');
      expect(err.message).toContain('payment_method must be qr');
      // Las secuencias NO se deshacen con rollback: si el número se hubiera
      // reservado, este valor sería distinto aunque el pedido no exista.
      expect(despues).toBe(antes);
    });
  });

  it('en cambio el TRIGGER llega tarde: por v2 el número sí se quema', async () => {
    await enTransaccion(async (c) => {
      const s = await sembrarSesion(c, telefono());

      const antes = await secuencia(c);
      const err = await rechazo(c, LLAMADA_V2, argsV3(s.sessionId, s.code, { paymentMethod: 'cash' }));
      const despues = await secuencia(c);

      // v2 acepta 'cash' en su propia validación; quien lo para es el trigger,
      // y para entonces el DEFAULT next_order_number() ya corrió.
      expect(err.code).toBe('22023');
      expect(err.message).toContain('payment_method must be qr for new orders');
      expect(despues).not.toBe(antes);

      // Esta es la demostración de que redefinir v3 no era redundante con el
      // trigger: en la vía VIVA el número no se pierde; en la legacy, sí.
    });
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 2 · CASH Y NULL RECHAZADOS EN LAS DOS MODALIDADES
// ══════════════════════════════════════════════════════════════════════════

activo('5D.9N · 2 — create_order_web_v3 solo admite qr', () => {
  it('RECHAZA cash en Delivery', async () => {
    await enTransaccion(async (c) => {
      const s = await sembrarSesion(c, telefono());
      const err = await rechazo(
        c,
        LLAMADA_V3,
        argsV3(s.sessionId, s.code, { deliveryType: 'delivery', paymentMethod: 'cash' }),
      );
      expect(err.code).toBe('22023');
      expect(err.message).toContain('payment_method must be qr');
    });
  });

  it('RECHAZA cash en Pickup', async () => {
    await enTransaccion(async (c) => {
      const s = await sembrarSesion(c, telefono());
      const err = await rechazo(
        c,
        LLAMADA_V3,
        argsV3(s.sessionId, s.code, { deliveryType: 'pickup', paymentMethod: 'cash' }),
      );
      expect(err.code).toBe('22023');
      expect(err.message).toContain('payment_method must be qr');
    });
  });

  it('RECHAZA NULL: no hay pedido "sin método" por omisión', async () => {
    await enTransaccion(async (c) => {
      const s = await sembrarSesion(c, telefono());
      const err = await rechazo(
        c,
        LLAMADA_V3,
        argsV3(s.sessionId, s.code, { paymentMethod: null }),
      );
      expect(err.code).toBe('22023');
      expect(err.message).toContain('payment_method must be qr');
    });
  });

  it('RECHAZA cualquier otro valor', async () => {
    await enTransaccion(async (c) => {
      const s = await sembrarSesion(c, telefono());
      for (const v of ['card', 'CASH', 'QR', 'transferencia', '']) {
        const err = await rechazo(
          c,
          LLAMADA_V3,
          argsV3(s.sessionId, s.code, { paymentMethod: v }),
        );
        expect(err.code, v).toBe('22023');
      }
    });
  });

  it('tras el rechazo no queda NADA: ni pedido, ni líneas, ni avisos', async () => {
    await enTransaccion(async (c) => {
      const s = await sembrarSesion(c, telefono());

      const antes = await conteos(c);
      await rechazo(c, LLAMADA_V3, argsV3(s.sessionId, s.code, { paymentMethod: 'cash' }));
      const despues = await conteos(c);

      expect(despues).toEqual(antes);
      expect(despues.orders).toBe(antes.orders);
      expect(despues.items).toBe(antes.items);
      expect(despues.notifs).toBe(antes.notifs);
    });
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 3 · LAS VÍAS LEGACY Y EL INSERT DIRECTO
// ══════════════════════════════════════════════════════════════════════════

activo('5D.9N · 3 — el trigger cubre lo que v3 no ve', () => {
  it('create_order_web (v1) queda bloqueada: inserta payment_method NULL', async () => {
    await enTransaccion(async (c) => {
      const s = await sembrarSesion(c, telefono());
      // v1 ni siquiera tiene el parámetro: su bypass no era 'cash', era NULL.
      const err = await rechazo(c, LLAMADA_V1, [
        s.sessionId,
        'Ana Quispe',
        'pickup',
        null,
        JSON.stringify([{ code: s.code, quantity: 2 }]),
        hex64(`fpv1${s.sessionId}`),
      ]);
      expect(err.code).toBe('22023');
      expect(err.message).toContain('payment_method must be qr for new orders');
    });
  });

  it('create_order_web_v2 queda bloqueada aunque ella acepte cash', async () => {
    await enTransaccion(async (c) => {
      const s = await sembrarSesion(c, telefono());
      const err = await rechazo(
        c,
        LLAMADA_V2,
        argsV3(s.sessionId, s.code, { paymentMethod: 'cash' }),
      );
      expect(err.code).toBe('22023');
      expect(err.message).toContain('payment_method must be qr for new orders');
    });
  });

  it('un INSERT DIRECTO con cash tampoco pasa', async () => {
    await enTransaccion(async (c) => {
      const err = await rechazo(
        c,
        `insert into public.orders
           (customer_phone, delivery_type, status, payment_method,
            subtotal_amount, delivery_amount, total_amount)
         values ($1, 'pickup', 'confirmed', 'cash', 50, 0, 50)`,
        [telefono()],
      );
      expect(err.code).toBe('22023');
      expect(err.message).toContain('payment_method must be qr for new orders');
    });
  });

  it('un INSERT DIRECTO sin payment_method tampoco pasa', async () => {
    await enTransaccion(async (c) => {
      const err = await rechazo(
        c,
        `insert into public.orders
           (customer_phone, delivery_type, status,
            subtotal_amount, delivery_amount, total_amount)
         values ($1, 'pickup', 'confirmed', 50, 0, 50)`,
        [telefono()],
      );
      expect(err.code).toBe('22023');
      expect(err.message).toContain('payment_method must be qr for new orders');
    });
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 4 · QR SIGUE FUNCIONANDO — las dos modalidades, sin tocarse entre sí
// ══════════════════════════════════════════════════════════════════════════

activo('5D.9N · 4 — el camino bueno no se rompió', () => {
  it('QR + Pickup crea el pedido, confirmado y sin envío', async () => {
    await enTransaccion(async (c) => {
      const s = await sembrarSesion(c, telefono());
      const orden = await crearConQr(c, s.sessionId, s.code, 'pickup');

      expect(orden.created).toBe(true);
      expect(orden.payment_method).toBe('qr');
      expect(orden.status).toBe('confirmed');
      expect(orden.order_number).toMatch(/^ORD-\d{6}$/);

      const { rows } = await c.query(
        `select delivery_type, payment_method, delivery_amount, delivery_pricing
           from public.orders where id = $1`,
        [orden.order_id],
      );
      expect(rows[0].delivery_type).toBe('pickup');
      expect(rows[0].payment_method).toBe('qr');
      expect(Number(rows[0].delivery_amount)).toBe(0);
      expect(rows[0].delivery_pricing).toBeNull();
    });
  });

  it('QR + Delivery crea el pedido y CONSERVA el pricing dinámico', async () => {
    await enTransaccion(async (c) => {
      const s = await sembrarSesion(c, telefono());
      const orden = await crearConQr(c, s.sessionId, s.code, 'delivery');

      expect(orden.created).toBe(true);
      expect(orden.payment_method).toBe('qr');

      const { rows } = await c.query(
        `select delivery_type, status, delivery_pricing, delivery_quote_status
           from public.orders where id = $1`,
        [orden.order_id],
      );
      // 5D.9N no toca la modalidad: delivery sigue naciendo a la espera de
      // ubicación y con la cotización dinámica pendiente.
      expect(rows[0].delivery_type).toBe('delivery');
      expect(rows[0].status).toBe('awaiting_location');
      expect(rows[0].delivery_pricing).toBe('dynamic');
      expect(rows[0].delivery_quote_status).toBe('pending');
    });
  });

  it('el reintento con el mismo carrito devuelve el MISMO pedido', async () => {
    await enTransaccion(async (c) => {
      const s = await sembrarSesion(c, telefono());
      const fp = hex64(`reintento${s.sessionId}`);

      const primera = await crearConQr(c, s.sessionId, s.code, 'pickup', fp);
      const segunda = await crearConQr(c, s.sessionId, s.code, 'pickup', fp);

      expect(primera.created).toBe(true);
      expect(segunda.created).toBe(false);
      expect(segunda.order_id).toBe(primera.order_id);
      expect(segunda.order_number).toBe(primera.order_number);

      const { rows } = await c.query(`select count(*) as n from public.orders`);
      expect(Number(rows[0].n)).toBe(1);
    });
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 5 · PERMISOS
// ══════════════════════════════════════════════════════════════════════════

activo('5D.9N · 5 — ACL: quién puede llamar a qué', () => {
  const RPCS = [
    'public.create_order_web(uuid,text,text,text,jsonb,text)',
    'public.create_order_web_v2(uuid,text,text,text,jsonb,text,text)',
    'public.create_order_web_v3(uuid,text,text,text,jsonb,text,text)',
  ];

  it('las tres RPC de creación siguen siendo exclusivas de service_role', async () => {
    for (const fn of RPCS) {
      const { rows } = await pool.query<{ anon: boolean; auth: boolean; svc: boolean }>(
        `select has_function_privilege('anon', $1, 'execute')          as anon,
                has_function_privilege('authenticated', $1, 'execute') as auth,
                has_function_privilege('service_role', $1, 'execute')  as svc`,
        [fn],
      );
      expect(rows[0].anon, `anon → ${fn}`).toBe(false);
      expect(rows[0].auth, `authenticated → ${fn}`).toBe(false);
      expect(rows[0].svc, `service_role → ${fn}`).toBe(true);
    }
  });

  it('el guardián NO es invocable por nadie, ni siquiera service_role', async () => {
    const fn = 'public.orders_require_qr_on_insert()';
    const { rows } = await pool.query<Record<string, boolean>>(
      `select has_function_privilege('anon', $1, 'execute')          as anon,
              has_function_privilege('authenticated', $1, 'execute') as auth,
              has_function_privilege('service_role', $1, 'execute')  as svc,
              has_function_privilege('public', $1, 'execute')        as pub`,
      [fn],
    );
    expect(rows[0].anon).toBe(false);
    expect(rows[0].auth).toBe(false);
    expect(rows[0].svc).toBe(false);
    expect(rows[0].pub).toBe(false);
  });

  it('…y aun así el trigger dispara: el privilegio se comprueba al CREARLO', async () => {
    // Es el complemento imprescindible del caso anterior. Sin él, "nadie tiene
    // EXECUTE" podría estar describiendo un guardián que tampoco funciona.
    await enTransaccion(async (c) => {
      const err = await rechazo(
        c,
        `insert into public.orders
           (customer_phone, delivery_type, status, payment_method,
            subtotal_amount, delivery_amount, total_amount)
         values ($1, 'pickup', 'confirmed', 'cash', 50, 0, 50)`,
        [telefono()],
      );
      expect(err.message).toContain('payment_method must be qr for new orders');
    });
  });

  it('el guardián es SECURITY INVOKER y tiene search_path fijo', async () => {
    const { rows } = await pool.query<{ secdef: boolean; config: string[] | null }>(
      `select p.prosecdef as secdef, p.proconfig as config
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'orders_require_qr_on_insert'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].secdef).toBe(false);
    expect(rows[0].config).toEqual(['search_path=public']);
  });

  it('el trigger es BEFORE INSERT y SOLO INSERT', async () => {
    const { rows } = await pool.query<{
      antes: boolean; ins: boolean; upd: boolean; del: boolean; fila: boolean;
    }>(
      `select (tgtype & 2)::bool  as antes,
              (tgtype & 4)::bool  as ins,
              (tgtype & 16)::bool as upd,
              (tgtype & 8)::bool  as del,
              (tgtype & 1)::bool  as fila
         from pg_trigger
        where tgrelid = 'public.orders'::regclass
          and tgname = 'trg_orders_require_qr'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].antes).toBe(true);
    expect(rows[0].ins).toBe(true);
    expect(rows[0].fila).toBe(true);
    // Lo que sostiene todo el caso 7: si vigilara el UPDATE, los pedidos en
    // efectivo históricos quedarían congelados.
    expect(rows[0].upd).toBe(false);
    expect(rows[0].del).toBe(false);
  });

  it('no se coló ningún CHECK de payment_method en orders', async () => {
    const { rows } = await pool.query<{ def: string }>(
      `select pg_get_constraintdef(oid) as def
         from pg_constraint
        where conrelid = 'public.orders'::regclass and contype = 'c'`,
    );
    const sobrePago = rows.filter((r) => r.def.includes('payment_method'));

    // Hay UNO y es el de 6D.1, que sigue admitiendo null y cash: es justo lo
    // que deja existir a los pedidos históricos. 0024 no añade ninguno.
    expect(sobrePago).toHaveLength(1);
    expect(sobrePago[0].def).toContain("'cash'");
    expect(sobrePago[0].def).toContain('IS NULL');

    // Y ninguno restringe la columna a 'qr' — esa regla vive en el trigger, que
    // solo mira el INSERT. Un CHECK se evaluaría también en cada UPDATE y
    // congelaría los pedidos en efectivo antiguos (ver el caso 6).
    for (const r of rows) {
      expect(r.def).not.toMatch(/payment_method[^)]*=\s*'qr'/);
    }
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 6 · LOS PEDIDOS EN EFECTIVO QUE YA EXISTÍAN
//
// Base propia, y el orden importa: 0023 → pedido cash legítimo → 0024 → UPDATE.
// El trigger queda ACTIVO desde que se aplica 0024; no se desactiva para que el
// caso pase.
// ══════════════════════════════════════════════════════════════════════════

activo('5D.9N · 6 — un pedido cash anterior a 0024 sobrevive intacto', () => {
  it('se sigue leyendo Y se sigue pudiendo actualizar después de 0024', async () => {
    const c = new Client({ connectionString: urlHist });
    await c.connect();
    try {
      // ── 1. Mundo pre-0024: el pedido en efectivo se crea por la vía normal ──
      const phone = telefono();
      contador += 1;
      const code = `HIST${contador}`;
      await c.query(
        `insert into public.menu_items (code, name, category, price, is_active)
         values ($1, 'Silpancho', 'plato', 40, true)`,
        [code],
      );
      const { rows: ses } = await c.query<{ id: string }>(
        `insert into public.menu_sessions
           (source_message_id, token_hash, customer_phone, phone_number_id, expires_at)
         values ($1, $2, $3, 'pnid-test', now() + interval '1 hour')
         returning id`,
        [`wamid.HIST_${phone}`, hex64(`tokh${phone}`), phone],
      );
      const { rows: creado } = await c.query<{ r: OrdenCreada }>(LLAMADA_V3, [
        ses[0].id,
        'Cliente Antiguo',
        'pickup',
        null,
        JSON.stringify([{ code, quantity: 1 }]),
        hex64(`fphist${phone}`),
        'cash',
      ]);
      const viejo = creado[0].r;
      expect(viejo.payment_method).toBe('cash');

      // ── 2. Llega 0024 ────────────────────────────────────────────────────
      await c.query(sql0024());

      // ── 3. El pedido viejo se LEE igual que siempre ──────────────────────
      const { rows: leido } = await c.query(
        `select order_number, payment_method, status, total_amount
           from public.orders where id = $1`,
        [viejo.order_id],
      );
      expect(leido).toHaveLength(1);
      expect(leido[0].payment_method).toBe('cash');
      expect(leido[0].order_number).toBe(viejo.order_number);

      // ── 4. Y se puede ACTUALIZAR: es lo que un CHECK habría roto ─────────
      // Recorrido real del mostrador sobre un pedido antiguo.
      for (const estado of ['preparing', 'ready', 'delivered']) {
        const r = await c.query(
          `update public.orders set status = $2 where id = $1 returning status, payment_method`,
          [viejo.order_id, estado],
        );
        expect(r.rows[0].status).toBe(estado);
        expect(r.rows[0].payment_method).toBe('cash');
      }

      // Cancelar tampoco se bloquea.
      const cancelado = await c.query(
        `update public.orders set status = 'cancelled' where id = $1 returning status`,
        [viejo.order_id],
      );
      expect(cancelado.rows[0].status).toBe('cancelled');

      // ── 5. Pero uno NUEVO en efectivo ya no entra en esa misma base ──────
      let bloqueado = '';
      try {
        await c.query(
          `insert into public.orders
             (customer_phone, delivery_type, status, payment_method,
              subtotal_amount, delivery_amount, total_amount)
           values ($1, 'pickup', 'confirmed', 'cash', 50, 0, 50)`,
          [telefono()],
        );
      } catch (e) {
        bloqueado = (e as { message?: string }).message ?? '';
      }
      expect(bloqueado).toContain('payment_method must be qr for new orders');

      // El trigger sigue puesto: el caso no se fabricó desactivándolo.
      const { rows: trg } = await c.query(
        `select tgenabled from pg_trigger
          where tgrelid = 'public.orders'::regclass and tgname = 'trg_orders_require_qr'`,
      );
      expect(trg).toHaveLength(1);
      expect(trg[0].tgenabled).toBe('O'); // habilitado en modo origen
    } finally {
      await c.end();
    }
  }, 120_000);
});
