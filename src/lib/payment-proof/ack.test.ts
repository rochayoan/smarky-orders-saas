import { describe, it, expect, vi } from 'vitest';
import type { ProvenanceMessage } from '@/lib/kapso/channel/provenance';
import {
  PAYMENT_PROOF_ACK_TEXT,
  sendPaymentProofAck,
  type AckMemoryPort,
  type AckPausePort,
  type AckSendPort,
  type PaymentProofAckDeps,
} from './ack';

const TELEFONO = '59170000001';

function mensaje(over: Partial<ProvenanceMessage> = {}): ProvenanceMessage {
  return {
    providerMessageId: 'wamid.IN_1',
    providerConversationId: 'conv-1',
    customerPhone: TELEFONO,
    providerPhoneNumberId: 'pnid-1',
    messageTimestamp: '2026-08-22T15:00:00.000Z',
    direction: 'inbound',
    origin: 'customer',
    status: 'received',
    content: null,
    contentType: 'image',
    metadata: null,
    ...over,
  };
}

function puertos(over: Partial<PaymentProofAckDeps> = {}) {
  const enviados: Array<{ customerPhone: string; text: string }> = [];
  const recordados: unknown[] = [];

  const send: AckSendPort = {
    async send(input) {
      enviados.push({ customerPhone: input.customerPhone, text: input.text });
      return { ok: true, wamid: 'wamid.OUT_1' };
    },
  };
  const memory: AckMemoryPort = {
    async record(input) {
      recordados.push(input);
    },
  };
  const pause: AckPausePort = { async isPaused() { return false; } };

  const deps: PaymentProofAckDeps = {
    pause,
    send,
    memory,
    clock: () => new Date('2026-08-22T15:00:01.000Z'),
    ...over,
  };

  return { deps, enviados, recordados };
}

describe('5D.8 — qué dice el acuse', () => {
  it('no afirma que el pago esté confirmado', () => {
    // Se manda ANTES de que nadie lo revise. Decir «pago confirmado» aquí sería
    // adelantarse a la única autoridad que hay, que es una persona.
    const texto = PAYMENT_PROOF_ACK_TEXT.toLowerCase();

    for (const prohibido of [
      'pago confirmado',
      'pago realizado',
      'ya pagaste',
      'pedido pagado',
      'confirmamos tu pago',
      'pago verificado',
      'pago recibido',
    ]) {
      expect(texto, `el acuse dice «${prohibido}»`).not.toContain(prohibido);
    }
  });

  it('dice lo que SÍ ocurrió: llegó y se va a verificar', () => {
    expect(PAYMENT_PROOF_ACK_TEXT).toBe(
      'Recibimos tu comprobante. Enseguida verificamos el pago para comenzar a preparar tu pedido.',
    );
  });

  it('es una constante sin interpolación: nada del pedido se cuela', () => {
    expect(PAYMENT_PROOF_ACK_TEXT).not.toMatch(/\$\{|\{\{|%s/);
    expect(PAYMENT_PROOF_ACK_TEXT).not.toMatch(/ORD-|Bs|\d/);
  });
});

describe('5D.8 — el envío', () => {
  it('manda el texto exacto al teléfono del mensaje', async () => {
    const { deps, enviados } = puertos();

    expect(await sendPaymentProofAck(mensaje(), deps)).toBe('sent');
    expect(enviados).toEqual([{ customerPhone: TELEFONO, text: PAYMENT_PROOF_ACK_TEXT }]);
  });

  it('responde por el MISMO número por el que llegó el evento', async () => {
    const send = vi.fn(async () => ({ ok: true, wamid: 'w' }));
    const { deps } = puertos({ send: { send } });

    await sendPaymentProofAck(mensaje({ providerPhoneNumberId: 'pnid-9' }), deps);

    expect(send).toHaveBeenCalledWith(expect.objectContaining({ phoneNumberId: 'pnid-9' }));
  });

  it('sin teléfono no hay a quién escribir', async () => {
    const { deps, enviados } = puertos();

    expect(await sendPaymentProofAck(mensaje({ customerPhone: '' }), deps)).toBe(
      'skipped_no_phone',
    );
    expect(enviados).toEqual([]);
  });

  it('un envío fallido devuelve `send_failed` y NO lanza', async () => {
    const { deps } = puertos({ send: { async send() { return { ok: false, wamid: null }; } } });

    await expect(sendPaymentProofAck(mensaje(), deps)).resolves.toBe('send_failed');
  });

  it('un envío fallido no deja rastro en el historial', async () => {
    const { deps, recordados } = puertos({
      send: { async send() { return { ok: false, wamid: null }; } },
    });

    await sendPaymentProofAck(mensaje(), deps);

    // Recordar un mensaje que el cliente nunca vio le daría al agente una
    // conversación que no ocurrió.
    expect(recordados).toEqual([]);
  });
});

describe('5D.8 — takeover humano', () => {
  it('con la conversación pausada NO se envía', async () => {
    const { deps, enviados } = puertos({ pause: { async isPaused() { return true; } } });

    expect(await sendPaymentProofAck(mensaje(), deps)).toBe('skipped_paused');
    expect(enviados).toEqual([]);
  });

  it('si la lectura de la pausa FALLA tampoco se envía', async () => {
    // Fail-safe: preferimos perder un mensaje de cortesía antes que hablar
    // encima de una persona que está atendiendo al cliente.
    const { deps, enviados } = puertos({
      pause: { async isPaused() { throw new Error('supabase caído'); } },
    });

    expect(await sendPaymentProofAck(mensaje(), deps)).toBe('skipped_pause_unreadable');
    expect(enviados).toEqual([]);
  });

  it('sin puerto de pausa SÍ se envía: no existe el concepto de takeover', async () => {
    // Regla OPUESTA a la anterior, y a propósito. «No hay agente» es saber que
    // nadie tiene el control; «no se pudo leer» es no saber nada.
    const { deps, enviados } = puertos({ pause: null });

    expect(await sendPaymentProofAck(mensaje(), deps)).toBe('sent');
    expect(enviados).toHaveLength(1);
  });

  it('la pausa se consulta ANTES de enviar, no después', async () => {
    const orden: string[] = [];
    const { deps } = puertos({
      pause: { async isPaused() { orden.push('pausa'); return false; } },
      send: { async send() { orden.push('envio'); return { ok: true, wamid: 'w' }; } },
    });

    await sendPaymentProofAck(mensaje(), deps);

    expect(orden).toEqual(['pausa', 'envio']);
  });
});

describe('5D.8 — memoria conversacional', () => {
  it('persiste el saliente con el WAMID real y la hora del servidor', async () => {
    const { deps, recordados } = puertos();

    await sendPaymentProofAck(mensaje(), deps);

    expect(recordados).toEqual([
      {
        customerPhone: TELEFONO,
        providerMessageId: 'wamid.OUT_1',
        phoneNumberId: 'pnid-1',
        sentAt: '2026-08-22T15:00:01.000Z',
      },
    ]);
  });

  it('si la memoria falla, el desenlace sigue siendo `sent`', async () => {
    // El cliente YA lo vio. Que no consigamos recordarlo no puede convertir un
    // mensaje entregado en un fallo.
    const { deps } = puertos({
      memory: { async record() { throw new Error('insert falló'); } },
    });

    await expect(sendPaymentProofAck(mensaje(), deps)).resolves.toBe('sent');
  });

  it('sin puerto de memoria el mensaje se manda igual', async () => {
    const { deps, enviados } = puertos({ memory: undefined });

    expect(await sendPaymentProofAck(mensaje(), deps)).toBe('sent');
    expect(enviados).toHaveLength(1);
  });
});
