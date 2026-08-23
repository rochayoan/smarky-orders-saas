import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client, type Pool } from 'pg';
import { PGLOCAL_URL, crearPool, disponible, migraciones, prepararEsquema } from './pg-local';

/**
 * EL PUENTE DE COMPATIBILIDAD Y EL CATCH-UP — Postgres local (5D.9J).
 *
 * ── Qué se prueba, y por qué es lo más arriesgado de toda la fase ──────────
 *
 * Entre aplicar 0020 y desplegar el código nuevo hay una ventana en la que el
 * código VIEJO sigue escribiendo en `payment_proofs` como si `payment_attempts`
 * no existiera: `order_id` puesto, `attempt_id` nulo. Cada una de esas filas
 * sería un pago sin tarea — invisible en el mostrador.
 *
 * El puente de 0020 las repara con tres triggers. Es la única pieza de la fase
 * que corre en producción durante el corte y que nadie va a mirar mientras
 * corre, así que es exactamente la que hay que ejecutar de verdad antes.
 *
 * ── Base APARTE, con el esquema parado en 0022 ─────────────────────────────
 *
 * 0023 retira los triggers, así que el puente no se puede probar en la base de
 * `payment-attempts-concurrency.eval.ts`. Este eval crea su propia base y para
 * las migraciones en 0022 — que es literalmente el estado de la ventana de
 * corte.
 *
 * ── Cómo se ejecuta ────────────────────────────────────────────────────────
 *
 *     docker run -d --name la-fija-pg -e POSTGRES_PASSWORD=postgres \
 *       -p 55432:5432 postgres:17-alpine
 *
 *     PGLOCAL_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres \
 *       npm run eval:payment-bridge
 */

const activo = disponible ? describe : describe.skip;

const BASE_PUENTE = 'la_fija_bridge';

let pool: Pool;
let urlPuente = '';
let contador = 0;

function telefono(): string {
  contador += 1;
  return `5918${String(1_000_000 + contador).slice(-7)}`;
}

/** Crea la base del puente desde cero. Siempre limpia: el catch-up cuenta filas. */
async function crearBase(): Promise<string> {
  const admin = new Client({ connectionString: PGLOCAL_URL });
  await admin.connect();
  try {
    await admin.query(`drop database if exists ${BASE_PUENTE} with (force)`);
    await admin.query(`create database ${BASE_PUENTE}`);
  } finally {
    await admin.end();
  }
  const u = new URL(PGLOCAL_URL);
  u.pathname = `/${BASE_PUENTE}`;
  return u.toString();
}

async function pedidoConQr(phone: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `insert into public.orders
       (customer_phone, delivery_type, status, payment_method,
        subtotal_amount, delivery_amount, total_amount)
     values ($1, 'pickup', 'confirmed', 'qr', 50, 0, 50)
     returning id`,
    [phone],
  );
  return rows[0].id;
}

/**
 * Un INSERT como el que hace el CÓDIGO VIEJO: pedido puesto, episodio nulo,
 * sin motivo de routing. Exactamente lo que el puente existe para reparar.
 */
async function insertLegacy(
  phone: string,
  orderId: string | null,
  over: { wamid?: string; sha?: string | null; matchMethod?: string; review?: string } = {},
): Promise<string> {
  const wamid = over.wamid ?? `wamid.LEGACY_${++contador}`;
  const metodo = over.matchMethod ?? (orderId === null ? 'ambiguous' : 'single_open_qr_order');
  const { rows } = await pool.query<{ id: string }>(
    `insert into public.payment_proofs
       (source_message_id, customer_phone, order_id, match_method, candidate_count,
        media_sha256, content_type, media_id, media_mime_type, capture_status,
        capture_claimed_at, received_at, review_status, reviewed_at)
     values ($1, $2, $3, $4, $5, $6, 'image', 'm', 'image/jpeg', 'capturing',
             now(), now(), $7, $8)
     returning id`,
    [
      wamid,
      phone,
      orderId,
      metodo,
      orderId === null ? 2 : 1,
      over.sha ?? null,
      over.review ?? 'pending_review',
      over.review === undefined || over.review === 'pending_review' ? null : new Date(),
    ],
  );
  return rows[0].id;
}

async function proof(id: string) {
  const { rows } = await pool.query<{
    order_id: string | null;
    attempt_id: string | null;
    match_method: string;
    routing_exception: string | null;
    duplicate_of_id: string | null;
  }>(
    `select order_id, attempt_id, match_method, routing_exception, duplicate_of_id
       from public.payment_proofs where id = $1`,
    [id],
  );
  return rows[0];
}

async function intentosDe(orderId: string) {
  const { rows } = await pool.query<{ id: string; review_status: string }>(
    `select id, review_status from public.payment_attempts where order_id = $1 order by opened_at`,
    [orderId],
  );
  return rows;
}

beforeAll(async () => {
  if (!disponible) return;
  urlPuente = await crearBase();
  // PARADA EN 0022: es el estado exacto de la ventana de corte.
  await prepararEsquema(urlPuente, '0022');
  pool = crearPool(urlPuente);
}, 180_000);

afterAll(async () => {
  if (pool) await pool.end();
});

activo('puente — INSERT del código viejo', () => {
  it('un comprobante con pedido y sin episodio recibe uno', () => {
    // La reparación ocurre en un trigger BEFORE INSERT, así que la fila NACE ya
    // reparada: nunca existe, ni por un instante, un pago sin tarea.
    return (async () => {
      const phone = telefono();
      const orderId = await pedidoConQr(phone);

      const id = await insertLegacy(phone, orderId);
      const p = await proof(id);

      expect(p.attempt_id).not.toBeNull();
      const intentos = await intentosDe(orderId);
      expect(intentos).toHaveLength(1);
      expect(intentos[0].id).toBe(p.attempt_id);
      expect(intentos[0].review_status).toBe('pending_review');
    })();
  });

  it('el SEGUNDO comprobante del mismo pedido se une al episodio, no abre otro', async () => {
    const phone = telefono();
    const orderId = await pedidoConQr(phone);

    const a = await insertLegacy(phone, orderId);
    const b = await insertLegacy(phone, orderId);

    expect((await proof(a)).attempt_id).toBe((await proof(b)).attempt_id);
    expect(await intentosDe(orderId)).toHaveLength(1);
  });

  it('un `ambiguous` sin pedido NO dispara el puente: no hay nada que abrir', async () => {
    const phone = telefono();

    const id = await insertLegacy(phone, null);
    const p = await proof(id);

    expect(p.order_id).toBeNull();
    expect(p.attempt_id).toBeNull();
  });

  it('sobre un pedido ya ACEPTADO, el puente marca excepción en vez de cobrar dos veces', async () => {
    const phone = telefono();
    const orderId = await pedidoConQr(phone);

    const primero = await insertLegacy(phone, orderId);
    const attemptId = (await proof(primero)).attempt_id as string;
    await pool.query(
      `update public.payment_attempts set review_status='accepted', reviewed_at=now() where id=$1`,
      [attemptId],
    );

    const segundo = await insertLegacy(phone, orderId);
    const p = await proof(segundo);

    // Ni segundo episodio, ni fila perdida: excepción visible.
    expect(p.attempt_id).toBeNull();
    expect(p.routing_exception).toBe('payment_already_accepted');
    expect(await intentosDe(orderId)).toHaveLength(1);
  });

  it('el mismo SHA se reconoce como duplicado y hereda el episodio', async () => {
    const phone = telefono();
    const orderId = await pedidoConQr(phone);
    const sha = 'sha_puente_duplicado_1';

    const original = await insertLegacy(phone, orderId, { sha });
    const copia = await insertLegacy(phone, orderId, { sha });

    const o = await proof(original);
    const c = await proof(copia);

    // El puente marca el HECHO —`duplicate_of_id`— y hereda el episodio, pero
    // NO reescribe `match_method`: esa columna registra qué concluyó el routing
    // en su momento, y el routing viejo concluyó `single_open_qr_order` de
    // verdad. Falsearla sería reescribir la historia para que cuadre.
    //
    // Por eso el panel cuenta repetidos por `isDuplicate`, que mira los dos
    // hechos. Contarlos solo por el método dejaría sin marcar justamente los
    // archivos de la ventana de corte.
    expect(c.duplicate_of_id).toBe(original);
    expect(c.match_method).toBe('single_open_qr_order');
    expect(c.attempt_id).toBe(o.attempt_id);
    expect(await intentosDe(orderId)).toHaveLength(1);
  });
});

activo('puente — asignación manual del código viejo (0019)', () => {
  it('poner `order_id` por UPDATE también abre episodio', async () => {
    // Es el segundo trigger. Sin él, la RPC de 0019 —que el código viejo sigue
    // pudiendo llamar durante la ventana— dejaría un comprobante adjudicado y
    // sin tarea.
    const phone = telefono();
    const orderId = await pedidoConQr(phone);
    const id = await insertLegacy(phone, null);

    await pool.query(
      `update public.payment_proofs set order_id = $1, match_method = 'manual' where id = $2`,
      [orderId, id],
    );

    const p = await proof(id);
    expect(p.attempt_id).not.toBeNull();
    expect(await intentosDe(orderId)).toHaveLength(1);
  });
});

activo('puente — la decisión vieja se propaga al episodio', () => {
  it('aceptar el COMPROBANTE acepta su episodio', async () => {
    // Tercer trigger. Durante la ventana el panel viejo sigue escribiendo
    // `payment_proofs.review_status`; si no se propagara, el pedido quedaría
    // pagado según una tabla y pendiente según la otra.
    const phone = telefono();
    const orderId = await pedidoConQr(phone);
    const id = await insertLegacy(phone, orderId);

    await pool.query(
      `update public.payment_proofs set review_status='accepted', reviewed_at=now() where id=$1`,
      [id],
    );

    const intentos = await intentosDe(orderId);
    expect(intentos).toHaveLength(1);
    expect(intentos[0].review_status).toBe('accepted');
  });

  it('rechazar el comprobante rechaza su episodio y libera la ranura', async () => {
    const phone = telefono();
    const orderId = await pedidoConQr(phone);
    const id = await insertLegacy(phone, orderId);

    await pool.query(
      `update public.payment_proofs set review_status='rejected', reviewed_at=now() where id=$1`,
      [id],
    );

    expect((await intentosDe(orderId))[0].review_status).toBe('rejected');

    // Y por tanto se puede volver a intentar.
    const otro = await insertLegacy(phone, orderId);
    expect((await proof(otro)).attempt_id).not.toBeNull();
    expect(await intentosDe(orderId)).toHaveLength(2);
  });
});

/**
 * ── EL CATCH-UP DE 0023 ────────────────────────────────────────────────────
 *
 * El puente cubre lo que el código viejo escriba MIENTRAS existe. Lo que no
 * puede cubrir es lo que ya estuviera escrito antes de que se creara, ni una
 * fila que se colara por un camino que el trigger no ve. 0023 recoge eso antes
 * de poner el candado, y tiene que fallar SOLO ante una contradicción real —
 * nunca ante un caso normal de la ventana.
 */
activo('0023 — el catch-up recoge lo que el puente no vio', () => {
  it('repara un huérfano creado con los triggers desactivados, y luego cierra', async () => {
    const phone = telefono();
    const orderId = await pedidoConQr(phone);

    // Se simula el hueco exacto: una fila escrita SIN puente. `session_replication_role`
    // desactiva los triggers para esta sesión, que es la forma limpia de
    // fabricar el estado que 0023 tiene que saber arreglar.
    const c = new Client({ connectionString: urlPuente });
    await c.connect();
    let huerfano = '';
    try {
      await c.query(`set session_replication_role = replica`);
      const { rows } = await c.query<{ id: string }>(
        `insert into public.payment_proofs
           (source_message_id, customer_phone, order_id, match_method, candidate_count,
            content_type, media_id, media_mime_type, capture_status,
            capture_claimed_at, received_at)
         values ($1, $2, $3, 'single_open_qr_order', 1, 'image', 'm', 'image/jpeg',
                 'capturing', now(), now())
         returning id`,
        [`wamid.SIN_PUENTE_${++contador}`, phone, orderId],
      );
      huerfano = rows[0].id;
    } finally {
      await c.end();
    }

    // Antes de 0023: adjudicado, sin tarea y sin motivo. Un pago invisible.
    expect((await proof(huerfano)).attempt_id).toBeNull();

    const m0023 = migraciones().find((m) => m.nombre.startsWith('0023'));
    const runner = new Client({ connectionString: urlPuente });
    await runner.connect();
    try {
      await runner.query(m0023!.sql);
    } finally {
      await runner.end();
    }

    // Después: reparado, con su episodio.
    const p = await proof(huerfano);
    expect(p.attempt_id).not.toBeNull();

    // Y el candado ya no admite otro igual.
    await expect(
      pool.query(
        `insert into public.payment_proofs
           (source_message_id, customer_phone, order_id, match_method, candidate_count,
            content_type, media_id, media_mime_type, capture_status,
            capture_claimed_at, received_at)
         values ($1, $2, $3, 'single_open_qr_order', 1, 'image', 'm', 'image/jpeg',
                 'capturing', now(), now())`,
        [`wamid.TRAS_CANDADO_${++contador}`, phone, orderId],
      ),
    ).rejects.toThrow(/payment_proofs_adjudication_complete|uq_payment_attempts_live/);
  });

  it('tras 0023 no queda NINGÚN comprobante adjudicado sin tarea ni motivo', async () => {
    const { rows } = await pool.query<{ n: string }>(
      `select count(*) as n from public.payment_proofs
        where order_id is not null and attempt_id is null and routing_exception is null`,
    );

    expect(Number(rows[0].n)).toBe(0);
  });

  it('tras 0023 los tres triggers del puente ya no existen', async () => {
    const { rows } = await pool.query(
      `select tgname from pg_trigger where tgname like 'trg_bridge_legacy_proof%'`,
    );

    expect(rows).toEqual([]);
  });

  it('tras 0023 ningún pedido tiene dos episodios vivos', async () => {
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


// ═══════════════════════════════════════════════════════════════════════════
// PRIVILEGIOS DEL ANDAMIO — mientras existe, tampoco es alcanzable
// ═══════════════════════════════════════════════════════════════════════════
//
// ── Por qué esto tiene su PROPIA base ──────────────────────────────────────
//
// El bloque de arriba termina aplicando el catch-up de 0023, que retira los
// tres triggers y las tres funciones del puente. Colgarse de esa misma base
// haría que esta comprobación dependiera del orden en que vitest ejecuta los
// `describe` — y una comprobación de seguridad que pasa o falla según el orden
// no es una comprobación. Con base propia parada en 0022, el andamio está en
// pie mire cuando mire.
//
// ── Qué se comprueba ──────────────────────────────────────────────────────
//
// Las tres las invocan los triggers con los privilegios de quien escribe
// (`security invoker`), así que no necesitan grant de nadie. Pero el DEFAULT
// ACL de Supabase les daba EXECUTE a `anon` y `authenticated` igualmente, y
// `revoke ... from public` no lo quitaba: el grant nominal y el implícito de
// PUBLIC son entradas distintas de la ACL. Se comprobó sobre Production.

const BASE_ACL = 'la_fija_acl';

const PUENTE = [
  'public.reconcile_legacy_payment_proof(uuid,uuid,text,timestamptz,text,text,timestamptz)',
  'public.bridge_legacy_proof_insert()',
  'public.bridge_legacy_proof_review()',
];

activo('privilegios — el andamio tampoco se expone', () => {
  let acl: Pool;

  beforeAll(async () => {
    const admin = new Client({ connectionString: PGLOCAL_URL });
    await admin.connect();
    try {
      await admin.query(`drop database if exists ${BASE_ACL} with (force)`);
      await admin.query(`create database ${BASE_ACL}`);
    } finally {
      await admin.end();
    }
    const u = new URL(PGLOCAL_URL);
    u.pathname = `/${BASE_ACL}`;
    await prepararEsquema(u.toString(), '0022');
    acl = crearPool(u.toString());
  }, 180_000);

  afterAll(async () => {
    if (acl) await acl.end();
  });

  async function privilegios(firma: string) {
    const { rows } = await acl.query<{ anon: boolean; authenticated: boolean }>(
      `select has_function_privilege('anon',          $1, 'EXECUTE') as anon,
              has_function_privilege('authenticated', $1, 'EXECUTE') as authenticated`,
      [firma],
    );
    return rows[0];
  }

  it('anon y authenticated NO pueden ejecutar ninguna de las tres', async () => {
    for (const firma of PUENTE) {
      const p = await privilegios(firma);
      expect(p.anon, firma).toBe(false);
      expect(p.authenticated, firma).toBe(false);
    }
  });

  it('el DEFAULT ACL está reproducido: si no, lo de arriba no probaría nada', async () => {
    // Guarda del guarda. Una función nueva a la que nadie le toca los
    // privilegios TIENE que salir alcanzable; si no, el bootstrap dejó de
    // modelar Supabase y el caso anterior pasaría en vacío — que es justo lo
    // que ocurría antes de este fix.
    await acl.query(
      'create or replace function public.sonda_acl() returns int language sql as $$ select 1 $$',
    );
    try {
      const p = await privilegios('public.sonda_acl()');
      expect(p.anon).toBe(true);
      expect(p.authenticated).toBe(true);
    } finally {
      await acl.query('drop function public.sonda_acl()');
    }
  });
});
