import { describe, it, expect } from 'vitest';
import { mergeCandidates, structuralBounds } from './repository';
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
