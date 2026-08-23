import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Tests de la SERVER ACTION de revisión (5D.8).
 *
 * Aquí no se prueba la regla —eso vive en `proof-review.test.ts` y se ejercita
 * con dobles— sino la FRONTERA: qué se comprueba, en qué orden, y qué se toca
 * antes de haberlo comprobado.
 *
 * El orden es la propiedad interesante. Un rechazo tardío funciona igual de
 * cara al usuario y deja la base tocada por una petición sin sesión, así que se
 * verifica que el puerto ni siquiera se construya.
 */

const hasValidSession = vi.fn<() => Promise<boolean>>();
const casReview = vi.fn<() => Promise<{ customerPhone: string } | null>>();
const findReviewRow = vi.fn();
const crearPuerto = vi.fn(() => ({ casReview, findReviewRow }));
const revalidatePath = vi.fn();
/** Aviso al cliente (5D.9H). Registra a quién se avisó y cuántas veces. */
const notify = vi.fn<(phone: string) => Promise<'sent' | 'failed'>>();
const crearNotificador = vi.fn(() => ({ notify }));

const TELEFONO = '59170000001';

vi.mock('next/cache', () => ({ revalidatePath: (p: string) => revalidatePath(p) }));
vi.mock('next/navigation', () => ({ redirect: () => undefined }));

vi.mock('@/lib/dashboard/auth', () => ({
  hasValidSession: () => hasValidSession(),
  verifyDashboardPassword: () => false,
  establishSession: async () => true,
  clearSession: async () => undefined,
  isDashboardAuthConfigured: () => true,
}));

vi.mock('@/lib/dashboard/proofs-data-source', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  createSupabaseProofReviewPort: () => crearPuerto(),
}));

// Sin este mock la acción llamaría a Kapso de verdad. El módulo es server-only
// y toca Supabase al construirse, así que se sustituye entero.
vi.mock('@/lib/payment-proof/service', () => ({
  createPaymentProofAcceptedNotice: () => crearNotificador(),
  createPaymentProofIntake: () => ({ capture: async () => ({ result: 'skipped' }) }),
  createPaymentProofAck: () => ({ sendReceipt: async () => 'sent' }),
}));

const { reviewPaymentProofAction } = await import('./actions');

const PROOF_ID = '11111111-2222-4333-8444-555555555555';

beforeEach(() => {
  vi.clearAllMocks();
  hasValidSession.mockResolvedValue(true);
  casReview.mockResolvedValue({ customerPhone: TELEFONO });
  findReviewRow.mockResolvedValue(null);
  notify.mockResolvedValue('sent');
});

describe('5D.8 — la sesión se comprueba antes que nada', () => {
  it('sin sesión responde unauthorized y NO toca la base', async () => {
    hasValidSession.mockResolvedValue(false);

    const r = await reviewPaymentProofAction(PROOF_ID, 'accepted');

    expect(r).toEqual({ ok: false, reason: 'unauthorized' });
    expect(crearPuerto).not.toHaveBeenCalled();
    expect(casReview).not.toHaveBeenCalled();
  });

  it('sin sesión no revalida ni filtra si el comprobante existe', async () => {
    hasValidSession.mockResolvedValue(false);

    await reviewPaymentProofAction(PROOF_ID, 'accepted');

    expect(revalidatePath).not.toHaveBeenCalled();
    expect(findReviewRow).not.toHaveBeenCalled();
  });
});

describe('5D.8 — validación de entrada, sin tocar la base', () => {
  it('una decisión inventada se rechaza antes de mirar el proofId', async () => {
    const r = await reviewPaymentProofAction(PROOF_ID, 'paid');

    expect(r).toEqual({ ok: false, reason: 'invalid_decision' });
    expect(crearPuerto).not.toHaveBeenCalled();
  });

  it('`pending_review` no es una decisión que se pueda pedir', async () => {
    const r = await reviewPaymentProofAction(PROOF_ID, 'pending_review');

    expect(r).toEqual({ ok: false, reason: 'invalid_decision' });
    expect(casReview).not.toHaveBeenCalled();
  });

  it('un proofId con forma inválida no llega a la consulta', async () => {
    for (const malo of ['', 'x', `${PROOF_ID}' or '1'='1`, '../../secreto']) {
      vi.clearAllMocks();
      hasValidSession.mockResolvedValue(true);

      const r = await reviewPaymentProofAction(malo, 'accepted');

      expect(r, malo).toEqual({ ok: false, reason: 'not_found', current: null });
      expect(crearPuerto, malo).not.toHaveBeenCalled();
    }
  });
});

describe('5D.8 — el desenlace que llega al navegador', () => {
  it('una decisión ganada responde ok y revalida el panel', async () => {
    const r = await reviewPaymentProofAction(PROOF_ID, 'accepted');

    expect(r.ok).toBe(true);
    expect(r).toMatchObject({ reviewStatus: 'accepted' });
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard');
  });

  it('un error de Supabase sale saneado, sin SQL ni stack', async () => {
    casReview.mockRejectedValue(new Error('duplicate key value violates "payment_proofs_pkey"'));

    const r = await reviewPaymentProofAction(PROOF_ID, 'accepted');

    expect(r).toEqual({ ok: false, reason: 'error' });
    expect(JSON.stringify(r)).not.toMatch(/payment_proofs_pkey|duplicate key/);
  });

  it('un fallo NO revalida: no hubo cambio que mostrar', async () => {
    casReview.mockRejectedValue(new Error('boom'));

    await reviewPaymentProofAction(PROOF_ID, 'accepted');

    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('un comprobante sin asignar llega al cliente como `unassigned`', async () => {
    casReview.mockResolvedValue(null);
    findReviewRow.mockResolvedValue({
      review_status: 'pending_review',
      reviewed_at: null,
      order_id: null,
      match_method: 'ambiguous',
    });

    const r = await reviewPaymentProofAction(PROOF_ID, 'accepted');

    expect(r).toMatchObject({ ok: false, reason: 'unassigned' });
  });
});

describe('5D.9H — el aviso al cliente desde la acción', () => {
  it('A. una confirmación ganada avisa una vez y lo reporta', async () => {
    const r = await reviewPaymentProofAction(PROOF_ID, 'accepted');

    expect(r).toMatchObject({ ok: true, reviewStatus: 'accepted', notification: 'sent' });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(TELEFONO);
  });

  it('C. un rechazo no avisa a nadie', async () => {
    const r = await reviewPaymentProofAction(PROOF_ID, 'rejected');

    expect(r.ok).toBe(true);
    expect(notify).not.toHaveBeenCalled();
  });

  it('F. sin sesión no se toca la base NI se avisa', async () => {
    hasValidSession.mockResolvedValue(false);

    await reviewPaymentProofAction(PROOF_ID, 'accepted');

    expect(casReview).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('G. si WhatsApp falla, el pago sigue confirmado y se dice', async () => {
    // La UI necesita poder distinguir «no se confirmó» de «se confirmó pero el
    // cliente no se enteró». Son dos cosas muy distintas en el mostrador.
    notify.mockResolvedValue('failed');

    const r = await reviewPaymentProofAction(PROOF_ID, 'accepted');

    expect(r).toMatchObject({ ok: true, reviewStatus: 'accepted', notification: 'failed' });
  });

  it('el teléfono NUNCA vuelve al navegador', async () => {
    // Entra por el puerto y muere ahí: `ReviewOutcome` no lo transporta.
    const r = await reviewPaymentProofAction(PROOF_ID, 'accepted');

    expect(JSON.stringify(r)).not.toContain(TELEFONO);
    expect(Object.keys(r)).not.toContain('customerPhone');
  });

  it('un CAS perdido no avisa aunque la decisión pedida fuera accepted', async () => {
    casReview.mockResolvedValue(null);
    findReviewRow.mockResolvedValue({
      review_status: 'accepted',
      reviewed_at: '2026-08-01T10:00:00.000Z',
      order_id: 'ord-1',
      match_method: 'reply_to_qr',
    });

    const r = await reviewPaymentProofAction(PROOF_ID, 'accepted');

    // Idempotente para el panel, mudo para WhatsApp.
    expect(r).toMatchObject({ ok: true, reviewStatus: 'accepted' });
    expect(notify).not.toHaveBeenCalled();
  });

  it('J. la acción nunca cambia el estado del pedido', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(fileURLToPath(new URL('./actions.ts', import.meta.url)), 'utf8');
    const bloque = src.slice(src.indexOf('export async function reviewPaymentProofAction'));

    expect(bloque).not.toContain('updateStatus');
    expect(bloque).not.toContain('preparing');
    expect(bloque).not.toMatch(/from\(\s*['"]orders['"]/);
  });
});
