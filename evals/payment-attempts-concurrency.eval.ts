import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client, type Pool } from 'pg';
import { PGLOCAL_PORT, PGLOCAL_URL, crearPool, disponible, esLocal, prepararEsquema } from './pg-local';

/**
 * CONCURRENCIA REAL DE LAS RPC DE PAGO — Postgres local (5D.9J §7).
 *
 * ── Por qué un test estático no bastaba ────────────────────────────────────
 *
 * `migration-9j.test.ts` demuestra que el SQL DICE lo correcto: que los dos
 * INSERT están dentro del mismo bloque `BEGIN…EXCEPTION`, que el índice vivo
 * cubre `('pending_review','accepted')`, que el advisory lock va antes de la
 * decisión de avisar. Todo eso es cierto y sigue haciendo falta.
 *
 * Lo que no puede demostrar es lo que el MOTOR hace con ese texto cuando dos
 * transacciones llegan a la vez:
 *
 *   · que un handler de PL/pgSQL deshace la subtransacción ENTERA —el intento
 *     junto con el comprobante— y no solo la última sentencia;
 *   · que el 23505 del índice vivo lo atrapa el bloque INTERNO y nunca se
 *     confunde con un conflicto de WAMID en el externo;
 *   · que `for update` sobre el episodio serializa de verdad a dos revisores.
 *
 * Cada uno de esos tres es una afirmación sobre Postgres, y la única forma
 * honesta de sostenerla es ejecutándola.
 *
 * ── Estos evals ESCRIBEN. Jamás contra Production ──────────────────────────
 *
 * Crean pedidos, comprobantes e intentos. La conexión se lee de `PGLOCAL_URL`
 * —NO de `SUPABASE_URL`, que es la del smoke read-only— y `esLocal` rechaza
 * cualquier host que no sea loopback. Sin `PGLOCAL_URL`, todo se salta.
 *
 * ── Cómo se ejecuta ────────────────────────────────────────────────────────
 *
 *     docker run -d --name la-fija-pg -e POSTGRES_PASSWORD=postgres \
 *       -p 55432:5432 postgres:17-alpine
 *
 *     PGLOCAL_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres \
 *       npm run eval:payment-attempts
 */

const activo = disponible ? describe : describe.skip;

let pool: Pool;
/** Cada caso usa su propio teléfono: el advisory lock es POR teléfono. */
let contador = 0;

function telefono(): string {
  contador += 1;
  return `5917${String(1_000_000 + contador).slice(-7)}`;
}

/**
 * Un sha256 con la forma que exige `payment_proofs_media_sha256_format`: 64
 * hexadecimales en minúscula. Se fabrica desde una semilla legible para poder
 * repetir el MISMO archivo a voluntad, que es de lo que van los duplicados.
 */
function sha(semilla: string): string {
  return semilla
    .split('')
    .map((c) => c.charCodeAt(0).toString(16).padStart(2, '0'))
    .join('')
    .padEnd(64, '0')
    .slice(0, 64);
}

/** Un pedido por QR con su confirmación enviada. Es el mínimo que el routing exige. */
async function pedidoConQr(
  phone: string,
  over: { status?: string; sentAt?: string } = {},
): Promise<{ orderId: string; wamid: string; sentAt: string }> {
  const sentAt = over.sentAt ?? new Date().toISOString();
  const { rows } = await pool.query<{ id: string }>(
    `insert into public.orders
       (customer_phone, delivery_type, status, payment_method,
        subtotal_amount, delivery_amount, total_amount)
     values ($1, 'pickup', $2, 'qr', 50, 0, 50)
     returning id`,
    [phone, over.status ?? 'confirmed'],
  );
  const orderId = rows[0].id;
  const wamid = `wamid.QR_${orderId.slice(0, 8)}`;

  await pool.query(
    `insert into public.order_notifications
       (order_id, notification_type, status, external_message_id, sent_at)
     values ($1, 'confirmation', 'sent', $2, $3)`,
    [orderId, wamid, sentAt],
  );

  return { orderId, wamid, sentAt };
}

interface ClaimResultado {
  outcome: string;
  proof_id: string | null;
  attempt_id: string | null;
  match_method: string | null;
  routing_exception: string | null;
  attempt_created: boolean;
  notify_late: boolean;
  /** ¿ESTE request abrió un episodio `late`? Decide el aviso de 5D.9J.1. */
  late_attempt_opened: boolean;
}

/** Llama a `route_and_claim_payment_proof` con los 18 parámetros reales. */
function claim(
  phone: string,
  wamid: string,
  over: {
    orderId?: string | null;
    matchMethod?: string;
    candidateCount?: number;
    routingException?: string | null;
    duplicateOfId?: string | null;
    openedAs?: string;
    sha?: string | null;
    receivedAt?: string;
  } = {},
): Promise<ClaimResultado> {
  const ahora = over.receivedAt ?? new Date().toISOString();
  return pool
    .query<{ r: ClaimResultado }>(
      `select public.route_and_claim_payment_proof(
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) as r`,
      [
        wamid,
        phone,
        null,
        over.orderId === undefined ? null : over.orderId,
        over.matchMethod ?? 'single_open_qr_order',
        over.candidateCount ?? 1,
        over.routingException ?? null,
        over.duplicateOfId ?? null,
        over.openedAs ?? 'normal',
        'image',
        `media_${wamid}`,
        over.sha ?? null,
        'image/jpeg',
        40_000,
        null,
        ahora,
        ahora,
        1800,
      ],
    )
    .then((r) => r.rows[0].r);
}

function decidir(attemptId: string, decision: 'accepted' | 'rejected') {
  return pool
    .query<{ r: { outcome: string; customer_phone?: string } }>(
      `select public.decide_payment_attempt($1, $2, now()) as r`,
      [attemptId, decision],
    )
    .then((r) => r.rows[0].r);
}

async function intentosDe(orderId: string) {
  const { rows } = await pool.query<{ id: string; review_status: string; opened_as: string }>(
    `select id, review_status, opened_as from public.payment_attempts
      where order_id = $1 order by opened_at`,
    [orderId],
  );
  return rows;
}

async function comprobantesDe(orderId: string) {
  const { rows } = await pool.query<{
    id: string;
    attempt_id: string | null;
    match_method: string;
    routing_exception: string | null;
  }>(
    `select id, attempt_id, match_method, routing_exception from public.payment_proofs
      where order_id = $1 order by received_at`,
    [orderId],
  );
  return rows;
}

/** Intentos SIN ningún comprobante: el fantasma que la subtransacción impide. */
async function intentosHuerfanos(): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(
    `select count(*) as n from public.payment_attempts a
      where not exists (select 1 from public.payment_proofs p where p.attempt_id = a.id)`,
  );
  return Number(rows[0].n);
}

/**
 * Base PROPIA, y recreada en cada ejecución (5D.9N.H).
 *
 * Antes esto reutilizaba la base de `PGLOCAL_URL` cuando `esquemaListo` decía
 * que ya estaba puesta —y esa función preguntaba por `payment_attempts`, un
 * objeto de 0020—. Cualquier esquema en 0020 o posterior se declaraba listo y
 * las migraciones no se aplicaban: con 0024 en el repositorio, el eval daba
 * 33/33 en verde sobre una base sin `trg_orders_require_qr` y con una v3 que
 * todavía aceptaba efectivo. El verde no describía nada.
 *
 * `with (force)` corta las conexiones que hubieran quedado vivas de una
 * ejecución anterior, así que dos pasadas seguidas reconstruyen igual.
 */
const BASE = 'la_fija_concurrency';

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

beforeAll(async () => {
  if (!disponible) return;
  const url = await crearBase();
  // Incondicional y hasta el final de la cadena. `prepararEsquema` lanza si el
  // cutoff no existe o no llega a aplicarse, así que no hay camino silencioso.
  await prepararEsquema(url, '0024');
  pool = crearPool(url);
}, 240_000);

afterAll(async () => {
  if (pool) await pool.end();
});

// ══════════════════════════════════════════════════════════════════════════
// §0 · EL ARNÉS FALLA CERRADO
//
// Estos casos NO tocan la base y por eso NO van bajo `activo`: corren siempre.
// Es deliberado — la comprobación que impide medir sobre un esquema equivocado
// no puede depender de que alguien haya levantado el contenedor.
// ══════════════════════════════════════════════════════════════════════════

describe('5D.9N.H · §0 — prepararEsquema no acepta un cutoff que no existe', () => {
  const LOCAL = `postgres://postgres:postgres@127.0.0.1:${PGLOCAL_PORT}/la_fija_inexistente`;

  it('un cutoff inexistente LANZA, y lanza antes de conectarse', async () => {
    // Si conectara primero, el error sería de conexión y no de cutoff; y sobre
    // una base viva habría dejado el esquema a medias.
    await expect(prepararEsquema(LOCAL, '9999')).rejects.toThrow(/cutoff '9999'/);
    await expect(prepararEsquema(LOCAL, '0O24')).rejects.toThrow(/cutoff '0O24'/);
    await expect(prepararEsquema(LOCAL, '')).rejects.toThrow(/corresponde a 0 migraciones/);
  });

  it('el mensaje enumera los prefijos reales y NO filtra la URL', async () => {
    const err = await prepararEsquema(LOCAL, '9999').catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('0024');
    expect((err as Error).message).not.toContain('postgres:');
    expect((err as Error).message).not.toContain('127.0.0.1');
  });

  it('RECHAZA un destino que no pasa la lista blanca, sin tocarlo', async () => {
    for (const u of [
      'postgres://u:p@db.abcdefgh.supabase.co:5432/postgres',
      'postgres://postgres:postgres@127.0.0.1:54322/postgres', // el Postgres de otro proyecto
      'postgres://postgres:postgres@localhost/postgres', // sin puerto
    ]) {
      await expect(prepararEsquema(u, '0024')).rejects.toThrow(/destino rechazado/);
    }
  });

  it('la puerta de destino es la MISMA que `esLocal`, sin atajos', () => {
    expect(esLocal(`postgres://postgres:postgres@127.0.0.1:${PGLOCAL_PORT}/x`)).toBe(true);
    expect(esLocal('postgres://postgres:postgres@127.0.0.1:54322/x')).toBe(false);
    expect(PGLOCAL_PORT).toBe('55432');
  });
});

// ══════════════════════════════════════════════════════════════════════════
// §0b · LA BASE QUE SE VA A MEDIR ES LA QUE SE CREE
// ══════════════════════════════════════════════════════════════════════════

activo('5D.9N.H · §0b — la base del eval tiene la cadena COMPLETA', () => {
  it('0024 está aplicada: trigger vivo y v3 rechazando efectivo', async () => {
    const { rows: t } = await pool.query<{ n: number }>(
      `select count(*)::int as n from pg_trigger
        where tgrelid = 'public.orders'::regclass and tgname = 'trg_orders_require_qr'`,
    );
    expect(t[0].n).toBe(1);

    const { rows: f } = await pool.query<{ def: string }>(
      `select pg_get_functiondef(p.oid) as def from pg_proc p
         join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'create_order_web_v3'`,
    );
    expect(f[0].def).toContain("is distinct from 'qr'");
    expect(f[0].def).not.toContain('cash or qr');
  });

  it('y se comporta como 0024: cash rechazado, qr aceptado', async () => {
    // La estructura sola podría estar puesta y no aplicarse. Esto lo ejercita.
    // Cada mitad va en su propia transacción deshecha: el rechazo aborta la
    // suya, así que compartirla dejaría la segunda mitad midiendo un 25P02.
    const enTransaccion = async (fn: (c: Client) => Promise<void>) => {
      const c = (await pool.connect()) as unknown as Client & { release(): void };
      try {
        await c.query('begin');
        await fn(c);
      } finally {
        await c.query('rollback');
        c.release();
      }
    };

    const INSERT = `insert into public.orders
        (customer_phone, delivery_type, status, payment_method,
         subtotal_amount, delivery_amount, total_amount)
      values ($1, 'pickup', 'confirmed', $2, 50, 0, 50) returning id`;

    await enTransaccion(async (c) => {
      await expect(c.query(INSERT, [telefono(), 'cash'])).rejects.toThrow(
        /payment_method must be qr for new orders/,
      );
    });

    await enTransaccion(async (c) => {
      const ok = await c.query(INSERT, [telefono(), 'qr']);
      expect(ok.rows).toHaveLength(1);
    });
  });
});

// ── A · MISMO WAMID SIMULTÁNEO ─────────────────────────────────────────────

activo('§7.A — el mismo WAMID, dos veces a la vez', () => {
  it('una sola fila, un solo intento, CERO huérfanos', async () => {
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);
    const wamid = `wamid.A_${orderId.slice(0, 8)}`;

    const [r1, r2] = await Promise.all([
      claim(phone, wamid, { orderId }),
      claim(phone, wamid, { orderId }),
    ]);

    // Una gana el claim, la otra ve la reentrega. Nunca las dos.
    const desenlaces = [r1.outcome, r2.outcome].sort();
    expect(desenlaces).toEqual(['already_claimed', 'claimed']);
    // Y las dos apuntan a la MISMA fila: el perdedor no inventa otra.
    expect(r1.proof_id).toBe(r2.proof_id);

    expect(await comprobantesDe(orderId)).toHaveLength(1);
    expect(await intentosDe(orderId)).toHaveLength(1);
  });

  it('LA PROPIEDAD: si el claim pierde el WAMID, el intento se va con él', async () => {
    // Es la garantía de la subtransacción, y no se puede demostrar leyendo SQL.
    // El primer claim crea intento + comprobante. El segundo entra, resuelve
    // que NO hay episodio vivo (aún no se ve el del otro) o se une al que ya
    // hay, y después choca con el UNIQUE del WAMID. Si el handler deshiciera
    // solo el INSERT del comprobante, quedaría un intento sin dueño: una tarea
    // de cobro fantasma en el mostrador.
    const antes = await intentosHuerfanos();

    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);
    const wamid = `wamid.HUERFANO_${orderId.slice(0, 8)}`;

    // Secuencial a propósito: así el segundo claim SIEMPRE llega al UNIQUE, en
    // vez de depender de quién gane una carrera.
    await claim(phone, wamid, { orderId });
    const segundo = await claim(phone, wamid, { orderId });

    expect(segundo.outcome).toBe('already_claimed');
    expect(segundo.attempt_created).toBe(false);
    expect(await intentosDe(orderId)).toHaveLength(1);
    expect(await intentosHuerfanos()).toBe(antes);
  });

  it('cuatro reentregas simultáneas siguen dejando UN comprobante', async () => {
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);
    const wamid = `wamid.A4_${orderId.slice(0, 8)}`;

    const rs = await Promise.all([1, 2, 3, 4].map(() => claim(phone, wamid, { orderId })));

    expect(rs.filter((r) => r.outcome === 'claimed')).toHaveLength(1);
    expect(await comprobantesDe(orderId)).toHaveLength(1);
    expect(await intentosDe(orderId)).toHaveLength(1);
  });
});

// ── B · DOS ARCHIVOS DISTINTOS, MISMO PEDIDO ───────────────────────────────

activo('§7.B — dos archivos distintos a la vez, mismo pedido', () => {
  it('dos comprobantes, UN intento vivo, el MISMO `attempt_id`', async () => {
    // Es la fase entera en un caso: el cliente manda la foto y el PDF casi a la
    // vez, y el mostrador ve UNA tarea con dos evidencias.
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);

    const [r1, r2] = await Promise.all([
      claim(phone, `wamid.B1_${orderId.slice(0, 8)}`, { orderId }),
      claim(phone, `wamid.B2_${orderId.slice(0, 8)}`, { orderId }),
    ]);

    expect(r1.outcome).toBe('claimed');
    expect(r2.outcome).toBe('claimed');
    expect(r1.attempt_id).toBe(r2.attempt_id);
    expect(r1.attempt_id).not.toBeNull();

    // Exactamente uno CREÓ el episodio; el otro se unió.
    expect([r1.attempt_created, r2.attempt_created].filter(Boolean)).toHaveLength(1);

    const intentos = await intentosDe(orderId);
    expect(intentos).toHaveLength(1);
    expect(await comprobantesDe(orderId)).toHaveLength(2);
  });

  it('el que se une queda como `attached`, no como si hubiera elegido', async () => {
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);

    const primero = await claim(phone, `wamid.B3_${orderId.slice(0, 8)}`, {
      orderId,
      openedAs: 'late',
    });
    const segundo = await claim(phone, `wamid.B4_${orderId.slice(0, 8)}`, {
      orderId,
      openedAs: 'late',
    });

    // La RPC DEGRADA el veredicto de TypeScript: unirse a un episodio abierto es
    // una decisión de viveza, y solo se puede tomar con el candado echado.
    expect(segundo.match_method).toBe('attached');
    expect(segundo.attempt_created).toBe(false);

    // ── 5D.9J.1 · el aviso tardío es del EPISODIO, no del archivo ──────────
    //
    // Los dos archivos llegan tarde y los dos piden `late`, pero solo el que
    // ABRIÓ el episodio avisa. El segundo se une y calla, y por eso el aviso no
    // necesita ventana temporal: la exclusión ya la da el candado.
    expect(primero.late_attempt_opened).toBe(true);
    expect(segundo.late_attempt_opened).toBe(false);
  });

  it('seis archivos simultáneos siguen produciendo UN solo episodio', async () => {
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);

    const rs = await Promise.all(
      [1, 2, 3, 4, 5, 6].map((n) =>
        claim(phone, `wamid.B6_${n}_${orderId.slice(0, 8)}`, {
          orderId,
          openedAs: 'late',
        }),
      ),
    );

    expect(rs.every((r) => r.outcome === 'claimed')).toBe(true);
    expect(new Set(rs.map((r) => r.attempt_id)).size).toBe(1);
    expect(rs.filter((r) => r.attempt_created)).toHaveLength(1);
    expect(await intentosDe(orderId)).toHaveLength(1);

    // Seis archivos tardíos a la vez → UN aviso. Es la carrera que una ventana
    // temporal habría perdido: los seis habrían leído «no hay ninguno antes».
    expect(rs.filter((r) => r.late_attempt_opened)).toHaveLength(1);
  });
});

// ── C · ACCEPT SIMULTÁNEO SOBRE EL MISMO INTENTO ───────────────────────────

activo('§7.C — dos personas confirman el mismo pago a la vez', () => {
  it('una transición gana; la otra recibe un desenlace tipado, no un error', async () => {
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);
    const r = await claim(phone, `wamid.C1_${orderId.slice(0, 8)}`, { orderId });
    const attemptId = r.attempt_id as string;

    const [a, b] = await Promise.all([
      decidir(attemptId, 'accepted'),
      decidir(attemptId, 'accepted'),
    ]);

    // Uno gana, el otro repite. Nunca dos ganadores: los efectos —el WhatsApp
    // de «pago confirmado»— cuelgan de ganar, así que dos ganadores serían dos
    // mensajes por el mismo pago.
    const ganadores = [a, b].filter((x) => x.outcome === 'won');
    expect(ganadores).toHaveLength(1);
    expect([a, b].filter((x) => x.outcome === 'repeated')).toHaveLength(1);

    const intentos = await intentosDe(orderId);
    expect(intentos[0].review_status).toBe('accepted');
  });

  it('aceptar y rechazar a la vez: gana uno, y el otro sale por `conflict`', async () => {
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);
    const r = await claim(phone, `wamid.C2_${orderId.slice(0, 8)}`, { orderId });
    const attemptId = r.attempt_id as string;

    const [a, b] = await Promise.all([
      decidir(attemptId, 'accepted'),
      decidir(attemptId, 'rejected'),
    ]);

    expect([a, b].filter((x) => x.outcome === 'won')).toHaveLength(1);
    expect([a, b].filter((x) => x.outcome === 'conflict')).toHaveLength(1);

    // Y el estado final es el del ganador, sea cual sea. Nunca un tercero.
    const intentos = await intentosDe(orderId);
    expect(['accepted', 'rejected']).toContain(intentos[0].review_status);
  });

  it('el ganador recibe el teléfono de LA FILA que ganó', async () => {
    // Leerlo aparte abriría una ventana en la que el destinatario podría no ser
    // el de la decisión que se acaba de tomar.
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);
    const r = await claim(phone, `wamid.C3_${orderId.slice(0, 8)}`, { orderId });

    const ganada = await decidir(r.attempt_id as string, 'accepted');

    expect(ganada.outcome).toBe('won');
    expect(ganada.customer_phone).toBe(phone);
  });
});

// ── D · UN SEGUNDO `accepted` ES IMPOSIBLE ─────────────────────────────────

activo('§7.D — un pedido pagado no admite un segundo cobro', () => {
  it('el índice vivo impide un segundo intento mientras hay uno aceptado', async () => {
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);
    const r = await claim(phone, `wamid.D1_${orderId.slice(0, 8)}`, { orderId });
    await decidir(r.attempt_id as string, 'accepted');

    // Un INSERT directo, saltándose toda la lógica: la garantía tiene que ser
    // de la BASE, no del código. Es el punto de la revisión de invariantes.
    await expect(
      pool.query(
        `insert into public.payment_attempts
           (order_id, customer_phone, opened_at, opened_as, review_status)
         values ($1, $2, now(), 'normal', 'pending_review')`,
        [orderId, phone],
      ),
    ).rejects.toThrow(/uq_payment_attempts_live|duplicate key/);
  });

  it('un comprobante nuevo sobre un pedido pagado se DEGRADA, no abre episodio', async () => {
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);
    const r = await claim(phone, `wamid.D2_${orderId.slice(0, 8)}`, { orderId });
    await decidir(r.attempt_id as string, 'accepted');

    const segundo = await claim(phone, `wamid.D3_${orderId.slice(0, 8)}`, { orderId });

    // La identidad se CONSERVA —sabemos de qué pedido es— y la tarea no se
    // crea. El archivo queda visible en la bandeja de excepciones.
    expect(segundo.outcome).toBe('claimed');
    expect(segundo.attempt_id).toBeNull();
    expect(segundo.routing_exception).toBe('payment_already_accepted');
    expect(await intentosDe(orderId)).toHaveLength(1);
  });

  it('DOS aceptaciones sobre pedidos distintos no se estorban', async () => {
    // Control negativo: el índice es por pedido, no un candado global.
    const p1 = telefono();
    const p2 = telefono();
    const o1 = await pedidoConQr(p1);
    const o2 = await pedidoConQr(p2);
    const [r1, r2] = await Promise.all([
      claim(p1, `wamid.D4_${o1.orderId.slice(0, 8)}`, { orderId: o1.orderId }),
      claim(p2, `wamid.D5_${o2.orderId.slice(0, 8)}`, { orderId: o2.orderId }),
    ]);

    const [a, b] = await Promise.all([
      decidir(r1.attempt_id as string, 'accepted'),
      decidir(r2.attempt_id as string, 'accepted'),
    ]);

    expect(a.outcome).toBe('won');
    expect(b.outcome).toBe('won');
  });

  it('tras un RECHAZO se puede volver a intentar: la ranura se libera', async () => {
    // Es lo que 5D.9J añade a `rejected`, y sin ello rechazar no desbloquearía
    // nada: el cliente no podría reintentar el pago nunca.
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);
    const r = await claim(phone, `wamid.D6_${orderId.slice(0, 8)}`, { orderId });
    await decidir(r.attempt_id as string, 'rejected');

    const segundo = await claim(phone, `wamid.D7_${orderId.slice(0, 8)}`, {
      orderId,
      openedAs: 'late',
    });

    expect(segundo.attempt_created).toBe(true);
    expect(segundo.attempt_id).not.toBe(r.attempt_id);

    // ── 5D.9J.1 · el caso C de la fase ────────────────────────────────────
    //
    // Rechazar no reenvía el QR ni reinicia su reloj, así que el reintento del
    // cliente sigue siendo tardío — y como abre episodio NUEVO, vuelve a
    // avisar. El primero pidió `normal` y no avisó; este pide `late` y sí.
    expect(r.late_attempt_opened).toBe(false);
    expect(segundo.late_attempt_opened).toBe(true);

    const intentos = await intentosDe(orderId);
    expect(intentos).toHaveLength(2);
    expect(intentos.map((i) => i.review_status).sort()).toEqual(['pending_review', 'rejected']);
  });
});

// ── E · ROUTING CONTRA REVISIÓN ────────────────────────────────────────────

activo('§7.E — un archivo se adjunta mientras alguien acepta', () => {
  it('el resultado final es coherente: o se une, o se degrada. Nunca a medias', async () => {
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);
    const primero = await claim(phone, `wamid.E1_${orderId.slice(0, 8)}`, { orderId });
    const attemptId = primero.attempt_id as string;

    // Las dos operaciones salen a la vez. Cualquiera de los dos órdenes es
    // válido; lo que NO puede pasar es un comprobante apuntando a un episodio
    // que no le corresponde, ni un segundo episodio vivo.
    const [nuevo] = await Promise.all([
      claim(phone, `wamid.E2_${orderId.slice(0, 8)}`, { orderId }),
      decidir(attemptId, 'accepted'),
    ]);

    const intentos = await intentosDe(orderId);
    const vivos = intentos.filter((i) => i.review_status !== 'rejected');
    expect(vivos).toHaveLength(1);

    if (nuevo.attempt_id !== null) {
      // Llegó antes del CAS: se unió al episodio que ya existía.
      expect(nuevo.attempt_id).toBe(attemptId);
      expect(nuevo.routing_exception).toBeNull();
    } else {
      // Llegó después: se degradó, y su motivo lo dice.
      expect(nuevo.routing_exception).toBe('payment_already_accepted');
    }
  });

  it('ningún comprobante queda apuntando a un episodio de OTRO pedido', async () => {
    // La FK compuesta `(attempt_id, order_id)` lo hace imposible por esquema.
    // Se comprueba con un INSERT directo: la garantía no puede ser del código.
    const p1 = telefono();
    const p2 = telefono();
    const o1 = await pedidoConQr(p1);
    const o2 = await pedidoConQr(p2);
    const r1 = await claim(p1, `wamid.E3_${o1.orderId.slice(0, 8)}`, { orderId: o1.orderId });

    await expect(
      pool.query(
        `insert into public.payment_proofs
           (source_message_id, customer_phone, order_id, attempt_id, match_method,
            candidate_count, content_type, media_id, media_mime_type, capture_status,
            capture_claimed_at, received_at)
         values ($1, $2, $3, $4, 'attached', 1, 'image', 'm', 'image/jpeg',
                 'capturing', now(), now())`,
        [`wamid.E4_${o2.orderId.slice(0, 8)}`, p2, o2.orderId, r1.attempt_id],
      ),
    ).rejects.toThrow(/payment_proofs_attempt_order_fk|foreign key/);
  });

  it('el candado global: ningún pedido tiene dos episodios vivos', async () => {
    // El invariante de toda la fase, comprobado sobre TODO lo que estos evals
    // han escrito — decenas de claims concurrentes incluidos.
    const { rows } = await pool.query<{ n: string }>(
      `select count(*) as n from (
         select order_id from public.payment_attempts
          where review_status in ('pending_review','accepted')
          group by order_id having count(*) > 1
       ) t`,
    );

    expect(Number(rows[0].n)).toBe(0);
  });
});

// ── F · ASIGNACIÓN MANUAL CONTRA ACEPTACIÓN ────────────────────────────────

activo('§7.F — asignar a mano mientras el pedido se acepta', () => {
  const asignar = (proofId: string, orderId: string, from: string, to: string) =>
    pool
      .query<{ r: { outcome: string; attempt_id?: string } }>(
        `select public.assign_payment_proof_to_order_v2($1,$2,$3,$4) as r`,
        [proofId, orderId, from, to],
      )
      .then((x) => x.rows[0].r);

  /** Ventana estructural de 24 h alrededor de ahora, como la calcula el server. */
  const ventana = () => {
    const ahora = Date.now();
    return [
      new Date(ahora - 24 * 60 * 60 * 1000).toISOString(),
      new Date(ahora + 5 * 60 * 1000).toISOString(),
    ] as const;
  };

  it('asigna un `unresolved` y le ABRE episodio en la misma transacción', async () => {
    // Sin abrirlo quedaría un comprobante con pedido y sin tarea: el pago
    // invisible que toda la fase persigue.
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);
    const suelto = await claim(phone, `wamid.F1_${orderId.slice(0, 8)}`, {
      orderId: null,
      matchMethod: 'unresolved',
      candidateCount: 1,
      routingException: 'expired_target',
    });

    const [from, to] = ventana();
    const r = await asignar(suelto.proof_id as string, orderId, from, to);

    expect(r.outcome).toBe('assigned');
    expect(r.attempt_id).toBeTruthy();

    const proofs = await comprobantesDe(orderId);
    expect(proofs).toHaveLength(1);
    expect(proofs[0].match_method).toBe('manual');
    expect(proofs[0].routing_exception).toBeNull();
    expect(proofs[0].attempt_id).toBe(r.attempt_id);
  });

  it('B · con un pendiente ya abierto, se ADJUNTA en vez de abrir otro', async () => {
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);
    const abierto = await claim(phone, `wamid.F2_${orderId.slice(0, 8)}`, { orderId });
    const suelto = await claim(phone, `wamid.F3_${orderId.slice(0, 8)}`, {
      orderId: null,
      matchMethod: 'unresolved',
      candidateCount: 1,
      routingException: 'expired_target',
    });

    const [from, to] = ventana();
    const r = await asignar(suelto.proof_id as string, orderId, from, to);

    expect(r.outcome).toBe('assigned');
    expect(r.attempt_id).toBe(abierto.attempt_id);
    expect(await intentosDe(orderId)).toHaveLength(1);
  });

  it('C · sobre un pedido ACEPTADO se niega: nunca una segunda vía viva', async () => {
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);
    const pagado = await claim(phone, `wamid.F4_${orderId.slice(0, 8)}`, { orderId });
    await decidir(pagado.attempt_id as string, 'accepted');

    const suelto = await claim(phone, `wamid.F5_${orderId.slice(0, 8)}`, {
      orderId: null,
      matchMethod: 'unresolved',
      candidateCount: 1,
      routingException: 'expired_target',
    });

    const [from, to] = ventana();
    const r = await asignar(suelto.proof_id as string, orderId, from, to);

    expect(r.outcome).toBe('already_settled');
    expect(await intentosDe(orderId)).toHaveLength(1);
  });

  it('E · una EXCEPCIÓN con pedido conocido SÍ se puede asignar (bug de 5D.9J)', async () => {
    // El guard viejo miraba `order_id` y dejaba fuera justo los casos que más
    // necesitan a una persona: `reply_to_qr` + `payment_already_accepted` lleva
    // pedido y NO lleva episodio.
    const phone = telefono();
    const pagado = await pedidoConQr(phone);
    const otro = await pedidoConQr(phone);

    const primero = await claim(phone, `wamid.F6_${pagado.orderId.slice(0, 8)}`, {
      orderId: pagado.orderId,
    });
    await decidir(primero.attempt_id as string, 'accepted');

    // Llega otro archivo citando el QR del pedido ya pagado.
    const excepcion = await claim(phone, `wamid.F7_${pagado.orderId.slice(0, 8)}`, {
      orderId: pagado.orderId,
      matchMethod: 'reply_to_qr',
      candidateCount: 1,
    });
    expect(excepcion.routing_exception).toBe('payment_already_accepted');
    expect(excepcion.attempt_id).toBeNull();

    // Y una persona lo manda al pedido que de verdad estaba pagando.
    const [from, to] = ventana();
    const r = await asignar(excepcion.proof_id as string, otro.orderId, from, to);

    expect(r.outcome).toBe('assigned');
    const proofs = await comprobantesDe(otro.orderId);
    expect(proofs).toHaveLength(1);
    expect(proofs[0].match_method).toBe('manual');
    expect(proofs[0].routing_exception).toBeNull();
  });

  it('F · asignar y aceptar a la vez nunca abre una segunda vía', async () => {
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);
    const abierto = await claim(phone, `wamid.F8_${orderId.slice(0, 8)}`, { orderId });
    const suelto = await claim(phone, `wamid.F9_${orderId.slice(0, 8)}`, {
      orderId: null,
      matchMethod: 'unresolved',
      candidateCount: 1,
      routingException: 'expired_target',
    });

    const [from, to] = ventana();
    const [asignacion] = await Promise.all([
      asignar(suelto.proof_id as string, orderId, from, to),
      decidir(abierto.attempt_id as string, 'accepted'),
    ]);

    // O se adjuntó al episodio que había, o llegó tarde y se le negó. Las dos
    // son correctas; lo que no puede pasar es un segundo episodio vivo.
    expect(['assigned', 'already_settled']).toContain(asignacion.outcome);

    const vivos = (await intentosDe(orderId)).filter((i) => i.review_status !== 'rejected');
    expect(vivos).toHaveLength(1);
  });

  it('D · tras un RECHAZO, asignar a mano abre un episodio NUEVO', async () => {
    // El rechazo libera la ranura del índice vivo, así que la asignación manual
    // puede volver a abrir tarea sobre el mismo pedido. Sin esto, un rechazo
    // dejaría el pedido bloqueado también para el mostrador.
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);
    const rechazado = await claim(phone, `wamid.FB_${orderId.slice(0, 8)}`, { orderId });
    await decidir(rechazado.attempt_id as string, 'rejected');

    const suelto = await claim(phone, `wamid.FC_${orderId.slice(0, 8)}`, {
      orderId: null,
      matchMethod: 'unresolved',
      candidateCount: 1,
      routingException: 'expired_target',
    });

    const [from, to] = ventana();
    const r = await asignar(suelto.proof_id as string, orderId, from, to);

    expect(r.outcome).toBe('assigned');
    expect(r.attempt_id).not.toBe(rechazado.attempt_id);

    const intentos = await intentosDe(orderId);
    expect(intentos.map((i) => i.review_status).sort()).toEqual(['pending_review', 'rejected']);
  });

  it('un comprobante YA adjudicado no se reasigna nunca', async () => {
    const phone = telefono();
    const a = await pedidoConQr(phone);
    const b = await pedidoConQr(phone);
    const adjudicado = await claim(phone, `wamid.FA_${a.orderId.slice(0, 8)}`, {
      orderId: a.orderId,
    });

    const [from, to] = ventana();
    const r = await asignar(adjudicado.proof_id as string, b.orderId, from, to);

    expect(r.outcome).toBe('already_assigned');
  });
});

// ── G · DUPLICADO CONCURRENTE ──────────────────────────────────────────────

activo('§7.G — el mismo archivo, otra vez', () => {
  it('hereda el episodio del original y NO abre uno nuevo', async () => {
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);
    const original = await claim(phone, `wamid.G1_${orderId.slice(0, 8)}`, {
      orderId,
      sha: sha('dup1'),
    });

    const copia = await claim(phone, `wamid.G2_${orderId.slice(0, 8)}`, {
      orderId,
      matchMethod: 'duplicate',
      duplicateOfId: original.proof_id,
      sha: sha('dup1'),
    });

    expect(copia.outcome).toBe('claimed');
    expect(copia.attempt_created).toBe(false);
    expect(copia.attempt_id).toBe(original.attempt_id);
    expect(await intentosDe(orderId)).toHaveLength(1);
    expect(await comprobantesDe(orderId)).toHaveLength(2);
  });

  it('un duplicado de un pago YA ACEPTADO hereda igual: es evidencia, no tarea', async () => {
    // Deliberado: el duplicado NO abre una segunda vía de cobro, pero tampoco
    // se esconde. La misma prueba otra vez se conserva.
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);
    const original = await claim(phone, `wamid.G3_${orderId.slice(0, 8)}`, {
      orderId,
      sha: sha('dup2'),
    });
    await decidir(original.attempt_id as string, 'accepted');

    const copia = await claim(phone, `wamid.G4_${orderId.slice(0, 8)}`, {
      orderId,
      matchMethod: 'duplicate',
      duplicateOfId: original.proof_id,
      sha: sha('dup2'),
    });

    // Se une al episodio ACEPTADO, no crea otro ni se degrada a excepción: el
    // archivo pertenece a ese pago y así queda registrado.
    expect(copia.attempt_id).toBe(original.attempt_id);
    expect(copia.attempt_created).toBe(false);
    expect(await intentosDe(orderId)).toHaveLength(1);
  });

  it('tres duplicados simultáneos siguen sin abrir ningún episodio nuevo', async () => {
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);
    const original = await claim(phone, `wamid.G5_${orderId.slice(0, 8)}`, {
      orderId,
      sha: sha('dup3'),
    });

    const copias = await Promise.all(
      [1, 2, 3].map((n) =>
        claim(phone, `wamid.G6_${n}_${orderId.slice(0, 8)}`, {
          orderId,
          matchMethod: 'duplicate',
          duplicateOfId: original.proof_id,
          sha: sha('dup3'),
        }),
      ),
    );

    expect(copias.every((c) => c.attempt_id === original.attempt_id)).toBe(true);
    expect(copias.some((c) => c.attempt_created)).toBe(false);
    expect(await intentosDe(orderId)).toHaveLength(1);
  });
});

// ── EL CANDADO DE 0023 ─────────────────────────────────────────────────────

activo('§7 — el candado de 0023, sobre datos reales', () => {
  it('nada adjudicado puede quedarse sin tarea Y sin motivo', async () => {
    // La constraint que hace imposible un estado financiero silencioso.
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);

    await expect(
      pool.query(
        `insert into public.payment_proofs
           (source_message_id, customer_phone, order_id, match_method, candidate_count,
            content_type, media_id, media_mime_type, capture_status,
            capture_claimed_at, received_at)
         values ($1, $2, $3, 'single_open_qr_order', 1, 'image', 'm', 'image/jpeg',
                 'capturing', now(), now())`,
        [`wamid.CANDADO_${orderId.slice(0, 8)}`, phone, orderId],
      ),
    ).rejects.toThrow(/payment_proofs_adjudication_complete/);
  });

  it('un motivo de routing NUNCA convive con un episodio', async () => {
    const phone = telefono();
    const { orderId } = await pedidoConQr(phone);
    const r = await claim(phone, `wamid.COH_${orderId.slice(0, 8)}`, { orderId });

    await expect(
      pool.query(`update public.payment_proofs set routing_exception = 'expired_target' where id = $1`, [
        r.proof_id,
      ]),
    ).rejects.toThrow(/payment_proofs_exception_coherence/);
  });

  it('el puente de 0020 está RETIRADO tras 0023', async () => {
    const { rows } = await pool.query<{ tgname: string }>(
      `select tgname from pg_trigger where tgname like 'trg_bridge_legacy_proof%'`,
    );

    expect(rows).toEqual([]);
  });

  it('no queda NINGÚN comprobante adjudicado sin tarea ni motivo', async () => {
    const { rows } = await pool.query<{ n: string }>(
      `select count(*) as n from public.payment_proofs
        where order_id is not null and attempt_id is null and routing_exception is null`,
    );

    expect(Number(rows[0].n)).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// PRIVILEGIOS EFECTIVOS — el ACL que Supabase pone y `from public` no quita
// ═══════════════════════════════════════════════════════════════════════════
//
// Este bloque no existía, y su ausencia dejó pasar un fallo real de Production:
// las seis funciones de 0020/0022 quedaban con EXECUTE para `anon` y
// `authenticated`. El motivo es que Supabase concede EXECUTE **nominalmente** a
// esos roles sobre cada función nueva de `public`, y un `revoke ... from public`
// borra el grant implícito de PUBLIC sin tocar el nominal: son dos entradas
// distintas de la ACL.
//
// La comprobación solo vale porque `BOOTSTRAP` reproduce ese DEFAULT ACL. En un
// Postgres desnudo `anon` únicamente hereda EXECUTE vía PUBLIC, así que el SQL
// defectuoso habría pasado este test — que es exactamente lo que ocurría antes.

/** Firmas exactas: el nombre a secas es ambiguo cuando hay sobrecarga. */
const RPC_ACTIVAS = [
  `public.route_and_claim_payment_proof(text,text,text,uuid,text,integer,text,uuid,
     text,text,text,text,text,bigint,text,timestamptz,timestamptz,integer)`,
  'public.decide_payment_attempt(uuid,text,timestamptz)',
  'public.assign_payment_proof_to_order_v2(uuid,uuid,timestamptz,timestamptz)',
];

// Las tres funciones del puente NO se comprueban aquí: esta base llega hasta
// 0023, que las retira. Viven —y se auditan— en `payment-attempts-bridge`.

async function privilegios(firma: string) {
  const { rows } = await pool.query<{
    anon: boolean;
    authenticated: boolean;
    service_role: boolean;
  }>(
    `select has_function_privilege('anon',          $1, 'EXECUTE') as anon,
            has_function_privilege('authenticated', $1, 'EXECUTE') as authenticated,
            has_function_privilege('service_role',  $1, 'EXECUTE') as service_role`,
    [firma.replace(/\s+/g, '')],
  );
  return rows[0];
}

activo('privilegios — las RPC de dinero no son alcanzables desde el navegador', () => {
  it('anon y authenticated NO pueden ejecutar ninguna de las tres RPC', async () => {
    for (const firma of RPC_ACTIVAS) {
      const p = await privilegios(firma);
      expect(p.anon, firma).toBe(false);
      expect(p.authenticated, firma).toBe(false);
    }
  });

  it('service_role SÍ puede: es quien las llama desde el servidor', async () => {
    for (const firma of RPC_ACTIVAS) {
      expect((await privilegios(firma)).service_role, firma).toBe(true);
    }
  });

  it('el DEFAULT ACL de Supabase está reproducido: si no, esto no probaría nada', async () => {
    // Guarda del guarda. Se crea una función nueva sin tocar sus privilegios: si
    // `anon` NO la puede ejecutar, es que el bootstrap dejó de modelar Supabase
    // y los tres casos de arriba habrían pasado en vacío.
    await pool.query('create or replace function public.sonda_acl() returns int language sql as $$ select 1 $$');
    try {
      const p = await privilegios('public.sonda_acl()');
      expect(p.anon).toBe(true);
      expect(p.authenticated).toBe(true);
    } finally {
      await pool.query('drop function public.sonda_acl()');
    }
  });
});
