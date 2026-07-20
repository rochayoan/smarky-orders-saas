import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  handleKapsoWebhook,
  KAPSO_PAYLOAD_VERSION,
  KAPSO_SUPPORTED_EVENT,
  type AttachOrderLocation,
  type ConfirmOrder,
  type EnsureLocationRequest,
  type InsertProcessingInput,
  type WebhookEventStatus,
  type WebhookEventStore,
} from './kapso';
import type { ConfirmOrderInput, ConfirmOrderResult } from '@/lib/orders/confirm';
import type { EnsureLocationResult } from '@/lib/orders/location';
import type { AttachLocationInput, AttachLocationResult } from '@/lib/orders/attach-location';

const SECRET = 'test-webhook-secret';
const DRAFT_ID = '9f1c8f2e-1a2b-4c3d-8e4f-5a6b7c8d9e0f';
const FLOW_TOKEN = `order_${DRAFT_ID}`;

function sign(rawBody: string): string {
  return createHmac('sha256', SECRET).update(rawBody, 'utf8').digest('hex');
}

interface Row {
  key: string;
  status: WebhookEventStatus;
  messageId: string | null;
  payload?: unknown;
  error?: string;
}

class FakeStore implements WebhookEventStore {
  rows = new Map<string, Row>();
  private seq = 0;
  claimLost = false;
  markProcessedCalls = 0;
  lastInsert?: InsertProcessingInput;

  seed(key: string, status: WebhookEventStatus): string {
    const id = `seed-${key}`;
    this.rows.set(id, { key, status, messageId: null, payload: { seeded: true } });
    return id;
  }

  private findRow(key: string): (Row & { id: string }) | null {
    for (const [id, row] of this.rows) if (row.key === key) return { id, ...row };
    return null;
  }

  async findByKey(key: string) {
    const found = this.findRow(key);
    return found ? { id: found.id, status: found.status } : null;
  }

  async insertProcessing(
    input: InsertProcessingInput,
  ): Promise<{ id: string } | { duplicate: true }> {
    this.lastInsert = input;
    if (this.findRow(input.event_id)) return { duplicate: true };
    const id = `row-${++this.seq}`;
    this.rows.set(id, {
      key: input.event_id,
      status: 'processing',
      messageId: input.message_id,
      payload: input.payload,
    });
    return { id };
  }

  async claimFailedForRetry(id: string): Promise<boolean> {
    if (this.claimLost) return false;
    const row = this.rows.get(id);
    if (row && row.status === 'failed') {
      row.status = 'processing';
      return true;
    }
    return false;
  }

  async markProcessed(id: string): Promise<void> {
    this.markProcessedCalls += 1;
    this.rows.get(id)!.status = 'processed';
  }

  async markFailed(id: string, errorMessage: string): Promise<void> {
    const row = this.rows.get(id)!;
    row.status = 'failed';
    row.error = errorMessage;
  }
}

/** Confirmador configurable; captura el último input recibido. */
function fakeConfirmer(result: ConfirmOrderResult | (() => never)) {
  let lastInput: ConfirmOrderInput | undefined;
  const fn: ConfirmOrder = async (inp) => {
    lastInput = inp;
    if (typeof result === 'function') return result();
    return result;
  };
  return { fn, get lastInput() { return lastInput; } };
}

const CONFIRMED_PICKUP: ConfirmOrderResult = {
  result: 'confirmed',
  order: { id: 'ord-uuid', order_number: 'ORD-000001', status: 'confirmed' },
};

// ── Construcción de payloads/headers ──────────────────────────────────────

function messageBody(message: unknown, conversationPhone = '59170000000') {
  return JSON.stringify({ message, conversation: { phone_number: conversationPhone } });
}

function nfmKapsoMessage() {
  return {
    id: 'wamid.AAA',
    type: 'interactive',
    from: '59170000000',
    interactive: { type: 'nfm_reply', nfm_reply: { response_json: '{}' } },
    kapso: { flow_response: { order_draft_id: DRAFT_ID, flow_token: FLOW_TOKEN } },
  };
}

function headers(rawBody: string, overrides: Partial<Record<string, string | null>> = {}) {
  return {
    signature: sign(rawBody),
    version: KAPSO_PAYLOAD_VERSION,
    event: KAPSO_SUPPORTED_EVENT,
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

const NOOP_ENSURE: EnsureLocationRequest = async () => ({ result: 'not_applicable' });
const NOOP_ATTACH: AttachOrderLocation = async () => ({ result: 'not_found' });

function call(
  store: WebhookEventStore,
  confirmOrder: ConfirmOrder,
  rawBody: string,
  hdrs = headers(rawBody),
  ensureLocationRequest: EnsureLocationRequest = NOOP_ENSURE,
  attachOrderLocation: AttachOrderLocation = NOOP_ATTACH,
) {
  return handleKapsoWebhook({
    rawBody,
    headers: hdrs,
    secret: SECRET,
    store,
    confirmOrder,
    ensureLocationRequest,
    attachOrderLocation,
  });
}

const NOOP_CONFIRM: ConfirmOrder = async () => CONFIRMED_PICKUP;

const CONFIRMED_DELIVERY: ConfirmOrderResult = {
  result: 'confirmed',
  order: { id: 'ord-uuid', order_number: 'ORD-000002', status: 'awaiting_location' },
};

/** ensureLocationRequest falso que registra las llamadas. */
function fakeEnsure(result: EnsureLocationResult) {
  const calls: string[] = [];
  const fn: EnsureLocationRequest = async (orderId) => {
    calls.push(orderId);
    return result;
  };
  return { fn, calls };
}

const LOCATION_REQUEST_ID = 'wamid.LOCATION_REQUEST_1';

function locationMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: 'wamid.LOC_MSG_1',
    type: 'location',
    from: '59170000001',
    context: { id: LOCATION_REQUEST_ID },
    location: { latitude: -17.7833, longitude: -63.1821, address: 'Av. X 123', name: 'Casa' },
    ...overrides,
  };
}

const ATTACHED_RESULT: AttachLocationResult = {
  result: 'attached',
  order: { id: 'ord-uuid', order_number: 'ORD-000002', status: 'confirmed' },
};

/** attachOrderLocation falso; captura el último input recibido. */
function fakeAttach(result: AttachLocationResult | (() => never)) {
  let lastInput: AttachLocationInput | undefined;
  const fn: AttachOrderLocation = async (inp) => {
    lastInput = inp;
    if (typeof result === 'function') return result();
    return result;
  };
  return { fn, get lastInput() { return lastInput; } };
}

describe('handleKapsoWebhook — seguridad e idempotencia', () => {
  it('rechaza firma inválida (401) sin tocar el store', async () => {
    const raw = messageBody(nfmKapsoMessage());
    const store = new FakeStore();
    const res = await call(store, NOOP_CONFIRM, raw, headers(raw, { signature: 'deadbeef' }));
    expect(res.status).toBe(401);
    expect(store.rows.size).toBe(0);
  });

  it('rechaza firma con prefijo sha256= (V2 es hex directo)', async () => {
    const raw = messageBody(nfmKapsoMessage());
    const store = new FakeStore();
    const res = await call(store, NOOP_CONFIRM, raw, headers(raw, { signature: `sha256=${sign(raw)}` }));
    expect(res.status).toBe(401);
  });

  it('rechaza versión incorrecta (400)', async () => {
    const raw = messageBody(nfmKapsoMessage());
    const store = new FakeStore();
    const res = await call(store, NOOP_CONFIRM, raw, headers(raw, { version: 'v1' }));
    expect(res.status).toBe(400);
  });

  it('exige idempotency key (400)', async () => {
    const raw = messageBody(nfmKapsoMessage());
    const store = new FakeStore();
    const res = await call(store, NOOP_CONFIRM, raw, headers(raw, { idempotencyKey: null }));
    expect(res.status).toBe(400);
    expect(res.outcome).toBe('missing_idempotency_key');
  });

  it('processed -> duplicate (no reprocesa)', async () => {
    const raw = messageBody(nfmKapsoMessage());
    const store = new FakeStore();
    store.seed('idem-1', 'processed');
    const res = await call(store, NOOP_CONFIRM, raw);
    expect(res.body).toEqual({ ok: true, duplicate: true });
    expect(store.markProcessedCalls).toBe(0);
  });

  it('processing -> in_progress', async () => {
    const raw = messageBody(nfmKapsoMessage());
    const store = new FakeStore();
    store.seed('idem-1', 'processing');
    const res = await call(store, NOOP_CONFIRM, raw);
    expect(res.body).toEqual({ ok: true, in_progress: true });
  });

  it('guarda message.id en webhook_events al insertar', async () => {
    const raw = messageBody(nfmKapsoMessage());
    const store = new FakeStore();
    await call(store, NOOP_CONFIRM, raw);
    expect(store.lastInsert?.message_id).toBe('wamid.AAA');
  });
});

describe('handleKapsoWebhook — nfm_reply', () => {
  it('pickup válido: usa kapso.flow_response y responde confirmed/processed', async () => {
    const raw = messageBody(nfmKapsoMessage());
    const store = new FakeStore();
    const confirmer = fakeConfirmer(CONFIRMED_PICKUP);
    const res = await call(store, confirmer.fn, raw);
    expect(res.status).toBe(200);
    expect(res.outcome).toBe('processed');
    expect(res.body).toMatchObject({
      ok: true,
      handled: 'nfm_reply',
      order_number: 'ORD-000001',
      status: 'confirmed',
      result: 'confirmed',
    });
    // Confirmó con los datos de kapso.flow_response.
    expect(confirmer.lastInput).toMatchObject({
      orderDraftId: DRAFT_ID,
      flowToken: FLOW_TOKEN,
      customerPhoneDigits: '59170000000',
      sourceMessageId: 'wamid.AAA',
    });
  });

  it('delivery válido: status awaiting_location', async () => {
    const raw = messageBody(nfmKapsoMessage());
    const store = new FakeStore();
    const confirmer = fakeConfirmer({
      result: 'confirmed',
      order: { id: 'ord', order_number: 'ORD-000002', status: 'awaiting_location' },
    });
    const res = await call(store, confirmer.fn, raw);
    expect(res.body).toMatchObject({ status: 'awaiting_location', result: 'confirmed' });
  });

  it('fallback: usa response_json cuando no hay kapso.flow_response', async () => {
    const message = {
      id: 'wamid.BBB',
      type: 'interactive',
      from: '59170000000',
      interactive: {
        type: 'nfm_reply',
        nfm_reply: { response_json: JSON.stringify({ order_draft_id: DRAFT_ID, flow_token: FLOW_TOKEN }) },
      },
    };
    const raw = messageBody(message);
    const store = new FakeStore();
    const confirmer = fakeConfirmer(CONFIRMED_PICKUP);
    const res = await call(store, confirmer.fn, raw);
    expect(res.outcome).toBe('processed');
    expect(confirmer.lastInput?.orderDraftId).toBe(DRAFT_ID);
  });

  it('response_json inválido: result invalid, processed, sin confirmar', async () => {
    const message = {
      id: 'wamid.CCC',
      type: 'interactive',
      from: '59170000000',
      interactive: { type: 'nfm_reply', nfm_reply: { response_json: '{no-json' } },
    };
    const raw = messageBody(message);
    const store = new FakeStore();
    let confirmCalled = false;
    const res = await call(store, async () => { confirmCalled = true; return CONFIRMED_PICKUP; }, raw);
    expect(res.outcome).toBe('processed');
    expect(res.body).toMatchObject({ ok: false, result: 'invalid' });
    expect(confirmCalled).toBe(false);
  });

  it('mensaje no interactivo: ignorado y processed', async () => {
    const raw = messageBody({ id: 'wamid.T', type: 'text', text: { body: 'hola' } });
    const store = new FakeStore();
    const res = await call(store, NOOP_CONFIRM, raw);
    expect(res.outcome).toBe('processed');
    expect(res.body).toMatchObject({ result: 'ignored' });
  });

  it('interactivo no nfm_reply: ignorado y processed', async () => {
    const raw = messageBody({
      id: 'wamid.T',
      type: 'interactive',
      interactive: { type: 'button_reply' },
    });
    const store = new FakeStore();
    const res = await call(store, NOOP_CONFIRM, raw);
    expect(res.outcome).toBe('processed');
    expect(res.body).toMatchObject({ result: 'ignored' });
  });

  it('confirmación rechazada (not_found): ok:false rejected, processed', async () => {
    const raw = messageBody(nfmKapsoMessage());
    const store = new FakeStore();
    const res = await call(store, async () => ({ result: 'not_found' }), raw);
    expect(res.outcome).toBe('processed');
    expect(res.body).toMatchObject({ ok: false, result: 'rejected', reason: 'not_found' });
  });

  it('respuesta idempotente (already_confirmed): processed', async () => {
    const raw = messageBody(nfmKapsoMessage());
    const store = new FakeStore();
    const res = await call(store, async () => ({
      result: 'already_confirmed',
      order: { id: 'ord', order_number: 'ORD-000001', status: 'confirmed' },
    }), raw);
    expect(res.outcome).toBe('processed');
    expect(res.body).toMatchObject({ result: 'already_confirmed' });
  });

  it('conflicto: processed con result conflict', async () => {
    const raw = messageBody(nfmKapsoMessage());
    const store = new FakeStore();
    const res = await call(store, async () => ({ result: 'conflict', reason: 'source_message_id_conflict' }), raw);
    expect(res.outcome).toBe('processed');
    expect(res.body).toMatchObject({ result: 'conflict' });
  });

  it('error real del confirmador: failed y 500', async () => {
    const raw = messageBody(nfmKapsoMessage());
    const store = new FakeStore();
    const res = await call(store, async () => { throw new Error('db down'); }, raw);
    expect(res.status).toBe(500);
    expect(res.outcome).toBe('failed');
    expect([...store.rows.values()][0].status).toBe('failed');
  });

  it('reintenta un evento failed y termina processed', async () => {
    const raw = messageBody(nfmKapsoMessage());
    const store = new FakeStore();
    const id = store.seed('idem-1', 'failed');
    const res = await call(store, NOOP_CONFIRM, raw);
    expect(res.outcome).toBe('processed');
    expect(store.rows.get(id)!.status).toBe('processed');
  });

  it('normaliza el teléfono con + y espacios antes de confirmar', async () => {
    const raw = messageBody(nfmKapsoMessage(), '+591 7000-0000');
    const store = new FakeStore();
    const confirmer = fakeConfirmer(CONFIRMED_PICKUP);
    await call(store, confirmer.fn, raw);
    expect(confirmer.lastInput?.customerPhoneDigits).toBe('59170000000');
  });

  it('usa message.from cuando no hay conversation.phone_number', async () => {
    const message = { ...nfmKapsoMessage(), from: '+591 7111 2222' };
    const raw = JSON.stringify({ message }); // sin conversation
    const store = new FakeStore();
    const confirmer = fakeConfirmer(CONFIRMED_PICKUP);
    await call(store, confirmer.fn, raw);
    expect(confirmer.lastInput?.customerPhoneDigits).toBe('59171112222');
  });
});

describe('handleKapsoWebhook — payloads batched (buffering)', () => {
  it('un payload batched responde 422 unsupported_batch sin tocar el store', async () => {
    const raw = JSON.stringify({ batch: true, data: [{ message: nfmKapsoMessage() }] });
    const store = new FakeStore();
    let confirmCalled = false;
    const res = await call(store, async () => { confirmCalled = true; return CONFIRMED_PICKUP; }, raw);
    expect(res.status).toBe(422);
    expect(res.outcome).toBe('unsupported_batch');
    expect(res.body).toEqual({ ok: false, error: 'unsupported_batch' });
    expect(store.rows.size).toBe(0);
    expect(confirmCalled).toBe(false);
  });

  it('un array en payload.data (sin batch:true) no se interpreta como evento individual', async () => {
    // Forma antigua/buffered: el message solo estaría bajo data[]. No se lee.
    const raw = JSON.stringify({ data: [{ message: nfmKapsoMessage() }] });
    const store = new FakeStore();
    let confirmCalled = false;
    const res = await call(store, async () => { confirmCalled = true; return CONFIRMED_PICKUP; }, raw);
    // No es batch (falta batch:true) ni evento individual válido: se ignora, no confirma.
    expect(res.outcome).toBe('processed');
    expect(res.body).toMatchObject({ result: 'ignored' });
    expect(confirmCalled).toBe(false);
  });
});

describe('handleKapsoWebhook — solicitud de ubicación (3.3A)', () => {
  it('pickup confirmado NO llama a ensureLocationRequest', async () => {
    const raw = messageBody(nfmKapsoMessage());
    const store = new FakeStore();
    const ensure = fakeEnsure({ result: 'requested' });
    const res = await call(store, async () => CONFIRMED_PICKUP, raw, headers(raw), ensure.fn);
    expect(res.body).toMatchObject({ status: 'confirmed', result: 'confirmed' });
    expect(ensure.calls).toHaveLength(0);
  });

  it('delivery confirmado llama una vez y responde location_requested', async () => {
    const raw = messageBody(nfmKapsoMessage());
    const store = new FakeStore();
    const ensure = fakeEnsure({ result: 'requested' });
    const res = await call(store, async () => CONFIRMED_DELIVERY, raw, headers(raw), ensure.fn);
    expect(res.status).toBe(200);
    expect(res.outcome).toBe('processed');
    expect(res.body).toMatchObject({
      ok: true,
      handled: 'nfm_reply',
      order_id: 'ord-uuid',
      order_number: 'ORD-000002',
      status: 'awaiting_location',
      result: 'location_requested',
    });
    expect(ensure.calls).toEqual(['ord-uuid']);
  });

  it('already_confirmed con wamid ya guardado: no reenvía y responde already_confirmed', async () => {
    const raw = messageBody(nfmKapsoMessage());
    const store = new FakeStore();
    const ensure = fakeEnsure({ result: 'already_requested' });
    const res = await call(
      store,
      async () => ({
        result: 'already_confirmed',
        order: { id: 'ord-uuid', order_number: 'ORD-000002', status: 'awaiting_location' },
      }),
      raw,
      headers(raw),
      ensure.fn,
    );
    expect(res.outcome).toBe('processed');
    expect(res.body).toMatchObject({ status: 'awaiting_location', result: 'already_confirmed' });
    expect(ensure.calls).toEqual(['ord-uuid']); // consulta idempotente, sin envío real
  });

  it('already_confirmed SIN wamid (reintento): vuelve a intentar y responde location_requested', async () => {
    const raw = messageBody(nfmKapsoMessage());
    const store = new FakeStore();
    const ensure = fakeEnsure({ result: 'requested' });
    const res = await call(
      store,
      async () => ({
        result: 'already_confirmed',
        order: { id: 'ord-uuid', order_number: 'ORD-000002', status: 'awaiting_location' },
      }),
      raw,
      headers(raw),
      ensure.fn,
    );
    expect(res.outcome).toBe('processed');
    expect(res.body).toMatchObject({ status: 'awaiting_location', result: 'location_requested' });
    expect(ensure.calls).toEqual(['ord-uuid']);
  });

  it('fallo de envío: evento failed y 500 (pedido queda awaiting_location)', async () => {
    const raw = messageBody(nfmKapsoMessage());
    const store = new FakeStore();
    const ensure = fakeEnsure({ result: 'send_failed', error: 'timeout' });
    const res = await call(store, async () => CONFIRMED_DELIVERY, raw, headers(raw), ensure.fn);
    expect(res.status).toBe(500);
    expect(res.outcome).toBe('failed');
    const row = [...store.rows.values()][0];
    expect(row.status).toBe('failed');
    expect(row.error).toContain('location_request_failed:timeout');
  });

  it('reintento de evento failed vuelve a intentar el envío', async () => {
    const raw = messageBody(nfmKapsoMessage());
    const store = new FakeStore();
    const id = store.seed('idem-1', 'failed');
    const ensure = fakeEnsure({ result: 'requested' });
    const res = await call(
      store,
      async () => ({
        result: 'already_confirmed',
        order: { id: 'ord-uuid', order_number: 'ORD-000002', status: 'awaiting_location' },
      }),
      raw,
      headers(raw),
      ensure.fn,
    );
    expect(res.outcome).toBe('processed');
    expect(store.rows.get(id)!.status).toBe('processed');
    expect(ensure.calls).toEqual(['ord-uuid']);
    expect(res.body).toMatchObject({ result: 'location_requested' });
  });
});

describe('handleKapsoWebhook — mensaje entrante location (3.3B)', () => {
  it('ubicación válida correlacionada por context.id: processed, attached', async () => {
    const raw = messageBody(locationMessage());
    const store = new FakeStore();
    const attach = fakeAttach(ATTACHED_RESULT);
    const res = await call(store, NOOP_CONFIRM, raw, headers(raw), NOOP_ENSURE, attach.fn);
    expect(res.status).toBe(200);
    expect(res.outcome).toBe('processed');
    expect(res.body).toEqual({
      ok: true,
      handled: 'location',
      order_id: 'ord-uuid',
      order_number: 'ORD-000002',
      status: 'confirmed',
      result: 'attached',
    });
    expect(attach.lastInput).toMatchObject({
      contextId: LOCATION_REQUEST_ID,
      customerPhoneDigits: '59170000000', // conversation.phone_number (default de messageBody)
      latitude: -17.7833,
      longitude: -63.1821,
      address: 'Av. X 123',
      name: 'Casa',
    });
  });

  it('teléfono desde conversation.phone_number', async () => {
    const raw = messageBody(locationMessage(), '59171234567');
    const store = new FakeStore();
    const attach = fakeAttach(ATTACHED_RESULT);
    await call(store, NOOP_CONFIRM, raw, headers(raw), NOOP_ENSURE, attach.fn);
    expect(attach.lastInput?.customerPhoneDigits).toBe('59171234567');
  });

  it('fallback a message.from cuando no hay conversation.phone_number', async () => {
    const message = locationMessage({ from: '59179998877' });
    const raw = JSON.stringify({ message }); // sin conversation
    const store = new FakeStore();
    const attach = fakeAttach(ATTACHED_RESULT);
    await call(store, NOOP_CONFIRM, raw, headers(raw), NOOP_ENSURE, attach.fn);
    expect(attach.lastInput?.customerPhoneDigits).toBe('59179998877');
  });

  it('normaliza teléfono con +, espacios y guiones', async () => {
    const raw = messageBody(locationMessage(), '+591 7000-0001');
    const store = new FakeStore();
    const attach = fakeAttach(ATTACHED_RESULT);
    await call(store, NOOP_CONFIRM, raw, headers(raw), NOOP_ENSURE, attach.fn);
    expect(attach.lastInput?.customerPhoneDigits).toBe('59170000001');
  });

  it('latitude inválida: invalid, processed, sin llamar a attachOrderLocation', async () => {
    const raw = messageBody(locationMessage({ location: { latitude: 91, longitude: 0 } }));
    const store = new FakeStore();
    const attach = fakeAttach(ATTACHED_RESULT);
    const res = await call(store, NOOP_CONFIRM, raw, headers(raw), NOOP_ENSURE, attach.fn);
    expect(res.outcome).toBe('processed');
    expect(res.body).toMatchObject({ ok: false, handled: 'location', result: 'invalid' });
    expect(attach.lastInput).toBeUndefined();
  });

  it('longitude inválida: invalid, processed, sin llamar a attachOrderLocation', async () => {
    const raw = messageBody(locationMessage({ location: { latitude: 0, longitude: 181 } }));
    const store = new FakeStore();
    const attach = fakeAttach(ATTACHED_RESULT);
    const res = await call(store, NOOP_CONFIRM, raw, headers(raw), NOOP_ENSURE, attach.fn);
    expect(res.outcome).toBe('processed');
    expect(res.body).toMatchObject({ result: 'invalid' });
    expect(attach.lastInput).toBeUndefined();
  });

  it('context.id ausente: invalid, processed, sin llamar a attachOrderLocation', async () => {
    const raw = messageBody(locationMessage({ context: {} }));
    const store = new FakeStore();
    const attach = fakeAttach(ATTACHED_RESULT);
    const res = await call(store, NOOP_CONFIRM, raw, headers(raw), NOOP_ENSURE, attach.fn);
    expect(res.outcome).toBe('processed');
    expect(res.body).toMatchObject({ result: 'invalid' });
    expect(attach.lastInput).toBeUndefined();
  });

  it('pedido no encontrado (not_found): rejected, processed', async () => {
    const raw = messageBody(locationMessage());
    const store = new FakeStore();
    const attach = fakeAttach({ result: 'not_found' });
    const res = await call(store, NOOP_CONFIRM, raw, headers(raw), NOOP_ENSURE, attach.fn);
    expect(res.outcome).toBe('processed');
    expect(res.body).toMatchObject({ ok: false, handled: 'location', result: 'rejected', reason: 'not_found' });
  });

  it('phone_mismatch: rejected, processed', async () => {
    const raw = messageBody(locationMessage());
    const store = new FakeStore();
    const attach = fakeAttach({ result: 'phone_mismatch' });
    const res = await call(store, NOOP_CONFIRM, raw, headers(raw), NOOP_ENSURE, attach.fn);
    expect(res.outcome).toBe('processed');
    expect(res.body).toMatchObject({ result: 'rejected', reason: 'phone_mismatch' });
  });

  it('status distinto de awaiting_location (invalid_status): rejected, processed', async () => {
    const raw = messageBody(locationMessage());
    const store = new FakeStore();
    const attach = fakeAttach({ result: 'invalid_status' });
    const res = await call(store, NOOP_CONFIRM, raw, headers(raw), NOOP_ENSURE, attach.fn);
    expect(res.outcome).toBe('processed');
    expect(res.body).toMatchObject({ result: 'rejected', reason: 'invalid_status' });
  });

  it('ubicación ya guardada (already_attached): processed, mismo resultado', async () => {
    const raw = messageBody(locationMessage());
    const store = new FakeStore();
    const attach = fakeAttach({
      result: 'already_attached',
      order: { id: 'ord-uuid', order_number: 'ORD-000002', status: 'confirmed' },
    });
    const res = await call(store, NOOP_CONFIRM, raw, headers(raw), NOOP_ENSURE, attach.fn);
    expect(res.outcome).toBe('processed');
    expect(res.body).toMatchObject({ status: 'confirmed', result: 'already_attached' });
  });

  it('segunda ubicación con coordenadas diferentes (location_conflict): processed, conflict', async () => {
    const raw = messageBody(locationMessage());
    const store = new FakeStore();
    const attach = fakeAttach({ result: 'location_conflict' });
    const res = await call(store, NOOP_CONFIRM, raw, headers(raw), NOOP_ENSURE, attach.fn);
    expect(res.outcome).toBe('processed');
    expect(res.body).toEqual({ ok: true, handled: 'location', result: 'conflict' });
  });

  it('concurrent_update: fallo transitorio -> marca el evento failed y responde 500', async () => {
    const raw = messageBody(locationMessage());
    const store = new FakeStore();
    const attach = fakeAttach({ result: 'concurrent_update' });
    const res = await call(store, NOOP_CONFIRM, raw, headers(raw), NOOP_ENSURE, attach.fn);
    expect(res.status).toBe(500);
    expect(res.outcome).toBe('failed');
    const row = [...store.rows.values()][0];
    expect(row.status).toBe('failed');
    expect(row.error).toContain('location_attach_failed:concurrent_update');
    // El payload del evento no se modifica ni se borra.
    expect(row.payload).toEqual(JSON.parse(raw));
  });

  it('concurrent_update no filtra coordenadas ni datos sensibles en el error registrado', async () => {
    const raw = messageBody(locationMessage());
    const store = new FakeStore();
    const attach = fakeAttach({ result: 'concurrent_update' });
    await call(store, NOOP_CONFIRM, raw, headers(raw), NOOP_ENSURE, attach.fn);
    const row = [...store.rows.values()][0];
    expect(row.error).not.toMatch(/-?\d+\.\d+/); // sin latitud/longitud
    expect(row.error).not.toContain('59170000000'); // sin teléfono
  });

  it('reintento tras concurrent_update: el evento failed puede reclamarse de nuevo', async () => {
    const raw = messageBody(locationMessage());
    const store = new FakeStore();
    const id = store.seed('idem-1', 'failed');
    // El reintento vuelve a chocar con la carrera: sigue failed (reintentable de nuevo).
    const attach = fakeAttach({ result: 'concurrent_update' });
    const res = await call(store, NOOP_CONFIRM, raw, headers(raw), NOOP_ENSURE, attach.fn);
    expect(res.status).toBe(500);
    expect(res.outcome).toBe('failed');
    expect(store.rows.get(id)!.status).toBe('failed');
    expect(store.rows.size).toBe(1); // no se duplicó el evento
  });

  it('reintento tras concurrent_update: si la ubicación queda guardada, termina processed', async () => {
    const raw = messageBody(locationMessage());
    const store = new FakeStore();
    const id = store.seed('idem-1', 'failed');
    const attach = fakeAttach(ATTACHED_RESULT); // esta vez logra adjuntar
    const res = await call(store, NOOP_CONFIRM, raw, headers(raw), NOOP_ENSURE, attach.fn);
    expect(res.status).toBe(200);
    expect(res.outcome).toBe('processed');
    expect(store.rows.get(id)!.status).toBe('processed');
    expect(res.body).toMatchObject({ handled: 'location', result: 'attached' });
  });

  it('misma X-Idempotency-Key repetida: duplicate, sin llamar a attachOrderLocation', async () => {
    const raw = messageBody(locationMessage());
    const store = new FakeStore();
    store.seed('idem-1', 'processed');
    const attach = fakeAttach(ATTACHED_RESULT);
    const res = await call(store, NOOP_CONFIRM, raw, headers(raw), NOOP_ENSURE, attach.fn);
    expect(res.body).toEqual({ ok: true, duplicate: true });
    expect(attach.lastInput).toBeUndefined();
  });

  it('nueva X-Idempotency-Key para una ubicación ya adjuntada: llama de nuevo y responde already_attached', async () => {
    const raw = messageBody(locationMessage());
    const store = new FakeStore();
    const attach = fakeAttach({
      result: 'already_attached',
      order: { id: 'ord-uuid', order_number: 'ORD-000002', status: 'confirmed' },
    });
    const res = await call(
      store,
      NOOP_CONFIRM,
      raw,
      headers(raw, { idempotencyKey: 'idem-nueva' }),
      NOOP_ENSURE,
      attach.fn,
    );
    expect(res.outcome).toBe('processed');
    expect(res.body).toMatchObject({ result: 'already_attached' });
    expect(attach.lastInput).toBeDefined();
  });

  it('error real de infraestructura: failed y 500', async () => {
    const raw = messageBody(locationMessage());
    const store = new FakeStore();
    const attach = fakeAttach(() => { throw new Error('db down'); });
    const res = await call(store, NOOP_CONFIRM, raw, headers(raw), NOOP_ENSURE, attach.fn);
    expect(res.status).toBe(500);
    expect(res.outcome).toBe('failed');
    expect([...store.rows.values()][0].status).toBe('failed');
  });

  it('guarda message.id (de la ubicación) en webhook_events', async () => {
    const raw = messageBody(locationMessage());
    const store = new FakeStore();
    const attach = fakeAttach(ATTACHED_RESULT);
    await call(store, NOOP_CONFIRM, raw, headers(raw), NOOP_ENSURE, attach.fn);
    expect(store.lastInsert?.message_id).toBe('wamid.LOC_MSG_1');
  });
});
