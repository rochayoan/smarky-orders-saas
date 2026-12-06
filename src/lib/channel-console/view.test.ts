import { describe, it, expect } from 'vitest';
import {
  UNKNOWN_DELIVERY_AFTER_MS,
  deliveryState,
  formatRemaining,
  lastOutboundNeedsAcknowledgment,
  messagePreview,
  windowView,
  type ConsoleMessageRow,
} from './view';
import { NOW, iso } from './__fixtures__/fake-db';

function m(over: Partial<ConsoleMessageRow>): ConsoleMessageRow {
  return {
    id: 'm',
    direction: 'outbound',
    status: 'pending',
    providerMessageId: null,
    messageType: 'text',
    body: 'hola',
    templateName: null,
    errorCode: null,
    messageTimestamp: iso(1000),
    createdAt: iso(1000),
    ...over,
  };
}

describe('estado de entrega', () => {
  it('pendiente sin WAMID reciente = enviando; viejo = DESCONOCIDO', () => {
    expect(deliveryState(m({ createdAt: iso(5_000) }), NOW)).toBe('sending');
    expect(deliveryState(m({ createdAt: iso(UNKNOWN_DELIVERY_AFTER_MS) }), NOW)).toBe('unknown');
    expect(deliveryState(m({ createdAt: iso(24 * 3600_000) }), NOW)).toBe('unknown');
  });

  it('fecha ilegible se trata como desconocida, nunca como enviada', () => {
    expect(deliveryState(m({ createdAt: 'no-es-fecha' }), NOW)).toBe('unknown');
  });

  it('pendiente CON WAMID ya fue aceptado por el proveedor', () => {
    expect(deliveryState(m({ providerMessageId: 'wamid.1', createdAt: iso(3600_000) }), NOW)).toBe('sent');
  });

  it('estados del proveedor pasan tal cual; entrantes son recibidos', () => {
    for (const s of ['sent', 'delivered', 'read', 'failed'] as const) {
      expect(deliveryState(m({ status: s, providerMessageId: 'w' }), NOW)).toBe(s);
    }
    expect(deliveryState(m({ direction: 'inbound', status: 'received' }), NOW)).toBe('received');
  });
});

describe('confirmación antes de reenviar', () => {
  it('no hace falta sin salientes o con el último resuelto', () => {
    expect(lastOutboundNeedsAcknowledgment([], NOW).required).toBe(false);
    expect(lastOutboundNeedsAcknowledgment([m({ status: 'delivered', providerMessageId: 'w' })], NOW).required).toBe(
      false,
    );
  });

  it('hace falta si el ÚLTIMO saliente es desconocido o está enviándose', () => {
    const r = lastOutboundNeedsAcknowledgment(
      [
        m({ id: 'viejo', status: 'read', providerMessageId: 'w', createdAt: iso(600_000) }),
        m({ id: 'nuevo', createdAt: iso(120_000) }),
        m({ id: 'in', direction: 'inbound', status: 'received', createdAt: iso(1_000) }),
      ],
      NOW,
    );
    expect(r).toEqual({ required: true, messageId: 'nuevo', state: 'unknown' });
    expect(lastOutboundNeedsAcknowledgment([m({ createdAt: iso(1_000) })], NOW).state).toBe('sending');
  });

  it('un desconocido ANTERIOR a un saliente resuelto ya no bloquea', () => {
    const r = lastOutboundNeedsAcknowledgment(
      [
        m({ id: 'a', createdAt: iso(600_000) }),
        m({ id: 'b', status: 'sent', providerMessageId: 'w', createdAt: iso(60_000) }),
      ],
      NOW,
    );
    expect(r.required).toBe(false);
  });
});

describe('ventana de 24 h', () => {
  it('abierta con lo que queda; cerrada al pasar 24 h o sin entrantes', () => {
    const w = windowView(iso(23 * 3600_000), NOW);
    expect(w.open).toBe(true);
    expect(w.remainingMs).toBe(3600_000);
    expect(windowView(iso(24 * 3600_000), NOW)).toEqual({ open: false, remainingMs: 0 });
    expect(windowView(null, NOW)).toEqual({ open: false, remainingMs: 0 });
    expect(windowView('basura', NOW)).toEqual({ open: false, remainingMs: 0 });
  });

  it('formatea lo que queda', () => {
    expect(formatRemaining(3 * 3600_000 + 20 * 60_000)).toBe('3 h 20 min');
    expect(formatRemaining(45 * 60_000)).toBe('45 min');
    expect(formatRemaining(30_000)).toBe('menos de 1 min');
  });
});

describe('vista previa', () => {
  it('texto, plantilla y tipos sin cuerpo', () => {
    expect(messagePreview({ body: 'hola', messageType: 'text', templateName: null })).toBe('hola');
    expect(messagePreview({ body: null, messageType: 'template', templateName: 'bienvenida' })).toBe(
      'Plantilla «bienvenida»',
    );
    expect(messagePreview({ body: null, messageType: 'image', templateName: null })).toBe('Imagen');
    expect(messagePreview({ body: null, messageType: 'raro', templateName: null })).toBe('Mensaje');
  });
});
