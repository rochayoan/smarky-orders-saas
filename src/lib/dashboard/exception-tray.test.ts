import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  handleExceptionProofsRequest,
  type ExceptionProofsDeps,
} from './proofs-handler';
import {
  PROOF_EXCEPTION_LABEL,
  toExceptionProofView,
  type ExceptionProofView,
  type RawExceptionProofRow,
} from './proof-view';
import { PAYMENT_PROOF_ROUTING_EXCEPTIONS } from '@/types/database';

/**
 * BANDEJA DE EXCEPCIONES DE ROUTING (5D.9J §5).
 *
 * ── Por qué es requisito del primer deploy y no una mejora posterior ────────
 *
 * Una excepción es un comprobante que SÍ se guardó y que a propósito NO generó
 * tarea de cobro. Sin esta lista, ese archivo quedaría en la base y en R2 sin
 * que nadie lo viera jamás. Es el pago invisible que toda la fase existe para
 * impedir, así que la propiedad que se prueba aquí es una sola:
 *
 *     NADA con `routing_exception` puede quedar fuera de la lista.
 */

const AHORA = Date.parse('2026-08-23T18:00:00.000Z');
const ID = '11111111-2222-4333-8444-555555555555';

const src = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

function fila(over: Partial<RawExceptionProofRow> = {}): RawExceptionProofRow {
  return {
    id: ID,
    received_at: '2026-08-23T17:30:00.000Z',
    content_type: 'image',
    media_mime_type: 'image/jpeg',
    media_byte_size: 40_000,
    match_method: 'unresolved',
    candidate_count: 2,
    capture_status: 'stored',
    storage_expires_at: '2026-09-22T18:00:00.000Z',
    review_status: 'pending_review',
    reviewed_at: null,
    attempt_id: null,
    routing_exception: 'expired_target',
    duplicate_of_id: null,
    customer_phone: '59171234203',
    order_number: null,
    ...over,
  };
}

function peticion(): Request {
  return new Request('https://x/api/dashboard/proofs/exceptions');
}

function deps(over: Partial<ExceptionProofsDeps> = {}): ExceptionProofsDeps {
  return {
    isAuthorized: () => true,
    listExceptions: async () => [toExceptionProofView(fila(), AHORA)],
    now: () => AHORA,
    ...over,
  };
}

describe('§5 — la puerta', () => {
  it('sin sesión responde 401 y NO consulta nada', async () => {
    let consultada = false;
    const res = await handleExceptionProofsRequest(
      peticion(),
      deps({
        isAuthorized: () => false,
        listExceptions: async () => {
          consultada = true;
          return [];
        },
      }),
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
    expect(consultada).toBe(false);
  });

  it('un fallo de base no filtra SQL, stack ni nombres de columna', async () => {
    const res = await handleExceptionProofsRequest(
      peticion(),
      deps({
        listExceptions: async () => {
          throw new Error('relation "payment_proofs" does not exist');
        },
      }),
    );

    expect(res.status).toBe(500);
    expect(await res.text()).toBe('{"error":"internal_error"}');
  });

  it('con sesión devuelve la lista en JSON, para `fetch`', async () => {
    const res = await handleExceptionProofsRequest(peticion(), deps());
    const body = (await res.json()) as { proofs: ExceptionProofView[] };

    expect(res.status).toBe(200);
    expect(body.proofs).toHaveLength(1);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });
});

describe('§5 — qué se ve de cada caso', () => {
  it('fecha, tipo de excepción, evidencia y teléfono enmascarado', async () => {
    const v = toExceptionProofView(fila(), AHORA);

    expect(v.receivedAt).toBe('2026-08-23T17:30:00.000Z');
    expect(v.routingException).toBe('expired_target');
    expect(v.availability).toBe('available');
    expect(v.customerPhoneMasked).toBe('*******4203');
  });

  it('el pedido se enseña CUANDO se conoce', async () => {
    const v = toExceptionProofView(
      fila({ match_method: 'reply_to_qr', routing_exception: 'payment_already_accepted', order_number: 'ORD-000034' }),
      AHORA,
    );

    expect(v.orderNumber).toBe('ORD-000034');
  });

  it('y NO se inventa cuando no se conoce', async () => {
    // Un `unresolved` es justo el caso en que no se sabe de qué pedido es.
    // Ofrecer uno «probable» empujaría a decidir con una pista que el sistema
    // se acaba de negar a dar.
    expect(toExceptionProofView(fila(), AHORA).orderNumber).toBeNull();
  });

  it('un archivo que no se pudo guardar SIGUE apareciendo', async () => {
    // La disponibilidad del objeto no decide si el caso financiero existe.
    const v = toExceptionProofView(
      fila({ capture_status: 'failed', storage_expires_at: null }),
      AHORA,
    );

    expect(v.availability).toBe('unavailable');
    expect(v.routingException).toBe('expired_target');
  });

  it('todo motivo del dominio tiene etiqueta: tsc obliga a la exhaustividad', () => {
    for (const motivo of PAYMENT_PROOF_ROUTING_EXCEPTIONS) {
      expect(PROOF_EXCEPTION_LABEL[motivo], motivo).toBeTruthy();
    }
    expect(new Set(Object.values(PROOF_EXCEPTION_LABEL)).size).toBe(
      PAYMENT_PROOF_ROUTING_EXCEPTIONS.length,
    );
  });

  it('la vista no filtra el teléfono completo', () => {
    const json = JSON.stringify(toExceptionProofView(fila(), AHORA));

    expect(json).not.toContain('59171234203');
    expect(json).toContain('*******4203');
  });
});

/**
 * ── EL FILTRO ES ESTRUCTURAL, NO UNA LISTA DE CASOS ────────────────────────
 *
 * `routing_exception is not null` y nada más. Si mañana se añadiera un motivo
 * al dominio, aparecería aquí solo. Una enumeración de tipos habría dejado el
 * motivo nuevo invisible justo el día que se estrena — y sería invisible en la
 * pantalla cuyo único trabajo es que nada lo sea.
 */
describe('§5 — nada con excepción puede quedar fuera', () => {
  const ds = src('./proofs-data-source.ts');
  const consulta = ds.slice(ds.indexOf('async listExceptions'), ds.indexOf('exceptions_orders_failed'));

  it('el filtro es `routing_exception is not null`, sin enumerar motivos', () => {
    expect(consulta).toContain(".not('routing_exception', 'is', null)");

    for (const motivo of PAYMENT_PROOF_ROUTING_EXCEPTIONS) {
      expect(consulta, motivo).not.toContain(`'${motivo}'`);
    }
  });

  it('no filtra por estado de captura: un archivo perdido sigue siendo un caso', () => {
    expect(consulta).not.toContain('capture_status');
    expect(consulta).not.toContain('storage_key');
  });

  it('no filtra por `review_status` ni por `match_method`', () => {
    expect(consulta).not.toContain("eq('review_status'");
    expect(consulta).not.toContain("eq('match_method'");
  });

  it('los más recientes primero, con cota dura', () => {
    expect(consulta).toContain("order('received_at', { ascending: false })");
    expect(consulta).toContain('limit(EXCEPTION_TRAY_LIMIT)');
  });

  it('la consulta no selecciona `*` ni columnas sensibles', () => {
    expect(consulta).not.toContain(".select('*')");
    expect(consulta).not.toContain('storage_key');
    expect(consulta).not.toContain('source_message_id');
    expect(consulta).not.toContain('media_sha256');
  });
});

describe('§5 — la bandeja no puede confirmar un pago', () => {
  const tray = src('../../components/dashboard/ExceptionTray.tsx');

  it('no importa la acción de decisión', () => {
    // Estas filas NO tienen episodio, así que un botón de confirmar sería un
    // botón que el servidor rechazaría. La salida segura es asignar a mano.
    expect(tray).not.toContain('reviewPaymentAttemptAction');
    expect(tray).not.toContain('ATTEMPT_REVIEW_ACTION_LABEL');
  });

  it('la única escritura que ofrece es la asignación manual', () => {
    expect(tray).toContain('assignPaymentProofAction');
    // Y pasa por confirmación: asignar es irreversible en este MVP.
    expect(tray).toContain('assignConfirmPrompt');
    expect(tray).toContain('ASSIGN_CONFIRM_LABEL');
  });

  it('la bandeja se monta en el panel, antes de la de sin asignar', () => {
    const dashboard = src('../../components/dashboard/OrdersDashboard.tsx');
    const excepciones = dashboard.indexOf('<ExceptionTray />');
    const sinAsignar = dashboard.indexOf('<UnassignedProofsTray />');

    expect(excepciones).toBeGreaterThan(-1);
    expect(sinAsignar).toBeGreaterThan(excepciones);
  });

  it('vacía no se dibuja: una caja permanente diciendo «0» sería ruido fijo', () => {
    expect(tray).toMatch(/proofs\.length === 0\) return null/);
  });

  it('un fallo de red deja la bandeja como estaba, no la vacía', () => {
    // Vaciarla sugeriría que los casos se resolvieron solos, que es justo lo
    // contrario de lo que pasó.
    const load = tray.slice(tray.indexOf('const load = useCallback'), tray.indexOf('useEffect(('));
    expect(load).toContain('if (!res.ok) return;');
    expect(load).not.toContain('setProofs([])');
  });
});
