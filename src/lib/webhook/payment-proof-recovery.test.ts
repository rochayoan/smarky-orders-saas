import { describe, it, expect, beforeEach } from 'vitest';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  acceptKapsoWebhook,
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

/**
 * RECOVERY DEL COMPROBANTE DE PAGO (Fase 6D.2F.5D.9A).
 *
 * 5D.5 cableó `paymentProof` SOLO en la ruta del webhook. El worker de recovery
 * se quedó sin él, y el modo de fallo era el peor posible: reprocesaba todo lo
 * demás, marcaba el evento `processed`, y el comprobante del cliente
 * desaparecía sin error, sin log y sin fila.
 *
 * Con `WEBHOOK_ASYNC_ACK=true` ese hueco cae sobre el camino PRIMARIO —el que
 * queda cuando `after()` no llega a correr—, así que estos tests no prueban un
 * caso raro: prueban la garantía en la que se apoya el modo de producción.
 */

const SECRET = 'test-webhook-secret';
const CUSTOMER_RAW = '+591 700-00001';
const WAMID = 'wamid.PROOF_RECOVERY_1';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

function sign(rawBody: string): string {
  return createHmac('sha256', SECRET).update(rawBody, 'utf8').digest('hex');
}

function imagenEntrante(wamid = WAMID): string {
  return JSON.stringify({
    phone_number_id: 'pnid-1',
    message: {
      id: wamid,
      type: 'image',
      from: CUSTOMER_RAW,
      image: { id: 'media-1', mime_type: 'image/jpeg' },
      timestamp: 1_760_000_100,
      kapso: { direction: 'inbound', origin: 'customer', status: 'received' },
    },
    conversation: { id: 'kapso-conv-1', phone_number: CUSTOMER_RAW },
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

/**
 * Intake con la MISMA semántica que la fila real: `source_message_id` es UNIQUE
 * en 0017, así que un WAMID ya capturado devuelve `already_captured` y no vuelve
 * a subir nada. El doble lleva su propia lista de objetos «en R2» para que «no
 * duplica objeto» sea una consecuencia observable y no una afirmación.
 */
function intakeFalso() {
  const capturados = new Set<string>();
  const objetos: string[] = [];
  let lanzar: Error | null = null;
  const llamadas: string[] = [];

  const port: PaymentProofIntake = {
    async capture(message) {
      const wamid = message.providerMessageId ?? 'sin-wamid';
      llamadas.push(wamid);
      if (lanzar !== null) throw lanzar;
      if (capturados.has(wamid)) return { result: 'already_captured' };
      capturados.add(wamid);
      objetos.push(`payment-proofs/${wamid}.jpg`);
      return { result: 'captured' };
    },
  };

  return {
    port,
    llamadas,
    objetos,
    filas: capturados,
    fallarCon(error: Error | null) {
      lanzar = error;
    },
  };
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

let events: FakeWebhookEventStore;

beforeEach(() => {
  events = new FakeWebhookEventStore();
});

/** Params equivalentes a los de una ruta, con los puertos inyectables. */
function params(
  rawBody: string,
  over: Partial<HandleKapsoWebhookParams> = {},
): HandleKapsoWebhookParams {
  return {
    rawBody,
    headers: {
      signature: sign(rawBody),
      version: KAPSO_PAYLOAD_VERSION,
      event: KAPSO_SUPPORTED_EVENT,
      idempotencyKey: 'idem-recovery-1',
    },
    secret: SECRET,
    store: events,
    confirmOrder: NEVER_CONFIRM,
    ensureLocationRequest: NEVER_ENSURE,
    attachOrderLocation: NEVER_ATTACH,
    sendMenuCta: NEVER_SEND_CTA,
    ...over,
  };
}

/**
 * Reproduce el escenario exacto: se acepta (200 a Kapso), alguien reclama y
 * MUERE, vence el lease, y el cron encuentra trabajo abandonado.
 */
async function abandonarTrasAceptar(p: HandleKapsoWebhookParams): Promise<string> {
  const accepted = await acceptKapsoWebhook(p);
  const rowId = accepted.pending!.rowId;
  await events.claimEvent(rowId, WEBHOOK_LEASE_SECONDS);
  expect(events.rows.get(rowId)!.status).toBe('processing');

  const base = Date.now();
  events.now = () => base + (WEBHOOK_LEASE_SECONDS + 1) * 1000;
  return rowId;
}

describe('5D.9A — las dos rutas cablean los mismos puertos', () => {
  const webhook = read('../../app/api/kapso/webhook/route.ts');
  const worker = read('../../app/api/internal/webhook-events/worker/tick/route.ts');

  it('A. la ruta del webhook tiene paymentProof y su acuse', () => {
    expect(webhook).toContain('paymentProof: createPaymentProofIntake(');
    expect(webhook).toContain('paymentProofAck: createPaymentProofAck()');
  });

  it('B. el worker de recovery también, y con las MISMAS factories', () => {
    // No una variante «de recuperación»: las mismas funciones, del mismo módulo.
    expect(worker).toContain('paymentProof: createPaymentProofIntake(');
    expect(worker).toContain('paymentProofAck: createPaymentProofAck()');
    expect(worker).toContain("from '@/lib/payment-proof/service'");
  });

  it('B bis. y con el MISMO argumento: las dos reservan presupuesto (5D.9L.2)', () => {
    // La paridad de arriba dejó de poder comprobarse con «la llamada es
    // idéntica» en cuanto la fábrica pasó a llevar argumentos. Se comprueba lo
    // que de verdad importaba: que ninguna de las dos rutas se quede sin
    // deadline, que es como el aviso al mostrador dejaría de medirse.
    for (const [nombre, fuente] of [
      ['webhook', webhook],
      ['worker', worker],
    ] as const) {
      expect(fuente, nombre).toContain('startedAt: invocationStartedAt');
      expect(fuente, nombre).toContain('maxDurationSeconds: maxDuration');
    }
  });

  it('ningún puerto del webhook falta en el worker', () => {
    // Guardia contra la próxima vez: si alguien añade un puerto solo en una
    // ruta, esto lo señala en vez de dejarlo pasar dos fases.
    const puertos = [
      'confirmOrder',
      'ensureLocationRequest',
      'attachOrderLocation',
      'sendMenuCta',
      'quoteDynamicDelivery',
      'outbound',
      'agentChannel',
      'paymentProof',
      'paymentProofAck',
    ];
    for (const puerto of puertos) {
      expect(webhook, `el webhook no cablea ${puerto}`).toContain(`${puerto}:`);
      expect(worker, `el worker no cablea ${puerto}`).toContain(`${puerto}:`);
    }
  });
});

describe('5D.9A — el recovery captura lo que after() no llegó a capturar', () => {
  it('C. un media abandonado SÍ pasa por el intake al recuperarse', async () => {
    const intake = intakeFalso();
    const ack = ackFalso();
    const p = params(imagenEntrante(), { paymentProof: intake.port, paymentProofAck: ack.port });
    const rowId = await abandonarTrasAceptar(p);

    // Antes del tick no se capturó nada: `after()` murió sin llegar.
    expect(intake.llamadas).toEqual([]);

    const tick = await runInboxTick({ selector: events, processing: p });

    expect(tick).toMatchObject({ claimed: 1, processed: 1, failed: 0 });
    expect(intake.llamadas).toEqual([WAMID]);
    expect(intake.filas.size).toBe(1);
    expect(events.rows.get(rowId)!.status).toBe('processed');
  });

  it('F. con la captura correcta el evento SÍ completa', async () => {
    const intake = intakeFalso();
    const p = params(imagenEntrante(), { paymentProof: intake.port });
    const rowId = await abandonarTrasAceptar(p);

    await runInboxTick({ selector: events, processing: p });

    expect(events.rows.get(rowId)!.status).toBe('processed');
    expect(intake.objetos).toHaveLength(1);
  });

  it('G. si el recovery captura por PRIMERA vez, el acuse sale una vez', async () => {
    const intake = intakeFalso();
    const ack = ackFalso();
    const p = params(imagenEntrante(), { paymentProof: intake.port, paymentProofAck: ack.port });
    await abandonarTrasAceptar(p);

    await runInboxTick({ selector: events, processing: p });

    // El cliente no se queda sin acuse solo porque su comprobante lo salvara el
    // recovery en vez del camino rápido.
    expect(ack.llamadas).toEqual([WAMID]);
  });
});

describe('5D.9A — reprocesar no duplica nada', () => {
  it('D. un WAMID ya capturado no crea segunda fila ni segundo objeto', async () => {
    const intake = intakeFalso();
    const ack = ackFalso();
    const p = params(imagenEntrante(), { paymentProof: intake.port, paymentProofAck: ack.port });

    // Primera pasada: el recovery captura.
    const rowId = await abandonarTrasAceptar(p);
    await runInboxTick({ selector: events, processing: p });

    // Se fuerza una segunda vuelta sobre la MISMA fila, como haría una
    // reentrega de Kapso que reabre el evento.
    events.rows.get(rowId)!.status = 'received';
    events.rows.get(rowId)!.nextAttemptAt = events.now();
    await runInboxTick({ selector: events, processing: p });

    expect(intake.llamadas).toEqual([WAMID, WAMID]);
    // Se ofreció dos veces; produjo efecto una.
    expect(intake.filas.size).toBe(1);
    expect(intake.objetos).toEqual([`payment-proofs/${WAMID}.jpg`]);
  });

  it('H. `already_captured` en el recovery NO vuelve a mandar acuse', async () => {
    const intake = intakeFalso();
    const ack = ackFalso();
    const p = params(imagenEntrante(), { paymentProof: intake.port, paymentProofAck: ack.port });

    const rowId = await abandonarTrasAceptar(p);
    await runInboxTick({ selector: events, processing: p });
    events.rows.get(rowId)!.status = 'received';
    events.rows.get(rowId)!.nextAttemptAt = events.now();
    await runInboxTick({ selector: events, processing: p });

    expect(ack.llamadas).toEqual([WAMID]);
  });
});

describe('5D.9A — un fallo del comprobante no se traga el evento', () => {
  it('E. un fallo retryable deja el evento reintentable, NO `processed`', async () => {
    // Es la propiedad que hace segura la reejecución: si la captura no pudo
    // hacerse, el evento tiene que seguir vivo. Marcarlo `processed` sería
    // exactamente el fallo silencioso que esta fase corrige.
    const intake = intakeFalso();
    intake.fallarCon(new Error('payment_proof_capture:transient'));
    const p = params(imagenEntrante(), { paymentProof: intake.port });
    const rowId = await abandonarTrasAceptar(p);

    const tick = await runInboxTick({ selector: events, processing: p });

    // Cero procesados es lo que se está probando. El número de reclamos no:
    // con el reloj del doble congelado en el futuro, el backoff de 2 s del
    // primer reintento ya está vencido, así que la fila vuelve a estar
    // disponible dentro del MISMO tick y este gasta en ella su presupuesto de
    // 3. En producción el reloj avanza y el backoff se respeta.
    expect(tick.processed).toBe(0);
    expect(tick.failed).toBeGreaterThanOrEqual(1);

    const fila = events.rows.get(rowId)!;
    expect(fila.status).not.toBe('processed');
    expect(fila.status).toBe('received');
    expect(fila.nextAttemptAt).not.toBeNull();
  });

  it('E-bis. y el reintento posterior sí captura', async () => {
    const intake = intakeFalso();
    intake.fallarCon(new Error('payment_proof_capture:transient'));
    const p = params(imagenEntrante(), { paymentProof: intake.port });
    const rowId = await abandonarTrasAceptar(p);

    await runInboxTick({ selector: events, processing: p });

    // Se recupera el almacenamiento y vence el siguiente intento.
    intake.fallarCon(null);
    const fila = events.rows.get(rowId)!;
    fila.nextAttemptAt = events.now();

    await runInboxTick({ selector: events, processing: p });

    expect(intake.filas.size).toBe(1);
    expect(events.rows.get(rowId)!.status).toBe('processed');
  });

  it('un fallo del ACUSE no impide que el evento complete', async () => {
    // El acuse es cortesía: nunca puede reintentar un evento cuya captura ya
    // está hecha.
    const intake = intakeFalso();
    const ack: PaymentProofAck = {
      async sendReceipt() {
        throw new Error('Kapso 500');
      },
    };
    const p = params(imagenEntrante(), { paymentProof: intake.port, paymentProofAck: ack });
    const rowId = await abandonarTrasAceptar(p);

    const tick = await runInboxTick({ selector: events, processing: p });

    expect(tick).toMatchObject({ processed: 1, failed: 0 });
    expect(events.rows.get(rowId)!.status).toBe('processed');
    expect(intake.filas.size).toBe(1);
  });
});
