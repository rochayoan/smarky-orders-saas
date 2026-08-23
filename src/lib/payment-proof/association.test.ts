import { describe, it, expect } from 'vitest';
import {
  CLOSED_ORDER_STATUSES,
  QR_AUTO_MATCH_WINDOW_MS,
  QR_DISCOVERY_WINDOW_MS,
  QR_MATCH_FUTURE_SKEW_MS,
  resolveAssociation,
  structuralCandidates,
  type AssociationInput,
  type OrderCandidate,
  type PriorSameFile,
} from './association';
import { ORDER_STATUSES } from '@/types/database';

/**
 * ROUTING DE COMPROBANTES — la tabla de decisión de 5D.9J.
 *
 * Cada `it` de la primera sección es una fila de la tabla congelada. Están
 * escritos como escenarios y no como pruebas de función porque lo que hay que
 * poder auditar dentro de seis meses no es «qué devuelve este método», sino
 * «qué pasa cuando un cliente hace esto».
 */

const TELEFONO = '59171234567';
const OTRO_TELEFONO = '59179999999';
const AHORA = new Date('2026-08-21T18:00:00.000Z');
const WAMID_QR = 'wamid.QR_DEL_PEDIDO_A';
const WAMID_QR_B = 'wamid.QR_DEL_PEDIDO_B';

const HORA = 60 * 60 * 1000;

function pedido(over: Partial<OrderCandidate> = {}): OrderCandidate {
  return {
    orderId: 'order-a',
    customerPhone: TELEFONO,
    paymentMethod: 'qr',
    status: 'confirmed',
    confirmationExternalMessageId: WAMID_QR,
    // Una hora antes: dentro de la ventana AUTOMÁTICA, sin rozar ningún borde.
    confirmationSentAt: new Date(AHORA.getTime() - HORA),
    hasAcceptedProof: false,
    ...over,
  };
}

function entrada(over: Partial<AssociationInput> = {}): AssociationInput {
  return {
    customerPhone: TELEFONO,
    contextMessageId: null,
    receivedAt: AHORA,
    orders: [pedido()],
    ...over,
  };
}

/** Un pedido cuyo QR se envió hace `horas`. */
function pedidoDeHace(horas: number, over: Partial<OrderCandidate> = {}): OrderCandidate {
  return pedido({ confirmationSentAt: new Date(AHORA.getTime() - horas * HORA), ...over });
}

function original(over: Partial<PriorSameFile> = {}): PriorSameFile {
  return {
    proofId: 'proof-original',
    orderId: 'order-a',
    attemptId: 'attempt-1',
    receivedAt: new Date(AHORA.getTime() - 5 * 60 * 1000),
    ...over,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// LA TABLA CONGELADA
// ═══════════════════════════════════════════════════════════════════════════

describe('5D.9J — tabla de routing', () => {
  it('A · pedido pagado + MISMO archivo → duplicate, hereda el episodio', () => {
    const res = resolveAssociation(
      entrada({
        orders: [pedido({ hasAcceptedProof: true })],
        priorSameFile: [original()],
      }),
    );

    expect(res.match).toBe('duplicate');
    expect(res.orderId).toBe('order-a');
    expect(res.duplicateOfProofId).toBe('proof-original');
    expect(res.routingException).toBeNull();
  });

  it('B · pedido pagado + archivo DISTINTO + reply exacto → conserva identidad, sin episodio', () => {
    const res = resolveAssociation(
      entrada({
        contextMessageId: WAMID_QR,
        orders: [pedido({ hasAcceptedProof: true })],
      }),
    );

    expect(res.match).toBe('reply_to_qr');
    // La identidad NO se tira: el cliente la afirmó y es la señal más fuerte.
    expect(res.orderId).toBe('order-a');
    expect(res.routingException).toBe('payment_already_accepted');
  });

  it('C · pedido pagado + archivo DISTINTO + SIN reply → excepción, nunca no_match silencioso', () => {
    const res = resolveAssociation(entrada({ orders: [pedido({ hasAcceptedProof: true })] }));

    expect(res.match).toBe('unresolved');
    expect(res.routingException).toBe('payment_already_accepted');
    // Sin reply no hay identidad que conservar: adjudicar aquí sería inventar.
    expect(res.orderId).toBeNull();
  });

  it('D · pedido pagado + QR NUEVO de otro pedido → el nuevo es el destino', () => {
    const res = resolveAssociation(
      entrada({
        orders: [
          pedido({ hasAcceptedProof: true }),
          pedido({
            orderId: 'order-b',
            confirmationExternalMessageId: WAMID_QR_B,
            confirmationSentAt: new Date(AHORA.getTime() - 10 * 60 * 1000),
          }),
        ],
      }),
    );

    expect(res.match).toBe('single_open_qr_order');
    expect(res.orderId).toBe('order-b');
  });

  it('E · rechazado previo + archivo nuevo DENTRO de plazo → intento normal', () => {
    // Los intentos rechazados no viajan en `OrderCandidate`: no cierran el
    // pedido y por tanto no cambian nada del veredicto. Lo que se comprueba es
    // justamente eso — un pedido con rechazos se ve igual que uno sin ellos.
    const res = resolveAssociation(entrada({ contextMessageId: WAMID_QR }));

    expect(res.match).toBe('reply_to_qr');
    expect(res.openedAs).toBe('normal');
  });

  it('F · rechazado previo + reply exacto FUERA de plazo → intento late', () => {
    const res = resolveAssociation(
      entrada({ contextMessageId: WAMID_QR, orders: [pedidoDeHace(5)] }),
    );

    expect(res.match).toBe('reply_to_qr');
    expect(res.orderId).toBe('order-a');
    // Rechazar no reenvía el QR ni reinicia su reloj.
    expect(res.openedAs).toBe('late');
  });

  it('G · reply a pedido pagado persiste con candidate_count estructural 0', () => {
    const res = resolveAssociation(
      entrada({
        contextMessageId: WAMID_QR,
        // Pagado Y fuera de la ventana automática: cero candidatos estructurales.
        orders: [pedidoDeHace(10, { hasAcceptedProof: true })],
      }),
    );

    expect(res.match).toBe('reply_to_qr');
    expect(res.orderId).toBe('order-a');
    expect(res.routingException).toBe('payment_already_accepted');
    // El 1 es LITERAL, no un conteo: significa «una respuesta exacta casó».
    // 0021 no le pone condición numérica justamente por esto.
    expect(res.candidateCount).toBe(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LAS DOS VENTANAS
// ═══════════════════════════════════════════════════════════════════════════

describe('5D.9J — descubrimiento 24 h vs auto-match 4 h', () => {
  it('las dos ventanas son las aprobadas y no se confunden', () => {
    expect(QR_AUTO_MATCH_WINDOW_MS).toBe(4 * HORA);
    expect(QR_DISCOVERY_WINDOW_MS).toBe(24 * HORA);
    expect(QR_AUTO_MATCH_WINDOW_MS).toBeLessThan(QR_DISCOVERY_WINDOW_MS);
  });

  it('dentro de 4 h asocia sola', () => {
    expect(resolveAssociation(entrada({ orders: [pedidoDeHace(3)] })).match).toBe(
      'single_open_qr_order',
    );
  });

  it('el borde exacto de 4 h todavía asocia', () => {
    const justo = pedido({
      confirmationSentAt: new Date(AHORA.getTime() - QR_AUTO_MATCH_WINDOW_MS),
    });
    expect(resolveAssociation(entrada({ orders: [justo] })).match).toBe('single_open_qr_order');
  });

  it('un milisegundo después de 4 h ya NO asocia sola: expired_target', () => {
    const pasado = pedido({
      confirmationSentAt: new Date(AHORA.getTime() - QR_AUTO_MATCH_WINDOW_MS - 1),
    });
    const res = resolveAssociation(entrada({ orders: [pasado] }));

    expect(res.match).toBe('unresolved');
    expect(res.routingException).toBe('expired_target');
  });

  it('entre 4 h y 24 h: se descubre, se conserva, NO se adjudica', () => {
    for (const horas of [5, 12, 23]) {
      const res = resolveAssociation(entrada({ orders: [pedidoDeHace(horas)] }));
      expect(res.match, `${horas} h`).toBe('unresolved');
      expect(res.routingException, `${horas} h`).toBe('expired_target');
    }
  });

  it('el borde exacto de 24 h sigue descubriéndose', () => {
    const justo = pedido({
      confirmationSentAt: new Date(AHORA.getTime() - QR_DISCOVERY_WINDOW_MS),
    });
    expect(resolveAssociation(entrada({ orders: [justo] })).routingException).toBe(
      'expired_target',
    );
  });

  it('más allá de 24 h no se descubre nada: no_match de verdad', () => {
    const viejo = pedido({
      confirmationSentAt: new Date(AHORA.getTime() - QR_DISCOVERY_WINDOW_MS - 1),
    });
    const res = resolveAssociation(entrada({ orders: [viejo] }));

    expect(res.match).toBe('no_match');
    expect(res.routingException).toBeNull();
  });

  it('más allá de 24 h el reply exacto SIGUE asociando: el nivel 1 no caduca', () => {
    const antiquisimo = pedido({
      confirmationSentAt: new Date(AHORA.getTime() - 30 * 24 * HORA),
    });
    const res = resolveAssociation(
      entrada({ contextMessageId: WAMID_QR, orders: [antiquisimo] }),
    );

    expect(res.match).toBe('reply_to_qr');
    expect(res.openedAs).toBe('late');
  });

  it('el desfase de relojes se tolera acotado, igual que antes', () => {
    const futuro = (ms: number) =>
      entrada({ orders: [pedido({ confirmationSentAt: new Date(AHORA.getTime() + ms) })] });

    expect(resolveAssociation(futuro(QR_MATCH_FUTURE_SKEW_MS)).match).toBe(
      'single_open_qr_order',
    );
    // Más allá del skew ya no es desfase: es un dato corrupto, y no se descubre.
    expect(resolveAssociation(futuro(QR_MATCH_FUTURE_SKEW_MS + 1)).match).toBe('no_match');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// DUPLICADOS Y CONFLICTO DE SEÑALES
// ═══════════════════════════════════════════════════════════════════════════

describe('5D.9J — nivel 0: el mismo archivo otra vez', () => {
  it('hereda el episodio del original y no consume otro pedido', () => {
    const res = resolveAssociation(
      entrada({
        orders: [pedido({ orderId: 'order-b', confirmationExternalMessageId: WAMID_QR_B })],
        priorSameFile: [original()],
      }),
    );

    // Sin el nivel 0, el nivel 2 lo habría adjudicado a `order-b`: el mismo
    // comprobante pagando dos pedidos.
    expect(res.match).toBe('duplicate');
    expect(res.orderId).toBe('order-a');
  });

  it('un original SIN episodio no puede prestar lo que no tiene', () => {
    const res = resolveAssociation(
      entrada({ priorSameFile: [original({ attemptId: null })] }),
    );

    expect(res.match).toBe('single_open_qr_order');
    expect(res.duplicateOfProofId).toBeNull();
  });

  it('el sha dice un pedido y el reply dice otro → signal_conflict, sin adjudicar', () => {
    const res = resolveAssociation(
      entrada({
        contextMessageId: WAMID_QR_B,
        orders: [
          pedido(),
          pedido({ orderId: 'order-b', confirmationExternalMessageId: WAMID_QR_B }),
        ],
        priorSameFile: [original({ orderId: 'order-a' })],
      }),
    );

    expect(res.match).toBe('unresolved');
    expect(res.routingException).toBe('signal_conflict');
    expect(res.orderId).toBeNull();
  });

  it('sha y reply de acuerdo → duplicate, sin conflicto', () => {
    const res = resolveAssociation(
      entrada({ contextMessageId: WAMID_QR, priorSameFile: [original({ orderId: 'order-a' })] }),
    );

    expect(res.match).toBe('duplicate');
    expect(res.orderId).toBe('order-a');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// MOTIVOS DE EXCEPCIÓN
// ═══════════════════════════════════════════════════════════════════════════

describe('5D.9J — por qué no se adjudicó', () => {
  it('pedido cerrado dentro de plazo → closed_order', () => {
    for (const status of CLOSED_ORDER_STATUSES) {
      const res = resolveAssociation(entrada({ orders: [pedido({ status })] }));
      expect(res.match, status).toBe('unresolved');
      expect(res.routingException, status).toBe('closed_order');
    }
  });

  it('la pregunta es «¿había algo que todavía se pudiera pagar?»', () => {
    // ORD-A pagado hace 20 h, ORD-B abierto hace 6 h. El cliente casi seguro
    // pagaba B: decir «ya está pagado» sería hablar del pedido equivocado.
    const res = resolveAssociation(
      entrada({
        orders: [
          pedidoDeHace(20, { hasAcceptedProof: true }),
          pedidoDeHace(6, { orderId: 'order-b', confirmationExternalMessageId: WAMID_QR_B }),
        ],
      }),
    );

    expect(res.routingException).toBe('expired_target');
  });

  it('un pedido pagado Y tardío no cuenta como «solo tarde»', () => {
    const res = resolveAssociation(
      entrada({ orders: [pedidoDeHace(20, { hasAcceptedProof: true })] }),
    );
    expect(res.routingException).toBe('payment_already_accepted');
  });

  it('nada nuestro en 24 h → no se captura: no se capturan comprobantes globalmente', () => {
    expect(resolveAssociation(entrada({ orders: [] })).match).toBe('no_match');
    expect(
      resolveAssociation(entrada({ orders: [pedido({ customerPhone: OTRO_TELEFONO })] })).match,
    ).toBe('no_match');
    expect(
      resolveAssociation(entrada({ orders: [pedido({ paymentMethod: 'cash' })] })).match,
    ).toBe('no_match');
    expect(
      resolveAssociation(entrada({ orders: [pedido({ confirmationSentAt: null })] })).match,
    ).toBe('no_match');
  });

  it('un `unresolved` NUNCA sale sin motivo', () => {
    const casos: AssociationInput[] = [
      entrada({ orders: [pedido({ hasAcceptedProof: true })] }),
      entrada({ orders: [pedido({ status: 'cancelled' })] }),
      entrada({ orders: [pedidoDeHace(10)] }),
    ];

    for (const caso of casos) {
      const res = resolveAssociation(caso);
      expect(res.match).toBe('unresolved');
      expect(res.routingException).not.toBeNull();
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// VARIOS CANDIDATOS
// ═══════════════════════════════════════════════════════════════════════════

describe('5D.9J — varios QR abiertos dentro de la ventana automática', () => {
  const a = pedidoDeHace(3, { orderId: 'order-a' });
  const b = pedidoDeHace(1, {
    orderId: 'order-b',
    confirmationExternalMessageId: WAMID_QR_B,
  });

  it('gana la confirmación MÁS RECIENTE, no la creación del pedido', () => {
    const res = resolveAssociation(entrada({ orders: [a, b] }));

    expect(res.match).toBe('current_qr_order');
    expect(res.orderId).toBe('order-b');
    expect(res.candidateCount).toBe(2);
  });

  it('el orden de entrada no cambia el veredicto', () => {
    expect(resolveAssociation(entrada({ orders: [a, b] }))).toEqual(
      resolveAssociation(entrada({ orders: [b, a] })),
    );
  });

  it('un empate exacto se resuelve por orderId, nunca al azar', () => {
    const mismoInstante = new Date(AHORA.getTime() - HORA);
    const x = pedido({ orderId: 'order-x', confirmationSentAt: mismoInstante });
    const y = pedido({
      orderId: 'order-y',
      confirmationExternalMessageId: WAMID_QR_B,
      confirmationSentAt: mismoInstante,
    });

    expect(resolveAssociation(entrada({ orders: [x, y] })).orderId).toBe('order-x');
    expect(resolveAssociation(entrada({ orders: [y, x] })).orderId).toBe('order-x');
  });

  it('el reply exacto GANA sobre cualquier cantidad de candidatos', () => {
    const res = resolveAssociation(entrada({ contextMessageId: WAMID_QR, orders: [a, b] }));

    expect(res.match).toBe('reply_to_qr');
    expect(res.orderId).toBe('order-a');
  });

  it('el resolver ya NO produce `ambiguous`: elige, o dice por qué no', () => {
    const res = resolveAssociation(entrada({ orders: [a, b] }));
    expect(res.match).not.toBe('ambiguous');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// INVARIANTES DE FORMA
// ═══════════════════════════════════════════════════════════════════════════

describe('5D.9J — coherencia con los CHECK de 0020/0021', () => {
  const escenarios: Array<[string, AssociationInput]> = [
    ['reply', entrada({ contextMessageId: WAMID_QR })],
    ['reply a pagado', entrada({ contextMessageId: WAMID_QR, orders: [pedido({ hasAcceptedProof: true })] })],
    ['único', entrada()],
    ['varios', entrada({ orders: [pedidoDeHace(3), pedidoDeHace(1, { orderId: 'order-b', confirmationExternalMessageId: WAMID_QR_B })] })],
    ['duplicado', entrada({ priorSameFile: [original()] })],
    ['tardío', entrada({ orders: [pedidoDeHace(10)] })],
    ['cerrado', entrada({ orders: [pedido({ status: 'cancelled' })] })],
    ['nada', entrada({ orders: [] })],
  ];

  it('una excepción NUNCA viaja con un `duplicate`', () => {
    for (const [nombre, caso] of escenarios) {
      const res = resolveAssociation(caso);
      if (res.match === 'duplicate') expect(res.routingException, nombre).toBeNull();
    }
  });

  it('`unresolved` y `no_match` nunca traen pedido', () => {
    for (const [nombre, caso] of escenarios) {
      const res = resolveAssociation(caso);
      if (res.match === 'unresolved' || res.match === 'no_match') {
        expect(res.orderId, nombre).toBeNull();
      }
    }
  });

  it('todo lo que adjudica trae pedido y apertura', () => {
    for (const [nombre, caso] of escenarios) {
      const res = resolveAssociation(caso);
      if (res.match !== 'unresolved' && res.match !== 'no_match') {
        expect(res.orderId, nombre).not.toBeNull();
        expect(res.openedAs, nombre).not.toBeNull();
      }
    }
  });

  it('`single_open_qr_order` siempre reporta EXACTAMENTE 1, como exige 0021', () => {
    const res = resolveAssociation(entrada());
    expect(res.match).toBe('single_open_qr_order');
    expect(res.candidateCount).toBe(1);
  });

  it('`current_qr_order` siempre reporta >= 2, como exige 0021', () => {
    const res = resolveAssociation(
      entrada({
        orders: [
          pedidoDeHace(3),
          pedidoDeHace(1, { orderId: 'order-b', confirmationExternalMessageId: WAMID_QR_B }),
        ],
      }),
    );
    expect(res.match).toBe('current_qr_order');
    expect(res.candidateCount).toBeGreaterThanOrEqual(2);
  });

  it('es PURO: la misma entrada da la misma salida, y no muta nada', () => {
    const input = entrada({
      orders: [pedidoDeHace(3), pedidoDeHace(1, { orderId: 'order-b' })],
    });
    const copia = JSON.stringify(input.orders);

    expect(resolveAssociation(input)).toEqual(resolveAssociation(input));
    expect(JSON.stringify(input.orders)).toBe(copia);
  });

  it('sin instante del proveedor no se baja al nivel 2, y no se cae a Date.now()', () => {
    const res = resolveAssociation(entrada({ receivedAt: null }));
    expect(res.match).toBe('no_match');
  });

  it('sin instante del proveedor el reply SÍ funciona: no depende de ningún reloj', () => {
    const res = resolveAssociation(
      entrada({ receivedAt: null, contextMessageId: WAMID_QR }),
    );
    expect(res.match).toBe('reply_to_qr');
    // Sin edad medible no se puede afirmar que llegó tarde.
    expect(res.openedAs).toBe('normal');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LA LISTA QUE VE LA PERSONA
// ═══════════════════════════════════════════════════════════════════════════

describe('5D.9I/5D.9J — `structuralCandidates` para la asignación manual', () => {
  it('usa la ventana de DESCUBRIMIENTO, no la automática', () => {
    // Es la diferencia entre las dos ventanas: el automatismo no se fía de un
    // QR de hace seis horas, pero quien resuelve la excepción a mano necesita
    // verlo — es justo el pedido que está intentando cobrar.
    const tardio = pedidoDeHace(6);

    expect(resolveAssociation(entrada({ orders: [tardio] })).routingException).toBe(
      'expired_target',
    );
    expect(structuralCandidates(entrada({ orders: [tardio] }))).toHaveLength(1);
  });

  it('nunca ofrece un pedido ya pagado: sería ofrecer cobrar dos veces', () => {
    const pagado = pedido({ orderId: 'order-b', hasAcceptedProof: true });
    expect(
      structuralCandidates(entrada({ orders: [pedido(), pagado] })).map((c) => c.orderId),
    ).toEqual(['order-a']);
  });

  it('nunca ofrece un pedido cerrado', () => {
    for (const status of CLOSED_ORDER_STATUSES) {
      const cerrado = pedido({ orderId: 'order-b', status });
      expect(
        structuralCandidates(entrada({ orders: [pedido(), cerrado] })).map((c) => c.orderId),
      ).toEqual(['order-a']);
    }
  });

  it('ofrece todos los estados abiertos', () => {
    const abiertos = ORDER_STATUSES.filter((s) => !CLOSED_ORDER_STATUSES.includes(s));
    for (const status of abiertos) {
      expect(structuralCandidates(entrada({ orders: [pedido({ status })] })), status).toHaveLength(
        1,
      );
    }
  });

  it('excluye otro teléfono, otro método de pago y sin QR', () => {
    expect(
      structuralCandidates(entrada({ orders: [pedido({ customerPhone: OTRO_TELEFONO })] })),
    ).toEqual([]);
    expect(
      structuralCandidates(entrada({ orders: [pedido({ paymentMethod: 'cash' })] })),
    ).toEqual([]);
    expect(
      structuralCandidates(entrada({ orders: [pedido({ confirmationSentAt: null })] })),
    ).toEqual([]);
  });

  it('se reconstruye con el `receivedAt` del comprobante, nunca con el de ahora', () => {
    const anteayer = new Date(AHORA.getTime() - 48 * HORA);
    const viejo = pedido({ confirmationSentAt: new Date(anteayer.getTime() - HORA) });

    // Con SU reloj, el candidato existe; con el de hoy, la bandeja sería una
    // trampa sin salida.
    expect(structuralCandidates(entrada({ receivedAt: anteayer, orders: [viejo] }))).toHaveLength(
      1,
    );
    expect(structuralCandidates(entrada({ receivedAt: AHORA, orders: [viejo] }))).toEqual([]);
  });

  it('sin reloj de evento no hay ventana que medir', () => {
    expect(structuralCandidates(entrada({ receivedAt: null }))).toEqual([]);
  });
});
