import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  PROOF_REVIEW_CONFIRM_PROMPT,
  PROOF_REVIEW_LABEL,
  isProofReviewable,
  toProofView,
  type RawProofRow,
} from '@/lib/dashboard/proof-view';
import { REVIEW_DECISIONS } from '@/lib/dashboard/proof-review';
import { toOrderListItem } from '@/lib/dashboard/order-view';
import { createOrdersRepository } from '@/lib/dashboard/orders-repository';

/**
 * Tests de la REVISIÓN en el panel (5D.8).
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
 * `ProofSection` explican por qué NO existe «Cambiar decisión», así que buscar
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
    ...over,
  };
}

describe('5D.8 — los botones aparecen solo donde se puede decidir', () => {
  it('un comprobante pendiente y asignado es revisable', () => {
    expect(isProofReviewable(toProofView(fila(), AHORA))).toBe(true);
    expect(
      isProofReviewable(toProofView(fila({ match_method: 'single_open_qr_order' }), AHORA)),
    ).toBe(true);
  });

  it('uno ya decidido NO lo es: la decisión no se puede cambiar', () => {
    const decidido = (estado: string) =>
      toProofView(fila({ review_status: estado, reviewed_at: '2026-08-21T18:00:00.000Z' }), AHORA);

    expect(isProofReviewable(decidido('accepted'))).toBe(false);
    expect(isProofReviewable(decidido('rejected'))).toBe(false);
  });

  it('un `ambiguous` NO es revisable aunque esté pendiente', () => {
    expect(isProofReviewable(toProofView(fila({ match_method: 'ambiguous' }), AHORA))).toBe(false);
  });

  it('poder verse NO es requisito para poder decidir', () => {
    // Un comprobante caducado o que no llegó a guardarse sigue necesitando una
    // decisión: el encargado puede estar mirando la foto en su propio WhatsApp.
    // Bloquearlo congelaría la deuda para siempre.
    const caducado = toProofView(fila({ storage_expires_at: '2026-08-20T18:00:00.000Z' }), AHORA);
    const fallido = toProofView(fila({ capture_status: 'failed', storage_expires_at: null }), AHORA);

    expect(caducado.availability).toBe('expired');
    expect(isProofReviewable(caducado)).toBe(true);
    expect(isProofReviewable(fallido)).toBe(true);
  });

  it('el componente cuelga las acciones de esa misma decisión', () => {
    const section = codigo('ProofSection');

    expect(section).toContain('isProofReviewable(proof)');
    expect(section).toContain('{revisable && <ReviewActions');
  });
});

describe('5D.8 — ambas decisiones piden confirmación', () => {
  it('ningún botón dispara la acción directamente', () => {
    // El primer clic solo arma la confirmación; `run` únicamente se invoca desde
    // el botón de confirmar. Es lo que impide que un roce en una pantalla de
    // mostrador gaste la única decisión que la fila admite.
    const section = codigo('ProofSection');

    expect(section).toContain("onClick={() => setConfirming('accepted')}");
    expect(section).toContain("onClick={() => setConfirming('rejected')}");
    expect(section).not.toContain("onClick={() => run('accepted')}");
    expect(section).not.toContain("onClick={() => run('rejected')}");
    expect(section).toContain('onClick={() => run(confirming)}');
  });

  it('hay una pregunta distinta para cada decisión', () => {
    expect(PROOF_REVIEW_CONFIRM_PROMPT.accepted).toBe(
      '¿Confirmar que revisaste el comprobante y el pago es correcto?',
    );
    expect(PROOF_REVIEW_CONFIRM_PROMPT.rejected).toBe(
      '¿Confirmar que deseas rechazar este comprobante?',
    );
  });

  it('se puede decir que no', () => {
    expect(codigo('ProofSection')).toContain('setConfirming(null)');
    expect(renderizado('ProofSection')).toContain('No');
  });
});

describe('5D.8 — no hay marcha atrás en la UI', () => {
  it('no se renderiza ningún «Cambiar decisión»', () => {
    expect(renderizado('ProofSection')).not.toMatch(/Cambiar decisión|Deshacer|Revertir|Corregir/i);
  });

  it('el componente no menciona `pending_review` como destino', () => {
    expect(REVIEW_DECISIONS).toEqual(['accepted', 'rejected']);
    expect(codigo('ProofSection')).not.toContain("'pending_review'");
  });

  it('un comprobante decidido enseña su estado y la hora', () => {
    const section = codigo('ProofSection');

    expect(section).toContain('PROOF_REVIEW_LABEL[proof.reviewStatus]');
    expect(section).toContain('proof.reviewedAt');
  });

  it('las etiquetas de estado dicen lo que quedó', () => {
    expect(PROOF_REVIEW_LABEL.accepted).toBe('Pago confirmado');
    expect(PROOF_REVIEW_LABEL.rejected).toBe('Comprobante rechazado');
    expect(PROOF_REVIEW_LABEL.pending_review).toBe('Pendiente de revisión');
  });
});

describe('5D.8 — la bandeja sigue siendo de solo lectura', () => {
  it('no importa ni invoca la acción de revisión', () => {
    const tray = comp('UnassignedProofsTray');

    expect(tray).not.toContain('reviewPaymentProofAction');
    expect(tray).not.toContain('ReviewActions');
  });

  it('no renderiza ni Confirmar ni Rechazar', () => {
    expect(renderizado('UnassignedProofsTray')).not.toMatch(/Confirmar pago|Rechazar/);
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
