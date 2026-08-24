import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client, type Pool } from 'pg';
import { PGLOCAL_PORT, PGLOCAL_URL, crearPool, disponible, esLocal, prepararEsquema } from './pg-local';

/**
 * RECOJO + QR, CONTRA POSTGRES DE VERDAD (5D.9M).
 *
 * ── Por qué esto no puede ser un test de texto ─────────────────────────────
 *
 * `create_order_web_v3` nace en 0009, pero el esquema que corre en producción
 * es la CADENA ENTERA: 0001 → 0023. Una migración posterior puede redefinir la
 * función, añadir un CHECK que la contradiga o cambiar un default, y un test
 * que lea 0009 con `toContain` seguiría en verde mientras el contrato efectivo
 * ya es otro. Eso es exactamente lo que hay que descartar aquí.
 *
 * `prepararEsquema` aplica las migraciones en orden numérico sobre una base
 * limpia, así que lo que se interroga después es la función que GANA, no la que
 * está escrita en un archivo concreto.
 *
 * ── Base propia y todo reversible ──────────────────────────────────────────
 *
 * Base aparte (`la_fija_pickup`) para no compartir estado con los evals de
 * concurrencia ni con el del puente, y cada caso dentro de `begin … rollback`:
 * al terminar la base queda como estaba, así que el orden de los casos no puede
 * influir en su resultado.
 *
 * ── NUNCA contra Production ────────────────────────────────────────────────
 *
 * Como el resto de evals que escriben, la conexión sale de `PGLOCAL_URL` —no de
 * `SUPABASE_URL`— y `esLocal` la rechaza si no apunta a un host local. Sin ella
 * los casos se SALTAN en vez de fallar.
 *
 * ── Cómo se ejecuta ────────────────────────────────────────────────────────
 *
 *     docker run -d --name la-fija-pg -e POSTGRES_PASSWORD=postgres \
 *       -p 55432:5432 postgres:17-alpine
 *
 *     PGLOCAL_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres \
 *       npx vitest run --config vitest.eval.config.ts evals/pickup-qr.eval.ts
 *
 * Sin atajo en `package.json` a propósito: esta fase solo añade tests, y un
 * script nuevo sería un cambio de configuración.
 */

const activo = disponible ? describe : describe.skip;

const BASE = 'la_fija_pickup';

let pool: Pool;
let contador = 0;

function telefono(): string {
  contador += 1;
  return `5916${String(1_000_000 + contador).slice(-7)}`;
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

async function crearBase(): Promise<string> {
  const admin = new Client({ connectionString: PGLOCAL_URL });
  await admin.connect();
  try {
    await admin.query(`drop database if exists ${BASE} with (force)`);
    await admin.query(`create database ${BASE}`);
  } finally {
    await admin.end();
  }
  const u = new URL(PGLOCAL_URL);
  u.pathname = `/${BASE}`;
  return u.toString();
}

/**
 * Corre `fn` dentro de una transacción que SIEMPRE se deshace.
 *
 * Se toma un cliente dedicado del pool: `begin`/`rollback` son por conexión, y
 * con el pool suelto las consultas de `fn` podrían caer en otra.
 */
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

/** Menú mínimo y sesión vigente: lo que `create_order_web_v3` exige para entrar. */
async function sembrarSesion(
  c: Client,
  phone: string,
  precio = 37.5,
): Promise<{ sessionId: string; code: string; precio: number }> {
  const code = `PL${String(contador).padStart(3, '0')}`;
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
    [`wamid.MENU_${phone}`, hex64(`tok${phone}`), phone],
  );
  return { sessionId: rows[0].id, code, precio };
}

/** Lo que devuelve la RPC: un jsonb PLANO, no un objeto anidado. */
interface OrdenCreada {
  order_id: string;
  order_number: string;
  status: string;
  created: boolean;
}

/** Llama a la RPC REAL con sus 7 parámetros. */
async function crearPedido(
  c: Client,
  sessionId: string,
  code: string,
  over: { deliveryType?: string; paymentMethod?: string; quantity?: number; fingerprint?: string } = {},
): Promise<{ order: OrdenCreada }> {
  const { rows } = await c.query<{ r: OrdenCreada }>(
    `select public.create_order_web_v3($1,$2,$3,$4,$5::jsonb,$6,$7) as r`,
    [
      sessionId,
      'Ana Quispe',
      over.deliveryType ?? 'pickup',
      null,
      JSON.stringify([{ code, quantity: over.quantity ?? 2 }]),
      over.fingerprint ?? hex64(`fp${sessionId}`),
      over.paymentMethod ?? 'qr',
    ],
  );
  return { order: rows[0].r };
}

/** La fila tal y como quedó escrita. Nombres reales del esquema, sin suponer. */
async function leerPedido(c: Client, orderId: string) {
  const { rows } = await c.query(
    `select delivery_type, payment_method, status, confirmed_at,
            subtotal_amount, delivery_amount, total_amount,
            delivery_pricing, delivery_quote_status,
            delivery_address, delivery_latitude, delivery_longitude,
            delivery_distance_meters, location_request_message_id
       from public.orders where id = $1`,
    [orderId],
  );
  return rows[0];
}

beforeAll(async () => {
  if (!disponible) return;
  const url = await crearBase();
  await prepararEsquema(url);
  pool = crearPool(url);
}, 180_000);

afterAll(async () => {
  if (pool) await pool.end();
});

// ══════════════════════════════════════════════════════════════════════════
// 0 · LA PUERTA: HOST **Y** PUERTO
//
// Estos casos NO tocan la base y por eso NO van bajo `activo`: corren siempre,
// incluso sin contenedor levantado. Es deliberado — la comprobación que impide
// escribir donde no se debe no puede depender de que alguien haya levantado el
// contenedor que ella misma protege.
// ══════════════════════════════════════════════════════════════════════════

describe('5D.9M · 0 — esLocal exige host local Y el puerto del contenedor', () => {
  const D = `/postgres`;

  it('el puerto esperado es una constante, no una variable de entorno', () => {
    expect(PGLOCAL_PORT).toBe('55432');
    // Si saliera de `process.env`, la misma línea que desvía la URL podría
    // desviar también el puerto y la puerta se validaría contra sí misma.
    const fuente = readFileSync(fileURLToPath(new URL('./pg-local.ts', import.meta.url)), 'utf8');
    expect(fuente).toContain("export const PGLOCAL_PORT = '55432'");
    expect(fuente).not.toMatch(/PGLOCAL_PORT\s*=\s*process\.env/);
  });

  it('PERMITE los tres hosts locales con el puerto correcto', () => {
    expect(esLocal(`postgres://postgres:postgres@127.0.0.1:55432${D}`)).toBe(true);
    expect(esLocal(`postgres://postgres:postgres@localhost:55432${D}`)).toBe(true);
    expect(esLocal(`postgres://postgres:postgres@[::1]:55432${D}`)).toBe(true);
  });

  it('RECHAZA otro puerto aunque el host sea local', () => {
    // Cada uno es un Postgres que de verdad puede estar escuchando aquí.
    expect(esLocal(`postgres://postgres:postgres@127.0.0.1:5432${D}`)).toBe(false);
    expect(esLocal(`postgres://postgres:postgres@localhost:54322${D}`)).toBe(false);
    expect(esLocal(`postgres://postgres:postgres@localhost:6543${D}`)).toBe(false);
    expect(esLocal(`postgres://postgres:postgres@[::1]:5432${D}`)).toBe(false);
  });

  it('RECHAZA una URL sin puerto: no se asume ninguno por defecto', () => {
    expect(esLocal(`postgres://postgres:postgres@localhost${D}`)).toBe(false);
    expect(esLocal(`postgres://127.0.0.1${D}`)).toBe(false);
  });

  it('RECHAZA hosts remotos, incluso con el puerto correcto', () => {
    for (const u of [
      `postgres://u:p@db.abcdefgh.supabase.co:55432${D}`,
      `postgres://u:p@aws-0-us-east-1.pooler.supabase.com:55432${D}`,
      `https://abcdefgh.supabase.co`,
      `postgres://u:p@127.0.0.1.ejemplo.invalid:55432${D}`,
      `postgres://localhost@ejemplo.invalid:55432${D}`,
    ]) {
      expect(esLocal(u), u).toBe(false);
    }
  });

  it('RECHAZA la IP en decimal: la lista blanca no se puede ofuscar', () => {
    // 2130706433 ES 127.0.0.1 para el sistema operativo. Una lista negra lo
    // habría dejado pasar; una lista blanca de literales, no.
    expect(esLocal(`postgres://2130706433:55432${D}`)).toBe(false);
    expect(esLocal(`postgres://0x7f000001:55432${D}`)).toBe(false);
  });

  it('RECHAZA lo que no es URL y la cadena vacía', () => {
    expect(esLocal('')).toBe(false);
    expect(esLocal('no-es-una-url')).toBe(false);
    expect(esLocal('127.0.0.1:55432')).toBe(false);
  });

  it('`disponible` sale de esa misma puerta, sin atajos', () => {
    expect(disponible).toBe(esLocal(PGLOCAL_URL));
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 1 · PERSISTENCIA DE UN PEDIDO RECOJO + QR
// ══════════════════════════════════════════════════════════════════════════

activo('5D.9M · 1 — create_order_web_v3 con la cadena completa aplicada', () => {
  it('escribe la modalidad, el pago y el estado que el contrato exige', async () => {
    await enTransaccion(async (c) => {
      const phone = telefono();
      const s = await sembrarSesion(c, phone);
      const { order } = await crearPedido(c, s.sessionId, s.code);
      const fila = await leerPedido(c, order.order_id);

      expect(fila.delivery_type).toBe('pickup');
      expect(fila.payment_method).toBe('qr');
      expect(fila.status).toBe('confirmed');
      expect(fila.confirmed_at).not.toBeNull();
    });
  });

  it('el dinero: envío 0 y total EXACTAMENTE igual al subtotal', async () => {
    await enTransaccion(async (c) => {
      const phone = telefono();
      const s = await sembrarSesion(c, phone, 37.5);
      const { order } = await crearPedido(c, s.sessionId, s.code, { quantity: 2 });
      const fila = await leerPedido(c, order.order_id);

      // 2 × 37.50 = 75.00, calculado por la RPC desde menu_items, no por el test.
      expect(Number(fila.subtotal_amount)).toBe(75);
      expect(Number(fila.delivery_amount)).toBe(0);
      expect(Number(fila.total_amount)).toBe(Number(fila.subtotal_amount));
    });
  });

  it('sin pricing dinámico: delivery_pricing y delivery_quote_status nulos', async () => {
    await enTransaccion(async (c) => {
      const phone = telefono();
      const s = await sembrarSesion(c, phone);
      const { order } = await crearPedido(c, s.sessionId, s.code);
      const fila = await leerPedido(c, order.order_id);

      expect(fila.delivery_pricing).toBeNull();
      expect(fila.delivery_quote_status).toBeNull();
    });
  });

  it('sin geografía: dirección, GPS, distancia y mensaje de ubicación nulos', async () => {
    await enTransaccion(async (c) => {
      const phone = telefono();
      const s = await sembrarSesion(c, phone);
      const { order } = await crearPedido(c, s.sessionId, s.code);
      const fila = await leerPedido(c, order.order_id);

      expect(fila.delivery_address).toBeNull();
      expect(fila.delivery_latitude).toBeNull();
      expect(fila.delivery_longitude).toBeNull();
      expect(fila.delivery_distance_meters).toBeNull();
      expect(fila.location_request_message_id).toBeNull();
    });
  });

  it('el contraste: el MISMO menú como delivery sí nace dinámico y sin confirmar', async () => {
    // Sin esta comparación, los nulos de arriba podrían venir de que la RPC no
    // escribe nunca esas columnas. Aquí se ve que sí las escribe — y que para
    // recojo las deja vacías a propósito.
    await enTransaccion(async (c) => {
      const phone = telefono();
      const s = await sembrarSesion(c, phone);
      const { order } = await crearPedido(c, s.sessionId, s.code, { deliveryType: 'delivery' });
      const fila = await leerPedido(c, order.order_id);

      expect(fila.delivery_type).toBe('delivery');
      expect(fila.status).toBe('awaiting_location');
      expect(fila.confirmed_at).toBeNull();
      expect(fila.delivery_pricing).toBe('dynamic');
      expect(fila.delivery_quote_status).toBe('pending');
    });
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 2 · LAS NOTIFICACIONES QUE NACEN
// ══════════════════════════════════════════════════════════════════════════

activo('5D.9M · 1b — initialize_order_notifications para recojo', () => {
  async function tipos(c: Client, orderId: string): Promise<string[]> {
    const { rows } = await c.query<{ notification_type: string }>(
      `select notification_type from public.order_notifications
        where order_id = $1 order by notification_type`,
      [orderId],
    );
    return rows.map((r) => r.notification_type);
  }

  it('crea SOLO confirmation: la fila location_request no llega a existir', async () => {
    await enTransaccion(async (c) => {
      const phone = telefono();
      const s = await sembrarSesion(c, phone);
      const { order } = await crearPedido(c, s.sessionId, s.code);

      const { rows } = await c.query<{ r: { initialized: boolean; required_types: string[] } }>(
        `select public.initialize_order_notifications($1) as r`,
        [order.order_id],
      );

      expect(rows[0].r.initialized).toBe(true);
      expect(rows[0].r.required_types).toEqual(['confirmation']);
      expect(await tipos(c, order.order_id)).toEqual(['confirmation']);
    });
  });

  it('y nada puede reclamar una location_request que no existe', async () => {
    await enTransaccion(async (c) => {
      const phone = telefono();
      const s = await sembrarSesion(c, phone);
      const { order } = await crearPedido(c, s.sessionId, s.code);
      await c.query(`select public.initialize_order_notifications($1)`, [order.order_id]);

      const { rows } = await c.query<{ r: { claimed: boolean; reason?: string } }>(
        // 120 s es el mínimo que la RPC admite (rango 120–3600).
        `select public.claim_order_notification($1, 'location_request', 120) as r`,
        [order.order_id],
      );

      expect(rows[0].r.claimed).toBe(false);
      // Y el motivo lo dice la propia RPC: `not_initialized`, o sea NO HAY
      // FILA. No es que esté dormida ni bloqueada por una dependencia — para
      // recojo la location_request nunca llegó a crearse.
      expect(rows[0].r.reason).toBe('not_initialized');
    });
  });

  it('el contraste: un delivery dinámico sí nace con las tres', async () => {
    await enTransaccion(async (c) => {
      const phone = telefono();
      const s = await sembrarSesion(c, phone);
      const { order } = await crearPedido(c, s.sessionId, s.code, { deliveryType: 'delivery' });
      await c.query(`select public.initialize_order_notifications($1)`, [order.order_id]);

      expect(await tipos(c, order.order_id)).toEqual([
        'confirmation',
        'location_request',
        'order_received',
      ]);
    });
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 3 · RECOJO + QR → COMPROBANTE
// ══════════════════════════════════════════════════════════════════════════

interface ClaimResultado {
  outcome: string;
  proof_id: string | null;
  attempt_id: string | null;
  match_method: string | null;
  routing_exception: string | null;
  attempt_created: boolean;
}

activo('5D.9M · 3 — el comprobante de un pedido para recoger', () => {
  /** Deja el pedido de recojo con su QR ya enviado: el mínimo que exige el routing. */
  async function pedidoListo(c: Client): Promise<{ orderId: string; phone: string }> {
    const phone = telefono();
    const s = await sembrarSesion(c, phone);
    const { order } = await crearPedido(c, s.sessionId, s.code);
    await c.query(
      `insert into public.order_notifications
         (order_id, notification_type, status, external_message_id, sent_at)
       values ($1, 'confirmation', 'sent', $2, now())`,
      [order.order_id, `wamid.QR_${order.order_id.slice(0, 8)}`],
    );
    return { orderId: order.order_id, phone };
  }

  function claim(
    c: Client,
    phone: string,
    wamid: string,
    orderId: string,
    sha: string,
  ): Promise<ClaimResultado> {
    const ahora = new Date().toISOString();
    return c
      .query<{ r: ClaimResultado }>(
        `select public.route_and_claim_payment_proof(
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) as r`,
        [
          wamid, phone, null, orderId, 'single_open_qr_order', 1, null, null,
          'normal', 'image', `media_${wamid}`, sha, 'image/jpeg', 40_000,
          null, ahora, ahora, 1800,
        ],
      )
      .then((r) => r.rows[0].r);
  }

  it('se asocia al pedido y abre un intento pending_review', async () => {
    await enTransaccion(async (c) => {
      const { orderId, phone } = await pedidoListo(c);

      const r = await claim(c, phone, 'wamid.COMP_1', orderId, hex64('archivo1'));

      expect(r.outcome).toBe('claimed');
      expect(r.attempt_created).toBe(true);
      expect(r.attempt_id).not.toBeNull();
      expect(r.routing_exception).toBeNull();

      const { rows: intentos } = await c.query<{ review_status: string; order_id: string }>(
        `select review_status, order_id from public.payment_attempts where id = $1`,
        [r.attempt_id],
      );
      expect(intentos).toHaveLength(1);
      expect(intentos[0].review_status).toBe('pending_review');
      expect(intentos[0].order_id).toBe(orderId);
    });
  });

  it('el comprobante queda con su attempt_id y su order_id, sin excepción', async () => {
    await enTransaccion(async (c) => {
      const { orderId, phone } = await pedidoListo(c);
      const r = await claim(c, phone, 'wamid.COMP_2', orderId, hex64('archivo2'));

      const { rows } = await c.query<{
        order_id: string;
        attempt_id: string | null;
        match_method: string;
        routing_exception: string | null;
      }>(
        `select order_id, attempt_id, match_method, routing_exception
           from public.payment_proofs where id = $1`,
        [r.proof_id],
      );

      expect(rows[0].order_id).toBe(orderId);
      expect(rows[0].attempt_id).toBe(r.attempt_id);
      expect(rows[0].routing_exception).toBeNull();
      expect(rows[0].match_method).toBe('single_open_qr_order');
    });
  });

  it('la modalidad no interviene: recojo y delivery producen el mismo desenlace', async () => {
    await enTransaccion(async (c) => {
      // Recojo.
      const recojo = await pedidoListo(c);
      const rRecojo = await claim(c, recojo.phone, 'wamid.COMP_R', recojo.orderId, hex64('archR'));

      // Delivery, ya confirmado, con el mismo tratamiento.
      const phone = telefono();
      const s = await sembrarSesion(c, phone);
      const { order } = await crearPedido(c, s.sessionId, s.code, { deliveryType: 'delivery' });
      await c.query(`update public.orders set status = 'confirmed' where id = $1`, [
        order.order_id,
      ]);
      await c.query(
        `insert into public.order_notifications
           (order_id, notification_type, status, external_message_id, sent_at)
         values ($1, 'confirmation', 'sent', $2, now())`,
        [order.order_id, `wamid.QR_D_${order.order_id.slice(0, 8)}`],
      );
      const rDelivery = await claim(c, phone, 'wamid.COMP_D', order.order_id, hex64('archD'));

      expect(rRecojo.outcome).toBe(rDelivery.outcome);
      expect(rRecojo.attempt_created).toBe(rDelivery.attempt_created);
      expect(rRecojo.routing_exception).toBe(rDelivery.routing_exception);
      expect(rRecojo.match_method).toBe(rDelivery.match_method);
    });
  });

  it('reprocesar el MISMO WAMID no duplica ni comprobante ni intento', async () => {
    await enTransaccion(async (c) => {
      const { orderId, phone } = await pedidoListo(c);
      const sha = hex64('archivoRepetido');

      const primero = await claim(c, phone, 'wamid.COMP_MISMO', orderId, sha);
      const segundo = await claim(c, phone, 'wamid.COMP_MISMO', orderId, sha);

      // El segundo NO abre nada nuevo: es la misma entrega vista dos veces.
      expect(segundo.attempt_created).toBe(false);
      expect(segundo.proof_id).toBe(primero.proof_id);

      const { rows: proofs } = await c.query<{ n: string }>(
        `select count(*) as n from public.payment_proofs where order_id = $1`,
        [orderId],
      );
      const { rows: attempts } = await c.query<{ n: string }>(
        `select count(*) as n from public.payment_attempts where order_id = $1`,
        [orderId],
      );

      expect(Number(proofs[0].n)).toBe(1);
      expect(Number(attempts[0].n)).toBe(1);
    });
  });
});
