import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * EL FLUJO COMPARTIDO DE DECISIÓN (6D.3.B).
 *
 * Lo que se prueba aquí es el CABLEADO, no la regla: la regla vive en
 * `attempt-review.test.ts` y se ejercita con dobles. Aquí se fija que los
 * puertos reales se enchufan donde toca, que el aviso cuelga de ganar el CAS y
 * que los cinco desenlaces salen distinguibles — porque de esos cinco depende
 * lo que Telegram pinte en el mensaje cuando llegue la subfase D.
 *
 * Los mismos dobles que usa `actions.test.ts`, a propósito: si el panel y esto
 * se probaran con montajes distintos, una divergencia entre los dos caminos
 * podría pasar verde en los dos sitios.
 */

const decide = vi.fn();
const crearPuerto = vi.fn(() => ({ decide }));
const notifyAccepted = vi.fn<(phone: string) => Promise<'sent' | 'failed'>>();
const notifyRejected = vi.fn<(phone: string) => Promise<'sent' | 'failed'>>();
/** Captura el deadline con el que se construye cada notificador. */
const deadlinesDelAviso: unknown[] = [];
const crearNotificadorAceptado = vi.fn((d?: unknown) => {
  deadlinesDelAviso.push(d);
  return { notify: notifyAccepted };
});
const crearNotificadorRechazado = vi.fn((d?: unknown) => {
  deadlinesDelAviso.push(d);
  return { notify: notifyRejected };
});

const TELEFONO = '59170000001';
const ATTEMPT_ID = 'bbbbbbbb-2222-4333-8444-555555555555';
const REVISADO = '2026-08-25T18:00:00.000Z';

vi.mock('@/lib/dashboard/proofs-data-source', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  createSupabaseAttemptReviewPort: () => crearPuerto(),
}));

// Server-only y toca Supabase, Kapso y R2 al construirse: se sustituye entero.
vi.mock('@/lib/payment-proof/service', () => ({
  createPaymentProofAcceptedNotice: (d?: unknown) => crearNotificadorAceptado(d),
  createPaymentProofRejectedNotice: (d?: unknown) => crearNotificadorRechazado(d),
}));

const { decidePaymentAttempt } = await import('./decide-attempt');

beforeEach(() => {
  vi.clearAllMocks();
  deadlinesDelAviso.length = 0;
  decide.mockResolvedValue({ outcome: 'won', customerPhone: TELEFONO, reviewedAt: REVISADO });
  notifyAccepted.mockResolvedValue('sent');
  notifyRejected.mockResolvedValue('sent');
});

describe('6D.3.B — la RPC se ejecuta exactamente una vez', () => {
  it('una aceptación llama a `decide` UNA vez, con la decisión pedida', async () => {
    await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'accepted' });

    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledWith(
      expect.objectContaining({ attemptId: ATTEMPT_ID, decision: 'accepted' }),
    );
  });

  it('la hora de la decisión la pone el SERVIDOR, no quien llama', async () => {
    await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'accepted' });

    const args = decide.mock.calls[0][0] as { reviewedAt: string };
    expect(typeof args.reviewedAt).toBe('string');
    expect(Number.isNaN(Date.parse(args.reviewedAt))).toBe(false);
  });

  it('un fallo NO se reintenta: repetir un CAS es cosa de la persona', async () => {
    decide.mockRejectedValue(new Error('boom'));

    await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'accepted' });

    expect(decide).toHaveBeenCalledTimes(1);
  });
});

describe('6D.3.B — solo el ganador del CAS avisa al cliente', () => {
  it('`won` + accepted → avisa UNA vez, por el notificador de aceptación', async () => {
    const r = await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'accepted' });

    expect(r).toEqual({
      ok: true,
      reviewStatus: 'accepted',
      reviewedAt: REVISADO,
      repeated: false,
      notification: 'sent',
    });
    expect(notifyAccepted).toHaveBeenCalledTimes(1);
    expect(notifyAccepted).toHaveBeenCalledWith(TELEFONO);
    expect(notifyRejected).not.toHaveBeenCalled();
  });

  it('`won` + rejected → avisa por el SUYO, nunca por el de aceptación', async () => {
    const r = await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'rejected' });

    expect(r).toMatchObject({ ok: true, reviewStatus: 'rejected', notification: 'sent' });
    expect(notifyRejected).toHaveBeenCalledTimes(1);
    expect(notifyRejected).toHaveBeenCalledWith(TELEFONO);
    expect(notifyAccepted).not.toHaveBeenCalled();
  });

  it('`repeated` NO avisa: es un doble clic, no una decisión nueva', async () => {
    decide.mockResolvedValue({
      outcome: 'repeated',
      reviewStatus: 'accepted',
      reviewedAt: '2026-08-01T10:00:00.000Z',
    });

    const r = await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'accepted' });

    expect(r).toEqual({
      ok: true,
      reviewStatus: 'accepted',
      // El instante REAL de la decisión original, nunca el de ahora.
      reviewedAt: '2026-08-01T10:00:00.000Z',
      repeated: true,
      notification: undefined,
    });
    expect(notifyAccepted).not.toHaveBeenCalled();
    expect(notifyRejected).not.toHaveBeenCalled();
  });

  it('dos decisiones seguidas mandan UN solo WhatsApp', async () => {
    // El segundo intento es lo que ocurre con un doble clic, con un reintento
    // de Telegram tras un timeout, o con dos personas pulsando a la vez.
    decide
      .mockResolvedValueOnce({ outcome: 'won', customerPhone: TELEFONO, reviewedAt: REVISADO })
      .mockResolvedValueOnce({
        outcome: 'repeated',
        reviewStatus: 'accepted',
        reviewedAt: REVISADO,
      });

    const primera = await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'accepted' });
    const segunda = await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'accepted' });

    expect(primera).toMatchObject({ ok: true, repeated: false, notification: 'sent' });
    expect(segunda).toMatchObject({ ok: true, repeated: true, notification: undefined });
    expect(notifyAccepted).toHaveBeenCalledTimes(1);
  });

  it('un conflicto no manda NINGUNO de los dos avisos', async () => {
    decide.mockResolvedValue({ outcome: 'conflict', reviewStatus: 'accepted' });

    await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'rejected' });

    expect(notifyAccepted).not.toHaveBeenCalled();
    expect(notifyRejected).not.toHaveBeenCalled();
  });

  it('la decisión que no toca no construye su notificador', async () => {
    // Las fábricas viven DENTRO de cada lambda: rechazar no debe abrir el
    // cliente de Kapso del aviso de confirmación.
    await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'rejected' });

    expect(crearNotificadorAceptado).not.toHaveBeenCalled();
    expect(crearNotificadorRechazado).toHaveBeenCalledTimes(1);
  });
});

describe('6D.3.B — una decisión contraria posterior no cambia el estado', () => {
  it('rechazar algo ya aceptado devuelve conflict con el estado REAL', async () => {
    decide.mockResolvedValue({ outcome: 'conflict', reviewStatus: 'accepted' });

    const r = await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'rejected' });

    // Lo que sale es lo que HAY, no lo que se pidió. Telegram pintará
    // «confirmado» sobre un botón de rechazo, que es la verdad.
    expect(r).toEqual({ ok: false, reason: 'conflict', current: 'accepted' });
  });

  it('y al revés: aceptar algo ya rechazado tampoco lo mueve', async () => {
    decide.mockResolvedValue({ outcome: 'conflict', reviewStatus: 'rejected' });

    const r = await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'accepted' });

    expect(r).toEqual({ ok: false, reason: 'conflict', current: 'rejected' });
    expect(notifyAccepted).not.toHaveBeenCalled();
  });
});

describe('6D.3.B — un fallo de WhatsApp no revierte la decisión', () => {
  it('accepted + aviso fallido sigue siendo ok, y lo dice', async () => {
    notifyAccepted.mockResolvedValue('failed');

    const r = await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'accepted' });

    expect(r).toEqual({
      ok: true,
      reviewStatus: 'accepted',
      reviewedAt: REVISADO,
      repeated: false,
      notification: 'failed',
    });
  });

  it('rejected + aviso fallido, igual', async () => {
    notifyRejected.mockResolvedValue('failed');

    const r = await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'rejected' });

    expect(r).toMatchObject({ ok: true, reviewStatus: 'rejected', notification: 'failed' });
  });

  it('un notificador que LANZA tampoco tumba la decisión', async () => {
    // Los puertos reales no lanzan, devuelven `failed`. Si uno lo hiciera, decir
    // «no se pudo registrar la decisión» sería mentir: ya está escrita.
    notifyAccepted.mockRejectedValue(new Error('kapso caído'));

    const r = await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'accepted' });

    expect(r).toMatchObject({ ok: true, reviewStatus: 'accepted', notification: 'failed' });
  });
});

describe('6D.3.B — los cinco desenlaces salen distinguibles', () => {
  it('1 · decisión aplicada + WhatsApp enviado', async () => {
    const r = await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'accepted' });
    expect(r).toMatchObject({ ok: true, repeated: false, notification: 'sent' });
  });

  it('2 · decisión aplicada + WhatsApp fallido', async () => {
    notifyAccepted.mockResolvedValue('failed');
    const r = await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'accepted' });
    expect(r).toMatchObject({ ok: true, repeated: false, notification: 'failed' });
  });

  it('3 · ya decidido', async () => {
    decide.mockResolvedValue({
      outcome: 'repeated',
      reviewStatus: 'rejected',
      reviewedAt: REVISADO,
    });
    const r = await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'rejected' });
    expect(r).toMatchObject({ ok: true, repeated: true, notification: undefined });
  });

  it('4 · no encontrado y conflicto, cada uno con su razón', async () => {
    decide.mockResolvedValue({ outcome: 'not_found' });
    expect(await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'accepted' })).toEqual({
      ok: false,
      reason: 'not_found',
      current: null,
    });

    decide.mockResolvedValue({ outcome: 'already_settled' });
    expect(await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'accepted' })).toEqual({
      ok: false,
      reason: 'already_settled',
      current: null,
    });
  });

  it('5 · error de persistencia, y va SIN `current`', async () => {
    decide.mockRejectedValue(new Error('duplicate key value violates "payment_attempts_pkey"'));

    const r = await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'accepted' });

    expect(r).toEqual({ ok: false, reason: 'error' });
    // No se conoce el estado: decir `current: null` afirmaría que no hay ninguno.
    expect(Object.keys(r)).not.toContain('current');
  });

  it('los cinco se distinguen entre sí sin ambigüedad', async () => {
    const visto = new Set<string>();
    const casos: Array<[unknown, 'accepted' | 'rejected', 'sent' | 'failed']> = [
      [{ outcome: 'won', customerPhone: TELEFONO, reviewedAt: REVISADO }, 'accepted', 'sent'],
      [{ outcome: 'won', customerPhone: TELEFONO, reviewedAt: REVISADO }, 'accepted', 'failed'],
      [{ outcome: 'repeated', reviewStatus: 'accepted', reviewedAt: REVISADO }, 'accepted', 'sent'],
      [{ outcome: 'conflict', reviewStatus: 'rejected' }, 'accepted', 'sent'],
      [{ outcome: 'not_found' }, 'accepted', 'sent'],
    ];

    for (const [rpc, decision, aviso] of casos) {
      vi.clearAllMocks();
      decide.mockResolvedValue(rpc);
      notifyAccepted.mockResolvedValue(aviso);
      const r = await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision });
      visto.add(JSON.stringify(r));
    }

    expect(visto.size).toBe(casos.length);
  });
});

describe('6D.3.B — lo que el módulo NO hace', () => {
  it('el teléfono entra y muere aquí: no vuelve en ningún desenlace', async () => {
    for (const decision of ['accepted', 'rejected'] as const) {
      const r = await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision });
      expect(JSON.stringify(r)).not.toContain(TELEFONO);
      expect(Object.keys(r)).not.toContain('customerPhone');
    }
  });

  it('un error de base sale saneado, sin SQL ni nombres de restricción', async () => {
    decide.mockRejectedValue(new Error('duplicate key violates "payment_attempts_pkey"'));

    const r = await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'accepted' });

    expect(JSON.stringify(r)).not.toMatch(/payment_attempts_pkey|duplicate key/);
  });

  it('NUNCA cambia el estado del pedido: dinero y operación van separados', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(
      fileURLToPath(new URL('./decide-attempt.ts', import.meta.url)),
      'utf8',
    );

    expect(src).not.toContain('updateStatus');
    expect(src).not.toContain('preparing');
    expect(src).not.toMatch(/from\(\s*['"]orders['"]/);
    expect(src).not.toContain('order_notifications');
  });

  it('es server-only: un componente cliente no puede importarlo', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(
      fileURLToPath(new URL('./decide-attempt.ts', import.meta.url)),
      'utf8',
    );

    expect(src).toContain("import 'server-only'");
    expect(src).not.toContain('NEXT_PUBLIC');
    expect(src).not.toContain("'use client'");
  });

  it('no abre un segundo camino de escritura: una sola RPC y ninguna más', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(
      fileURLToPath(new URL('./decide-attempt.ts', import.meta.url)),
      'utf8',
    );

    // Ni `.rpc(` ni `.update(` ni `.insert(`: la única escritura pasa por el
    // puerto que ya existía, y el puerto llama a `decide_payment_attempt`.
    expect(src).not.toMatch(/\.rpc\(|\.update\(|\.insert\(|\.upsert\(/);
    expect(src).toContain('createSupabaseAttemptReviewPort');
  });
});

describe('6D.3.B — el panel y el futuro webhook comparten el flujo', () => {
  it('la Server Action delega y NO reimplementa el cableado', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const accion = readFileSync(
      fileURLToPath(new URL('../../app/dashboard/actions.ts', import.meta.url)),
      'utf8',
    );

    expect(accion).toContain('decidePaymentAttempt');
    // Lo que se extrajo ya no puede estar también allí.
    expect(accion).not.toContain('reviewPaymentAttempt(');
    expect(accion).not.toContain('createSupabaseAttemptReviewPort');
    expect(accion).not.toContain('createPaymentProofAcceptedNotice');
    expect(accion).not.toContain('createPaymentProofRejectedNotice');
  });

  it('todavía no hay ningún consumidor de Telegram', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(
      fileURLToPath(new URL('./decide-attempt.ts', import.meta.url)),
      'utf8',
    );

    // Se mira el CÓDIGO, no la prosa: el JSDoc explica a propósito que la
    // extracción se hace antes de que exista el webhook, y esa explicación es
    // justo lo que no debe borrarse para que un regex quede contento.
    // Importar el transporte es la condición necesaria para usarlo, así que
    // basta con esto —y además no nombra los identificadores de la subfase A,
    // que tiene su propio cable trampa buscándolos por todo `src/`.
    expect(src).not.toMatch(/from '@\/lib\/alerts\//);
    expect(src).not.toMatch(/callback_query|reply_markup/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 6D.3.E.1 · EL PRESUPUESTO OPCIONAL
// ═══════════════════════════════════════════════════════════════════════════

describe('6D.3.E.1 — el deadline viaja al aviso, NUNCA al CAS', () => {
  const RELOJ = { at: 9_999_999, now: () => 0 };

  it('sin deadline, el panel llama exactamente como antes', async () => {
    await decidePaymentAttempt({ attemptId: ATTEMPT_ID, decision: 'accepted' });

    // El notificador se construye SIN presupuesto: comportamiento previo intacto.
    expect(crearNotificadorAceptado).toHaveBeenCalledWith(undefined);
    // Y el puerto del CAS se construye sin argumentos, como siempre.
    expect(crearPuerto).toHaveBeenCalledWith();
  });

  it('con deadline, llega AL NOTIFICADOR y no al puerto del CAS', async () => {
    await decidePaymentAttempt({
      attemptId: ATTEMPT_ID,
      decision: 'accepted',
      deadline: RELOJ,
    });

    expect(crearNotificadorAceptado).toHaveBeenCalledWith(RELOJ);
    expect(deadlinesDelAviso).toEqual([RELOJ]);

    // La prueba que sostiene toda la subfase: el puerto que ejecuta la RPC se
    // construye SIN nada. Ni signal, ni techo, ni deadline.
    expect(crearPuerto).toHaveBeenCalledWith();
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls[0][0]).toEqual(
      expect.objectContaining({ attemptId: ATTEMPT_ID, decision: 'accepted' }),
    );
  });

  it('el rechazo propaga igual', async () => {
    decide.mockResolvedValue({ outcome: 'won', customerPhone: TELEFONO, reviewedAt: REVISADO });
    await decidePaymentAttempt({
      attemptId: ATTEMPT_ID,
      decision: 'rejected',
      deadline: RELOJ,
    });

    expect(crearNotificadorRechazado).toHaveBeenCalledWith(RELOJ);
    expect(crearPuerto).toHaveBeenCalledWith();
  });

  it('lo que recibe `decide` no lleva ninguna llave de cancelacion', async () => {
    await decidePaymentAttempt({
      attemptId: ATTEMPT_ID,
      decision: 'accepted',
      deadline: RELOJ,
    });

    const entrada = decide.mock.calls[0][0] as Record<string, unknown>;
    expect(Object.keys(entrada).sort()).toEqual(['attemptId', 'decision', 'reviewedAt']);
    for (const prohibido of ['signal', 'abortSignal', 'timeoutMs', 'deadline']) {
      expect(entrada, prohibido).not.toHaveProperty(prohibido);
    }
  });

  it('una decision REPETIDA no vuelve a avisar, con o sin deadline', async () => {
    decide.mockResolvedValue({
      outcome: 'repeated',
      reviewStatus: 'accepted',
      reviewedAt: REVISADO,
    });

    const r = await decidePaymentAttempt({
      attemptId: ATTEMPT_ID,
      decision: 'accepted',
      deadline: RELOJ,
    });

    expect(r).toEqual({
      ok: true,
      reviewStatus: 'accepted',
      reviewedAt: REVISADO,
      repeated: true,
      notification: undefined,
    });
    expect(notifyAccepted).not.toHaveBeenCalled();
  });

  it('un aviso fallido NO revierte la decision', async () => {
    notifyAccepted.mockResolvedValue('failed');

    const r = await decidePaymentAttempt({
      attemptId: ATTEMPT_ID,
      decision: 'accepted',
      deadline: RELOJ,
    });

    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.reviewStatus).toBe('accepted');
      expect(r.notification).toBe('failed');
    }
    // Y no se reintenta.
    expect(notifyAccepted).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledTimes(1);
  });
});
