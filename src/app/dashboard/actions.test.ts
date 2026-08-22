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
const casReview = vi.fn<() => Promise<boolean>>();
const findReviewRow = vi.fn();
const crearPuerto = vi.fn(() => ({ casReview, findReviewRow }));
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

vi.mock('@/lib/dashboard/proofs-data-source', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  createSupabaseProofReviewPort: () => crearPuerto(),
}));

const { reviewPaymentProofAction } = await import('./actions');

const PROOF_ID = '11111111-2222-4333-8444-555555555555';

beforeEach(() => {
  vi.clearAllMocks();
  hasValidSession.mockResolvedValue(true);
  casReview.mockResolvedValue(true);
  findReviewRow.mockResolvedValue(null);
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
    casReview.mockResolvedValue(false);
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
