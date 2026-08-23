import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Tests de la SERVER ACTION de decisión (5D.8 · por intento desde 5D.9J).
 *
 * Aquí no se prueba la regla —eso vive en `attempt-review.test.ts` y se ejercita
 * con dobles— sino la FRONTERA: qué se comprueba, en qué orden, y qué se toca
 * antes de haberlo comprobado.
 *
 * El orden es la propiedad interesante. Un rechazo tardío funciona igual de
 * cara al usuario y deja la base tocada por una petición sin sesión, así que se
 * verifica que el puerto ni siquiera se construya.
 */

const hasValidSession = vi.fn<() => Promise<boolean>>();
/** La RPC `decide_payment_attempt`, ya traducida a desenlace tipado. */
const decide = vi.fn();
const crearPuerto = vi.fn(() => ({ decide }));
const revalidatePath = vi.fn();
/** Aviso al cliente (5D.9H). Registra a quién se avisó y cuántas veces. */
const notify = vi.fn<(phone: string) => Promise<'sent' | 'failed'>>();
/** El notificador de RECHAZO (5D.9K). Separado del de aceptación a propósito:
 *  con un solo mock, mandar el mensaje contrario pasaría inadvertido. */
const notifyRejected = vi.fn<(phone: string) => Promise<'sent' | 'failed'>>();
const crearNotificador = vi.fn(() => ({ notify }));
/** Asignación manual (5D.9I). */
const loadCandidates = vi.fn();
const assign = vi.fn();
const crearPuertoAsignacion = vi.fn(() => ({ loadCandidates, assign }));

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
  createSupabaseAttemptReviewPort: () => crearPuerto(),
  createSupabaseProofAssignmentPort: () => crearPuertoAsignacion(),
}));

// Sin este mock la acción llamaría a Kapso de verdad. El módulo es server-only
// y toca Supabase al construirse, así que se sustituye entero.
vi.mock('@/lib/payment-proof/service', () => ({
  createPaymentProofAcceptedNotice: () => crearNotificador(),
  createPaymentProofRejectedNotice: () => ({ notify: notifyRejected }),
  createPaymentProofIntake: () => ({ capture: async () => ({ result: 'skipped' }) }),
  createPaymentProofAck: () => ({ sendReceipt: async () => 'sent' }),
}));

const { reviewPaymentAttemptAction, assignPaymentProofAction, listProofCandidatesAction } =
  await import('./actions');

const PROOF_ID = '11111111-2222-4333-8444-555555555555';
const ORDER_ID = 'aaaaaaaa-2222-4333-8444-555555555555';
const ATTEMPT_ID = 'bbbbbbbb-2222-4333-8444-555555555555';

beforeEach(() => {
  vi.clearAllMocks();
  hasValidSession.mockResolvedValue(true);
  decide.mockResolvedValue({
    outcome: 'won',
    customerPhone: TELEFONO,
    reviewedAt: '2026-08-23T18:00:00.000Z',
  });
  notify.mockResolvedValue('sent');
  notifyRejected.mockResolvedValue('sent');
  loadCandidates.mockResolvedValue({
    current: {
      matchMethod: 'ambiguous',
      reviewStatus: 'pending_review',
      orderId: null,
      orderNumber: null,
      attemptId: null,
      routingException: null,
    },
    confirmationFrom: new Date('2026-08-21T22:30:00.000Z'),
    confirmationTo: new Date('2026-08-22T22:35:00.000Z'),
    candidates: [
      {
        orderId: ORDER_ID,
        orderNumber: 'ORD-000034',
        totalAmount: 52,
        confirmationSentAt: '2026-08-22T22:28:00.000Z',
      },
    ],
  });
  assign.mockResolvedValue({ assigned: true, attemptId: ATTEMPT_ID });
});

describe('5D.8 — la sesión se comprueba antes que nada', () => {
  it('sin sesión responde unauthorized y NO toca la base', async () => {
    hasValidSession.mockResolvedValue(false);

    const r = await reviewPaymentAttemptAction(ATTEMPT_ID, 'accepted');

    expect(r).toEqual({ ok: false, reason: 'unauthorized' });
    expect(crearPuerto).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
  });

  it('sin sesión no revalida nada', async () => {
    hasValidSession.mockResolvedValue(false);

    await reviewPaymentAttemptAction(ATTEMPT_ID, 'accepted');

    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe('5D.8 — validación de entrada, sin tocar la base', () => {
  it('una decisión inventada se rechaza antes de mirar el proofId', async () => {
    const r = await reviewPaymentAttemptAction(ATTEMPT_ID, 'paid');

    expect(r).toEqual({ ok: false, reason: 'invalid_decision' });
    expect(crearPuerto).not.toHaveBeenCalled();
  });

  it('`pending_review` no es una decisión que se pueda pedir', async () => {
    const r = await reviewPaymentAttemptAction(ATTEMPT_ID, 'pending_review');

    expect(r).toEqual({ ok: false, reason: 'invalid_decision' });
    expect(decide).not.toHaveBeenCalled();
  });

  it('un attemptId con forma inválida no llega a la consulta', async () => {
    for (const malo of ['', 'x', `${PROOF_ID}' or '1'='1`, '../../secreto']) {
      vi.clearAllMocks();
      hasValidSession.mockResolvedValue(true);

      const r = await reviewPaymentAttemptAction(malo, 'accepted');

      expect(r, malo).toEqual({ ok: false, reason: 'not_found', current: null });
      expect(crearPuerto, malo).not.toHaveBeenCalled();
    }
  });
});

describe('5D.8 — el desenlace que llega al navegador', () => {
  it('una decisión ganada responde ok y revalida el panel', async () => {
    const r = await reviewPaymentAttemptAction(ATTEMPT_ID, 'accepted');

    expect(r.ok).toBe(true);
    expect(r).toMatchObject({ reviewStatus: 'accepted' });
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard');
  });

  it('un error de Supabase sale saneado, sin SQL ni stack', async () => {
    decide.mockRejectedValue(new Error('duplicate key value violates "payment_proofs_pkey"'));

    const r = await reviewPaymentAttemptAction(ATTEMPT_ID, 'accepted');

    expect(r).toEqual({ ok: false, reason: 'error' });
    expect(JSON.stringify(r)).not.toMatch(/payment_proofs_pkey|duplicate key/);
  });

  it('un fallo NO revalida: no hubo cambio que mostrar', async () => {
    decide.mockRejectedValue(new Error('boom'));

    await reviewPaymentAttemptAction(ATTEMPT_ID, 'accepted');

    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('un intento inexistente llega al cliente como `not_found`', async () => {
    decide.mockResolvedValue({ outcome: 'not_found' });

    const r = await reviewPaymentAttemptAction(ATTEMPT_ID, 'accepted');

    expect(r).toMatchObject({ ok: false, reason: 'not_found' });
  });

  it('un 23505 del índice vivo llega TIPADO, nunca como error genérico', async () => {
    // Requisito de 5D.9J §12: una carrera no puede convertirse en un 500 opaco
    // en la pantalla de quien está decidiendo un pago.
    decide.mockResolvedValue({ outcome: 'already_settled' });

    const r = await reviewPaymentAttemptAction(ATTEMPT_ID, 'accepted');

    expect(r).toEqual({ ok: false, reason: 'already_settled', current: null });
  });
});

describe('5D.9H — el aviso al cliente desde la acción', () => {
  it('A. una confirmación ganada avisa una vez y lo reporta', async () => {
    const r = await reviewPaymentAttemptAction(ATTEMPT_ID, 'accepted');

    expect(r).toMatchObject({ ok: true, reviewStatus: 'accepted', notification: 'sent' });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(TELEFONO);
  });

  it('C. un rechazo avisa por SU notificador, no por el de aceptación (5D.9K)', async () => {
    const r = await reviewPaymentAttemptAction(ATTEMPT_ID, 'rejected');

    expect(r).toMatchObject({ ok: true, reviewStatus: 'rejected', notification: 'sent' });
    expect(notifyRejected).toHaveBeenCalledTimes(1);
    expect(notifyRejected).toHaveBeenCalledWith(TELEFONO);
    // Lo que importa tanto como lo anterior: NO salió el de «pago confirmado».
    expect(notify).not.toHaveBeenCalled();
  });

  it('C.2 · confirmar no dispara el notificador de rechazo', async () => {
    await reviewPaymentAttemptAction(ATTEMPT_ID, 'accepted');

    expect(notifyRejected).not.toHaveBeenCalled();
  });

  it('C.3 · un rechazo repetido no reenvía: el CAS no lo ganó', async () => {
    decide.mockResolvedValue({
      outcome: 'repeated',
      reviewStatus: 'rejected',
      reviewedAt: '2026-08-23T17:00:00.000Z',
    });

    const r = await reviewPaymentAttemptAction(ATTEMPT_ID, 'rejected');

    // La acción no transporta `repeated` al navegador; lo que el panel ve es
    // que quedó `rejected` y que no hubo aviso que reportar.
    expect(r).toMatchObject({ ok: true, reviewStatus: 'rejected', notification: undefined });
    expect(notifyRejected).not.toHaveBeenCalled();
  });

  it('C.4 · un rechazo en conflicto no manda nada', async () => {
    decide.mockResolvedValue({ outcome: 'conflict', reviewStatus: 'accepted' });

    const r = await reviewPaymentAttemptAction(ATTEMPT_ID, 'rejected');

    expect(r).toMatchObject({ ok: false, reason: 'conflict' });
    expect(notifyRejected).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('C.5 · si WhatsApp falla, el rechazo se mantiene y se dice', async () => {
    notifyRejected.mockResolvedValue('failed');

    const r = await reviewPaymentAttemptAction(ATTEMPT_ID, 'rejected');

    expect(r).toMatchObject({ ok: true, reviewStatus: 'rejected', notification: 'failed' });
  });

  it('C.6 · el teléfono del rechazo tampoco vuelve al navegador', async () => {
    const r = await reviewPaymentAttemptAction(ATTEMPT_ID, 'rejected');

    expect(JSON.stringify(r)).not.toContain(TELEFONO);
  });

  it('F. sin sesión no se toca la base NI se avisa', async () => {
    hasValidSession.mockResolvedValue(false);

    await reviewPaymentAttemptAction(ATTEMPT_ID, 'accepted');

    expect(decide).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('G. si WhatsApp falla, el pago sigue confirmado y se dice', async () => {
    // La UI necesita poder distinguir «no se confirmó» de «se confirmó pero el
    // cliente no se enteró». Son dos cosas muy distintas en el mostrador.
    notify.mockResolvedValue('failed');

    const r = await reviewPaymentAttemptAction(ATTEMPT_ID, 'accepted');

    expect(r).toMatchObject({ ok: true, reviewStatus: 'accepted', notification: 'failed' });
  });

  it('el teléfono NUNCA vuelve al navegador', async () => {
    // Entra por el puerto y muere ahí: `ReviewOutcome` no lo transporta.
    const r = await reviewPaymentAttemptAction(ATTEMPT_ID, 'accepted');

    expect(JSON.stringify(r)).not.toContain(TELEFONO);
    expect(Object.keys(r)).not.toContain('customerPhone');
  });

  it('un CAS perdido no avisa aunque la decisión pedida fuera accepted', async () => {
    decide.mockResolvedValue({
      outcome: 'repeated',
      reviewStatus: 'accepted',
      reviewedAt: '2026-08-01T10:00:00.000Z',
    });

    const r = await reviewPaymentAttemptAction(ATTEMPT_ID, 'accepted');

    // Idempotente para el panel, mudo para WhatsApp.
    expect(r).toMatchObject({ ok: true, reviewStatus: 'accepted' });
    expect(notify).not.toHaveBeenCalled();
  });

  it('J. la acción nunca cambia el estado del pedido', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(fileURLToPath(new URL('./actions.ts', import.meta.url)), 'utf8');
    const bloque = src.slice(src.indexOf('export async function reviewPaymentAttemptAction'));

    expect(bloque).not.toContain('updateStatus');
    expect(bloque).not.toContain('preparing');
    expect(bloque).not.toMatch(/from\(\s*['"]orders['"]/);
  });
});

describe('5D.9I — la acción de asignación manual', () => {
  it('asigna y devuelve el número de pedido', async () => {
    const r = await assignPaymentProofAction(PROOF_ID, ORDER_ID);

    // El número sale del candidato elegido, no de la RPC: `_v2` habla en UUIDs.
    expect(r).toEqual({ ok: true, orderNumber: 'ORD-000034', repeated: false });
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it('K. sin sesión NO se toca la base: el puerto ni se construye', async () => {
    hasValidSession.mockResolvedValue(false);

    const r = await assignPaymentProofAction(PROOF_ID, ORDER_ID);

    expect(r).toEqual({ ok: false, reason: 'unauthorized' });
    expect(crearPuertoAsignacion).not.toHaveBeenCalled();
    expect(loadCandidates).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('Q/X. asignar NO manda ningún WhatsApp', async () => {
    // El cliente ya recibió el acuse cuando llegó el comprobante. El aviso de
    // pago confirmado cuelga solo de la revisión, no de esto.
    await assignPaymentProofAction(PROOF_ID, ORDER_ID);

    expect(notify).not.toHaveBeenCalled();
    expect(crearNotificador).not.toHaveBeenCalled();
  });

  it('un proofId con forma inválida no llega a la consulta', async () => {
    for (const malo of ['', 'x', `${PROOF_ID}' or '1'='1`, '../../secreto']) {
      vi.clearAllMocks();
      hasValidSession.mockResolvedValue(true);

      const r = await assignPaymentProofAction(malo, ORDER_ID);

      expect(r, malo).toEqual({ ok: false, reason: 'not_found' });
      expect(crearPuertoAsignacion, malo).not.toHaveBeenCalled();
    }
  });

  it('un orderId con forma inválida tampoco', async () => {
    const r = await assignPaymentProofAction(PROOF_ID, 'no-es-uuid');

    expect(r).toEqual({ ok: false, reason: 'invalid_input' });
    expect(crearPuertoAsignacion).not.toHaveBeenCalled();
  });

  it('un error de Supabase sale saneado, sin SQL ni stack', async () => {
    loadCandidates.mockRejectedValue(new Error('relation "payment_proofs" does not exist'));

    const r = await assignPaymentProofAction(PROOF_ID, ORDER_ID);

    expect(r).toEqual({ ok: false, reason: 'error' });
    expect(JSON.stringify(r)).not.toMatch(/payment_proofs|relation/);
  });

  it('un fallo NO revalida: no hubo cambio que mostrar', async () => {
    loadCandidates.mockResolvedValue(null);

    await assignPaymentProofAction(PROOF_ID, ORDER_ID);

    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('P/W. la acción nunca cambia el estado del pedido', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(fileURLToPath(new URL('./actions.ts', import.meta.url)), 'utf8');
    const bloque = src.slice(
      src.indexOf('export async function assignPaymentProofAction'),
      src.indexOf('export type ProofCandidatesActionResult'),
    );

    expect(bloque).not.toContain('updateStatus');
    expect(bloque).not.toContain('preparing');
    expect(bloque).not.toMatch(/from\(\s*['"]orders['"]/);
    // Ni notificador de WhatsApp.
    expect(bloque).not.toContain('Notice');
  });

  it('el teléfono no aparece en ninguna respuesta de asignación', async () => {
    const r = await assignPaymentProofAction(PROOF_ID, ORDER_ID);

    expect(JSON.stringify(r)).not.toContain(TELEFONO);
  });
});

describe('5D.9I — la lectura de candidatos', () => {
  it('sin sesión no devuelve nada ni consulta', async () => {
    hasValidSession.mockResolvedValue(false);

    expect(await listProofCandidatesAction([PROOF_ID])).toEqual({ ok: false });
    expect(crearPuertoAsignacion).not.toHaveBeenCalled();
  });

  it('devuelve los candidatos indexados por comprobante', async () => {
    const r = await listProofCandidatesAction([PROOF_ID]);

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.candidates[PROOF_ID]).toEqual([
      {
        orderId: ORDER_ID,
        orderNumber: 'ORD-000034',
        totalAmount: 52,
        confirmationSentAt: '2026-08-22T22:28:00.000Z',
      },
    ]);
  });

  it('descarta ids con forma inválida sin consultarlos', async () => {
    await listProofCandidatesAction(['no-es-uuid', PROOF_ID]);

    expect(loadCandidates).toHaveBeenCalledTimes(1);
    expect(loadCandidates).toHaveBeenCalledWith(PROOF_ID);
  });

  it('acota cuántos comprobantes puede pedir una sola llamada', async () => {
    // La bandeja muestra como mucho 20; una petición con cien ids no viene de
    // nuestra pantalla.
    const muchos = Array.from(
      { length: 100 },
      (_, i) => `${String(i).padStart(8, '0')}-2222-4333-8444-555555555555`,
    );

    await listProofCandidatesAction(muchos);

    expect(loadCandidates.mock.calls.length).toBeLessThanOrEqual(20);
  });

  it('los candidatos que salen no llevan teléfono ni WAMID', async () => {
    const r = await listProofCandidatesAction([PROOF_ID]);

    const serializado = JSON.stringify(r);
    expect(serializado).not.toContain(TELEFONO);
    expect(serializado).not.toMatch(/wamid|customer_phone|external_message_id/i);
  });
});
