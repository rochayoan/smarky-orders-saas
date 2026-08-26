import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Tests de la SERVER ACTION de tarifa manual (Subfase C).
 *
 * Como en `actions.test.ts`, aquí no se prueba la regla —eso vive en
 * `manual-quote.test.ts`— sino la FRONTERA: qué se comprueba, en qué orden, y
 * qué se toca antes de haberlo comprobado.
 *
 * Las dos propiedades que más importan:
 *   · el QR sale por el flujo COMPARTIDO y solo cuando la tarifa ganó o ya
 *     estaba aplicada igual — nunca en `conflict`;
 *   · un rechazo temprano (sin sesión, importe inválido) no llega a construir
 *     el puerto, así que no puede tocar la base.
 */

const hasValidSession = vi.fn<() => Promise<boolean>>();
const applyManualQuote = vi.fn();
const dispatchConfirmation = vi.fn();
const crearPuerto = vi.fn(() => ({ applyManualQuote, dispatchConfirmation }));
const revalidatePath = vi.fn();

vi.mock('next/cache', () => ({ revalidatePath: (p: string) => revalidatePath(p) }));
vi.mock('next/navigation', () => ({ redirect: () => undefined }));

vi.mock('@/lib/dashboard/auth', () => ({
  hasValidSession: () => hasValidSession(),
  verifyDashboardPassword: () => false,
  establishSession: async () => true,
  clearSession: async () => undefined,
  isDashboardAuthConfigured: () => true,
}));

vi.mock('@/lib/dashboard/manual-quote-service', () => ({
  createManualQuotePort: () => crearPuerto(),
}));

// Módulos server-only que la acción arrastra al importarse; se sustituyen
// enteros para que el import no toque Supabase ni Kapso.
vi.mock('@/lib/dashboard/proofs-data-source', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  createSupabaseAttemptReviewPort: () => ({ decide: vi.fn() }),
  createSupabaseProofAssignmentPort: () => ({ loadCandidates: vi.fn(), assign: vi.fn() }),
}));
vi.mock('@/lib/payment-proof/service', () => ({
  createPaymentProofAcceptedNotice: () => ({ notify: async () => 'sent' }),
  createPaymentProofRejectedNotice: () => ({ notify: async () => 'sent' }),
  createPaymentProofIntake: () => ({ capture: async () => ({ result: 'skipped' }) }),
  createPaymentProofAck: () => ({ sendReceipt: async () => 'sent' }),
}));

const { applyManualDeliveryQuoteAction } = await import('./actions');

const ORDER_ID = 'aaaaaaaa-2222-4333-8444-555555555555';
const ORDER_NUMBER = 'ORD-000100';

function applied(overrides: Record<string, unknown> = {}) {
  return {
    outcome: 'applied',
    data: {
      orderId: ORDER_ID,
      orderNumber: 'ORD-000100',
      deliveryAmount: 55.5,
      totalAmount: 135.5,
      status: 'confirmed',
      deliveryQuoteStatus: 'quoted',
      ...overrides,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  hasValidSession.mockResolvedValue(true);
  applyManualQuote.mockResolvedValue(applied());
  dispatchConfirmation.mockResolvedValue(undefined);
});

describe('applyManualDeliveryQuoteAction — puerta de entrada', () => {
  it('sin sesión no construye el puerto siquiera', async () => {
    hasValidSession.mockResolvedValue(false);
    const r = await applyManualDeliveryQuoteAction(ORDER_NUMBER, '55.50');
    expect(r).toEqual({ ok: false, reason: 'unauthorized' });
    expect(crearPuerto).not.toHaveBeenCalled();
    expect(applyManualQuote).not.toHaveBeenCalled();
  });

  it('un número de pedido con forma inválida se rechaza sin tocar la base', async () => {
    // El patrón es el mismo que usa `updateOrderStatusAction`: alfanumérico y
    // guiones, 1..40. Un espacio, una barra o un guion bajo no pasan.
    for (const n of ['', 'ORD 000100', 'ORD/100', 'ORD_100', 'a'.repeat(41)]) {
      const r = await applyManualDeliveryQuoteAction(n, '55.50');
      expect(r, JSON.stringify(n)).toEqual({ ok: false, reason: 'not_found' });
    }
    expect(applyManualQuote).not.toHaveBeenCalled();
  });

  it('un importe inválido se rechaza ANTES de llamar a la RPC', async () => {
    for (const amount of ['', '0', '-1', '12.005', '1e3', '1,000', '501', 'abc']) {
      const r = await applyManualDeliveryQuoteAction(ORDER_NUMBER, amount);
      expect(r, String(amount)).toEqual({ ok: false, reason: 'invalid_amount' });
    }
    expect(applyManualQuote).not.toHaveBeenCalled();
    expect(dispatchConfirmation).not.toHaveBeenCalled();
  });

  it('el importe válido llega a la RPC ya normalizado a number', async () => {
    await applyManualDeliveryQuoteAction(ORDER_NUMBER, '55.50');
    expect(applyManualQuote).toHaveBeenCalledWith(ORDER_NUMBER, 55.5);
  });
});

describe('applyManualDeliveryQuoteAction — applied', () => {
  it('envía el QR por el flujo compartido y revalida', async () => {
    const r = await applyManualDeliveryQuoteAction(ORDER_NUMBER, '55.50');
    expect(r).toEqual({
      ok: true,
      outcome: 'applied',
      orderNumber: 'ORD-000100',
      deliveryAmount: 55.5,
      totalAmount: 135.5,
    });
    expect(dispatchConfirmation).toHaveBeenCalledTimes(1);
    expect(dispatchConfirmation).toHaveBeenCalledWith(ORDER_ID);
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard');
  });

  it('devuelve el total que calculó la BASE, no uno recalculado aquí', async () => {
    applyManualQuote.mockResolvedValue(applied({ deliveryAmount: 40, totalAmount: 120 }));
    const r = await applyManualDeliveryQuoteAction(ORDER_NUMBER, '40');
    expect(r).toMatchObject({ ok: true, totalAmount: 120, deliveryAmount: 40 });
  });

  it('si el envío del QR falla, la tarifa NO se revierte', async () => {
    dispatchConfirmation.mockRejectedValue(new Error('kapso down'));
    const r = await applyManualDeliveryQuoteAction(ORDER_NUMBER, '55.50');
    expect(r).toMatchObject({ ok: true, outcome: 'applied' });
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard');
  });
});

describe('applyManualDeliveryQuoteAction — already_applied (reanudación del QR)', () => {
  it('reintenta el despacho: es lo único que completa un corte a medias', async () => {
    applyManualQuote.mockResolvedValue({ ...applied(), outcome: 'already_applied' });
    const r = await applyManualDeliveryQuoteAction(ORDER_NUMBER, '55.50');
    expect(r).toMatchObject({ ok: true, outcome: 'already_applied', totalAmount: 135.5 });
    // La idempotencia de order_notifications impide el segundo QR; aquí lo que
    // se comprueba es que la reanudación SE INTENTA.
    expect(dispatchConfirmation).toHaveBeenCalledTimes(1);
  });

  it('no vuelve a escribir: solo una llamada a la RPC por intento', async () => {
    applyManualQuote.mockResolvedValue({ ...applied(), outcome: 'already_applied' });
    await applyManualDeliveryQuoteAction(ORDER_NUMBER, '55.50');
    expect(applyManualQuote).toHaveBeenCalledTimes(1);
  });
});

describe('applyManualDeliveryQuoteAction — conflict', () => {
  it('NO envía QR y NO sobrescribe: solo muestra el importe ganador', async () => {
    applyManualQuote.mockResolvedValue({
      outcome: 'conflict',
      data: {
        orderId: ORDER_ID,
        orderNumber: 'ORD-000100',
        deliveryAmount: 40,
        totalAmount: 120,
        status: 'confirmed',
        deliveryQuoteStatus: 'quoted',
      },
    });
    const r = await applyManualDeliveryQuoteAction(ORDER_NUMBER, '70');
    expect(r).toEqual({ ok: false, reason: 'conflict', deliveryAmount: 40, totalAmount: 120 });
    expect(dispatchConfirmation).not.toHaveBeenCalled();
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard');
  });

  it('doble clic: el segundo intento no puede provocar un segundo QR', async () => {
    // Primer clic gana.
    applyManualQuote.mockResolvedValueOnce(applied());
    // El segundo llega con otro importe y pierde.
    applyManualQuote.mockResolvedValueOnce({
      outcome: 'conflict',
      data: {
        orderId: ORDER_ID,
        orderNumber: 'ORD-000100',
        deliveryAmount: 55.5,
        totalAmount: 135.5,
        status: 'confirmed',
        deliveryQuoteStatus: 'quoted',
      },
    });
    await applyManualDeliveryQuoteAction(ORDER_NUMBER, '55.50');
    await applyManualDeliveryQuoteAction(ORDER_NUMBER, '70');
    // Exactamente UN despacho entre los dos clics.
    expect(dispatchConfirmation).toHaveBeenCalledTimes(1);
  });
});

describe('applyManualDeliveryQuoteAction — errores', () => {
  it('not_found se propaga sin enviar nada', async () => {
    applyManualQuote.mockResolvedValue({ outcome: 'not_found' });
    expect(await applyManualDeliveryQuoteAction(ORDER_NUMBER, '55.50')).toEqual({
      ok: false,
      reason: 'not_found',
    });
    expect(dispatchConfirmation).not.toHaveBeenCalled();
  });

  it('un throw del puerto se degrada a error y no propaga detalles', async () => {
    applyManualQuote.mockRejectedValue(new Error('relation "public.orders" does not exist'));
    const r = await applyManualDeliveryQuoteAction(ORDER_NUMBER, '55.50');
    expect(r).toEqual({ ok: false, reason: 'error' });
    expect(JSON.stringify(r)).not.toContain('public.orders');
  });

  it('error de la RPC no envía QR', async () => {
    applyManualQuote.mockResolvedValue({ outcome: 'error' });
    await applyManualDeliveryQuoteAction(ORDER_NUMBER, '55.50');
    expect(dispatchConfirmation).not.toHaveBeenCalled();
  });
});
