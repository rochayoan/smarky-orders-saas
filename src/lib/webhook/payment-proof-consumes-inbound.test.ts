import { describe, it, expect, beforeEach } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  handleKapsoWebhook,
  KAPSO_PAYLOAD_VERSION,
  KAPSO_SUPPORTED_EVENT,
  type AttachOrderLocation,
  type ConfirmOrder,
  type EnsureLocationRequest,
  type HandleKapsoWebhookParams,
  type PaymentProofAck,
  type PaymentProofIntake,
  type SendMenuCta,
} from './kapso';
import { WEBHOOK_LEASE_SECONDS } from './inbox';
import { runInboxTick } from './inbox-worker';
import { FakeWebhookEventStore } from './fake-store';
import type { AgentChannelPort, AgentTurnResult } from '@/lib/agent/core/types';
import type { ProvenanceMessage } from '@/lib/kapso/channel/provenance';

/**
 * REGRESIÓN DEL E2E-1 (Fase 6D.2F.5D.9F).
 *
 * Lo que pasó en Production: un cliente respondió al QR con la foto de su
 * comprobante. Recibió «Recibimos tu comprobante…» y, un minuto después, al
 * mismo mensaje, el agente le contestó que no podemos recibir comprobantes.
 *
 * Dos respuestas contradictorias al MISMO entrante. La causa no era el prompt:
 * desde 5C.5 una imagen es elegible para el agente SIEMPRE, así que el
 * comprobante se capturaba, se acusaba, y acto seguido el mismo mensaje anclaba
 * un turno del modelo.
 *
 * La propiedad que congelan estos tests: un entrante que el flujo de
 * comprobantes reconoció como suyo NO vuelve a interpretarse. Y una foto
 * cualquiera sigue llegando al agente igual que antes.
 */

const SECRET = 'test-webhook-secret';
const CUSTOMER_RAW = '+591 700-00001';

function sign(rawBody: string): string {
  return createHmac('sha256', SECRET).update(rawBody, 'utf8').digest('hex');
}

function sobre(message: Record<string, unknown>): Record<string, unknown> {
  return {
    phone_number_id: 'pnid-1',
    message: {
      from: CUSTOMER_RAW,
      timestamp: 1_760_000_100,
      kapso: { direction: 'inbound', origin: 'customer', status: 'received' },
      ...message,
    },
    conversation: { id: 'kapso-conv-1', phone_number: CUSTOMER_RAW },
  };
}

const imagen = (id = 'wamid.PROOF_1') =>
  JSON.stringify(sobre({ id, type: 'image', image: { id: 'media-1', mime_type: 'image/jpeg' } }));

const texto = (cuerpo: string, id = 'wamid.TEXT_1') =>
  JSON.stringify(sobre({ id, type: 'text', text: { body: cuerpo } }));

/**
 * Lote según el contrato oficial: `type`, `batch`, `data` y `batch_info` con
 * sus cinco claves. Sin `type` ni `batch:true` la entrega se rechaza con 422 y
 * no se procesa nada — el mismo sobre que usa `batch.test.ts`.
 */
function lote(...mensajes: Array<Record<string, unknown>>): string {
  return JSON.stringify({
    type: 'whatsapp.message.received',
    batch: true,
    data: mensajes.map((m) => sobre(m)),
    batch_info: {
      size: mensajes.length,
      window_ms: 5000,
      first_sequence: 1,
      last_sequence: mensajes.length,
      conversation_id: 'kapso-conv-1',
    },
  });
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

/** Intake que devuelve el desenlace pedido, con o sin `proofId`. */
function intake(result: string, proofId?: string) {
  const llamadas: string[] = [];
  const port: PaymentProofIntake = {
    async capture(message) {
      llamadas.push(message.providerMessageId ?? 'sin-wamid');
      return proofId === undefined ? { result } : { result, proofId };
    },
  };
  return { port, llamadas };
}

function ackFalso() {
  const llamadas: string[] = [];
  const port: PaymentProofAck = {
    async sendReceipt(message) {
      llamadas.push(message.providerMessageId ?? 'sin-wamid');
      return 'sent';
    },
  };
  return { port, llamadas };
}

/**
 * Canal del agente instrumentado. Registra qué mensaje ancló el turno y qué
 * ráfaga vio el modelo — que es exactamente lo que el bug hacía mal.
 */
function canalAgente() {
  const turnos: string[] = [];
  const rafagas: string[][] = [];
  const port: AgentChannelPort = {
    async handleHumanTakeover() {
      return { result: 'rejected', reason: 'missing_phone' };
    },
    async persistCustomerInbound() {
      return { result: 'persisted', conversationId: 'conv-1' } as const;
    },
    async runAgentTurn(message: ProvenanceMessage, burst?: readonly ProvenanceMessage[]) {
      turnos.push(message.providerMessageId ?? 'sin-wamid');
      rafagas.push((burst ?? []).map((m) => m.providerMessageId ?? 'sin-wamid'));
      return { result: 'replied', runId: 'run-1' } as AgentTurnResult;
    },
  };
  return { port, turnos, rafagas };
}

let events: FakeWebhookEventStore;

beforeEach(() => {
  events = new FakeWebhookEventStore();
});

function params(rawBody: string, over: Partial<HandleKapsoWebhookParams> = {}) {
  return {
    rawBody,
    headers: {
      signature: sign(rawBody),
      version: KAPSO_PAYLOAD_VERSION,
      event: KAPSO_SUPPORTED_EVENT,
      idempotencyKey: `idem-${rawBody.length}`,
    },
    secret: SECRET,
    store: events,
    confirmOrder: NEVER_CONFIRM,
    ensureLocationRequest: NEVER_ENSURE,
    attachOrderLocation: NEVER_ATTACH,
    sendMenuCta: NEVER_SEND_CTA,
    ...over,
  } as HandleKapsoWebhookParams;
}

describe('5D.9F — el comprobante consume el entrante', () => {
  it('A. reply al QR + imagen → acuse 1, agente 0', async () => {
    // El E2E-1 exacto. Antes de esta fase: acuse 1 y agente 1.
    const proof = intake('captured', 'proof-1');
    const ack = ackFalso();
    const agente = canalAgente();
    const raw = imagen();

    await handleKapsoWebhook(
      params(raw, { paymentProof: proof.port, paymentProofAck: ack.port, agentChannel: agente.port }),
    );

    expect(proof.llamadas).toEqual(['wamid.PROOF_1']);
    expect(ack.llamadas).toEqual(['wamid.PROOF_1']);
    expect(agente.turnos).toEqual([]);
  });

  it('B. un `ambiguous` capturado también consume: acuse 1, agente 0', async () => {
    // El cliente ya recibió «Recibimos tu comprobante». Que no sepamos a cuál de
    // sus pedidos pertenece no le da derecho a una segunda interpretación.
    const proof = intake('captured', 'proof-amb');
    const ack = ackFalso();
    const agente = canalAgente();

    await handleKapsoWebhook(
      params(imagen(), {
        paymentProof: proof.port,
        paymentProofAck: ack.port,
        agentChannel: agente.port,
      }),
    );

    expect(ack.llamadas).toHaveLength(1);
    expect(agente.turnos).toEqual([]);
  });

  it('C. una reentrega (`already_captured`) no acusa NI llega al agente', async () => {
    // Sin esto, la reentrega producía justo la respuesta de IA que la primera
    // entrega evitaba.
    const proof = intake('already_captured', 'proof-1');
    const ack = ackFalso();
    const agente = canalAgente();

    await handleKapsoWebhook(
      params(imagen(), {
        paymentProof: proof.port,
        paymentProofAck: ack.port,
        agentChannel: agente.port,
      }),
    );

    expect(ack.llamadas).toEqual([]);
    expect(agente.turnos).toEqual([]);
  });

  it('F. un `failed` con fila también consume, aunque no haya acuse', async () => {
    // El archivo no se guardó, pero el mensaje ERA un comprobante de un pedido
    // real. Mientras el evento se reintenta, el agente no puede meterse a
    // opinar sobre el pago.
    const proof = intake('failed', 'proof-1');
    const ack = ackFalso();
    const agente = canalAgente();

    await handleKapsoWebhook(
      params(imagen(), {
        paymentProof: proof.port,
        paymentProofAck: ack.port,
        agentChannel: agente.port,
      }),
    );

    expect(ack.llamadas).toEqual([]);
    expect(agente.turnos).toEqual([]);
  });

  it('F-bis. `lost_claim` consume igual: la fila existe', async () => {
    const proof = intake('lost_claim', 'proof-1');
    const agente = canalAgente();

    await handleKapsoWebhook(
      params(imagen(), { paymentProof: proof.port, agentChannel: agente.port }),
    );

    expect(agente.turnos).toEqual([]);
  });
});

describe('5D.9F — lo que NO es un comprobante sigue igual', () => {
  it('D. una foto normal (`skipped`, sin fila) SÍ llega al agente', async () => {
    // La regresión que este fix no puede causar: bloquear todas las imágenes.
    // Una foto del local, de un producto o de cualquier cosa sale por
    // `skipped:no_match`, no tiene `proofId`, y el agente la ve como siempre.
    const proof = intake('skipped');
    const agente = canalAgente();

    await handleKapsoWebhook(
      params(imagen('wamid.FOTO_1'), { paymentProof: proof.port, agentChannel: agente.port }),
    );

    expect(proof.llamadas).toEqual(['wamid.FOTO_1']);
    expect(agente.turnos).toEqual(['wamid.FOTO_1']);
  });

  it('E. un texto normal conserva exactamente el comportamiento anterior', async () => {
    const proof = intake('skipped');
    const agente = canalAgente();

    await handleKapsoWebhook(
      params(texto('¿tienen hamburguesas?', 'wamid.TXT_9'), {
        paymentProof: proof.port,
        agentChannel: agente.port,
      }),
    );

    expect(agente.turnos).toEqual(['wamid.TXT_9']);
  });

  it('sin intake cableado, una imagen sigue llegando al agente', async () => {
    const agente = canalAgente();

    await handleKapsoWebhook(params(imagen(), { agentChannel: agente.port }));

    expect(agente.turnos).toEqual(['wamid.PROOF_1']);
  });
});

describe('5D.9F — el comprobante tampoco entra en la ráfaga que lee el modelo', () => {
  it('en [comprobante, texto] el turno es del texto y NO ve la imagen', async () => {
    // El ancla decide de qué mensaje es el turno; la ráfaga es lo que el modelo
    // LEE. Dejar el comprobante dentro devolvería el mismo fallo por otra
    // puerta: el modelo mirando un comprobante y opinando sobre el pago.
    const proof: PaymentProofIntake = {
      async capture(message) {
        return message.providerMessageId === 'wamid.PROOF_1'
          ? { result: 'captured', proofId: 'proof-1' }
          : { result: 'skipped' };
      },
    };
    const agente = canalAgente();
    const raw = lote(
      { id: 'wamid.PROOF_1', type: 'image', image: { id: 'media-1', mime_type: 'image/jpeg' } },
      { id: 'wamid.TXT_1', type: 'text', text: { body: 'ya pagué' } },
    );

    await handleKapsoWebhook(params(raw, { paymentProof: proof, agentChannel: agente.port }));

    expect(agente.turnos).toEqual(['wamid.TXT_1']);
    expect(agente.rafagas).toEqual([['wamid.TXT_1']]);
  });
});

describe('5D.9F — el recovery respeta la misma propiedad', () => {
  it('G. si el worker captura el comprobante, tampoco llama al agente', async () => {
    // Paridad entre las dos rutas: arreglar solo el webhook dejaría el mismo
    // mensaje contradictorio saliendo por el cron.
    const proof = intake('captured', 'proof-1');
    const ack = ackFalso();
    const agente = canalAgente();
    const p = params(imagen(), {
      paymentProof: proof.port,
      paymentProofAck: ack.port,
      agentChannel: agente.port,
    });

    const { acceptKapsoWebhook } = await import('./kapso');
    const accepted = await acceptKapsoWebhook(p);
    await events.claimEvent(accepted.pending!.rowId, WEBHOOK_LEASE_SECONDS);
    const base = Date.now();
    events.now = () => base + (WEBHOOK_LEASE_SECONDS + 1) * 1000;

    await runInboxTick({ selector: events, processing: p });

    expect(proof.llamadas).toEqual(['wamid.PROOF_1']);
    expect(ack.llamadas).toEqual(['wamid.PROOF_1']);
    expect(agente.turnos).toEqual([]);
  });

  it('y una foto normal recuperada SÍ llega al agente', async () => {
    const proof = intake('skipped');
    const agente = canalAgente();
    const p = params(imagen('wamid.FOTO_2'), {
      paymentProof: proof.port,
      agentChannel: agente.port,
    });

    const { acceptKapsoWebhook } = await import('./kapso');
    const accepted = await acceptKapsoWebhook(p);
    await events.claimEvent(accepted.pending!.rowId, WEBHOOK_LEASE_SECONDS);
    const base = Date.now();
    events.now = () => base + (WEBHOOK_LEASE_SECONDS + 1) * 1000;

    await runInboxTick({ selector: events, processing: p });

    expect(agente.turnos).toEqual(['wamid.FOTO_2']);
  });
});
