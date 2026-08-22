import { describe, it, expect, beforeEach } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  handleKapsoWebhook,
  KAPSO_PAYLOAD_VERSION,
  KAPSO_SUPPORTED_EVENT,
  type AttachOrderLocation,
  type ConfirmOrder,
  type EnsureLocationRequest,
  type PaymentProofAck,
  type PaymentProofIntake,
  type SendMenuCta,
} from './kapso';
import { FakeWebhookEventStore } from './fake-store';

/**
 * ACUSE DE RECEPCIÓN DEL COMPROBANTE en el webhook (Fase 6D.2F.5D.8).
 *
 * Lo que se verifica aquí, y que ningún módulo puro puede verificar:
 *
 *   · que el acuse sale EXACTAMENTE con `captured` y con ningún otro desenlace;
 *   · que una reentrega (`already_captured`) no vuelve a saludar — que es toda
 *     la idempotencia del mensaje, sin columna ni tabla nueva;
 *   · que un fallo del acuse NO propaga y por tanto no reintenta el envelope
 *     entero, con una captura que ya está hecha dentro;
 *   · que el acuse corre DESPUÉS de la captura, nunca antes.
 */

const SECRET = 'test-webhook-secret';
const CUSTOMER_RAW = '+591 700-00001';

function sign(rawBody: string): string {
  return createHmac('sha256', SECRET).update(rawBody, 'utf8').digest('hex');
}

/** Un comprobante: imagen entrante de un cliente. */
function imagenEntrante(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    phone_number_id: 'pnid-1',
    message: {
      id: 'wamid.PROOF_1',
      type: 'image',
      from: CUSTOMER_RAW,
      image: { id: 'media-1', mime_type: 'image/jpeg' },
      timestamp: 1_760_000_100,
      kapso: { direction: 'inbound', origin: 'customer', status: 'received' },
      ...over,
    },
    conversation: { id: 'kapso-conv-1', phone_number: CUSTOMER_RAW },
  });
}

function headers(rawBody: string) {
  return {
    signature: sign(rawBody),
    version: KAPSO_PAYLOAD_VERSION,
    event: KAPSO_SUPPORTED_EVENT,
    idempotencyKey: `idem-${rawBody.length}-${Math.random()}`,
  };
}

const NEVER_CONFIRM: ConfirmOrder = async () => {
  throw new Error('confirmOrder no debía llamarse');
};
const NEVER_ENSURE: EnsureLocationRequest = async () => {
  throw new Error('ensureLocationRequest no debía llamarse');
};
const NEVER_ATTACH: AttachOrderLocation = async () => {
  throw new Error('attachOrderLocation no debía llamarse');
};
const NEVER_SEND_CTA: SendMenuCta = async () => {
  throw new Error('sendMenuCta no debía llamarse');
};

/** Intake instrumentado: devuelve el desenlace que le pidamos y anota la llamada. */
function intakeQueDevuelve(result: string, orden?: string[]) {
  const llamadas: string[] = [];
  const port: PaymentProofIntake = {
    async capture(message) {
      llamadas.push(message.providerMessageId ?? 'sin-wamid');
      orden?.push('captura');
      return { result };
    },
  };
  return { port, llamadas };
}

function ackInstrumentado(orden?: string[], comportamiento?: () => void) {
  const llamadas: string[] = [];
  const port: PaymentProofAck = {
    async sendReceipt(message) {
      llamadas.push(message.providerMessageId ?? 'sin-wamid');
      orden?.push('acuse');
      comportamiento?.();
      return 'sent';
    },
  };
  return { port, llamadas };
}

let events: FakeWebhookEventStore;

beforeEach(() => {
  events = new FakeWebhookEventStore();
});

function llamar(rawBody: string, over: Record<string, unknown> = {}) {
  return handleKapsoWebhook({
    rawBody,
    headers: headers(rawBody),
    secret: SECRET,
    store: events,
    confirmOrder: NEVER_CONFIRM,
    ensureLocationRequest: NEVER_ENSURE,
    attachOrderLocation: NEVER_ATTACH,
    sendMenuCta: NEVER_SEND_CTA,
    ...over,
  });
}

describe('5D.8 — el acuse sale SOLO con `captured`', () => {
  it('con `captured` se envía exactamente una vez', async () => {
    const intake = intakeQueDevuelve('captured');
    const ack = ackInstrumentado();
    const raw = imagenEntrante();

    await llamar(raw, { paymentProof: intake.port, paymentProofAck: ack.port });

    expect(intake.llamadas).toEqual(['wamid.PROOF_1']);
    expect(ack.llamadas).toEqual(['wamid.PROOF_1']);
  });

  // Cada uno significa que algo NO ocurrió —asociación, descarga, R2 o el CAS
  // de `markStored`—, y decir «recibimos tu comprobante» sería mentir.
  for (const result of ['already_captured', 'skipped', 'failed', 'lost_claim', 'in_progress']) {
    it(`con \`${result}\` NO se envía nada`, async () => {
      const intake = intakeQueDevuelve(result);
      const ack = ackInstrumentado();
      const raw = imagenEntrante();

      await llamar(raw, { paymentProof: intake.port, paymentProofAck: ack.port });

      expect(intake.llamadas).toHaveLength(1);
      expect(ack.llamadas).toEqual([]);
    });
  }

  it('una reentrega del mismo WAMID no vuelve a saludar', async () => {
    // Es la idempotencia entera del acuse: `captured` ocurre una sola vez por
    // `source_message_id`, que es UNIQUE en 0017. La segunda vez el intake
    // devuelve `already_captured` y aquí no pasa nada.
    const ack = ackInstrumentado();
    const raw = imagenEntrante();

    await llamar(raw, { paymentProof: intakeQueDevuelve('captured').port, paymentProofAck: ack.port });
    await llamar(raw, {
      paymentProof: intakeQueDevuelve('already_captured').port,
      paymentProofAck: ack.port,
    });

    expect(ack.llamadas).toEqual(['wamid.PROOF_1']);
  });
});

describe('5D.8 — el orden y el aislamiento', () => {
  it('el acuse corre DESPUÉS de la captura, nunca antes', async () => {
    // Si se invirtiera, un fallo de R2 dejaría al cliente con un «recibimos tu
    // comprobante» y a nosotros sin archivo.
    const orden: string[] = [];
    const raw = imagenEntrante();

    await llamar(raw, {
      paymentProof: intakeQueDevuelve('captured', orden).port,
      paymentProofAck: ackInstrumentado(orden).port,
    });

    expect(orden).toEqual(['captura', 'acuse']);
  });

  it('un acuse que LANZA no propaga ni marca el evento como fallido', async () => {
    // Propagar reintentaría el envelope entero por un mensaje de cortesía, y con
    // él una captura que ya está hecha.
    const raw = imagenEntrante();
    const ack: PaymentProofAck = {
      async sendReceipt() {
        throw new Error('Kapso 500');
      },
    };

    const res = await llamar(raw, {
      paymentProof: intakeQueDevuelve('captured').port,
      paymentProofAck: ack,
    });

    expect(res.status).toBe(200);
    expect(res.outcome).not.toBe('failed');
  });

  it('sin puerto de acuse la captura sigue funcionando igual', async () => {
    // El acuse es opcional: sin él, el comportamiento es el de 5D.5–5D.7.
    const intake = intakeQueDevuelve('captured');
    const raw = imagenEntrante();

    const res = await llamar(raw, { paymentProof: intake.port });

    expect(intake.llamadas).toEqual(['wamid.PROOF_1']);
    expect(res.status).toBe(200);
  });

  it('un texto suelto pasa por el intake y sale sin acuse', async () => {
    // El reparto real: el webhook NO decide qué es un comprobante — pregunta
    // siempre y el intake responde `skipped:not_media`. Meter aquí una
    // heurística de tipos sería duplicar la decisión en dos sitios que pueden
    // discrepar.
    const intake = intakeQueDevuelve('skipped');
    const ack = ackInstrumentado();
    const raw = JSON.stringify({
      phone_number_id: 'pnid-1',
      message: {
        id: 'wamid.TEXT_1',
        type: 'text',
        from: CUSTOMER_RAW,
        text: { body: 'hola' },
        timestamp: 1_760_000_100,
        kapso: { direction: 'inbound', origin: 'customer', status: 'received' },
      },
      conversation: { id: 'kapso-conv-1', phone_number: CUSTOMER_RAW },
    });

    await llamar(raw, { paymentProof: intake.port, paymentProofAck: ack.port });

    expect(intake.llamadas).toEqual(['wamid.TEXT_1']);
    expect(ack.llamadas).toEqual([]);
  });
});
