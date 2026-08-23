import { describe, it, expect } from 'vitest';
import {
  ATTEMPT_EVIDENCE_MESSAGE,
  ATTEMPT_LATE_LABEL,
  ATTEMPT_REVIEW_LABEL,
  attemptEvidenceState,
  attemptEvidenceSummary,
  isAttemptDecidable,
  toOrderPaymentView,
  unattachedProofReason,
  type RawAttemptRow,
} from './attempt-view';
import type { RawProofRow } from './proof-view';
import { PAYMENT_PROOF_ROUTING_EXCEPTIONS } from '@/types/database';

/**
 * EL INTENTO COMO UNIDAD DE REVISIÓN (5D.9J) — agrupación pura.
 *
 * La propiedad que se prueba aquí, y que es la fase entera en una frase: N
 * archivos del mismo pago producen UNA tarea. Todo lo demás —el resumen de
 * evidencia, el conteo de repetidos, el orden— existe para que esa tarea se
 * pueda decidir sin abrir otra pantalla.
 */

const AHORA = Date.parse('2026-08-23T18:00:00.000Z');
const MANANA = '2026-08-24T18:00:00.000Z';
const AYER = '2026-08-22T18:00:00.000Z';

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';

function intento(over: Partial<RawAttemptRow> = {}): RawAttemptRow {
  return {
    id: A,
    opened_at: '2026-08-23T17:00:00.000Z',
    opened_as: 'normal',
    review_status: 'pending_review',
    reviewed_at: null,
    ...over,
  };
}

function proof(over: Partial<RawProofRow> = {}): RawProofRow {
  return {
    id: '11111111-2222-4333-8444-555555555555',
    received_at: '2026-08-23T17:00:00.000Z',
    content_type: 'image',
    media_mime_type: 'image/jpeg',
    media_byte_size: 40_000,
    match_method: 'reply_to_qr',
    candidate_count: 1,
    capture_status: 'stored',
    storage_expires_at: MANANA,
    review_status: 'pending_review',
    reviewed_at: null,
    attempt_id: A,
    routing_exception: null,
    duplicate_of_id: null,
    ...over,
  };
}

describe('5D.9J — N archivos, UNA tarea', () => {
  it('tres evidencias del mismo pago se agrupan en un solo intento', () => {
    const v = toOrderPaymentView(
      [intento()],
      [proof({ id: 'p1' }), proof({ id: 'p2' }), proof({ id: 'p3' })],
      AHORA,
    );

    expect(v.attempts).toHaveLength(1);
    expect(v.attempts[0].proofCount).toBe(3);
    expect(v.attempts[0].proofs.map((p) => p.proofId).sort()).toEqual(['p1', 'p2', 'p3']);
  });

  it('cada archivo cuelga de SU intento, nunca del de al lado', () => {
    const v = toOrderPaymentView(
      [intento({ id: A }), intento({ id: B, opened_at: '2026-08-23T10:00:00.000Z' })],
      [proof({ id: 'p1', attempt_id: A }), proof({ id: 'p2', attempt_id: B })],
      AHORA,
    );

    const porId = new Map(v.attempts.map((a) => [a.attemptId, a]));
    expect(porId.get(A)?.proofs.map((p) => p.proofId)).toEqual(['p1']);
    expect(porId.get(B)?.proofs.map((p) => p.proofId)).toEqual(['p2']);
  });

  it('las evidencias de un intento van de la más reciente a la más antigua', () => {
    const v = toOrderPaymentView(
      [intento()],
      [
        proof({ id: 'viejo', received_at: '2026-08-23T10:00:00.000Z' }),
        proof({ id: 'nuevo', received_at: '2026-08-23T17:00:00.000Z' }),
        proof({ id: 'medio', received_at: '2026-08-23T14:00:00.000Z' }),
      ],
      AHORA,
    );

    expect(v.attempts[0].proofs.map((p) => p.proofId)).toEqual(['nuevo', 'medio', 'viejo']);
  });

  it('los intentos van del más reciente al más antiguo, con desempate estable', () => {
    // Dos abiertos en el mismo instante no pueden salir en un orden distinto en
    // cada carga: la pantalla saltaría sola delante de quien está decidiendo.
    const mismo = '2026-08-23T17:00:00.000Z';
    const v = toOrderPaymentView(
      [intento({ id: B, opened_at: mismo }), intento({ id: A, opened_at: mismo })],
      [],
      AHORA,
    );

    expect(v.attempts.map((a) => a.attemptId)).toEqual([A, B]);
  });
});

describe('5D.9J — el conteo de repetidos', () => {
  it('cuenta los `duplicate` y no los confunde con los demás', () => {
    const v = toOrderPaymentView(
      [intento()],
      [
        proof({ id: 'p1', match_method: 'reply_to_qr' }),
        proof({ id: 'p2', match_method: 'duplicate' }),
        proof({ id: 'p3', match_method: 'attached' }),
        proof({ id: 'p4', match_method: 'duplicate' }),
      ],
      AHORA,
    );

    expect(v.attempts[0].proofCount).toBe(4);
    expect(v.attempts[0].duplicateCount).toBe(2);
  });

  it('el puente rellena `duplicate_of_id` sin tocar `match_method`, y CUENTA igual', () => {
    // Es el caso de la ventana de corte: el código viejo escribió
    // `single_open_qr_order` y el puente marcó el hecho aparte. Contar por la
    // etiqueta dejaría este archivo sin marcar como repetido justo cuando más
    // gente va a mirarlo.
    const v = toOrderPaymentView(
      [intento()],
      [
        proof({ id: 'original' }),
        proof({ id: 'copia', match_method: 'single_open_qr_order', duplicate_of_id: 'original' }),
      ],
      AHORA,
    );

    expect(v.attempts[0].proofCount).toBe(2);
    expect(v.attempts[0].duplicateCount).toBe(1);
  });

  it('el resumen se lee sin jerga', () => {
    const uno = toOrderPaymentView([intento()], [proof()], AHORA).attempts[0];
    const tres = toOrderPaymentView(
      [intento()],
      [proof({ id: 'a' }), proof({ id: 'b' }), proof({ id: 'c', match_method: 'duplicate' })],
      AHORA,
    ).attempts[0];
    const cero = toOrderPaymentView([intento()], [], AHORA).attempts[0];

    expect(attemptEvidenceSummary(uno)).toBe('1 comprobante');
    expect(attemptEvidenceSummary(tres)).toBe('3 comprobantes · 1 repetido');
    expect(attemptEvidenceSummary(cero)).toBe('Sin comprobantes');
  });
});

/**
 * ── §8 · UN INTENTO NUNCA SE ESCONDE POR NO TENER ARCHIVO ───────────────────
 *
 * Es la garantía más importante de este módulo. La tarea de dinero existe con
 * independencia de que el objeto esté en R2: la captura puede seguir en curso,
 * puede haber fallado, o el archivo puede haber caducado a los 30 días. En los
 * tres casos alguien tiene que decidir, y puede hacerlo con la foto que el
 * cliente le enseñe por otra vía.
 */
describe('5D.9J — §8 · captura pendiente o fallida', () => {
  it('intento pendiente + captura en curso → tarea VISIBLE y decidible', () => {
    const v = toOrderPaymentView(
      [intento()],
      [proof({ capture_status: 'capturing', storage_expires_at: null })],
      AHORA,
    );

    expect(v.attempts).toHaveLength(1);
    expect(v.attempts[0].evidenceState).toBe('capturing');
    expect(isAttemptDecidable(v.attempts[0])).toBe(true);
  });

  it('intento pendiente + captura fallida → tarea VISIBLE, evidencia no disponible', () => {
    const v = toOrderPaymentView(
      [intento()],
      [proof({ capture_status: 'failed', storage_expires_at: null })],
      AHORA,
    );

    expect(v.attempts[0].evidenceState).toBe('unavailable');
    expect(v.attempts[0].proofCount).toBe(1);
    expect(isAttemptDecidable(v.attempts[0])).toBe(true);
    expect(ATTEMPT_EVIDENCE_MESSAGE.unavailable).toContain('La decisión sigue pendiente');
  });

  it('un archivo fallido y OTRO guardado → UNA tarea con las DOS evidencias', () => {
    const v = toOrderPaymentView(
      [intento()],
      [
        proof({ id: 'fallido', capture_status: 'failed', storage_expires_at: null }),
        proof({ id: 'guardado', capture_status: 'stored', storage_expires_at: MANANA }),
      ],
      AHORA,
    );

    expect(v.attempts).toHaveLength(1);
    expect(v.attempts[0].proofCount).toBe(2);
    // Hay algo que mirar, así que el resumen lo dice — pero el fallido sigue en
    // la lista con su propio estado, no desaparece.
    expect(v.attempts[0].evidenceState).toBe('available');
    expect(v.attempts[0].proofs.map((p) => p.availability).sort()).toEqual([
      'available',
      'unavailable',
    ]);
  });

  it('un intento SIN ninguna evidencia sigue apareciendo', () => {
    const v = toOrderPaymentView([intento()], [], AHORA);

    expect(v.attempts).toHaveLength(1);
    expect(v.attempts[0].evidenceState).toBe('unavailable');
  });

  it('el resumen prefiere lo que se puede mirar, y luego lo que va a llegar', () => {
    const vista = (...avail: Array<'available' | 'pending' | 'expired' | 'unavailable'>) =>
      attemptEvidenceState(avail.map((a) => ({ availability: a }) as never));

    expect(vista('unavailable', 'available', 'pending')).toBe('available');
    expect(vista('unavailable', 'pending')).toBe('capturing');
    expect(vista('unavailable', 'expired')).toBe('unavailable');
    expect(vista()).toBe('unavailable');
  });
});

describe('5D.9J — los comprobantes SIN episodio del pedido', () => {
  it('un archivo con pedido y sin intento NO se cuelga de ninguna tarjeta', () => {
    // Es el caso `reply_to_qr` + `payment_already_accepted`: el cliente citó el
    // QR, así que sabemos de qué pedido habla, pero a propósito no hay tarea.
    const v = toOrderPaymentView(
      [intento()],
      [
        proof({ id: 'normal' }),
        proof({
          id: 'excepcion',
          attempt_id: null,
          routing_exception: 'payment_already_accepted',
        }),
      ],
      AHORA,
    );

    expect(v.attempts[0].proofs.map((p) => p.proofId)).toEqual(['normal']);
    expect(v.unattached.map((p) => p.proofId)).toEqual(['excepcion']);
  });

  it('los sueltos también van del más reciente al más antiguo', () => {
    const v = toOrderPaymentView(
      [],
      [
        proof({ id: 'viejo', attempt_id: null, received_at: AYER, routing_exception: 'closed_order' }),
        proof({ id: 'nuevo', attempt_id: null, routing_exception: 'expired_target' }),
      ],
      AHORA,
    );

    expect(v.unattached.map((p) => p.proofId)).toEqual(['nuevo', 'viejo']);
  });

  it('el `ambiguous` HISTÓRICO no reaparece como tarea en ningún pedido', () => {
    // La forma exacta que 5D.9J prohíbe volver a ver como tarea: `ambiguous`,
    // `pending_review`, con `duplicate_of_id` y sin episodio. Va con `order_id`
    // nulo por constraint, así que no entra en ningún panel de pedido; y aunque
    // entrara, sin `attempt_id` no puede colgarse de ninguna tarjeta.
    const v = toOrderPaymentView(
      [intento()],
      [
        proof({ id: 'vivo' }),
        proof({
          id: 'historico',
          match_method: 'ambiguous',
          review_status: 'pending_review',
          duplicate_of_id: 'otro',
          attempt_id: null,
        }),
      ],
      AHORA,
    );

    expect(v.attempts).toHaveLength(1);
    expect(v.attempts[0].proofs.map((p) => p.proofId)).toEqual(['vivo']);
    expect(v.unattached.map((p) => p.proofId)).toEqual(['historico']);
  });

  it('todo motivo de excepción tiene explicación: tsc obliga a la exhaustividad', () => {
    for (const motivo of PAYMENT_PROOF_ROUTING_EXCEPTIONS) {
      expect(unattachedProofReason(motivo), motivo).toBeTruthy();
    }
  });

  it('sin motivo se dice lo que se sabe y no se inventa una causa', () => {
    // Tras 0023 este estado es imposible por CHECK; durante el corte una fila
    // legacy puede estar a medio reparar.
    expect(unattachedProofReason(null)).toContain('todavía no está asignado');
  });
});

describe('5D.9J — el estado del intento', () => {
  it('solo lo pendiente es decidible', () => {
    expect(isAttemptDecidable({ reviewStatus: 'pending_review' })).toBe(true);
    expect(isAttemptDecidable({ reviewStatus: 'accepted' })).toBe(false);
    expect(isAttemptDecidable({ reviewStatus: 'rejected' })).toBe(false);
  });

  it('`late` sale de `opened_as`, no de ninguna cuenta con el reloj de ahora', () => {
    // Es tiempo de EVENTO: se calculó cuando llegó el archivo y no cambia
    // porque alguien mire el panel más tarde.
    const v = toOrderPaymentView([intento({ opened_as: 'late' })], [], AHORA);

    expect(v.attempts[0].late).toBe(true);
    expect(v.attempts[0].openedAs).toBe('late');
    expect(ATTEMPT_LATE_LABEL).toBe('Pago fuera de plazo');
  });

  it('un intento decidido conserva su fecha real', () => {
    const v = toOrderPaymentView(
      [intento({ review_status: 'accepted', reviewed_at: '2026-08-23T17:45:00.000Z' })],
      [],
      AHORA,
    );

    expect(v.attempts[0].reviewStatus).toBe('accepted');
    expect(v.attempts[0].reviewedAt).toBe('2026-08-23T17:45:00.000Z');
  });

  it('las etiquetas distinguen las tres situaciones', () => {
    expect(new Set(Object.values(ATTEMPT_REVIEW_LABEL)).size).toBe(3);
  });
});

describe('5D.9J — la frontera hacia el navegador', () => {
  it('la agrupación no filtra ninguna columna sensible', () => {
    // `toProofView` es la frontera y ya tiene su propio test de centinelas.
    // Aquí se comprueba que agrupar no reintroduce nada por otra vía.
    const json = JSON.stringify(toOrderPaymentView([intento()], [proof()], AHORA));

    for (const prohibido of [
      'storage_key',
      'customer_phone',
      'source_message_id',
      'media_sha256',
      'order_id',
      'duplicate_of_id',
    ]) {
      expect(json, prohibido).not.toContain(prohibido);
    }
  });

  it('el intento expone exactamente diez claves', () => {
    const [a] = toOrderPaymentView([intento()], [proof()], AHORA).attempts;

    expect(Object.keys(a).sort()).toEqual([
      'attemptId',
      'duplicateCount',
      'evidenceState',
      'late',
      'openedAs',
      'openedAt',
      'proofCount',
      'proofs',
      'reviewStatus',
      'reviewedAt',
    ]);
  });
});
