import { describe, it, expect } from 'vitest';
import {
  createSupabasePaymentProofRepository,
  mergeCandidates,
  structuralBounds,
} from './repository';
import {
  QR_MATCH_FUTURE_SKEW_MS,
  QR_DISCOVERY_WINDOW_MS,
  resolveAssociation,
  type OrderCandidate,
} from './association';

const RECIBIDO = new Date('2026-08-21T18:00:00.000Z');
const TELEFONO = '59171234567';

function candidato(over: Partial<OrderCandidate> = {}): OrderCandidate {
  return {
    orderId: 'order-a',
    customerPhone: TELEFONO,
    paymentMethod: 'qr',
    status: 'confirmed',
    confirmationExternalMessageId: 'wamid.QR',
    confirmationSentAt: new Date(RECIBIDO.getTime() - 60 * 60 * 1000),
    hasAcceptedProof: false,
    ...over,
  };
}

describe('structuralBounds — el skew ensancha SOLO el lado futuro', () => {
  it('el límite histórico es receivedAt - 24 h, sin restarle el skew', () => {
    const { lower } = structuralBounds(RECIBIDO);

    expect(lower.getTime()).toBe(RECIBIDO.getTime() - QR_DISCOVERY_WINDOW_MS);
  });

  it('el límite futuro es receivedAt + 5 min', () => {
    const { upper } = structuralBounds(RECIBIDO);

    expect(upper.getTime()).toBe(RECIBIDO.getTime() + QR_MATCH_FUTURE_SKEW_MS);
  });

  it('los límites derivan del instante del PROVEEDOR, no de ningún reloj vivo', () => {
    const a = structuralBounds(RECIBIDO);
    const b = structuralBounds(RECIBIDO);

    expect(a).toEqual(b);
  });

  describe('F · coinciden exactamente con lo que decide el resolver', () => {
    // La consulta acota; el resolver decide. Si no coincidieran, la consulta
    // traería filas que el resolver tira (desperdicio) o dejaría fuera filas que
    // el resolver habría aceptado (bug).
    function veredicto(sentAt: Date) {
      return resolveAssociation({
        customerPhone: TELEFONO,
        contextMessageId: null,
        receivedAt: RECIBIDO,
        orders: [candidato({ confirmationSentAt: sentAt })],
      }).match;
    }

    it('exactamente receivedAt - 24 h: DENTRO de la consulta, y es el lower bound', () => {
      const { lower } = structuralBounds(RECIBIDO);

      // 5D.9J: el lower bound es la ventana de DESCUBRIMIENTO. A esa distancia
      // el pedido ya no adjudica solo —para eso están las 4 h— pero SÍ tiene que
      // llegar hasta el resolver, porque es lo que le permite decir
      // `expired_target` en vez de perder el archivo. Que salga `unresolved` y
      // no `no_match` es exactamente la prueba de que la consulta lo trajo.
      expect(veredicto(lower)).toBe('unresolved');
    });

    it('1 ms antes del lower bound: FUERA', () => {
      const { lower } = structuralBounds(RECIBIDO);

      expect(veredicto(new Date(lower.getTime() - 1))).toBe('no_match');
    });

    it('exactamente receivedAt + 5 min: DENTRO, y es el upper bound', () => {
      const { upper } = structuralBounds(RECIBIDO);

      expect(veredicto(upper)).toBe('single_open_qr_order');
    });

    it('1 ms después del upper bound: FUERA', () => {
      const { upper } = structuralBounds(RECIBIDO);

      expect(veredicto(new Date(upper.getTime() + 1))).toBe('no_match');
    });
  });
});

describe('mergeCandidates — como mucho uno por orderId', () => {
  it('el mismo pedido en las dos consultas cuenta UNA vez', () => {
    // Es normal: el que responde al QR suele ser también candidato estructural,
    // y `unique (order_id, notification_type)` garantiza que es la MISMA fila.
    const exacto = [candidato({ orderId: 'a' })];
    const estructural = [candidato({ orderId: 'a' }), candidato({ orderId: 'b' })];

    const unidos = mergeCandidates(exacto, estructural);

    expect(unidos.map((c) => c.orderId).sort()).toEqual(['a', 'b']);
  });

  it('un duplicado DENTRO de una consulta falla RUIDOSAMENTE', () => {
    // Significa que el JOIN se multiplicó, y hoy no debería poder pasar:
    // `unique (order_id, notification_type)` de 0004 lo impide. Esconderlo con
    // un Map lo volvería invisible justo donde más caro sale.
    const duplicado = [candidato({ orderId: 'a' }), candidato({ orderId: 'a' })];

    expect(() => mergeCandidates(duplicado)).toThrow(
      'payment_proof_repo:duplicate_order_in_result_set',
    );
  });

  it('y esconderlo cambiaría a qué pedido se imputa el pago', () => {
    // El porqué de que falle en vez de deduplicar en silencio.
    const duplicado = [candidato({ orderId: 'a' }), candidato({ orderId: 'a' })];

    const sinDetectar = resolveAssociation({
      customerPhone: TELEFONO,
      contextMessageId: null,
      receivedAt: RECIBIDO,
      orders: duplicado,
    });

    // Un `orderId` repetido convierte un `single_open_qr_order` —«no había
    // alternativa»— en un `current_qr_order` —«elegimos entre varios»—. El
    // pedido resulta ser el mismo por casualidad; lo que se corrompe es el
    // conteo y, con él, la trazabilidad de por qué se imputó ahí.
    expect(sinDetectar.match).toBe('current_qr_order');
    expect(sinDetectar.candidateCount).toBe(2);
  });

  it('gana la primera aparición, y el orden de los conjuntos es estable', () => {
    const a = candidato({ orderId: 'a', status: 'confirmed' });
    const b = candidato({ orderId: 'a', status: 'preparing' });

    expect(mergeCandidates([a], [b])[0].status).toBe('confirmed');
    expect(mergeCandidates([b], [a])[0].status).toBe('preparing');
  });

  it('sin conjuntos, ninguno', () => {
    expect(mergeCandidates()).toEqual([]);
    expect(mergeCandidates([], [])).toEqual([]);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 5D.9L.2 · readOrderSummary CON TECHO DE TIEMPO
//
// La consulta del resumen es lo único que el aviso al mostrador le pide a la
// base. Sin señal no tiene cota superior —y no por `fetch`: postgrest-js
// reintenta los GET hasta tres veces con backoff (1 s + 2 s + 4 s) ante 503,
// 520 y errores de red—, así que colgaría de la invocación un tramo sin medir.
//
// Cliente de mentira, sin red: lo que se comprueba es que la señal LLEGA al
// constructor de la consulta y que un abort se propaga como fallo.
// ══════════════════════════════════════════════════════════════════════════

/** Constructor de consultas falso, con bitácora de lo que se le encadenó. */
function supabaseFalso(resultado: { data?: unknown; error?: { code: string } } | Error) {
  const registro = {
    tablas: [] as string[],
    selects: [] as string[],
    filtros: [] as Array<{ columna: string; valor: unknown }>,
    senales: [] as Array<AbortSignal | undefined>,
    escrituras: [] as string[],
  };

  const builder = {
    select(columnas: string) {
      registro.selects.push(columnas);
      return builder;
    },
    eq(columna: string, valor: unknown) {
      registro.filtros.push({ columna, valor });
      return builder;
    },
    abortSignal(signal: AbortSignal) {
      registro.senales.push(signal);
      return builder;
    },
    async maybeSingle() {
      if (resultado instanceof Error) throw resultado;
      return { data: resultado.data ?? null, error: resultado.error ?? null };
    },
    // Si algún día este camino intentara escribir, se vería aquí.
    update() {
      registro.escrituras.push('update');
      return builder;
    },
    insert() {
      registro.escrituras.push('insert');
      return builder;
    },
  };

  const client = {
    from(tabla: string) {
      registro.tablas.push(tabla);
      return builder;
    },
  };

  return { client, registro };
}

const PEDIDO_EMBEBIDO = {
  order: {
    order_number: 'ORD-000039',
    customer_name: 'Juan García',
    delivery_type: 'delivery',
    delivery_amount: 10,
    total_amount: 95.5,
    delivery_latitude: -16.5,
    delivery_longitude: -68.15,
    items: [
      { product_name_snapshot: 'Silpancho', quantity: 1, subtotal: 42 },
      { product_name_snapshot: 'Coca 2L', quantity: 2, subtotal: 20 },
    ],
  },
};

describe('5D.9L.2 — readOrderSummary acota su propio tiempo', () => {
  it('encadena la señal que se le pasa', async () => {
    const f = supabaseFalso({ data: PEDIDO_EMBEBIDO });
    const repo = createSupabasePaymentProofRepository(f.client as never);
    const controller = new AbortController();

    const r = await repo.readOrderSummary('proof-1', { signal: controller.signal });

    expect(f.registro.senales).toEqual([controller.signal]);
    expect(r).toEqual({
      orderNumber: 'ORD-000039',
      customerName: 'Juan García',
      deliveryType: 'delivery',
      deliveryAmount: 10,
      totalAmount: 95.5,
      deliveryLatitude: -16.5,
      deliveryLongitude: -68.15,
      items: [
        { name: 'Silpancho', quantity: 1, subtotal: 42 },
        { name: 'Coca 2L', quantity: 2, subtotal: 20 },
      ],
    });
  });

  it('sin señal la consulta sigue funcionando, pero queda sin techo', () => {
    // Se deja explícito porque es justamente el modo que el aviso NO usa.
    const f = supabaseFalso({ data: PEDIDO_EMBEBIDO });
    const repo = createSupabasePaymentProofRepository(f.client as never);

    return repo.readOrderSummary('proof-1').then(() => {
      expect(f.registro.senales).toEqual([]);
    });
  });

  it('un abort se propaga como fallo, no como «no hay pedido»', async () => {
    // La distinción importa: `null` significa «este comprobante no tiene
    // pedido», que es un caso normal. Un corte por tiempo no es eso, y
    // confundirlos escondería un problema de la base dentro de la operativa.
    const abort = new DOMException('The user aborted a request.', 'AbortError');
    const f = supabaseFalso(abort);
    const repo = createSupabasePaymentProofRepository(f.client as never);

    await expect(
      repo.readOrderSummary('proof-1', { signal: new AbortController().signal }),
    ).rejects.toBe(abort);
  });

  it('un error de PostgREST también lanza, sin filtrar el detalle', async () => {
    const f = supabaseFalso({ error: { code: '57014' } });
    const repo = createSupabasePaymentProofRepository(f.client as never);

    await expect(repo.readOrderSummary('proof-1')).rejects.toThrow(
      'payment_proof_repo:order_summary_failed:57014',
    );
  });

  it('un comprobante sin pedido devuelve null, y eso NO es un fallo', async () => {
    const f = supabaseFalso({ data: { order: null } });
    const repo = createSupabasePaymentProofRepository(f.client as never);

    expect(await repo.readOrderSummary('proof-1')).toBeNull();
  });

  it('solo LEE: una tabla, un select, un filtro por id y ninguna escritura', async () => {
    const f = supabaseFalso({ data: PEDIDO_EMBEBIDO });
    const repo = createSupabasePaymentProofRepository(f.client as never);

    await repo.readOrderSummary('proof-1', { signal: new AbortController().signal });

    expect(f.registro.tablas).toEqual(['payment_proofs']);
    expect(f.registro.filtros).toEqual([{ columna: 'id', valor: 'proof-1' }]);
    expect(f.registro.escrituras).toEqual([]);
    // El embed va por la ÚNICA FK entre payment_proofs y orders.
    expect(f.registro.selects[0]).toContain('order:orders (');
    expect(f.registro.selects[0]).not.toContain('payment_attempts');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// EL DETALLE DE PRODUCTOS EN EL RESUMEN
//
// El aviso al mostrador salía sin productos porque la consulta no los pedía: el
// embed traía cinco columnas escalares de `orders` y nada más. Aquí se fija la
// consulta REAL y el saneado de lo que devuelva.
// ═══════════════════════════════════════════════════════════════════════════

describe('readOrderSummary — líneas del pedido', () => {
  it('pide order_items ANIDADO dentro del pedido, en una sola ida', () => {
    const f = supabaseFalso({ data: PEDIDO_EMBEBIDO });
    const repo = createSupabasePaymentProofRepository(f.client as never);

    void repo.readOrderSummary('proof-1');

    expect(f.registro.selects).toHaveLength(1);
    const select = f.registro.selects[0];

    // El embed de items va DENTRO del paréntesis de `orders`: si saliera fuera,
    // PostgREST lo buscaría colgando de payment_proofs y no existe esa relación.
    expect(select).toContain('items:order_items ( product_name_snapshot, quantity, subtotal )');
    expect(select.indexOf('items:order_items')).toBeGreaterThan(select.indexOf('order:orders ('));
    expect(select.trimEnd().endsWith(') )')).toBe(true);

    // Y sigue siendo UNA consulta a UNA tabla: el detalle no añade viajes al
    // presupuesto de la notificación (5D.9L.2).
    expect(f.registro.tablas).toEqual(['payment_proofs']);
    expect(f.registro.escrituras).toEqual([]);
  });

  it('mapea cantidad, nombre snapshot y subtotal', async () => {
    const f = supabaseFalso({ data: PEDIDO_EMBEBIDO });
    const repo = createSupabasePaymentProofRepository(f.client as never);

    const r = await repo.readOrderSummary('proof-1');

    expect(r?.items).toEqual([
      { name: 'Silpancho', quantity: 1, subtotal: 42 },
      { name: 'Coca 2L', quantity: 2, subtotal: 20 },
    ]);
  });

  it('un pedido SIN líneas devuelve [] y no rompe el resumen', async () => {
    for (const items of [[], null, undefined]) {
      const f = supabaseFalso({
        data: { order: { ...PEDIDO_EMBEBIDO.order, items } },
      });
      const repo = createSupabasePaymentProofRepository(f.client as never);

      const r = await repo.readOrderSummary('proof-1');

      expect(r?.items).toEqual([]);
      // El resto del resumen intacto: es lo que hoy ya llega bien a Telegram.
      expect(r?.orderNumber).toBe('ORD-000039');
      expect(r?.totalAmount).toBe(95.5);
    }
  });

  it('un subtotal NEGATIVO degrada a 0, no llega a Telegram como «Bs -50,00»', async () => {
    const f = supabaseFalso({
      data: {
        order: {
          ...PEDIDO_EMBEBIDO.order,
          items: [{ product_name_snapshot: 'Silpancho', quantity: 1, subtotal: -50 }],
        },
      },
    });
    const repo = createSupabasePaymentProofRepository(f.client as never);

    const r = await repo.readOrderSummary('proof-1');

    // La línea SOBREVIVE: saber que se pidió un silpancho vale aunque el
    // importe venga ilegible. Lo que no puede salir es el número negativo.
    expect(r?.items).toEqual([{ name: 'Silpancho', quantity: 1, subtotal: 0 }]);
  });

  it('NaN, Infinity, texto y negativos acaban todos en subtotal 0', async () => {
    for (const subtotal of [NaN, Infinity, -Infinity, -0.01, -999999, 'abc', 'menos', null]) {
      const f = supabaseFalso({
        data: {
          order: {
            ...PEDIDO_EMBEBIDO.order,
            items: [{ product_name_snapshot: 'A', quantity: 1, subtotal }],
          },
        },
      });
      const repo = createSupabasePaymentProofRepository(f.client as never);

      const r = await repo.readOrderSummary('proof-1');

      expect(r?.items, String(subtotal)).toEqual([{ name: 'A', quantity: 1, subtotal: 0 }]);
    }
  });

  it('un subtotal 0 legítimo sigue siendo 0 y no se confunde con un fallo', async () => {
    const f = supabaseFalso({
      data: {
        order: {
          ...PEDIDO_EMBEBIDO.order,
          items: [{ product_name_snapshot: 'Cortesía', quantity: 1, subtotal: 0 }],
        },
      },
    });
    const repo = createSupabasePaymentProofRepository(f.client as never);

    expect((await repo.readOrderSummary('proof-1'))?.items).toEqual([
      { name: 'Cortesía', quantity: 1, subtotal: 0 },
    ]);
  });

  it('descarta líneas sin forma en vez de tumbar el aviso', async () => {
    const f = supabaseFalso({
      data: {
        order: {
          ...PEDIDO_EMBEBIDO.order,
          items: [
            { product_name_snapshot: 'Silpancho', quantity: 2, subtotal: 84 },
            null,
            'no soy un objeto',
            { product_name_snapshot: '', quantity: 1, subtotal: 10 },
            { product_name_snapshot: '   ', quantity: 1, subtotal: 10 },
            { product_name_snapshot: 'Sin cantidad', quantity: 0, subtotal: 10 },
            { product_name_snapshot: 'Cantidad rara', quantity: 'dos', subtotal: 10 },
            { product_name_snapshot: 'Sin subtotal', quantity: 1 },
          ],
        },
      },
    });
    const repo = createSupabasePaymentProofRepository(f.client as never);

    const r = await repo.readOrderSummary('proof-1');

    // Sobreviven la buena y la que solo carece de subtotal (que vale 0).
    expect(r?.items).toEqual([
      { name: 'Silpancho', quantity: 2, subtotal: 84 },
      { name: 'Sin subtotal', quantity: 1, subtotal: 0 },
    ]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LAS COORDENADAS DEL PEDIDO, EN LA MISMA IDA
//
// El aviso al mostrador necesita el punto de entrega. Lo que se protege aquí
// es que ese dato NO cueste una consulta extra: viaja en el embed que ya se
// hacía, así que no toca el presupuesto de la notificación (5D.9L.2).
// ═══════════════════════════════════════════════════════════════════════════

describe('readOrderSummary — el punto de entrega', () => {
  it('pide las coordenadas dentro del MISMO embed, sin viajes nuevos', () => {
    const f = supabaseFalso({ data: PEDIDO_EMBEBIDO });
    const repo = createSupabasePaymentProofRepository(f.client as never);

    void repo.readOrderSummary('proof-1');

    expect(f.registro.selects).toHaveLength(1);
    const select = f.registro.selects[0];
    expect(select).toContain('delivery_latitude');
    expect(select).toContain('delivery_longitude');
    // Dentro del paréntesis de `orders`, y por delante del embed de items para
    // que el cierre `) )` siga siendo el del pedido.
    expect(select.indexOf('delivery_latitude')).toBeGreaterThan(select.indexOf('order:orders ('));
    expect(select.indexOf('delivery_latitude')).toBeLessThan(select.indexOf('items:order_items'));
    expect(select.trimEnd().endsWith(') )')).toBe(true);
    // Y sigue siendo UNA tabla, sin escrituras.
    expect(f.registro.tablas).toEqual(['payment_proofs']);
    expect(f.registro.escrituras).toEqual([]);
  });

  it('lo que no sea un número se descarta en vez de llegar al aviso', async () => {
    const f = supabaseFalso({
      data: {
        order: {
          ...PEDIDO_EMBEBIDO.order,
          delivery_latitude: '-16.5',
          delivery_longitude: null,
        },
      },
    });
    const repo = createSupabasePaymentProofRepository(f.client as never);

    const r = await repo.readOrderSummary('proof-1');

    expect(r?.deliveryLatitude).toBeNull();
    expect(r?.deliveryLongitude).toBeNull();
    // El resto del resumen llega igual.
    expect(r?.orderNumber).toBe('ORD-000039');
  });

  it('un pedido sin las columnas no rompe la lectura', async () => {
    const sinCoords = { ...PEDIDO_EMBEBIDO.order } as Record<string, unknown>;
    delete sinCoords.delivery_latitude;
    delete sinCoords.delivery_longitude;
    const f = supabaseFalso({ data: { order: sinCoords } });
    const repo = createSupabasePaymentProofRepository(f.client as never);

    const r = await repo.readOrderSummary('proof-1');

    expect(r?.deliveryLatitude).toBeNull();
    expect(r?.deliveryLongitude).toBeNull();
    expect(r?.totalAmount).toBe(95.5);
  });
});
