import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PROOF_REVIEW_LABEL, type RawProofRow } from '@/lib/dashboard/proof-view';
import {
  ATTEMPT_REVIEW_LABEL,
  isAttemptDecidable,
  toOrderPaymentView,
  type RawAttemptRow,
} from '@/lib/dashboard/attempt-view';
import {
  ATTEMPT_DECISIONS,
  ATTEMPT_REVIEW_CONFIRM_PROMPT,
  ATTEMPT_REVIEW_NOTICE_FAILED_MESSAGE,
} from '@/lib/dashboard/attempt-review';
import { toOrderListItem } from '@/lib/dashboard/order-view';
import { createOrdersRepository } from '@/lib/dashboard/orders-repository';

/**
 * Tests de la REVISIÓN en el panel (5D.8 · por intento desde 5D.9J).
 *
 * El entorno es `node`, sin DOM, así que la estructura del componente se
 * verifica leyendo el fuente, como en el resto del dashboard. Lo que de verdad
 * decide —quién puede revisarse, qué llega al navegador— vive en funciones
 * puras y se ejercita como tal.
 */
const src = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const comp = (name: string) => src(`./${name}.tsx`);

/**
 * Fuente SIN comentarios. Necesario, no cosmético: los comentarios de
 * `PaymentSection` explican por qué NO existe «Cambiar decisión», así que buscar
 * esa cadena en el fuente crudo encontraría la explicación y daría por presente
 * justo lo que se quiere probar ausente.
 */
function codigo(name: string): string {
  return comp(name)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^\s*\/\/.*$/gm, ' ');
}

/** Solo el texto que se RENDERIZA, fuera de llaves y de atributos. */
function renderizado(name: string): string {
  return [...comp(name).matchAll(/>\s*([^<>{}]+?)\s*</g)].map((m) => m[1]).join(' | ');
}

const AHORA = Date.parse('2026-08-21T18:00:00.000Z');

function fila(over: Partial<RawProofRow> = {}): RawProofRow {
  return {
    id: '11111111-2222-4333-8444-555555555555',
    received_at: '2026-08-21T17:30:00.000Z',
    content_type: 'image',
    media_mime_type: 'image/jpeg',
    media_byte_size: 40_000,
    match_method: 'reply_to_qr',
    candidate_count: 1,
    capture_status: 'stored',
    storage_expires_at: '2026-09-20T18:00:00.000Z',
    review_status: 'pending_review',
    reviewed_at: null,
    attempt_id: ATTEMPT,
    routing_exception: null,
    duplicate_of_id: null,
    ...over,
  };
}

const ATTEMPT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function intento(over: Partial<RawAttemptRow> = {}): RawAttemptRow {
  return {
    id: ATTEMPT,
    opened_at: '2026-08-21T17:30:00.000Z',
    opened_as: 'normal',
    review_status: 'pending_review',
    reviewed_at: null,
    ...over,
  };
}

/** El intento tal y como lo vería el panel, con sus evidencias agrupadas. */
function vista(
  overIntento: Partial<RawAttemptRow> = {},
  filas: Partial<RawProofRow>[] = [{}],
) {
  return toOrderPaymentView([intento(overIntento)], filas.map((f) => fila(f)), AHORA).attempts[0];
}

describe('5D.9J — los botones aparecen solo donde se puede decidir', () => {
  it('un intento pendiente es decidible', () => {
    expect(isAttemptDecidable(vista())).toBe(true);
  });

  it('uno ya decidido NO lo es: la decisión no se puede cambiar', () => {
    const decidido = (estado: string) =>
      vista({ review_status: estado, reviewed_at: '2026-08-21T18:00:00.000Z' });

    expect(isAttemptDecidable(decidido('accepted'))).toBe(false);
    expect(isAttemptDecidable(decidido('rejected'))).toBe(false);
  });

  it('TRES archivos del mismo pago producen UNA tarea, no tres', () => {
    // El bug que 5D.9J cierra. Antes cada fila tenía su `review_status` y su
    // botón, así que nada impedía aceptar la foto y rechazar el PDF del mismo
    // dinero.
    const uno = toOrderPaymentView(
      [intento()],
      [fila({ id: 'a' }), fila({ id: 'b' }), fila({ id: 'c' })],
      AHORA,
    );

    expect(uno.attempts).toHaveLength(1);
    expect(uno.attempts[0].proofCount).toBe(3);
  });

  it('poder verse NO es requisito para poder decidir', () => {
    // Un intento cuyas evidencias caducaron o no llegaron a guardarse sigue
    // necesitando una decisión: el encargado puede estar mirando la foto en su
    // propio WhatsApp. Bloquearlo congelaría la deuda para siempre.
    const caducado = vista({}, [{ storage_expires_at: '2026-08-20T18:00:00.000Z' }]);
    const fallido = vista({}, [{ capture_status: 'failed', storage_expires_at: null }]);
    const capturando = vista({}, [{ capture_status: 'capturing', storage_expires_at: null }]);

    expect(caducado.evidenceState).toBe('unavailable');
    expect(fallido.evidenceState).toBe('unavailable');
    expect(capturando.evidenceState).toBe('capturing');
    for (const v of [caducado, fallido, capturando]) {
      expect(isAttemptDecidable(v)).toBe(true);
    }
  });

  it('un intento SIN ninguna evidencia sigue siendo visible y decidible', () => {
    // Esconderlo por no tener archivo convertiría un fallo de almacenamiento en
    // una tarea de dinero invisible.
    const solo = toOrderPaymentView([intento()], [], AHORA);

    expect(solo.attempts).toHaveLength(1);
    expect(solo.attempts[0].evidenceState).toBe('unavailable');
    expect(isAttemptDecidable(solo.attempts[0])).toBe(true);
  });

  it('el componente cuelga las acciones de esa misma decisión', () => {
    const section = codigo('PaymentSection');

    expect(section).toContain('isAttemptDecidable(attempt)');
    expect(section).toContain('<ReviewActions attemptId={attempt.attemptId}');
  });
});

describe('5D.8 — ambas decisiones piden confirmación', () => {
  it('ningún botón dispara la acción directamente', () => {
    // El primer clic solo arma la confirmación; `run` únicamente se invoca desde
    // el botón de confirmar. Es lo que impide que un roce en una pantalla de
    // mostrador gaste la única decisión que la fila admite.
    const section = codigo('PaymentSection');

    expect(section).toContain("onClick={() => setConfirming('accepted')}");
    expect(section).toContain("onClick={() => setConfirming('rejected')}");
    expect(section).not.toContain("onClick={() => run('accepted')}");
    expect(section).not.toContain("onClick={() => run('rejected')}");
    expect(section).toContain('onClick={() => run(confirming)}');
  });

  it('hay una pregunta distinta para cada decisión', () => {
    expect(ATTEMPT_REVIEW_CONFIRM_PROMPT.accepted).toBe(
      '¿Confirmar que revisaste el comprobante y el pago es correcto?',
    );
    expect(ATTEMPT_REVIEW_CONFIRM_PROMPT.rejected).toBe('¿Confirmar que deseas rechazar este pago?');
  });

  it('se puede decir que no', () => {
    expect(codigo('PaymentSection')).toContain('setConfirming(null)');
    expect(renderizado('PaymentSection')).toContain('No');
  });
});

describe('5D.8 — no hay marcha atrás en la UI', () => {
  it('no se renderiza ningún «Cambiar decisión»', () => {
    expect(renderizado('PaymentSection')).not.toMatch(
      /Cambiar decisión|Deshacer|Revertir|Corregir/i,
    );
  });

  it('el componente no menciona `pending_review` como destino', () => {
    expect(ATTEMPT_DECISIONS).toEqual(['accepted', 'rejected']);
    expect(codigo('PaymentSection')).not.toContain("'pending_review'");
  });

  it('un intento decidido enseña su estado y la hora', () => {
    const section = codigo('PaymentSection');

    expect(section).toContain('ATTEMPT_REVIEW_LABEL[attempt.reviewStatus]');
    expect(section).toContain('attempt.reviewedAt');
  });

  it('las etiquetas de estado dicen lo que quedó', () => {
    expect(ATTEMPT_REVIEW_LABEL.accepted).toBe('Pago confirmado');
    expect(ATTEMPT_REVIEW_LABEL.rejected).toBe('Pago rechazado');
    expect(ATTEMPT_REVIEW_LABEL.pending_review).toBe('Pendiente de revisión');
  });

  it('el estado histórico DEL ARCHIVO conserva su etiqueta propia', () => {
    // Se sigue mostrando en los comprobantes anteriores al corte: retirar la
    // escritura no es esconder lo que sí se decidió.
    expect(PROOF_REVIEW_LABEL.rejected).toBe('Comprobante rechazado');
  });
});

describe('5D.8 — las bandejas siguen siendo de solo lectura', () => {
  it('ninguna importa ni invoca la acción de decisión', () => {
    for (const nombre of ['UnassignedProofsTray', 'ExceptionTray']) {
      const tray = comp(nombre);

      expect(tray, nombre).not.toContain('reviewPaymentAttemptAction');
      expect(tray, nombre).not.toContain('ReviewActions');
    }
  });

  it('ninguna renderiza Confirmar ni Rechazar', () => {
    // En la bandeja de excepciones importa aún más: esas filas NO tienen
    // episodio, así que un botón de confirmar sería un botón que el servidor
    // rechazaría. La salida segura es la asignación manual.
    for (const nombre of ['UnassignedProofsTray', 'ExceptionTray']) {
      expect(renderizado(nombre), nombre).not.toMatch(/Confirmar pago|Rechazar/);
    }
  });

  it('la bandeja de excepciones NO inventa pedido cuando no se sabe', () => {
    const tray = comp('ExceptionTray');

    expect(tray).toContain('Sin pedido identificado');
    expect(tray).toContain('p.orderNumber !== null');
  });
});

describe('5D.8 — el chip «Pago por revisar»', () => {
  const pedido = {
    id: 'ord-1',
    order_number: 'ORD-000123',
    customer_name: 'Ana',
    customer_phone: '59170000001',
    delivery_type: 'pickup' as const,
    status: 'confirmed' as const,
    subtotal_amount: 50,
    delivery_amount: 0,
    total_amount: 50,
    currency: 'BOB',
    notes: null,
    payment_method: 'qr' as const,
    delivery_address: null,
    delivery_location_name: null,
    delivery_latitude: null,
    delivery_longitude: null,
    delivery_pricing: null,
    delivery_quote_status: null,
    delivery_distance_meters: null,
    created_at: '2026-08-21T17:00:00.000Z',
    updated_at: '2026-08-21T17:00:00.000Z',
    confirmed_at: null,
  };

  const FILTROS = {
    statuses: null,
    deliveryType: null,
    dateRange: 'today' as const,
    search: null,
    limit: 20,
    offset: 0,
  };

  const FUENTE_BASE = {
    async countsByStatus() {
      return {};
    },
    async getDetail() {
      return null;
    },
    async getMeta() {
      return null;
    },
    async updateStatus() {
      return 'not_found' as const;
    },
  };

  it('sin comprobantes pendientes no hay chip', () => {
    expect(toOrderListItem(pedido, 1).paymentReviewPending).toBe(false);
  });

  it('con al menos uno pendiente, el chip se enciende', () => {
    expect(toOrderListItem(pedido, 1, undefined, true).paymentReviewPending).toBe(true);
  });

  it('solo se enciende para los pedidos que están en el conjunto', async () => {
    const repo = createOrdersRepository({
      ...FUENTE_BASE,
      async listOrders() {
        return {
          rows: [pedido, { ...pedido, id: 'ord-2', order_number: 'ORD-000124' }],
          itemCounts: { 'ord-1': 1, 'ord-2': 1 },
          flags: {},
          pendingPaymentReview: new Set(['ord-2']),
        };
      },
    });

    const { orders } = await repo.getList(FILTROS, AHORA);

    expect(orders.map((o) => [o.orderNumber, o.paymentReviewPending])).toEqual([
      ['ORD-000123', false],
      ['ORD-000124', true],
    ]);
  });

  it('una fuente que no trae el conjunto deja la lista como antes de 5D.8', async () => {
    // Ausencia de dato no es «por revisar»: un pedido no se marca porque no
    // hayamos mirado.
    const repo = createOrdersRepository({
      ...FUENTE_BASE,
      async listOrders() {
        return { rows: [pedido], itemCounts: {}, flags: {} };
      },
    });

    const { orders } = await repo.getList(FILTROS, AHORA);

    expect(orders[0].paymentReviewPending).toBe(false);
  });

  it('al navegador llega un BOOLEANO y nada más del comprobante', () => {
    const item = toOrderListItem(pedido, 1, undefined, true);

    expect(typeof item.paymentReviewPending).toBe('boolean');
    for (const prohibido of ['proofId', 'mimeType', 'byteSize', 'detectedAmount', 'proofCount']) {
      expect(Object.keys(item), prohibido).not.toContain(prohibido);
    }
  });

  it('la consulta del chip pide SOLO order_id, y una vez por página', () => {
    const source = src('../../lib/dashboard/proofs-data-source.ts');
    const i = source.indexOf('export async function selectOrderIdsWithPendingReview');
    const fragmento = source.slice(i, i + 900);

    expect(i).toBeGreaterThan(-1);
    expect(fragmento).toContain("select('order_id')");
    expect(fragmento).toContain("eq('review_status', 'pending_review')");
    expect(fragmento).toContain(".in('order_id'");
    // Un `.in()` dentro del `Promise.all` de la página, no una consulta por pedido.
    expect(src('../../lib/dashboard/data-source.ts')).toContain(
      'selectOrderIdsWithPendingReview(client, ids)',
    );
  });

  it('el chip se dibuja con el texto acordado', () => {
    expect(comp('OrderList')).toContain('Pago por revisar');
    expect(comp('OrderList')).toContain('order.paymentReviewPending');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 5D.9K · EL AVISO QUE NO SALIÓ SE CUENTA POR DECISIÓN
// ═══════════════════════════════════════════════════════════════════════════
//
// Un texto genérico habría sido más corto y estaba mal: decirle «el pago quedó
// confirmado» a quien acaba de RECHAZAR un pago es peor que no decirle nada.
// Las dos frases terminan igual —«avísale tú al cliente»— porque en los dos
// casos lo que queda pendiente es humano.

describe('5D.9K — el mensaje de aviso fallido', () => {
  it('hay un texto por decisión, y cada uno nombra lo que de verdad pasó', () => {
    expect(ATTEMPT_REVIEW_NOTICE_FAILED_MESSAGE.accepted).toContain('Pago confirmado');
    expect(ATTEMPT_REVIEW_NOTICE_FAILED_MESSAGE.rejected).toContain('Pago rechazado');
    // Ninguno puede afirmar lo contrario de su decisión.
    expect(ATTEMPT_REVIEW_NOTICE_FAILED_MESSAGE.rejected).not.toContain('Pago confirmado');
    expect(ATTEMPT_REVIEW_NOTICE_FAILED_MESSAGE.accepted).not.toContain('Pago rechazado');
  });

  it('los dos dicen que la decisión SÍ quedó, y qué falta por hacer', () => {
    for (const decision of ATTEMPT_DECISIONS) {
      const texto = ATTEMPT_REVIEW_NOTICE_FAILED_MESSAGE[decision];
      expect(texto, decision).toContain('no se pudo enviar el aviso por WhatsApp');
      expect(texto, decision).toContain('Avísale tú al cliente');
    }
  });

  it('el dominio está cubierto y congelado', () => {
    expect(Object.keys(ATTEMPT_REVIEW_NOTICE_FAILED_MESSAGE).sort()).toEqual(
      [...ATTEMPT_DECISIONS].sort(),
    );
    expect(Object.isFrozen(ATTEMPT_REVIEW_NOTICE_FAILED_MESSAGE)).toBe(true);
  });

  it('el panel elige el texto por lo que QUEDÓ, no por lo que se pidió', () => {
    // `result.reviewStatus` es lo que la base devolvió; `decision` es solo lo
    // que esta persona pulsó. Cuando difieren, manda la base.
    const fuente = codigo('PaymentSection');

    expect(fuente).toContain('ATTEMPT_REVIEW_NOTICE_FAILED_MESSAGE[result.reviewStatus]');
    expect(fuente).not.toContain('ATTEMPT_REVIEW_NOTICE_FAILED_MESSAGE[decision]');
  });

  it('solo se enseña cuando el aviso falló, no cuando la decisión falló', () => {
    const fuente = codigo('PaymentSection');

    expect(fuente).toContain("result.notification === 'failed'");
  });
});
