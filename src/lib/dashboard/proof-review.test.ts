import { describe, it, expect, vi } from 'vitest';
import {
  ASSIGNED_MATCH_METHODS,
  PROOF_ID_PATTERN,
  REVIEW_DECISIONS,
  classifyReviewMiss,
  isAssignedProof,
  isReviewDecision,
  reviewPaymentProof,
  type ProofReviewPort,
  type ReviewDecision,
  type ReviewRow,
} from './proof-review';

const PROOF_ID = '11111111-2222-4333-8444-555555555555';
const AHORA = new Date('2026-08-22T15:00:00.000Z');

function fila(over: Partial<ReviewRow> = {}): ReviewRow {
  return {
    review_status: 'pending_review',
    reviewed_at: null,
    order_id: '99999999-8888-4777-8666-555555555555',
    match_method: 'reply_to_qr',
    ...over,
  };
}

/**
 * Base de datos falsa con la MISMA guarda que el WHERE real. No es decorado: si
 * el doble aceptara lo que Postgres rechaza, los tests de `ambiguous` pasarían
 * mientras producción hace lo contrario.
 */
const TELEFONO = '59170000001';

function baseDeDatos(inicial: ReviewRow | null) {
  let row = inicial === null ? null : { ...inicial };
  const port: ProofReviewPort = {
    async casReview({ decision, reviewedAt }) {
      if (row === null) return null;
      if (row.review_status !== 'pending_review') return null;
      if (row.order_id === null) return null;
      if (!(ASSIGNED_MATCH_METHODS as readonly string[]).includes(row.match_method)) return null;
      row = { ...row, review_status: decision, reviewed_at: reviewedAt };
      // El teléfono sale de la fila ganada, igual que en el UPDATE real.
      return { customerPhone: TELEFONO };
    },
    async findReviewRow() {
      return row === null ? null : { ...row };
    },
  };
  return { port, actual: () => row };
}

function deps(port: ProofReviewPort, clock = () => AHORA) {
  return { port, clock };
}

/** Notificador instrumentado: registra a quién se avisó y cuántas veces. */
function notificador(resultado: 'sent' | 'failed' = 'sent') {
  const avisos: string[] = [];
  return {
    avisos,
    notifyAccepted: async (customerPhone: string) => {
      avisos.push(customerPhone);
      return resultado;
    },
  };
}

describe('5D.8 — el dominio de la decisión', () => {
  it('solo existen dos decisiones, y `pending_review` no es una de ellas', () => {
    expect(REVIEW_DECISIONS).toEqual(['accepted', 'rejected']);
    expect(isReviewDecision('accepted')).toBe(true);
    expect(isReviewDecision('rejected')).toBe(true);
    // Volver a «nadie ha mirado» sería mentir: alguien ya miró.
    expect(isReviewDecision('pending_review')).toBe(false);
  });

  it('rechaza cualquier otra cosa que llegue del navegador', () => {
    for (const basura of ['paid', 'ACCEPTED', '', null, undefined, 1, {}, ['accepted']]) {
      expect(isReviewDecision(basura), String(basura)).toBe(false);
    }
  });

  it('`ambiguous` no está entre los métodos asignados', () => {
    // `manual` entró en 5D.9I: un comprobante que una persona adjudicó a un
    // pedido está tan asignado como uno que dedujo el sistema. `ambiguous`
    // sigue fuera, que es lo que este test protege: es el único con
    // `order_id NULL`.
    expect(ASSIGNED_MATCH_METHODS).toEqual(['reply_to_qr', 'single_open_qr_order', 'manual']);
    expect(isAssignedProof(fila({ match_method: 'ambiguous', order_id: null }))).toBe(false);
    expect(isAssignedProof(fila({ match_method: 'reply_to_qr' }))).toBe(true);
    expect(isAssignedProof(fila({ match_method: 'single_open_qr_order' }))).toBe(true);
    expect(isAssignedProof(fila({ match_method: 'manual' }))).toBe(true);
  });

  it('un pedido ausente basta para no considerarlo asignado', () => {
    // Aunque el `match_method` diga que sí. Las dos condiciones se piden por
    // separado para sobrevivir a que alguien relaje la constraint de 0017.
    expect(isAssignedProof(fila({ order_id: null }))).toBe(false);
  });
});

describe('5D.8 — la decisión se toma una vez', () => {
  it('pendiente → aceptado', async () => {
    const db = baseDeDatos(fila());

    const r = await reviewPaymentProof({ proofId: PROOF_ID, decision: 'accepted' }, deps(db.port));

    expect(r).toEqual({
      ok: true,
      reviewStatus: 'accepted',
      reviewedAt: AHORA.toISOString(),
      repeated: false,
    });
    expect(db.actual()?.review_status).toBe('accepted');
  });

  it('pendiente → rechazado', async () => {
    const db = baseDeDatos(fila());

    const r = await reviewPaymentProof({ proofId: PROOF_ID, decision: 'rejected' }, deps(db.port));

    expect(r.ok).toBe(true);
    expect(db.actual()?.review_status).toBe('rejected');
  });

  it('la fecha la pone el SERVIDOR, no quien llama', async () => {
    // Es una decisión de dinero: el instante no puede proponerlo el navegador.
    const db = baseDeDatos(fila());
    const reloj = vi.fn(() => new Date('2026-01-02T03:04:05.678Z'));

    const r = await reviewPaymentProof(
      { proofId: PROOF_ID, decision: 'accepted' },
      deps(db.port, reloj),
    );

    expect(reloj).toHaveBeenCalled();
    expect(r.ok && r.reviewedAt).toBe('2026-01-02T03:04:05.678Z');
    expect(db.actual()?.reviewed_at).toBe('2026-01-02T03:04:05.678Z');
  });

  it('escribe ANTES de leer: sin CAS ganado no se consulta nada', async () => {
    // Leer para «validar» y luego escribir abriría justo la ventana que el CAS
    // existe para cerrar.
    const db = baseDeDatos(fila());
    const leer = vi.spyOn(db.port, 'findReviewRow');

    await reviewPaymentProof({ proofId: PROOF_ID, decision: 'accepted' }, deps(db.port));

    expect(leer).not.toHaveBeenCalled();
  });

  it('el CAS fallido consulta la fila UNA sola vez', async () => {
    const db = baseDeDatos(fila({ review_status: 'accepted', reviewed_at: AHORA.toISOString() }));
    const leer = vi.spyOn(db.port, 'findReviewRow');

    await reviewPaymentProof({ proofId: PROOF_ID, decision: 'rejected' }, deps(db.port));

    expect(leer).toHaveBeenCalledTimes(1);
  });
});

describe('5D.8 — repetir la misma decisión es idempotente, no un error', () => {
  for (const decision of REVIEW_DECISIONS) {
    it(`${decision} + ${decision} → OK`, async () => {
      const db = baseDeDatos(fila());

      const primera = await reviewPaymentProof({ proofId: PROOF_ID, decision }, deps(db.port));
      const segunda = await reviewPaymentProof({ proofId: PROOF_ID, decision }, deps(db.port));

      expect(primera).toEqual({
        ok: true,
        reviewStatus: decision,
        reviewedAt: AHORA.toISOString(),
        repeated: false,
      });
      // Mismo desenlace. Un doble clic no puede producir un error rojo.
      expect(segunda.ok).toBe(true);
      expect(segunda).toMatchObject({ reviewStatus: decision, repeated: true });
    });
  }

  it('la respuesta repetida lleva la fecha REAL de la decisión, no la de ahora', async () => {
    const db = baseDeDatos(
      fila({ review_status: 'accepted', reviewed_at: '2026-08-01T10:00:00.000Z' }),
    );

    const r = await reviewPaymentProof({ proofId: PROOF_ID, decision: 'accepted' }, deps(db.port));

    expect(r.ok && r.reviewedAt).toBe('2026-08-01T10:00:00.000Z');
  });

  it('si el estado dice decidido pero no hay fecha, se prefiere el conflicto', async () => {
    // `payment_proofs_review_coherence` lo impide en la base. Si aun así
    // ocurriera, inventar una fecha sería peor que admitir que no cuadra.
    const db = baseDeDatos(fila({ review_status: 'accepted', reviewed_at: null }));

    const r = await reviewPaymentProof({ proofId: PROOF_ID, decision: 'accepted' }, deps(db.port));

    expect(r).toEqual({ ok: false, reason: 'conflict', current: 'accepted' });
  });
});

describe('5D.8 — dos personas, un comprobante', () => {
  const cruces: Array<[ReviewDecision, ReviewDecision]> = [
    ['accepted', 'rejected'],
    ['rejected', 'accepted'],
  ];

  for (const [primera, segunda] of cruces) {
    it(`${primera} + ${segunda} → conflict con el estado vigente`, async () => {
      const db = baseDeDatos(fila());

      await reviewPaymentProof({ proofId: PROOF_ID, decision: primera }, deps(db.port));
      const r = await reviewPaymentProof({ proofId: PROOF_ID, decision: segunda }, deps(db.port));

      expect(r).toEqual({ ok: false, reason: 'conflict', current: primera });
      // Gana el primero. Nunca last-write-wins.
      expect(db.actual()?.review_status).toBe(primera);
    });
  }

  it('el conflicto devuelve lo que quedó, para que la UI no muestre lo intentado', async () => {
    const db = baseDeDatos(fila({ review_status: 'rejected', reviewed_at: AHORA.toISOString() }));

    const r = await reviewPaymentProof({ proofId: PROOF_ID, decision: 'accepted' }, deps(db.port));

    expect(r).toMatchObject({ ok: false, current: 'rejected' });
  });
});

describe('5D.8 — un comprobante sin asignar no se puede aceptar', () => {
  it('aunque el proofId sea válido y la sesión también', async () => {
    // La UI no enseña estos botones. Eso es ergonomía; la regla es el WHERE.
    const db = baseDeDatos(fila({ match_method: 'ambiguous', order_id: null }));

    const r = await reviewPaymentProof({ proofId: PROOF_ID, decision: 'accepted' }, deps(db.port));

    expect(r).toEqual({ ok: false, reason: 'unassigned', current: 'pending_review' });
  });

  it('y la fila NO se toca', async () => {
    const db = baseDeDatos(fila({ match_method: 'ambiguous', order_id: null }));

    await reviewPaymentProof({ proofId: PROOF_ID, decision: 'accepted' }, deps(db.port));

    expect(db.actual()).toEqual(fila({ match_method: 'ambiguous', order_id: null }));
  });

  it('`unassigned` gana a `conflict`: nadie compitió por él', async () => {
    // Un `ambiguous` ya decidido (imposible hoy) seguiría siendo un error de
    // operación, no una carrera. Decir «otra persona ya revisó» despistaría.
    const r = classifyReviewMiss(
      fila({ match_method: 'ambiguous', order_id: null, review_status: 'accepted' }),
      'accepted',
    );

    expect(r).toMatchObject({ ok: false, reason: 'unassigned' });
  });
});

describe('5D.8 — lo que no existe', () => {
  it('un comprobante inexistente es `not_found`, no un conflicto', async () => {
    const db = baseDeDatos(null);

    const r = await reviewPaymentProof({ proofId: PROOF_ID, decision: 'accepted' }, deps(db.port));

    expect(r).toEqual({ ok: false, reason: 'not_found', current: null });
  });

  it('un `pending_review` cuyo CAS falló sale por conflict, fail-closed', async () => {
    // No debería pasar. Si pasa, la dirección segura es NO dar por hecho que se
    // escribió: se responde conflicto y el panel recarga el estado real.
    const r = classifyReviewMiss(fila(), 'accepted');

    expect(r).toEqual({ ok: false, reason: 'conflict', current: 'pending_review' });
  });

  it('un estado desconocido no se inventa: `current` queda en null', () => {
    const r = classifyReviewMiss(fila({ review_status: 'vete_a_saber' }), 'accepted');

    expect(r).toEqual({ ok: false, reason: 'conflict', current: null });
  });
});

describe('5D.8 — el proofId es un handle con forma fija', () => {
  it('acepta un UUID y rechaza cualquier otra cosa', () => {
    expect(PROOF_ID_PATTERN.test(PROOF_ID)).toBe(true);
    for (const malo of [
      '',
      'no-soy-un-uuid',
      `${PROOF_ID} or 1=1`,
      `${PROOF_ID}\n`,
      '../../etc/passwd',
      '11111111-2222-4333-8444-55555555555',
    ]) {
      expect(PROOF_ID_PATTERN.test(malo), malo).toBe(false);
    }
  });
});

describe('5D.9H — el aviso al cliente sale con el CAS ganador, y solo entonces', () => {
  it('A. pendiente → aceptado avisa exactamente una vez', async () => {
    const db = baseDeDatos(fila());
    const notif = notificador();

    const r = await reviewPaymentProof(
      { proofId: PROOF_ID, decision: 'accepted' },
      { ...deps(db.port), notifyAccepted: notif.notifyAccepted },
    );

    expect(r).toMatchObject({ ok: true, repeated: false, notification: 'sent' });
    expect(notif.avisos).toEqual([TELEFONO]);
  });

  it('B. repetir `accepted` NO manda un segundo WhatsApp', async () => {
    // La señal es haber GANADO el CAS, no que el estado final sea `accepted`.
    // Una repetición también termina en `accepted`, y por eso mirar el estado
    // final habría mandado dos mensajes por un doble clic.
    const db = baseDeDatos(fila());
    const notif = notificador();
    const d = { ...deps(db.port), notifyAccepted: notif.notifyAccepted };

    await reviewPaymentProof({ proofId: PROOF_ID, decision: 'accepted' }, d);
    const segunda = await reviewPaymentProof({ proofId: PROOF_ID, decision: 'accepted' }, d);

    expect(segunda).toMatchObject({ ok: true, repeated: true });
    expect(segunda.ok && segunda.notification).toBeUndefined();
    expect(notif.avisos).toEqual([TELEFONO]);
  });

  it('C. rechazar no avisa a nadie', async () => {
    // Un rechazo puede necesitar explicación humana; no se automatiza.
    const db = baseDeDatos(fila());
    const notif = notificador();

    const r = await reviewPaymentProof(
      { proofId: PROOF_ID, decision: 'rejected' },
      { ...deps(db.port), notifyAccepted: notif.notifyAccepted },
    );

    expect(r.ok).toBe(true);
    expect(r.ok && r.notification).toBeUndefined();
    expect(notif.avisos).toEqual([]);
  });

  it('D. en un conflicto solo avisa quien ganó el CAS', async () => {
    const db = baseDeDatos(fila());
    const notif = notificador();
    const d = { ...deps(db.port), notifyAccepted: notif.notifyAccepted };

    await reviewPaymentProof({ proofId: PROOF_ID, decision: 'accepted' }, d);
    const perdedor = await reviewPaymentProof({ proofId: PROOF_ID, decision: 'rejected' }, d);

    expect(perdedor).toMatchObject({ ok: false, reason: 'conflict' });
    expect(notif.avisos).toEqual([TELEFONO]);
  });

  it('D-bis. si gana el rechazo, el `accepted` perdedor tampoco avisa', async () => {
    const db = baseDeDatos(fila());
    const notif = notificador();
    const d = { ...deps(db.port), notifyAccepted: notif.notifyAccepted };

    await reviewPaymentProof({ proofId: PROOF_ID, decision: 'rejected' }, d);
    const perdedor = await reviewPaymentProof({ proofId: PROOF_ID, decision: 'accepted' }, d);

    expect(perdedor).toMatchObject({ ok: false, reason: 'conflict' });
    expect(notif.avisos).toEqual([]);
  });

  it('E. un comprobante sin asignar no avisa', async () => {
    const db = baseDeDatos(fila({ match_method: 'ambiguous', order_id: null }));
    const notif = notificador();

    const r = await reviewPaymentProof(
      { proofId: PROOF_ID, decision: 'accepted' },
      { ...deps(db.port), notifyAccepted: notif.notifyAccepted },
    );

    expect(r).toMatchObject({ ok: false, reason: 'unassigned' });
    expect(notif.avisos).toEqual([]);
  });

  it('un comprobante inexistente no avisa', async () => {
    const db = baseDeDatos(null);
    const notif = notificador();

    await reviewPaymentProof(
      { proofId: PROOF_ID, decision: 'accepted' },
      { ...deps(db.port), notifyAccepted: notif.notifyAccepted },
    );

    expect(notif.avisos).toEqual([]);
  });

  it('G. si WhatsApp falla, el pago SIGUE aceptado', async () => {
    // La decisión financiera ya ocurrió. Un envío caído no la deshace, no la
    // devuelve a `pending_review` y no hace que parezca no confirmada.
    const db = baseDeDatos(fila());
    const notif = notificador('failed');

    const r = await reviewPaymentProof(
      { proofId: PROOF_ID, decision: 'accepted' },
      { ...deps(db.port), notifyAccepted: notif.notifyAccepted },
    );

    expect(r).toMatchObject({ ok: true, reviewStatus: 'accepted', notification: 'failed' });
    expect(db.actual()?.review_status).toBe('accepted');
    expect(db.actual()?.reviewed_at).toBe(AHORA.toISOString());
  });

  it('el teléfono sale de la fila que el CAS ganó, no de quien llama', async () => {
    // `reviewPaymentProof` no recibe teléfono por parámetro: no hay forma de que
    // el navegador proponga a quién avisar.
    const db = baseDeDatos(fila());
    const notif = notificador();

    await reviewPaymentProof(
      { proofId: PROOF_ID, decision: 'accepted' },
      { ...deps(db.port), notifyAccepted: notif.notifyAccepted },
    );

    expect(notif.avisos).toEqual([TELEFONO]);
  });

  it('sin notificador cableado la revisión funciona igual', async () => {
    const db = baseDeDatos(fila());

    const r = await reviewPaymentProof({ proofId: PROOF_ID, decision: 'accepted' }, deps(db.port));

    expect(r).toMatchObject({ ok: true, reviewStatus: 'accepted' });
    expect(r.ok && r.notification).toBeUndefined();
    expect(db.actual()?.review_status).toBe('accepted');
  });
});

describe('5D.9I — R · un comprobante asignado a mano SÍ se puede revisar', () => {
  // El hallazgo del audit de 5D.9I: `isProofReviewable` de la UI solo excluye
  // `ambiguous`, así que un `manual` YA enseñaba los botones. Si el CAS no
  // aceptara `manual`, «Confirmar pago» fallaría con `unassigned` al pulsarlo.
  // Botones que se ven y no funcionan — el peor de los dos mundos.

  it('R. Confirmar pago funciona sobre un `manual`', async () => {
    const db = baseDeDatos(fila({ match_method: 'manual' }));

    const r = await reviewPaymentProof({ proofId: PROOF_ID, decision: 'accepted' }, deps(db.port));

    expect(r).toMatchObject({ ok: true, reviewStatus: 'accepted', repeated: false });
    expect(db.actual()?.review_status).toBe('accepted');
  });

  it('R-bis. Rechazar también funciona sobre un `manual`', async () => {
    const db = baseDeDatos(fila({ match_method: 'manual' }));

    const r = await reviewPaymentProof({ proofId: PROOF_ID, decision: 'rejected' }, deps(db.port));

    expect(r).toMatchObject({ ok: true, reviewStatus: 'rejected' });
    expect(db.actual()?.review_status).toBe('rejected');
  });

  it('confirmar un `manual` avisa al cliente igual que cualquier otro', async () => {
    const db = baseDeDatos(fila({ match_method: 'manual' }));
    const n = notificador();

    const r = await reviewPaymentProof(
      { proofId: PROOF_ID, decision: 'accepted' },
      { ...deps(db.port), notifyAccepted: n.notifyAccepted },
    );

    expect(r).toMatchObject({ ok: true, notification: 'sent' });
    expect(n.avisos).toEqual([TELEFONO]);
  });

  it('repetir la confirmación de un `manual` tampoco avisa dos veces', async () => {
    const db = baseDeDatos(fila({ match_method: 'manual' }));
    const n = notificador();

    await reviewPaymentProof(
      { proofId: PROOF_ID, decision: 'accepted' },
      { ...deps(db.port), notifyAccepted: n.notifyAccepted },
    );
    const segunda = await reviewPaymentProof(
      { proofId: PROOF_ID, decision: 'accepted' },
      { ...deps(db.port), notifyAccepted: n.notifyAccepted },
    );

    expect(segunda).toMatchObject({ ok: true, repeated: true });
    expect(n.avisos).toHaveLength(1);
  });

  it('un `ambiguous` sigue siendo irrevisable: eso NO cambió', async () => {
    const db = baseDeDatos(fila({ match_method: 'ambiguous', order_id: null }));

    const r = await reviewPaymentProof({ proofId: PROOF_ID, decision: 'accepted' }, deps(db.port));

    expect(r).toMatchObject({ ok: false, reason: 'unassigned' });
    expect(db.actual()?.review_status).toBe('pending_review');
  });
});
