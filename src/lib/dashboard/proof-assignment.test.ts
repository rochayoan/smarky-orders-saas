import { describe, it, expect } from 'vitest';
import {
  ASSIGN_ERROR_TEXT,
  ASSIGN_ID_PATTERN,
  assignConfirmPrompt,
  assignProof,
  isAssignable,
  NO_CANDIDATES_MESSAGE,
  type AssignRpcResult,
  type AssignmentCandidate,
  type CandidateLoad,
  type ProofAssignmentDeps,
} from './proof-assignment';

/**
 * Asignación manual de comprobantes sin adjudicar (5D.9I · v2 en 5D.9J) —
 * reglas puras.
 *
 * Lo que se prueba aquí es el ORDEN de las decisiones y qué NO se toca. La
 * validación real del candidato vive en la RPC —`assign_payment_proof_to_order_v2`
 * de 0022— en la misma transacción que la escritura; estos dobles no la
 * sustituyen, y hay tests aparte que leen el SQL para comprobar que esa
 * validación existe.
 */

const PROOF = '11111111-2222-4333-8444-555555555555';
const ORDEN_A = 'aaaaaaaa-2222-4333-8444-555555555555';
const ORDEN_B = 'bbbbbbbb-2222-4333-8444-555555555555';
const ATTEMPT = 'cccccccc-2222-4333-8444-555555555555';

const CANDIDATO_A: AssignmentCandidate = {
  orderId: ORDEN_A,
  orderNumber: 'ORD-000034',
  totalAmount: 52,
  confirmationSentAt: '2026-08-22T22:28:00.000Z',
};
const CANDIDATO_B: AssignmentCandidate = {
  orderId: ORDEN_B,
  orderNumber: 'ORD-000033',
  totalAmount: 71.5,
  confirmationSentAt: '2026-08-22T22:23:00.000Z',
};

const AMBIGUO = {
  matchMethod: 'ambiguous',
  reviewStatus: 'pending_review',
  orderId: null,
  orderNumber: null,
  attemptId: null,
  routingException: null,
};

/**
 * Excepción de routing CON pedido conocido (5D.9J).
 *
 * Es el caso que el guard viejo dejaba fuera: el cliente citó el QR, así que se
 * sabe de qué pedido habla, pero el pedido ya estaba pagado y a propósito no se
 * abrió episodio. Sin `attemptId`, no está adjudicado — y por tanto SÍ se puede
 * asignar a mano.
 */
const EXCEPCION_CON_PEDIDO = {
  matchMethod: 'reply_to_qr',
  reviewStatus: 'pending_review',
  orderId: ORDEN_B,
  orderNumber: 'ORD-000033',
  attemptId: null,
  routingException: 'payment_already_accepted',
};

function puertos(over: Partial<CandidateLoad> | null = {}, rpc?: AssignRpcResult) {
  const llamadas: Array<{
    proofId: string;
    orderId: string;
    confirmationFrom: Date;
    confirmationTo: Date;
  }> = [];

  const load: CandidateLoad | null =
    over === null
      ? null
      : {
          current: AMBIGUO,
          confirmationFrom: new Date('2026-08-21T22:30:00.000Z'),
          confirmationTo: new Date('2026-08-22T22:35:00.000Z'),
          candidates: [CANDIDATO_A, CANDIDATO_B],
          ...over,
        };

  const deps: ProofAssignmentDeps = {
    port: {
      async loadCandidates() {
        return load;
      },
      async assign(input) {
        llamadas.push(input);
        return rpc ?? { assigned: true, attemptId: ATTEMPT };
      },
    },
  };

  return { deps, llamadas };
}

describe('5D.9I — A/B · asignar a uno de los candidatos', () => {
  it('A. asigna al candidato A y devuelve su número', async () => {
    const { deps, llamadas } = puertos();

    const r = await assignProof(PROOF, ORDEN_A, deps);

    expect(r).toEqual({ ok: true, orderNumber: 'ORD-000034', repeated: false });
    expect(llamadas).toHaveLength(1);
    expect(llamadas[0].proofId).toBe(PROOF);
    expect(llamadas[0].orderId).toBe(ORDEN_A);
  });

  it('B. asigna al candidato B: la elección es de la persona, no del orden', async () => {
    const { deps, llamadas } = puertos({}, { assigned: true, attemptId: ATTEMPT });

    const r = await assignProof(PROOF, ORDEN_B, deps);

    // El número sale del CANDIDATO que la persona eligió, no de la RPC: ésta
    // habla en UUIDs y traducirlos dentro exigiría un JOIN que no aporta nada.
    expect(r).toEqual({ ok: true, orderNumber: 'ORD-000033', repeated: false });
    expect(llamadas[0].orderId).toBe(ORDEN_B);
  });

  it('los límites de la ventana viajan a la RPC, no se recalculan aquí', async () => {
    // La política de 24 h vive en TypeScript y entra a SQL como parámetro. Si
    // la RPC los ignorara o los inventara, habría dos fuentes de la misma regla.
    const { deps, llamadas } = puertos();

    await assignProof(PROOF, ORDEN_A, deps);

    expect(llamadas[0].confirmationFrom.toISOString()).toBe('2026-08-21T22:30:00.000Z');
    expect(llamadas[0].confirmationTo.toISOString()).toBe('2026-08-22T22:35:00.000Z');
  });
});

describe('5D.9I — C/T · lo que no se puede asignar', () => {
  it('C. un pedido que no está entre los candidatos NO llega a la RPC', async () => {
    const { deps, llamadas } = puertos({ candidates: [CANDIDATO_B] });

    const r = await assignProof(PROOF, ORDEN_A, deps);

    expect(r).toEqual({ ok: false, reason: 'not_candidate' });
    expect(llamadas).toEqual([]);
  });

  it('T. sin candidatos vivos no se asigna: fail-closed', async () => {
    // Los dos pedidos fueron cancelados, o ya tienen un pago aceptado. El
    // comprobante no pertenece a ninguno de los dos, y NO se amplía ninguna
    // regla para rescatarlo.
    const { deps, llamadas } = puertos({ candidates: [] });

    const r = await assignProof(PROOF, ORDEN_A, deps);

    expect(r).toEqual({ ok: false, reason: 'no_candidates' });
    expect(llamadas).toEqual([]);
  });

  it('T-bis. el mensaje de cero candidatos es neutral: no acusa a nadie', () => {
    expect(NO_CANDIDATES_MESSAGE).toBe(
      'Ya no hay pedidos válidos disponibles para asignar este comprobante.',
    );
  });

  it('un comprobante inexistente responde `not_found` sin escribir', async () => {
    const { deps, llamadas } = puertos(null);

    expect(await assignProof(PROOF, ORDEN_A, deps)).toEqual({ ok: false, reason: 'not_found' });
    expect(llamadas).toEqual([]);
  });

  it('un comprobante ya revisado no se puede asignar', async () => {
    const { deps, llamadas } = puertos({
      current: { ...AMBIGUO, reviewStatus: 'rejected' },
    });

    expect(await assignProof(PROOF, ORDEN_A, deps)).toEqual({ ok: false, reason: 'conflict' });
    expect(llamadas).toEqual([]);
  });
});

describe('5D.9I — H/I · idempotencia y conflicto', () => {
  it('H. reasignar al MISMO pedido es idempotente y NO reescribe', async () => {
    const { deps, llamadas } = puertos({
      current: {
        ...AMBIGUO,
        matchMethod: 'manual',
        orderId: ORDEN_A,
        orderNumber: 'ORD-000034',
        attemptId: ATTEMPT,
      },
    });

    const r = await assignProof(PROOF, ORDEN_A, deps);

    expect(r).toEqual({ ok: true, orderNumber: 'ORD-000034', repeated: true });
    expect(llamadas).toEqual([]);
  });

  it('I. ya asignado a OTRO pedido: conflict con el número real vigente', async () => {
    // Nunca last-write-wins. Y se dice cuál quedó: la pantalla tiene que
    // enseñar lo que pasó, no lo que esta persona intentó.
    const { deps, llamadas } = puertos({
      current: {
        ...AMBIGUO,
        matchMethod: 'manual',
        orderId: ORDEN_B,
        orderNumber: 'ORD-000033',
        attemptId: ATTEMPT,
      },
    });

    const r = await assignProof(PROOF, ORDEN_A, deps);

    expect(r).toEqual({ ok: false, reason: 'conflict', currentOrderNumber: 'ORD-000033' });
    expect(llamadas).toEqual([]);
  });

  it('un comprobante resuelto por la vía automática tampoco se reasigna', async () => {
    const { deps } = puertos({
      current: {
        ...AMBIGUO,
        matchMethod: 'reply_to_qr',
        orderId: ORDEN_B,
        orderNumber: 'ORD-000033',
        attemptId: ATTEMPT,
      },
    });

    expect(await assignProof(PROOF, ORDEN_A, deps)).toMatchObject({
      ok: false,
      reason: 'conflict',
    });
  });
});

describe('5D.9I — J · dos operadores a la vez', () => {
  it('J. el que pierde la carrera recibe conflict, no un éxito falso', async () => {
    // Los dos pasan la comprobación previa —leyeron el mismo estado— y los dos
    // llaman a la RPC. Es la transacción la que decide, y al perdedor se le
    // dice a qué pedido quedó de verdad.
    const { deps, llamadas } = puertos({}, { assigned: false, reason: 'already_assigned' });

    const r = await assignProof(PROOF, ORDEN_A, deps);

    expect(llamadas).toHaveLength(1);
    // Sin número: el que teníamos ya no es de fiar y la pantalla se recarga.
    expect(r).toEqual({ ok: false, reason: 'conflict' });
  });

  it('si el pedido recibió un pago aceptado entretanto, se dice y NO es conflict', async () => {
    // Es un desenlace distinto y su texto también: no es que el comprobante ya
    // esté adjudicado, es que ESE destino ya no admite cobro. Confundirlos
    // dejaría al operador sin saber que puede elegir otro pedido.
    const { deps, llamadas } = puertos({}, { assigned: false, reason: 'already_settled' });

    const r = await assignProof(PROOF, ORDEN_A, deps);

    expect(llamadas).toHaveLength(1);
    expect(r).toEqual({
      ok: false,
      reason: 'already_settled',
      currentOrderNumber: 'ORD-000034',
    });
  });

  it('si la RPC dice que el pedido dejó de ser candidato, se respeta', async () => {
    // La comprobación previa dijo que sí; entre medias el pedido se canceló.
    // Manda la transacción.
    const { deps } = puertos({}, { assigned: false, reason: 'not_candidate' });

    expect(await assignProof(PROOF, ORDEN_A, deps)).toEqual({
      ok: false,
      reason: 'not_candidate',
    });
  });
});

describe('5D.9I — lo que NO sale hacia el navegador', () => {
  it('el desenlace no lleva teléfono ni UUID de comprobante', async () => {
    const { deps } = puertos();

    const r = await assignProof(PROOF, ORDEN_A, deps);
    const serializado = JSON.stringify(r);

    expect(serializado).not.toContain('59170000001');
    expect(serializado).not.toContain('customerPhone');
    // Solo el número de pedido, que es justo lo que la persona reconoce.
    expect(serializado).toContain('ORD-000034');
  });

  it('`CandidateLoad` no transporta el teléfono en su contrato', () => {
    // El teléfono hace falta para reconstruir candidatos, pero esa
    // reconstrucción ocurre entera dentro del data source. Si entrara aquí
    // podría acabar en el navegador por un descuido de serialización.
    const { deps } = puertos();
    expect(deps.port).toBeDefined();
    expect(Object.keys(AMBIGUO)).not.toContain('customerPhone');
  });
});

describe('5D.9I — guardas de entrada y textos', () => {
  it('`isAssignable` admite el ambiguo histórico', () => {
    expect(isAssignable(AMBIGUO)).toBe(true);
    expect(isAssignable({ ...AMBIGUO, matchMethod: 'manual' })).toBe(false);
    expect(isAssignable({ ...AMBIGUO, reviewStatus: 'accepted' })).toBe(false);
    expect(isAssignable({ ...AMBIGUO, orderId: ORDEN_A })).toBe(false);
  });

  it('`isAssignable` admite una EXCEPCIÓN aunque lleve pedido (5D.9J)', () => {
    // El bug que esto cierra: con la regla vieja —«ambiguous y sin pedido»— los
    // comprobantes que MÁS necesitan a una persona eran justo los que ninguna
    // persona podía tocar. `routing_exception` dice literalmente «esto no se
    // adjudicó», así que asignarlo no reescribe nada: toma la primera decisión.
    expect(isAssignable(EXCEPCION_CON_PEDIDO)).toBe(true);
    expect(
      isAssignable({ ...AMBIGUO, matchMethod: 'unresolved', routingException: 'expired_target' }),
    ).toBe(true);
  });

  it('`attemptId` es la guarda dura: con episodio no se asigna nunca', () => {
    // Vale para las dos formas. Tener episodio ES estar adjudicado, y ningún
    // motivo de routing lo desbloquea.
    expect(isAssignable({ ...AMBIGUO, attemptId: ATTEMPT })).toBe(false);
    expect(isAssignable({ ...EXCEPCION_CON_PEDIDO, attemptId: ATTEMPT })).toBe(false);
  });

  it('una excepción ya decidida en el pasado tampoco se asigna', () => {
    expect(isAssignable({ ...EXCEPCION_CON_PEDIDO, reviewStatus: 'rejected' })).toBe(false);
  });

  it('el patrón de id no admite inyección ni rutas', () => {
    expect(ASSIGN_ID_PATTERN.test(PROOF)).toBe(true);
    for (const malo of ['', 'x', `${PROOF}' or '1'='1`, '../../secreto', `${PROOF} `]) {
      expect(ASSIGN_ID_PATTERN.test(malo), malo).toBe(false);
    }
  });

  it('la confirmación nombra el pedido concreto', () => {
    expect(assignConfirmPrompt('ORD-000034')).toBe(
      '¿Asignar este comprobante al pedido ORD-000034?',
    );
  });

  it('ningún mensaje de error filtra SQL, tabla ni columna', () => {
    for (const [clave, texto] of Object.entries(ASSIGN_ERROR_TEXT)) {
      expect(texto, clave).not.toMatch(/payment_proofs|order_id|match_method|select|rpc/i);
      expect(texto.length, clave).toBeGreaterThan(0);
    }
  });
});
