import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * INTEGRACIÓN DEL ROUTE DE REPLAY (5D.9J §9).
 *
 * `replay.test.ts` prueba la lógica con dobles inyectados a mano. Esto prueba
 * lo otro: que la RUTA cablea los puertos correctos y que nada se cuela por el
 * camino. Es la diferencia entre «la función es segura» y «lo que está
 * desplegado es esa función».
 *
 * Lo que se verifica de verdad ejecutando el handler:
 *
 *   · el Bearer interno es obligatorio, y sin él no se consulta la base;
 *   · la ventana se valida antes de leer nada;
 *   · `dryRun` no llama al intake NI UNA VEZ;
 *   · la pasada real llama al intake y a nadie más;
 *   · `webhook_events` se LEE y jamás se escribe;
 *   · la respuesta no lleva teléfonos, WAMIDs ni payloads.
 */

const TOKEN = 'token-interno-de-prueba';
const T0 = '2026-08-24T10:00:00.000Z';
const T2 = '2026-08-24T10:05:00.000Z';
const WAMID = 'wamid.COMPROBANTE_1';
const TELEFONO_CRUDO = '+591 712-34567';

/** Qué tablas se tocaron y con qué operación. La prueba de que solo se lee. */
const operaciones: Array<{ tabla: string; op: string }> = [];
const capturas: string[] = [];
let filas: unknown[] = [];
let proofExiste = false;

function consulta(tabla: string) {
  const constructor = {
    select() {
      operaciones.push({ tabla, op: 'select' });
      return constructor;
    },
    insert() {
      operaciones.push({ tabla, op: 'insert' });
      return constructor;
    },
    update() {
      operaciones.push({ tabla, op: 'update' });
      return constructor;
    },
    delete() {
      operaciones.push({ tabla, op: 'delete' });
      return constructor;
    },
    gte: () => constructor,
    lt: () => constructor,
    eq: () => constructor,
    order: () => Promise.resolve({ data: tabla === 'webhook_events' ? filas : [], error: null }),
    maybeSingle: () =>
      Promise.resolve({
        data: tabla === 'payment_proofs' && proofExiste ? { id: 'p-1' } : null,
        error: null,
      }),
  };
  return constructor;
}

vi.mock('@/lib/env/env', () => ({
  getServerEnv: () => ({ VERCEL_INTERNAL_TOKEN: TOKEN }),
}));

vi.mock('@/lib/supabase/server', () => ({
  getSupabaseAdmin: () => ({ from: (tabla: string) => consulta(tabla) }),
}));

vi.mock('@/lib/payment-proof/service', () => ({
  createPaymentProofIntake: () => ({
    async capture(message: { providerMessageId: string | null }) {
      capturas.push(message.providerMessageId ?? '');
      return {
        result: 'captured',
        proofId: 'p-1',
        matchMethod: 'unresolved',
        attemptId: null,
        routingException: 'expired_target',
        notifyLate: true,
        notifyLateAttempt: false,
      };
    },
  }),
}));

const { POST } = await import('./route');

/** La forma REAL del payload de Kapso. Inventarla haría pasar el test en falso. */
function evento() {
  return {
    id: 'evt-1',
    event_name: 'whatsapp.message.received',
    payload: {
      phone_number_id: 'pnid-1',
      message: {
        id: WAMID,
        type: 'image',
        from: TELEFONO_CRUDO,
        image: { id: 'media-1', mime_type: 'image/jpeg', sha256: 'abc' },
        timestamp: 1_760_000_100,
        kapso: { direction: 'inbound', origin: 'customer', status: 'received' },
      },
      conversation: { id: 'kapso-conv-1', phone_number: TELEFONO_CRUDO },
    },
    created_at: T0,
  };
}

function peticion(body: unknown, token: string | null = TOKEN): Request {
  return new Request('https://x/api/internal/payment-proof/replay', {
    method: 'POST',
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  operaciones.length = 0;
  capturas.length = 0;
  filas = [evento()];
  proofExiste = false;
});

describe('§9 — la puerta del endpoint', () => {
  it('sin Bearer responde 401 y NO consulta la base', async () => {
    const res = await POST(peticion({ from: T0, to: T2, dryRun: true }, null));

    expect(res.status).toBe(401);
    expect(operaciones).toEqual([]);
    expect(capturas).toEqual([]);
  });

  it('con un token equivocado tampoco entra', async () => {
    const res = await POST(peticion({ from: T0, to: T2, dryRun: true }, 'otro'));

    expect(res.status).toBe(401);
    expect(operaciones).toEqual([]);
  });
});

describe('§9 — la ventana se valida antes de leer', () => {
  it('una ventana invertida es 400 y no toca la base', async () => {
    const res = await POST(peticion({ from: T2, to: T0, dryRun: true }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_window' });
    expect(operaciones).toEqual([]);
  });

  it('una ventana de meses se rechaza: esto es una herramienta de corte', async () => {
    const res = await POST(
      peticion({ from: '2026-01-01T00:00:00.000Z', to: T2, dryRun: true }),
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'window_too_wide' });
    expect(operaciones).toEqual([]);
  });

  it('`dryRun` ausente es 400: un cuerpo mal escrito no puede capturar de verdad', async () => {
    const res = await POST(peticion({ from: T0, to: T2 }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_dry_run' });
    expect(capturas).toEqual([]);
  });
});

describe('§9 — dryRun no tiene efectos', () => {
  it('informa el pendiente y NO llama al intake', async () => {
    const res = await POST(peticion({ from: T0, to: T2, dryRun: true }));
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ dryRun: true, eventos: 1, conMedia: 1, pendientes: 1 });
    expect(capturas).toEqual([]);
  });

  it('lo que ya tiene fila se cuenta aparte y tampoco se toca', async () => {
    proofExiste = true;

    const res = await POST(peticion({ from: T0, to: T2, dryRun: true }));
    const body = (await res.json()) as Record<string, unknown>;

    expect(body).toMatchObject({ conMedia: 1, yaCapturados: 1, pendientes: 0 });
    expect(capturas).toEqual([]);
  });
});

describe('§9 — la pasada real captura, y solo eso', () => {
  it('llama al intake con el WAMID pendiente y reporta el desenlace', async () => {
    const res = await POST(peticion({ from: T0, to: T2, dryRun: false }));
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(200);
    expect(capturas).toEqual([WAMID]);
    expect(body).toMatchObject({ dryRun: false, pendientes: 1, desenlaces: { captured: 1 } });
  });

  it('correrlo dos veces es seguro: la segunda no encuentra nada pendiente', async () => {
    await POST(peticion({ from: T0, to: T2, dryRun: false }));

    proofExiste = true;
    capturas.length = 0;

    const res = await POST(peticion({ from: T0, to: T2, dryRun: true }));
    const body = (await res.json()) as Record<string, unknown>;

    // El criterio de cierre del cutover, medido con el parser de producción.
    expect(body).toMatchObject({ pendientes: 0 });
    expect(capturas).toEqual([]);
  });
});

/**
 * ── LA PROPIEDAD QUE HACE QUE ESTE ENDPOINT PUEDA EXISTIR ──────────────────
 *
 * `runBusiness` corre cuatro consumidores y solo tres son idempotentes por
 * WAMID. El cuarto —`processMessage`— dispara confirmación de pedidos, menú,
 * ubicación, delivery y el turno del agente. Reinyectar el envelope completo
 * habría hecho FALLAR el replay (por `menu_session`, que es single-use) o algo
 * peor. Aquí se comprueba, ejecutando, que nada de eso ocurre.
 */
describe('§9 — no ejecuta nada más que el intake de comprobantes', () => {
  it('`webhook_events` se LEE y jamás se escribe', async () => {
    await POST(peticion({ from: T0, to: T2, dryRun: false }));

    const inbox = operaciones.filter((o) => o.tabla === 'webhook_events');
    expect(inbox.length).toBeGreaterThan(0);
    expect(inbox.every((o) => o.op === 'select')).toBe(true);
  });

  it('ninguna tabla recibe insert, update ni delete', async () => {
    await POST(peticion({ from: T0, to: T2, dryRun: false }));

    expect(operaciones.filter((o) => o.op !== 'select')).toEqual([]);
  });

  it('las únicas tablas que se tocan son el inbox y los comprobantes', async () => {
    await POST(peticion({ from: T0, to: T2, dryRun: false }));

    expect([...new Set(operaciones.map((o) => o.tabla))].sort()).toEqual([
      'payment_proofs',
      'webhook_events',
    ]);
    // Ni pedidos, ni notificaciones, ni sesiones de menú, ni conversaciones.
    for (const prohibida of ['orders', 'order_notifications', 'menu_sessions', 'agent_messages']) {
      expect(operaciones.some((o) => o.tabla === prohibida), prohibida).toBe(false);
    }
  });
});

describe('§9 — la respuesta está saneada', () => {
  it('no lleva teléfonos, WAMIDs, payloads ni ids de evento', async () => {
    const res = await POST(peticion({ from: T0, to: T2, dryRun: false }));
    const texto = await res.text();

    expect(texto).not.toContain(WAMID);
    expect(texto).not.toContain(TELEFONO_CRUDO);
    expect(texto).not.toContain('59171234567');
    expect(texto).not.toContain('media-1');
    expect(texto).not.toContain('evt-1');
    expect(texto).not.toContain('kapso-conv-1');
  });

  it('solo recuentos, ventana y desenlaces', async () => {
    const res = await POST(peticion({ from: T0, to: T2, dryRun: false }));
    const body = (await res.json()) as Record<string, unknown>;

    expect(Object.keys(body).sort()).toEqual([
      'conMedia',
      'desenlaces',
      'dryRun',
      'eventos',
      'from',
      'pendientes',
      'to',
      'yaCapturados',
    ]);
  });
});
