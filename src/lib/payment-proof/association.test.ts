import { describe, it, expect } from 'vitest';
import {
  CLOSED_ORDER_STATUSES,
  QR_MATCH_FUTURE_SKEW_MS,
  QR_MATCH_WINDOW_MS,
  resolveAssociation,
  structuralCandidates,
  type AssociationInput,
  type OrderCandidate,
} from './association';
import { ORDER_STATUSES } from '@/types/database';

const TELEFONO = '59171234567';
const OTRO_TELEFONO = '59179999999';
const AHORA = new Date('2026-08-21T18:00:00.000Z');
const WAMID_QR = 'wamid.QR_DEL_PEDIDO_A';

function pedido(over: Partial<OrderCandidate> = {}): OrderCandidate {
  return {
    orderId: 'order-a',
    customerPhone: TELEFONO,
    paymentMethod: 'qr',
    status: 'confirmed',
    confirmationExternalMessageId: WAMID_QR,
    // Una hora antes: dentro de la ventana, sin rozar ningún borde.
    confirmationSentAt: new Date(AHORA.getTime() - 60 * 60 * 1000),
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

describe('NIVEL 1 — respuesta exacta al QR', () => {
  it('asocia por igualdad exacta de WAMID', () => {
    const res = resolveAssociation(entrada({ contextMessageId: WAMID_QR }));

    expect(res).toEqual({ match: 'reply_to_qr', orderId: 'order-a', candidateCount: 1 });
  });

  it('exige además el mismo teléfono y payment_method=qr', () => {
    expect(
      resolveAssociation(
        entrada({
          contextMessageId: WAMID_QR,
          orders: [pedido({ customerPhone: OTRO_TELEFONO })],
        }),
      ).match,
    ).toBe('no_match');

    expect(
      resolveAssociation(
        entrada({ contextMessageId: WAMID_QR, orders: [pedido({ paymentMethod: 'cash' })] }),
      ).match,
    ).toBe('no_match');
  });

  it('la igualdad es EXACTA: parecerse no cuenta', () => {
    const casi = [
      `${WAMID_QR}X`,
      WAMID_QR.slice(0, -1),
      WAMID_QR.toUpperCase(),
      ` ${WAMID_QR}`,
    ];

    for (const contextMessageId of casi) {
      expect(resolveAssociation(entrada({ contextMessageId })).match).not.toBe('reply_to_qr');
    }
  });

  describe('un reply exacto NO caduca ni se filtra', () => {
    // Los cuatro casos que un filtro descartaría son justo los que hay que ver:
    // son problemas reales de dinero.

    it('pago tardío: tres días después del QR', () => {
      const res = resolveAssociation(
        entrada({
          contextMessageId: WAMID_QR,
          orders: [
            pedido({
              confirmationSentAt: new Date(AHORA.getTime() - 3 * 24 * 60 * 60 * 1000),
            }),
          ],
        }),
      );

      expect(res).toEqual({ match: 'reply_to_qr', orderId: 'order-a', candidateCount: 1 });
    });

    it('pedido ya entregado', () => {
      expect(
        resolveAssociation(
          entrada({ contextMessageId: WAMID_QR, orders: [pedido({ status: 'delivered' })] }),
        ).match,
      ).toBe('reply_to_qr');
    });

    it('pedido cancelado — probablemente hay que devolverle el dinero', () => {
      expect(
        resolveAssociation(
          entrada({ contextMessageId: WAMID_QR, orders: [pedido({ status: 'cancelled' })] }),
        ).match,
      ).toBe('reply_to_qr');
    });

    it('ya existe otro comprobante aceptado — pago duplicado', () => {
      expect(
        resolveAssociation(
          entrada({ contextMessageId: WAMID_QR, orders: [pedido({ hasAcceptedProof: true })] }),
        ).match,
      ).toBe('reply_to_qr');
    });

    it('un sent_at MUY futuro tampoco lo invalida: la ventana no es del nivel 1', () => {
      // El mismo dato que en el nivel 2 descartaría el pedido por corrupto aquí
      // no cambia nada: la afirmación del cliente no depende de ningún reloj.
      expect(
        resolveAssociation(
          entrada({
            contextMessageId: WAMID_QR,
            orders: [
              pedido({
                confirmationSentAt: new Date(AHORA.getTime() + 365 * 24 * 60 * 60 * 1000),
              }),
            ],
          }),
        ).match,
      ).toBe('reply_to_qr');
    });

    it('los cuatro problemas a la vez siguen asociando', () => {
      expect(
        resolveAssociation(
          entrada({
            contextMessageId: WAMID_QR,
            orders: [
              pedido({
                status: 'cancelled',
                hasAcceptedProof: true,
                confirmationSentAt: new Date(AHORA.getTime() - 30 * 24 * 60 * 60 * 1000),
              }),
            ],
          }),
        ).match,
      ).toBe('reply_to_qr');
    });
  });

  it('un context que no corresponde a ningún QR cae al nivel estructural', () => {
    // Responder a la foto del menú no dice nada sobre qué se está pagando.
    const res = resolveAssociation(entrada({ contextMessageId: 'wamid.OTRA_COSA' }));

    expect(res).toEqual({
      match: 'single_open_qr_order',
      orderId: 'order-a',
      candidateCount: 1,
    });
  });

  it('un context que no corresponde y sin candidatos: no_match, sin inventar', () => {
    const res = resolveAssociation(
      entrada({ contextMessageId: 'wamid.OTRA_COSA', orders: [pedido({ status: 'cancelled' })] }),
    );

    expect(res).toEqual({ match: 'no_match', orderId: null, candidateCount: 0 });
  });

  it('dos pedidos con el MISMO wamid de QR: no elige, baja a estructural', () => {
    // No debería poder ocurrir. Si ocurriera sería una contradicción de datos, y
    // elegir uno sería inventarse cuál.
    const res = resolveAssociation(
      entrada({
        contextMessageId: WAMID_QR,
        orders: [pedido({ orderId: 'a' }), pedido({ orderId: 'b' })],
      }),
    );

    expect(res.match).toBe('ambiguous');
    expect(res.orderId).toBeNull();
    expect(res.candidateCount).toBe(2);
  });
});

describe('NIVEL 2 — candidatos estructurales', () => {
  it('un solo pedido compatible', () => {
    expect(resolveAssociation(entrada())).toEqual({
      match: 'single_open_qr_order',
      orderId: 'order-a',
      candidateCount: 1,
    });
  });

  it('descarta pago en efectivo', () => {
    expect(
      resolveAssociation(entrada({ orders: [pedido({ paymentMethod: 'cash' })] })).match,
    ).toBe('no_match');
  });

  it('descarta otro teléfono', () => {
    expect(
      resolveAssociation(entrada({ orders: [pedido({ customerPhone: OTRO_TELEFONO })] })).match,
    ).toBe('no_match');
  });

  it('descarta si la confirmación nunca se envió', () => {
    // Sin `sent_at` no hubo QR que el cliente pudiera pagar.
    expect(
      resolveAssociation(entrada({ orders: [pedido({ confirmationSentAt: null })] })).match,
    ).toBe('no_match');
  });

  it('descarta si ya tiene un comprobante aceptado', () => {
    expect(
      resolveAssociation(entrada({ orders: [pedido({ hasAcceptedProof: true })] })).match,
    ).toBe('no_match');
  });

  describe('estados cerrados', () => {
    for (const status of CLOSED_ORDER_STATUSES) {
      it(`descarta ${status}`, () => {
        expect(resolveAssociation(entrada({ orders: [pedido({ status })] })).match).toBe(
          'no_match',
        );
      });
    }

    it('acepta todos los demás estados', () => {
      const abiertos = ORDER_STATUSES.filter((s) => !CLOSED_ORDER_STATUSES.includes(s));

      for (const status of abiertos) {
        expect(resolveAssociation(entrada({ orders: [pedido({ status })] })).match).toBe(
          'single_open_qr_order',
        );
      }
    });
  });

  describe('ventana de 24 horas', () => {
    function conEdad(ms: number) {
      return entrada({
        orders: [pedido({ confirmationSentAt: new Date(AHORA.getTime() - ms) })],
      });
    }

    it('justo en el borde de 24 h: DENTRO (inclusivo)', () => {
      expect(resolveAssociation(conEdad(QR_MATCH_WINDOW_MS)).match).toBe('single_open_qr_order');
    });

    it('un milisegundo más allá: FUERA', () => {
      expect(resolveAssociation(conEdad(QR_MATCH_WINDOW_MS + 1)).match).toBe('no_match');
    });

    it('un milisegundo antes del borde: dentro', () => {
      expect(resolveAssociation(conEdad(QR_MATCH_WINDOW_MS - 1)).match).toBe(
        'single_open_qr_order',
      );
    });

    it('recién enviado: dentro', () => {
      expect(resolveAssociation(conEdad(0)).match).toBe('single_open_qr_order');
    });

    it('la ventana son exactamente 24 horas', () => {
      expect(QR_MATCH_WINDOW_MS).toBe(86_400_000);
    });
  });

  describe('tolerancia al desfase de relojes — ACOTADA', () => {
    function conEdad(ms: number) {
      return entrada({
        orders: [pedido({ confirmationSentAt: new Date(AHORA.getTime() - ms) })],
      });
    }

    it('desfase de unos segundos: dentro', () => {
      // `sent_at` lo pone Postgres; `receivedAt` nace en el proveedor. Son dos
      // relojes distintos, y un candidato de más va a revisión humana mientras
      // que uno de menos hace que el archivo no se capture.
      expect(resolveAssociation(conEdad(-5_000)).match).toBe('single_open_qr_order');
    });

    it('exactamente el tope de desfase: DENTRO (inclusivo)', () => {
      expect(resolveAssociation(conEdad(-QR_MATCH_FUTURE_SKEW_MS)).match).toBe(
        'single_open_qr_order',
      );
    });

    it('un milisegundo más allá del tope: FUERA', () => {
      expect(resolveAssociation(conEdad(-QR_MATCH_FUTURE_SKEW_MS - 1)).match).toBe('no_match');
    });

    it('una hora en el futuro: FUERA — eso ya no es un reloj mal puesto', () => {
      expect(resolveAssociation(conEdad(-60 * 60 * 1000)).match).toBe('no_match');
    });

    it('un año en el futuro: FUERA', () => {
      expect(resolveAssociation(conEdad(-365 * 24 * 60 * 60 * 1000)).match).toBe('no_match');
    });

    it('el tope son cinco minutos', () => {
      expect(QR_MATCH_FUTURE_SKEW_MS).toBe(300_000);
    });

    it('la tolerancia futura es MUCHO menor que la ventana', () => {
      // Si se acercaran, el desfase dejaría de ser una corrección y pasaría a
      // ensanchar la ventana por el otro lado.
      expect(QR_MATCH_FUTURE_SKEW_MS).toBeLessThan(QR_MATCH_WINDOW_MS / 100);
    });
  });
});

describe('AMBIGUO — nunca se elige', () => {
  it('dos candidatos: ambiguous con el conteo real y sin order_id', () => {
    const res = resolveAssociation(
      entrada({
        orders: [
          pedido({ orderId: 'a', confirmationExternalMessageId: 'wamid.A' }),
          pedido({ orderId: 'b', confirmationExternalMessageId: 'wamid.B' }),
        ],
      }),
    );

    expect(res).toEqual({ match: 'ambiguous', orderId: null, candidateCount: 2 });
  });

  it('NO elige el más reciente', () => {
    const res = resolveAssociation(
      entrada({
        orders: [
          pedido({ orderId: 'viejo', confirmationSentAt: new Date(AHORA.getTime() - 60_000) }),
          pedido({ orderId: 'nuevo', confirmationSentAt: new Date(AHORA.getTime() - 1_000) }),
        ],
      }),
    );

    expect(res.orderId).toBeNull();
    expect(res.match).toBe('ambiguous');
  });

  it('el orden de entrada no cambia el veredicto', () => {
    const a = pedido({ orderId: 'a' });
    const b = pedido({ orderId: 'b' });

    const directo = resolveAssociation(entrada({ orders: [a, b] }));
    const inverso = resolveAssociation(entrada({ orders: [b, a] }));

    expect(directo).toEqual(inverso);
  });

  it('cuenta solo los CANDIDATOS, no todos los pedidos del teléfono', () => {
    const res = resolveAssociation(
      entrada({
        orders: [
          pedido({ orderId: 'a' }),
          pedido({ orderId: 'b' }),
          pedido({ orderId: 'cancelado', status: 'cancelled' }),
          pedido({ orderId: 'efectivo', paymentMethod: 'cash' }),
          pedido({ orderId: 'viejo', confirmationSentAt: new Date(0) }),
        ],
      }),
    );

    expect(res).toEqual({ match: 'ambiguous', orderId: null, candidateCount: 2 });
  });

  it('tres candidatos cuentan tres', () => {
    const res = resolveAssociation(
      entrada({
        orders: [pedido({ orderId: 'a' }), pedido({ orderId: 'b' }), pedido({ orderId: 'c' })],
      }),
    );

    expect(res.candidateCount).toBe(3);
  });
});

describe('G · sin instante del proveedor', () => {
  // Sin reloj de evento el nivel 2 no se puede evaluar — ES una ventana
  // temporal. Y NO se cae a `Date.now()`: eso haría que la misma reentrega
  // diera resultados distintos según la hora.

  it('el reply exacto sigue funcionando: no depende de ningún reloj', () => {
    const res = resolveAssociation(
      entrada({ receivedAt: null, contextMessageId: WAMID_QR }),
    );

    expect(res).toEqual({ match: 'reply_to_qr', orderId: 'order-a', candidateCount: 1 });
  });

  it('sin reply exacto: no_match, sin evaluar candidatos estructurales', () => {
    const res = resolveAssociation(entrada({ receivedAt: null }));

    expect(res).toEqual({ match: 'no_match', orderId: null, candidateCount: 0 });
  });

  it('ni siquiera con varios candidatos perfectos baja al nivel 2', () => {
    const res = resolveAssociation(
      entrada({
        receivedAt: null,
        orders: [pedido({ orderId: 'a' }), pedido({ orderId: 'b' })],
      }),
    );

    expect(res.match).toBe('no_match');
  });
});

describe('NO MATCH', () => {
  it('sin pedidos', () => {
    expect(resolveAssociation(entrada({ orders: [] }))).toEqual({
      match: 'no_match',
      orderId: null,
      candidateCount: 0,
    });
  });

  it('sin context y sin ningún pedido compatible', () => {
    expect(
      resolveAssociation(entrada({ orders: [pedido({ paymentMethod: 'cash' })] })),
    ).toEqual({ match: 'no_match', orderId: null, candidateCount: 0 });
  });
});

describe('coherencia con las constraints de 0017', () => {
  // `payment_proofs_match_coherence` exige:
  //   reply_to_qr / single_open_qr_order → order_id NOT NULL y candidate_count >= 1
  //   ambiguous                          → order_id NULL     y candidate_count >= 2
  const casos: AssociationInput[] = [
    entrada({ contextMessageId: WAMID_QR }),
    entrada(),
    entrada({ orders: [pedido({ orderId: 'a' }), pedido({ orderId: 'b' })] }),
    entrada({ orders: [] }),
  ];

  it('ningún resultado posible violaría la constraint', () => {
    for (const caso of casos) {
      const res = resolveAssociation(caso);

      if (res.match === 'reply_to_qr' || res.match === 'single_open_qr_order') {
        expect(res.orderId).not.toBeNull();
        expect(res.candidateCount).toBeGreaterThanOrEqual(1);
      } else if (res.match === 'ambiguous') {
        expect(res.orderId).toBeNull();
        expect(res.candidateCount).toBeGreaterThanOrEqual(2);
      } else {
        expect(res.orderId).toBeNull();
        expect(res.candidateCount).toBe(0);
      }
    }
  });
});

describe('pureza', () => {
  it('no muta la entrada', () => {
    const orders = [pedido({ orderId: 'a' }), pedido({ orderId: 'b' })];
    const copia = JSON.parse(JSON.stringify(orders));

    resolveAssociation(entrada({ orders }));

    expect(JSON.parse(JSON.stringify(orders))).toEqual(copia);
  });

  it('el mismo input da siempre el mismo resultado', () => {
    const input = entrada({ orders: [pedido({ orderId: 'a' }), pedido({ orderId: 'b' })] });

    expect(resolveAssociation(input)).toEqual(resolveAssociation(input));
  });
});

describe('5D.9I — `structuralCandidates`: la lista que ve la persona', () => {
  // La asignación manual enseña candidatos, y esa lista tiene que ser LA MISMA
  // que produjo el `ambiguous`. Si se calculara con reglas propias, el panel
  // ofrecería pedidos que la captura nunca consideró.

  const A = pedido({ orderId: 'order-a' });
  const B = pedido({ orderId: 'order-b' });

  it('devuelve exactamente los que el nivel 2 habría contado', () => {
    const input = entrada({ orders: [A, B] });

    expect(structuralCandidates(input).map((c) => c.orderId)).toEqual(['order-a', 'order-b']);
    // Y el resolver, con los mismos datos, dice `ambiguous` con ese conteo.
    expect(resolveAssociation(input)).toEqual({
      match: 'ambiguous',
      orderId: null,
      candidateCount: 2,
    });
  });

  it('D. otro teléfono queda fuera de la lista', () => {
    const ajeno = pedido({ orderId: 'order-b', customerPhone: OTRO_TELEFONO });

    expect(structuralCandidates(entrada({ orders: [A, ajeno] })).map((c) => c.orderId)).toEqual([
      'order-a',
    ]);
  });

  it('E. un pedido en efectivo queda fuera', () => {
    const cash = pedido({ orderId: 'order-b', paymentMethod: 'cash' });

    expect(structuralCandidates(entrada({ orders: [A, cash] })).map((c) => c.orderId)).toEqual([
      'order-a',
    ]);
  });

  it('F. cancelled y delivered quedan fuera', () => {
    for (const status of CLOSED_ORDER_STATUSES) {
      const cerrado = pedido({ orderId: 'order-b', status });

      expect(
        structuralCandidates(entrada({ orders: [A, cerrado] })).map((c) => c.orderId),
        status,
      ).toEqual(['order-a']);
    }
  });

  it('G. un pedido que ya tiene un pago ACEPTADO queda fuera', () => {
    const pagado = pedido({ orderId: 'order-b', hasAcceptedProof: true });

    expect(structuralCandidates(entrada({ orders: [A, pagado] })).map((c) => c.orderId)).toEqual([
      'order-a',
    ]);
  });

  it('sin confirmación enviada no hay QR que pagar', () => {
    const sinQr = pedido({ orderId: 'order-b', confirmationSentAt: null });

    expect(structuralCandidates(entrada({ orders: [A, sinQr] })).map((c) => c.orderId)).toEqual([
      'order-a',
    ]);
  });

  it('S. la lista depende del reloj DEL COMPROBANTE, no de `now()`', () => {
    // Un comprobante de anteayer conserva sus candidatos si se mide con SU
    // `received_at`. Medido con el reloj de ahora, la ventana ya caducó y la
    // bandeja se convertiría en una trampa sin salida.
    const anteayer = new Date(AHORA.getTime() - 48 * 60 * 60 * 1000);
    const pedidoViejo = pedido({
      orderId: 'order-viejo',
      confirmationSentAt: new Date(anteayer.getTime() - 60 * 60 * 1000),
    });

    // Con el reloj del evento: sigue siendo candidato.
    expect(
      structuralCandidates(entrada({ receivedAt: anteayer, orders: [pedidoViejo] })),
    ).toHaveLength(1);

    // Con el reloj de ahora: habría desaparecido.
    expect(structuralCandidates(entrada({ receivedAt: AHORA, orders: [pedidoViejo] }))).toEqual([]);
  });

  it('la ventana es la MISMA constante, no una copia más ancha', () => {
    // 5D.9I decidió explícitamente NO crear una ventana manual más amplia.
    const justo = pedido({
      orderId: 'order-borde',
      confirmationSentAt: new Date(AHORA.getTime() - QR_MATCH_WINDOW_MS),
    });
    const pasado = pedido({
      orderId: 'order-fuera',
      confirmationSentAt: new Date(AHORA.getTime() - QR_MATCH_WINDOW_MS - 1),
    });

    expect(structuralCandidates(entrada({ orders: [justo] }))).toHaveLength(1);
    expect(structuralCandidates(entrada({ orders: [pasado] }))).toEqual([]);
  });

  it('tolera el mismo skew futuro y ni un milisegundo más', () => {
    const dentro = pedido({
      orderId: 'order-skew',
      confirmationSentAt: new Date(AHORA.getTime() + QR_MATCH_FUTURE_SKEW_MS),
    });
    const fuera = pedido({
      orderId: 'order-skew-2',
      confirmationSentAt: new Date(AHORA.getTime() + QR_MATCH_FUTURE_SKEW_MS + 1),
    });

    expect(structuralCandidates(entrada({ orders: [dentro] }))).toHaveLength(1);
    expect(structuralCandidates(entrada({ orders: [fuera] }))).toEqual([]);
  });

  it('sin reloj de evento no hay lista', () => {
    expect(structuralCandidates(entrada({ receivedAt: null, orders: [A, B] }))).toEqual([]);
  });
});
