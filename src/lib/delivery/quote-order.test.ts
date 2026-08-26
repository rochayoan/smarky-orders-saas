import { describe, it, expect } from 'vitest';
import {
  quoteDynamicOrder,
  type PendingManualAlert,
  type QuoteApplyResult,
  type QuoteMarkResult,
  type QuoteOrchestratorDeps,
  type QuoteOrderRow,
} from './quote-order';
import type { MapboxDistanceResult } from './mapbox';

const ORDER_ID = '33333333-3333-4333-8333-333333333333';

function order(overrides: Partial<QuoteOrderRow> = {}): QuoteOrderRow {
  return {
    id: ORDER_ID,
    order_number: 'ORD-000100',
    delivery_type: 'delivery',
    delivery_pricing: 'dynamic',
    delivery_quote_status: 'pending',
    status: 'awaiting_location',
    delivery_latitude: -17.8405,
    delivery_longitude: -63.1818,
    customer_phone: '59170000000',
    phone_number_id: 'pnid-1',
    customer_name: 'Ana Quispe',
    subtotal_amount: 80,
    ...overrides,
  };
}

interface Rec {
  distances: Array<{ lat: number; lng: number }>;
  applies: Array<{ orderId: string; distanceMeters: number; deliveryAmount: number }>;
  marks: Array<{ orderId: string; status: string; distanceMeters: number | null }>;
  pendingManualSent: number;
  pendingManualAlerts: PendingManualAlert[];
  confirmationDispatched: number;
  alerts: string[];
}

function harness(opts: {
  loaded?: QuoteOrderRow | null;
  distances?: MapboxDistanceResult[];
  apply?: QuoteApplyResult;
  mark?: QuoteMarkResult;
  withAlert?: boolean;
  /** Simula que el WhatsApp al cliente revienta. */
  failCustomerMessage?: boolean;
  /** Simula que Telegram revienta. */
  failStaffAlert?: boolean;
}) {
  const rec: Rec = {
    distances: [],
    applies: [],
    marks: [],
    pendingManualSent: 0,
    pendingManualAlerts: [],
    confirmationDispatched: 0,
    alerts: [],
  };
  const distanceQueue = [...(opts.distances ?? [])];

  const deps: QuoteOrchestratorDeps = {
    async loadForQuote() {
      return opts.loaded === undefined ? order() : opts.loaded;
    },
    async getDistanceMeters(dest) {
      rec.distances.push(dest);
      const next = distanceQueue.shift();
      if (!next) throw new Error('unexpected extra getDistanceMeters call');
      return next;
    },
    async applyQuote(orderId, distanceMeters, deliveryAmount) {
      rec.applies.push({ orderId, distanceMeters, deliveryAmount });
      return opts.apply ?? { result: 'applied' };
    },
    async markQuoteResult(orderId, status, distanceMeters) {
      rec.marks.push({ orderId, status, distanceMeters });
      return opts.mark ?? { result: 'applied' };
    },
    async sendPendingManualMessage() {
      if (opts.failCustomerMessage) throw new Error('kapso down');
      rec.pendingManualSent += 1;
    },
    async alertPendingManual(input) {
      if (opts.failStaffAlert) throw new Error('telegram down');
      rec.pendingManualAlerts.push(input);
    },
    async dispatchConfirmation() {
      rec.confirmationDispatched += 1;
    },
    alert: opts.withAlert
      ? async (text: string) => {
          rec.alerts.push(text);
        }
      : undefined,
  };

  return { deps, rec };
}

const ok = (m: number): MapboxDistanceResult => ({ ok: true, distanceMeters: m });

// ═══════════════════════════════════════════════════════════════════════════
// HASTA 16 000 m — tarifa automática
// ═══════════════════════════════════════════════════════════════════════════

describe('quoteDynamicOrder — cotización automática (≤ 16 000 m)', () => {
  it('cotiza con la tarifa v2, aplica y dispara la confirmación', async () => {
    const { deps, rec } = harness({ distances: [ok(5000)] });
    const out = await quoteDynamicOrder(deps, ORDER_ID);
    expect(out).toEqual({
      result: 'quoted',
      distanceMeters: 5000,
      amount: 18, // banda 5 de la tarifa v2 (la v1 daba 14)
      apply: 'applied',
    });
    expect(rec.applies).toEqual([{ orderId: ORDER_ID, distanceMeters: 5000, deliveryAmount: 18 }]);
    expect(rec.confirmationDispatched).toBe(1);
  });

  it('llama SOLO a applyQuote: nunca marca un resultado en el camino feliz', async () => {
    const { deps, rec } = harness({ distances: [ok(12_000)] });
    await quoteDynamicOrder(deps, ORDER_ID);
    expect(rec.applies).toHaveLength(1);
    expect(rec.marks).toHaveLength(0);
  });

  it('16000 m exactos siguen siendo automáticos: Bs 48', async () => {
    const { deps, rec } = harness({ distances: [ok(16_000)] });
    const out = await quoteDynamicOrder(deps, ORDER_ID);
    expect(out).toMatchObject({ result: 'quoted', amount: 48 });
    expect(rec.marks).toHaveLength(0);
  });

  it('already_applied también dispara confirmación (idempotente)', async () => {
    const { deps, rec } = harness({ distances: [ok(5000)], apply: { result: 'already_applied' } });
    const out = await quoteDynamicOrder(deps, ORDER_ID);
    expect(out).toMatchObject({ result: 'quoted', apply: 'already_applied' });
    expect(rec.confirmationDispatched).toBe(1);
  });

  it('conflict de apply NO dispara confirmación', async () => {
    const { deps, rec } = harness({ distances: [ok(5000)], apply: { result: 'conflict' } });
    const out = await quoteDynamicOrder(deps, ORDER_ID);
    expect(out).toEqual({ result: 'conflict' });
    expect(rec.confirmationDispatched).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// MÁS DE 16 000 m — pending_manual
// ═══════════════════════════════════════════════════════════════════════════

describe('quoteDynamicOrder — por encima de 16 000 m queda pending_manual', () => {
  it('16001 m: marca pending_manual con la distancia REAL y no cotiza', async () => {
    const { deps, rec } = harness({ distances: [ok(16_001)] });
    const out = await quoteDynamicOrder(deps, ORDER_ID);
    expect(out).toEqual({ result: 'pending_manual', distanceMeters: 16_001, mark: 'applied' });
    expect(rec.marks).toEqual([
      { orderId: ORDER_ID, status: 'pending_manual', distanceMeters: 16_001 },
    ]);
    // NUNCA se intenta cotizar automáticamente por encima del techo.
    expect(rec.applies).toHaveLength(0);
  });

  it('NO envía el QR: la confirmación no se dispara mientras falte el monto', async () => {
    for (const m of [16_001, 17_000, 18_000, 18_001, 19_000, 30_000]) {
      const { deps, rec } = harness({ distances: [ok(m)] });
      await quoteDynamicOrder(deps, ORDER_ID);
      expect(rec.confirmationDispatched, `${m} m`).toBe(0);
    }
  });

  it('avisa al cliente y alerta al personal, exactamente una vez cada uno', async () => {
    const { deps, rec } = harness({ distances: [ok(21_864)] });
    await quoteDynamicOrder(deps, ORDER_ID);
    expect(rec.pendingManualSent).toBe(1);
    expect(rec.pendingManualAlerts).toHaveLength(1);
    expect(rec.pendingManualAlerts[0]).toEqual({
      orderId: ORDER_ID,
      orderNumber: 'ORD-000100',
      customerName: 'Ana Quispe',
      customerPhone: '59170000000',
      distanceMeters: 21_864,
      subtotalAmount: 80,
      deliveryType: 'delivery',
      latitude: -17.8405,
      longitude: -63.1818,
    });
  });

  it('already_applied NO reenvía aviso ni alerta (webhook repetido)', async () => {
    const { deps, rec } = harness({
      distances: [ok(20_000)],
      mark: { result: 'already_applied' },
    });
    const out = await quoteDynamicOrder(deps, ORDER_ID);
    expect(out).toMatchObject({ result: 'pending_manual', mark: 'already_applied' });
    expect(rec.pendingManualSent).toBe(0);
    expect(rec.pendingManualAlerts).toHaveLength(0);
  });

  it('conflict NO reenvía aviso ni alerta', async () => {
    const { deps, rec } = harness({ distances: [ok(20_000)], mark: { result: 'conflict' } });
    const out = await quoteDynamicOrder(deps, ORDER_ID);
    expect(out).toMatchObject({ result: 'pending_manual', mark: 'conflict' });
    expect(rec.pendingManualSent).toBe(0);
    expect(rec.pendingManualAlerts).toHaveLength(0);
  });

  it('si WhatsApp falla, el pedido SIGUE en pending_manual y la alerta se manda igual', async () => {
    const { deps, rec } = harness({ distances: [ok(20_000)], failCustomerMessage: true });
    const out = await quoteDynamicOrder(deps, ORDER_ID);
    expect(out).toMatchObject({ result: 'pending_manual', mark: 'applied' });
    expect(rec.marks).toHaveLength(1); // el estado ya está persistido, no se revierte
    expect(rec.pendingManualAlerts).toHaveLength(1); // transporte independiente
  });

  it('si Telegram falla, el cliente igualmente recibe su aviso', async () => {
    const { deps, rec } = harness({ distances: [ok(20_000)], failStaffAlert: true });
    const out = await quoteDynamicOrder(deps, ORDER_ID);
    expect(out).toMatchObject({ result: 'pending_manual', mark: 'applied' });
    expect(rec.pendingManualSent).toBe(1);
  });

  it('un pedido YA en pending_manual no se recotiza ni reavisa', async () => {
    const { deps, rec } = harness({
      loaded: order({ delivery_quote_status: 'pending_manual' }),
      distances: [],
    });
    const out = await quoteDynamicOrder(deps, ORDER_ID);
    expect(out).toEqual({ result: 'skipped', reason: 'not_quotable' });
    expect(rec.pendingManualSent).toBe(0);
    expect(rec.marks).toHaveLength(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// out_of_coverage — NO se produce por ninguna vía
// ═══════════════════════════════════════════════════════════════════════════

describe('quoteDynamicOrder — out_of_coverage no se produce nunca', () => {
  it('ninguna distancia, por lejana que sea, pide out_of_coverage', async () => {
    for (const m of [16_001, 17_000, 18_000, 18_001, 19_000, 50_000, 999_999]) {
      const { deps, rec } = harness({ distances: [ok(m)] });
      await quoteDynamicOrder(deps, ORDER_ID);
      const pedidos = rec.marks.map((x) => x.status);
      expect(pedidos, `${m} m`).not.toContain('out_of_coverage');
      expect(pedidos, `${m} m`).toEqual(['pending_manual']);
    }
  });

  it('tampoco lo pide un fallo técnico', async () => {
    const { deps, rec } = harness({ distances: [{ ok: false, error: 'no_route' }] });
    await quoteDynamicOrder(deps, ORDER_ID);
    expect(rec.marks.map((x) => x.status)).toEqual(['failed']);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// FALLO TÉCNICO — 'failed' con distancia null, jamás inventada
// ═══════════════════════════════════════════════════════════════════════════

describe('quoteDynamicOrder — retry de Mapbox (máx 1 reintento, solo transitorios)', () => {
  it('timeout y luego éxito: reintenta una vez', async () => {
    const { deps, rec } = harness({ distances: [{ ok: false, error: 'timeout' }, ok(4000)] });
    const out = await quoteDynamicOrder(deps, ORDER_ID);
    expect(rec.distances).toHaveLength(2);
    expect(out).toMatchObject({ result: 'quoted', amount: 16 });
  });

  it('network_error y luego éxito: reintenta una vez', async () => {
    const { deps, rec } = harness({ distances: [{ ok: false, error: 'network_error' }, ok(4000)] });
    const out = await quoteDynamicOrder(deps, ORDER_ID);
    expect(rec.distances).toHaveLength(2);
    expect(out).toMatchObject({ result: 'quoted', amount: 16 });
  });

  it('http_5xx dos veces: marca failed (no confirma)', async () => {
    const { deps, rec } = harness({
      distances: [{ ok: false, error: 'http_5xx' }, { ok: false, error: 'http_5xx' }],
    });
    const out = await quoteDynamicOrder(deps, ORDER_ID);
    expect(out).toEqual({ result: 'failed', error: 'http_5xx' });
    expect(rec.confirmationDispatched).toBe(0);
  });

  it('un fallo técnico marca failed con distancia NULL: nunca se inventa una', async () => {
    for (const error of ['no_route', 'invalid_response', 'http_401'] as const) {
      const { deps, rec } = harness({ distances: [{ ok: false, error }], withAlert: true });
      await quoteDynamicOrder(deps, ORDER_ID);
      expect(rec.marks, error).toEqual([
        { orderId: ORDER_ID, status: 'failed', distanceMeters: null },
      ]);
    }
  });

  it('http_401 NO reintenta, marca failed y alerta', async () => {
    const { deps, rec } = harness({ distances: [{ ok: false, error: 'http_401' }], withAlert: true });
    const out = await quoteDynamicOrder(deps, ORDER_ID);
    expect(rec.distances).toHaveLength(1);
    expect(out).toEqual({ result: 'failed', error: 'http_401' });
    expect(rec.alerts[0]).toContain('delivery_quote_auth_error');
  });

  it('un fallo técnico NO se convierte en pending_manual', async () => {
    const { deps, rec } = harness({ distances: [{ ok: false, error: 'no_route' }] });
    await quoteDynamicOrder(deps, ORDER_ID);
    expect(rec.marks.map((x) => x.status)).not.toContain('pending_manual');
    expect(rec.pendingManualSent).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// ESTADOS QUE NO SE COTIZAN
// ═══════════════════════════════════════════════════════════════════════════

describe('quoteDynamicOrder — estados que NO se cotizan (idempotencia por estado)', () => {
  it('pedido inexistente → skipped order_not_found', async () => {
    const { deps } = harness({ loaded: null, distances: [] });
    expect(await quoteDynamicOrder(deps, ORDER_ID)).toEqual({
      result: 'skipped',
      reason: 'order_not_found',
    });
  });

  it('pickup → skipped not_dynamic', async () => {
    const { deps } = harness({ loaded: order({ delivery_type: 'pickup' }), distances: [] });
    expect(await quoteDynamicOrder(deps, ORDER_ID)).toEqual({
      result: 'skipped',
      reason: 'not_dynamic',
    });
  });

  it('pedido no dinámico (pricing null) → skipped not_dynamic', async () => {
    const { deps } = harness({ loaded: order({ delivery_pricing: null }), distances: [] });
    expect(await quoteDynamicOrder(deps, ORDER_ID)).toEqual({
      result: 'skipped',
      reason: 'not_dynamic',
    });
  });

  it('ya quoted (status confirmed) → skipped not_awaiting_location', async () => {
    const { deps } = harness({
      loaded: order({ status: 'confirmed', delivery_quote_status: 'quoted' }),
      distances: [],
    });
    expect(await quoteDynamicOrder(deps, ORDER_ID)).toEqual({
      result: 'skipped',
      reason: 'not_awaiting_location',
    });
  });

  it('out_of_coverage HISTÓRICO → skipped not_quotable (no se reinterpreta)', async () => {
    const { deps } = harness({
      loaded: order({ delivery_quote_status: 'out_of_coverage' }),
      distances: [],
    });
    expect(await quoteDynamicOrder(deps, ORDER_ID)).toEqual({
      result: 'skipped',
      reason: 'not_quotable',
    });
  });

  it('quote_status failed → SÍ recotiza (reintento con GPS ya guardado)', async () => {
    const { deps, rec } = harness({
      loaded: order({ delivery_quote_status: 'failed' }),
      distances: [ok(2000)],
    });
    const out = await quoteDynamicOrder(deps, ORDER_ID);
    expect(out).toMatchObject({ result: 'quoted', amount: 12 });
    expect(rec.applies).toHaveLength(1);
  });

  it('sin GPS válido → skipped missing_gps', async () => {
    const { deps } = harness({ loaded: order({ delivery_latitude: null }), distances: [] });
    expect(await quoteDynamicOrder(deps, ORDER_ID)).toEqual({
      result: 'skipped',
      reason: 'missing_gps',
    });
  });
});

describe('quoteDynamicOrder — defensa', () => {
  it('un throw inesperado de una dep no se propaga: result error', async () => {
    const { deps } = harness({ distances: [] });
    const roto: QuoteOrchestratorDeps = {
      ...deps,
      async loadForQuote() {
        throw new Error('boom');
      },
    };
    expect(await quoteDynamicOrder(roto, ORDER_ID)).toEqual({ result: 'error' });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LAS COORDENADAS QUE VIAJAN A LA ALERTA
//
// La ubicación del aviso al personal tiene que ser la MISMA que se midió, y
// tiene que salir de la fila ya cargada: si construir la alerta disparase otra
// consulta a Mapbox, cada pedido lejano costaría el doble y podría además
// contradecirse consigo mismo.
// ═══════════════════════════════════════════════════════════════════════════

describe('la ubicación que llega a la alerta de cotización pendiente', () => {
  it('son las coordenadas de la fila, sin una segunda medición', async () => {
    const { deps, rec } = harness({ distances: [ok(17_500)] });
    await quoteDynamicOrder(deps, ORDER_ID);

    // UNA sola consulta de distancia en todo el episodio.
    expect(rec.distances).toHaveLength(1);
    expect(rec.pendingManualAlerts).toHaveLength(1);

    const alerta = rec.pendingManualAlerts[0];
    // Y el punto que se manda es EXACTAMENTE el que se midió.
    expect(alerta.latitude).toBe(-17.8405);
    expect(alerta.longitude).toBe(-63.1818);
    expect(rec.distances[0]).toEqual({ lat: alerta.latitude, lng: alerta.longitude });
    expect(alerta.deliveryType).toBe('delivery');
  });

  it('un delivery sin GPS ni se cotiza ni alerta: no hay ubicación que inventar', async () => {
    const { deps, rec } = harness({
      loaded: order({ delivery_latitude: null }),
      distances: [],
    });
    const r = await quoteDynamicOrder(deps, ORDER_ID);

    expect(r).toEqual({ result: 'skipped', reason: 'missing_gps' });
    expect(rec.distances).toHaveLength(0);
    expect(rec.pendingManualAlerts).toHaveLength(0);
  });
});
