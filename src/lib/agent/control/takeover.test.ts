import { describe, it, expect, beforeEach } from 'vitest';
import { handleHumanTakeover } from './takeover';
import { PAUSE_REASON_HUMAN_BUSINESS_APP } from '@/lib/agent/core/types';
import type {
  AgentConversationRef,
  AgentPauseState,
  AgentStore,
  InsertAgentMessageInput,
  InsertControlEventInput,
  InsertControlEventResult,
  InsertMessageResult,
  PauseConversationInput,
  PauseConversationResult,
  ResumeConversationInput,
  ResumeConversationResult,
  UpsertConversationInput,
} from '@/lib/agent/core/types';
import { parseKapsoProvenance } from '@/lib/kapso/channel/provenance';
import type { AgentConversationState } from '@/types';

/**
 * Human takeover (Fase 6D.2F.2B).
 *
 * El doble de `AgentStore` no es un mock permisivo: reproduce las garantías que
 * la migración 0014 impone en Postgres, porque son ellas las que hacen seguro el
 * takeover. Un fake que aceptase todo daría tests verdes sobre un sistema roto.
 *
 *   · agent_conversations.customer_phone            UNIQUE
 *   · agent_messages.provider_message_id            UNIQUE parcial (where not null)
 *   · agent_control_events (conv, action, wamid)    UNIQUE parcial (where not null)
 *   · combinaciones direction × role × actor        solo 4 representables
 *   · pausa                                         guardada por state='active'
 *   · CHECK de estado                               paused ⇒ paused_at/reason/source
 *                                                   no nulos y resumed_at nulo
 */

interface FakeConversation {
  id: string;
  customer_phone: string;
  last_provider_conversation_id: string | null;
  provider_phone_number_id: string | null;
  state: AgentConversationState;
  paused_at: string | null;
  pause_expires_at: string | null;
  pause_reason: string | null;
  pause_source: string | null;
  resumed_at: string | null;
  first_customer_message_at: string | null;
  last_customer_message_at: string | null;
  last_human_message_at: string | null;
}

/** Las 4 combinaciones representables de las 16 posibles (0014). */
const REPRESENTABLE = new Set([
  'inbound|user|customer',
  'outbound|assistant|ai',
  'outbound|assistant|human',
  'outbound|assistant|automation',
]);

class FakeAgentStore implements AgentStore {
  conversations: FakeConversation[] = [];
  messages: InsertAgentMessageInput[] = [];
  controlEvents: InsertControlEventInput[] = [];
  calls: string[] = [];

  private seq = 0;

  private byId(id: string): FakeConversation {
    const found = this.conversations.find((c) => c.id === id);
    if (!found) throw new Error(`fk violation: conversation ${id} no existe`);
    return found;
  }

  async upsertConversation(input: UpsertConversationInput): Promise<AgentConversationRef> {
    this.calls.push('upsertConversation');
    let row = this.conversations.find((c) => c.customer_phone === input.customerPhone);
    if (!row) {
      row = {
        id: `conv-${++this.seq}`,
        customer_phone: input.customerPhone,
        last_provider_conversation_id: null,
        provider_phone_number_id: null,
        state: 'active',
        paused_at: null,
        pause_expires_at: null,
        pause_reason: null,
        pause_source: null,
        resumed_at: null,
        first_customer_message_at: null,
        last_customer_message_at: null,
        last_human_message_at: null,
      };
      this.conversations.push(row);
    }
    // Un null no debe borrar la referencia que ya teníamos guardada.
    if (input.providerConversationId !== null) {
      row.last_provider_conversation_id = input.providerConversationId;
    }
    if (input.providerPhoneNumberId !== null) {
      row.provider_phone_number_id = input.providerPhoneNumberId;
    }
    return { id: row.id, state: row.state };
  }

  async insertMessage(input: InsertAgentMessageInput): Promise<InsertMessageResult> {
    this.calls.push('insertMessage');
    this.byId(input.agentConversationId);

    const combo = `${input.direction}|${input.role}|${input.actor}`;
    if (!REPRESENTABLE.has(combo)) {
      throw new Error(`check violation: combinación no representable ${combo}`);
    }
    if (input.direction === 'inbound' && input.content === null && input.contentType === 'text') {
      throw new Error('check violation: text sin contenido');
    }
    // UNIQUE parcial: solo colisiona cuando hay wamid.
    if (
      input.providerMessageId !== null &&
      this.messages.some((m) => m.providerMessageId === input.providerMessageId)
    ) {
      return 'duplicate';
    }
    this.messages.push(input);
    return 'inserted';
  }

  async touchCustomerMessageAt(id: string, timestamp: string): Promise<void> {
    this.calls.push('touchCustomerMessageAt');
    const row = this.byId(id);
    if (row.first_customer_message_at === null) {
      row.first_customer_message_at = timestamp;
      row.last_customer_message_at = timestamp;
      return;
    }
    if (timestamp > row.last_customer_message_at!) row.last_customer_message_at = timestamp;
    if (timestamp < row.first_customer_message_at) row.first_customer_message_at = timestamp;
  }

  async touchHumanMessageAt(id: string, timestamp: string): Promise<void> {
    this.calls.push('touchHumanMessageAt');
    const row = this.byId(id);
    if (row.last_human_message_at === null || timestamp > row.last_human_message_at) {
      row.last_human_message_at = timestamp;
    }
  }

  async pauseConversation(input: PauseConversationInput): Promise<PauseConversationResult> {
    this.calls.push('pauseConversation');
    const row = this.byId(input.agentConversationId);
    // UPDATE ... where state='active': una reentrega no reescribe paused_at.
    if (row.state !== 'active') return 'already_paused';
    row.state = 'paused';
    row.paused_at = input.pausedAt;
    row.pause_expires_at = null;
    row.pause_reason = input.reason;
    row.pause_source = input.source;
    row.resumed_at = null;
    assertStateInvariant(row);
    return 'paused';
  }

  async resumeConversation(input: ResumeConversationInput): Promise<ResumeConversationResult> {
    this.calls.push('resumeConversation');
    const row = this.byId(input.agentConversationId);
    // UPDATE ... where state='paused': contraparte del guard de la pausa.
    if (row.state !== 'paused') return 'already_active';
    row.state = 'active';
    row.paused_at = null;
    row.pause_expires_at = null;
    row.pause_reason = null;
    row.pause_source = null;
    row.resumed_at = input.resumedAt;
    assertStateInvariant(row);
    return 'resumed';
  }

  async hasResumeEvent(id: string, resumedAt: string): Promise<boolean> {
    this.calls.push('hasResumeEvent');
    return this.controlEvents.some(
      (e) =>
        e.agentConversationId === id &&
        e.action === 'resume' &&
        (e.metadata as { resumed_at?: string } | null)?.resumed_at === resumedAt,
    );
  }

  async insertControlEvent(input: InsertControlEventInput): Promise<InsertControlEventResult> {
    this.calls.push('insertControlEvent');
    this.byId(input.agentConversationId);
    if (
      input.providerMessageId !== null &&
      this.controlEvents.some(
        (e) =>
          e.agentConversationId === input.agentConversationId &&
          e.action === input.action &&
          e.providerMessageId === input.providerMessageId,
      )
    ) {
      return 'duplicate';
    }
    this.controlEvents.push(input);
    return 'inserted';
  }

  async findPauseStateByPhone(customerPhone: string): Promise<AgentPauseState | null> {
    this.calls.push('findPauseStateByPhone');
    const row = this.conversations.find((c) => c.customer_phone === customerPhone);
    if (!row) return null;
    return {
      conversationId: row.id,
      state: row.state,
      pausedAt: row.paused_at,
      pauseExpiresAt: row.pause_expires_at,
      pauseReason: row.pause_reason,
      pauseSource: row.pause_source,
      resumedAt: row.resumed_at,
    };
  }
}

/** CHECK de coherencia del estado de control (0014). */
function assertStateInvariant(row: FakeConversation): void {
  if (row.state === 'paused') {
    if (row.paused_at === null || row.pause_reason === null || row.pause_source === null) {
      throw new Error('check violation: paused exige paused_at, pause_reason y pause_source');
    }
    if (row.resumed_at !== null) {
      throw new Error('check violation: paused no admite resumed_at');
    }
  }
  if (row.state === 'active') {
    const dirty =
      row.paused_at !== null ||
      row.pause_expires_at !== null ||
      row.pause_reason !== null ||
      row.pause_source !== null;
    if (dirty) throw new Error('check violation: active exige los campos de pausa a NULL');
  }
}

// ── Payloads del proveedor ───────────────────────────────────────────────────

const WAMID = 'wamid.HBgMNTkxNzAwMDAwMDAxFQIAERgS';
const PHONE_RAW = '+591 700-00001';
const PHONE_DIGITS = '59170000001';

function sentPayload(
  overrides: {
    origin?: string | null;
    direction?: string | null;
    wamid?: string | null;
    phone?: string | null;
    rootPhoneNumberId?: string | null;
    conversationPhoneNumberId?: string | null;
    text?: string;
  } = {},
): Record<string, unknown> {
  const kapso: Record<string, unknown> = {
    direction: overrides.direction === undefined ? 'outbound' : overrides.direction,
    origin: overrides.origin === undefined ? 'business_app' : overrides.origin,
    status: 'sent',
  };
  const message: Record<string, unknown> = {
    type: 'text',
    text: { body: overrides.text ?? 'Ya te lo mando, jefe' },
    to: overrides.phone === undefined ? PHONE_RAW : overrides.phone,
    from: '59177777777', // número del NEGOCIO: nunca es la identidad del cliente
    timestamp: 1_760_000_000,
    kapso,
  };
  if (overrides.wamid !== null) message.id = overrides.wamid ?? WAMID;

  const conversation: Record<string, unknown> = {
    id: 'kapso-conv-1',
    phone_number: overrides.phone === undefined ? PHONE_RAW : overrides.phone,
  };
  if (overrides.conversationPhoneNumberId !== undefined) {
    conversation.phone_number_id = overrides.conversationPhoneNumberId;
  }

  const root: Record<string, unknown> = { message, conversation };
  if (overrides.rootPhoneNumberId !== undefined) {
    root.phone_number_id = overrides.rootPhoneNumberId;
  }
  return root;
}

function receivedPayload(): Record<string, unknown> {
  return {
    message: {
      id: 'wamid.INBOUND',
      type: 'text',
      text: { body: 'hola' },
      from: PHONE_RAW,
      timestamp: 1_760_000_100,
      kapso: { direction: 'inbound', origin: 'business_app', status: 'received' },
    },
    conversation: { id: 'kapso-conv-1', phone_number: PHONE_RAW },
  };
}

/**
 * Enrutado equivalente al del webhook: SOLO `human_outbound` llega al takeover.
 * Devuelve la clasificación para poder afirmar también qué NO se ejecutó.
 */
async function route(
  eventName: string,
  payload: unknown,
  store: AgentStore,
): Promise<{ kind: string; takeover: Awaited<ReturnType<typeof handleHumanTakeover>> | null }> {
  const provenance = parseKapsoProvenance(eventName, payload);
  if (provenance.kind === 'human_outbound') {
    return { kind: provenance.kind, takeover: await handleHumanTakeover(provenance.message, store) };
  }
  return { kind: provenance.kind, takeover: null };
}

let store: FakeAgentStore;
beforeEach(() => {
  store = new FakeAgentStore();
});

// ── A–E, N: qué dispara el takeover y qué no ─────────────────────────────────

describe('takeover — disparo (A/B/C/D/E/N)', () => {
  it('A · sent + outbound + business_app => takeover completo', async () => {
    const { kind, takeover } = await route('whatsapp.message.sent', sentPayload(), store);

    expect(kind).toBe('human_outbound');
    expect(takeover).toEqual({
      result: 'ok',
      conversationId: 'conv-1',
      message: 'inserted',
      pause: 'paused',
      controlEvent: 'inserted',
    });
    expect(store.messages).toHaveLength(1);
    expect(store.controlEvents).toHaveLength(1);
    expect(store.conversations[0].state).toBe('paused');
  });

  it('B/N · sent + cloud_api => ni pausa ni mensaje humano', async () => {
    const { kind, takeover } = await route(
      'whatsapp.message.sent',
      sentPayload({ origin: 'cloud_api' }),
      store,
    );

    expect(kind).toBe('system_outbound');
    expect(takeover).toBeNull();
    expect(store.conversations).toHaveLength(0);
    expect(store.messages).toHaveLength(0);
    expect(store.controlEvents).toHaveLength(0);
    expect(store.calls).toEqual([]);
  });

  it('C · delivered + business_app => lifecycle, no toca nada', async () => {
    const { kind } = await route(
      'whatsapp.message.delivered',
      sentPayload({ origin: 'business_app' }),
      store,
    );

    expect(kind).toBe('lifecycle');
    expect(store.calls).toEqual([]);
  });

  it('D · read + business_app => lifecycle, no toca nada', async () => {
    const { kind } = await route(
      'whatsapp.message.read',
      sentPayload({ origin: 'business_app' }),
      store,
    );

    expect(kind).toBe('lifecycle');
    expect(store.calls).toEqual([]);
  });

  it('E · received (entrante del cliente) nunca es takeover', async () => {
    const { kind, takeover } = await route(
      'whatsapp.message.received',
      receivedPayload(),
      store,
    );

    expect(kind).toBe('customer_inbound');
    expect(takeover).toBeNull();
    expect(store.controlEvents).toHaveLength(0);
  });

  it('N · un envío nuestro no pausa aunque el cliente ya tuviera conversación', async () => {
    // Primero un takeover humano real, luego un envío cloud_api posterior.
    await route('whatsapp.message.sent', sentPayload(), store);
    const before = { ...store.conversations[0] };

    await route(
      'whatsapp.message.sent',
      sentPayload({ origin: 'cloud_api', wamid: 'wamid.CLOUD' }),
      store,
    );

    expect(store.messages).toHaveLength(1);
    expect(store.messages[0].actor).toBe('human');
    expect(store.conversations[0]).toEqual(before);
  });
});

// ── F/G/H: identidad y referencias del proveedor ─────────────────────────────

describe('takeover — identidad y referencias (F/G/H)', () => {
  it('F · prefiere el phone_number_id de la raíz del payload', async () => {
    await route(
      'whatsapp.message.sent',
      sentPayload({ rootPhoneNumberId: 'pnid-root', conversationPhoneNumberId: 'pnid-conv' }),
      store,
    );

    expect(store.conversations[0].provider_phone_number_id).toBe('pnid-root');
  });

  it('G · cae a conversation.phone_number_id cuando falta en la raíz', async () => {
    await route(
      'whatsapp.message.sent',
      sentPayload({ conversationPhoneNumberId: 'pnid-conv' }),
      store,
    );

    expect(store.conversations[0].provider_phone_number_id).toBe('pnid-conv');
  });

  it('H · el teléfono se guarda normalizado a solo dígitos', async () => {
    await route('whatsapp.message.sent', sentPayload(), store);

    expect(store.conversations[0].customer_phone).toBe(PHONE_DIGITS);
    // Y jamás el número del negocio (message.from) en un saliente.
    expect(store.conversations[0].customer_phone).not.toBe('59177777777');
  });

  it('conversation.id se guarda como referencia técnica, no como identidad', async () => {
    await route('whatsapp.message.sent', sentPayload(), store);

    expect(store.conversations[0].last_provider_conversation_id).toBe('kapso-conv-1');
    // La identidad sigue siendo el teléfono: un conversation.id nuevo no crea otra fila.
    const payload = sentPayload({ wamid: 'wamid.SEGUNDO' });
    (payload.conversation as Record<string, unknown>).id = 'kapso-conv-2';
    await route('whatsapp.message.sent', payload, store);

    expect(store.conversations).toHaveLength(1);
    expect(store.conversations[0].last_provider_conversation_id).toBe('kapso-conv-2');
  });

  it('un evento sin conversation.id no borra la referencia guardada', async () => {
    await route('whatsapp.message.sent', sentPayload(), store);
    const payload = sentPayload({ wamid: 'wamid.SEGUNDO' });
    delete (payload.conversation as Record<string, unknown>).id;
    await route('whatsapp.message.sent', payload, store);

    expect(store.conversations[0].last_provider_conversation_id).toBe('kapso-conv-1');
  });
});

// ── I: forma exacta del mensaje humano ───────────────────────────────────────

describe('takeover — persistencia del mensaje humano (I)', () => {
  it('I · direction=outbound, role=assistant, actor=human y WAMID real', async () => {
    await route('whatsapp.message.sent', sentPayload({ text: 'ya sale tu pedido' }), store);

    expect(store.messages[0]).toMatchObject({
      agentConversationId: 'conv-1',
      providerMessageId: WAMID,
      providerConversationId: 'kapso-conv-1',
      direction: 'outbound',
      role: 'assistant',
      actor: 'human',
      content: 'ya sale tu pedido',
      contentType: 'text',
    });
  });

  it('avanza last_human_message_at con el instante del proveedor', async () => {
    await route('whatsapp.message.sent', sentPayload(), store);

    const expected = new Date(1_760_000_000 * 1000).toISOString();
    expect(store.conversations[0].last_human_message_at).toBe(expected);
    expect(store.conversations[0].paused_at).toBe(expected);
  });

  it('un timestamp ilegible cae a "ahora" decidido en el core, no en la base', async () => {
    const payload = sentPayload();
    (payload.message as Record<string, unknown>).timestamp = 'no-es-una-fecha';
    const provenance = parseKapsoProvenance('whatsapp.message.sent', payload);
    if (provenance.kind !== 'human_outbound') throw new Error('clasificación inesperada');

    await handleHumanTakeover(provenance.message, store, () => '2026-08-13T12:00:00.000Z');

    expect(store.messages[0].messageTimestamp).toBe('2026-08-13T12:00:00.000Z');
  });

  it('no persiste ni pausa sin teléfono resoluble', async () => {
    const { takeover } = await route(
      'whatsapp.message.sent',
      sentPayload({ phone: null }),
      store,
    );

    expect(takeover).toEqual({ result: 'rejected', reason: 'missing_phone' });
    expect(store.calls).toEqual([]);
  });

  it('no persiste ni pausa sin WAMID (sin él no hay idempotencia)', async () => {
    const { takeover } = await route(
      'whatsapp.message.sent',
      sentPayload({ wamid: null }),
      store,
    );

    expect(takeover).toEqual({ result: 'rejected', reason: 'missing_message_id' });
    expect(store.calls).toEqual([]);
  });
});

// ── J: idempotencia semántica por WAMID ──────────────────────────────────────

describe('takeover — idempotencia por WAMID (J)', () => {
  it('J · el mismo WAMID dos veces: un mensaje, un evento de control, sin error', async () => {
    const first = await route('whatsapp.message.sent', sentPayload(), store);
    const second = await route('whatsapp.message.sent', sentPayload(), store);

    expect(first.takeover).toMatchObject({
      message: 'inserted',
      pause: 'paused',
      controlEvent: 'inserted',
    });
    expect(second.takeover).toMatchObject({
      result: 'ok',
      message: 'duplicate',
      pause: 'already_paused',
      controlEvent: 'duplicate',
    });
    expect(store.messages).toHaveLength(1);
    expect(store.controlEvents).toHaveLength(1);
    expect(store.conversations).toHaveLength(1);
  });

  it('J · deduplica por WAMID aunque el evento del proveedor sea otro', async () => {
    // Dos entregas distintas a nivel de transporte (otro conversation.id, otro
    // instante) que describen el MISMO mensaje humano. `webhook_events` no las
    // vería como duplicadas; la barrera semántica es el WAMID.
    await route('whatsapp.message.sent', sentPayload(), store);

    const redelivered = sentPayload();
    (redelivered.conversation as Record<string, unknown>).id = 'kapso-conv-otra';
    (redelivered.message as Record<string, unknown>).timestamp = 1_760_000_999;
    await route('whatsapp.message.sent', redelivered, store);

    expect(store.messages).toHaveLength(1);
    expect(store.controlEvents).toHaveLength(1);
  });

  it('una reentrega no reescribe paused_at (no falsea el momento del takeover)', async () => {
    await route('whatsapp.message.sent', sentPayload(), store);
    const pausedAt = store.conversations[0].paused_at;

    const later = sentPayload();
    (later.message as Record<string, unknown>).timestamp = 1_770_000_000;
    await route('whatsapp.message.sent', later, store);

    expect(store.conversations[0].paused_at).toBe(pausedAt);
  });

  it('si una ejecución previa murió tras insertar el mensaje, el reintento sí pausa', async () => {
    // Estado dejado por un crash: mensaje persistido, conversación aún activa.
    const conversation = await store.upsertConversation({
      customerPhone: PHONE_DIGITS,
      providerConversationId: 'kapso-conv-1',
      providerPhoneNumberId: null,
    });
    await store.insertMessage({
      agentConversationId: conversation.id,
      providerMessageId: WAMID,
      providerConversationId: 'kapso-conv-1',
      direction: 'outbound',
      role: 'assistant',
      actor: 'human',
      content: 'Ya te lo mando, jefe',
      contentType: 'text',
      metadata: null,
      messageTimestamp: '2026-08-13T10:00:00.000Z',
    });

    const { takeover } = await route('whatsapp.message.sent', sentPayload(), store);

    // El duplicado NO corta la secuencia: la pausa pendiente se completa.
    expect(takeover).toMatchObject({ message: 'duplicate', pause: 'paused', controlEvent: 'inserted' });
    expect(store.conversations[0].state).toBe('paused');
  });
});

// ── K/L: forma exacta de la pausa ────────────────────────────────────────────

describe('takeover — pausa indefinida (K/L)', () => {
  it('K · state pasa a paused', async () => {
    await route('whatsapp.message.sent', sentPayload(), store);

    expect(store.conversations[0].state).toBe('paused');
  });

  it('L · paused_at set, expires_at NULL, reason/source canónicos, resumed_at NULL', async () => {
    await route('whatsapp.message.sent', sentPayload(), store);

    expect(store.conversations[0]).toMatchObject({
      state: 'paused',
      pause_expires_at: null, // INDEFINIDA: nadie la reanuda por tiempo
      pause_reason: PAUSE_REASON_HUMAN_BUSINESS_APP,
      pause_source: 'business_app',
      resumed_at: null,
    });
    expect(store.conversations[0].paused_at).not.toBeNull();
    expect(PAUSE_REASON_HUMAN_BUSINESS_APP).toBe('human_whatsapp_business_app');
  });

  it('el evento de control queda registrado con acción, fuente y WAMID', async () => {
    await route('whatsapp.message.sent', sentPayload({ text: 'texto privado del negocio' }), store);

    expect(store.controlEvents[0]).toEqual({
      agentConversationId: 'conv-1',
      action: 'pause',
      source: 'business_app',
      reason: PAUSE_REASON_HUMAN_BUSINESS_APP,
      providerMessageId: WAMID,
      metadata: { trigger: 'whatsapp.message.sent' },
    });
    // El evento de control no arrastra el contenido del mensaje.
    expect(JSON.stringify(store.controlEvents[0])).not.toContain('texto privado');
  });
});

// ── §15 / §4: no depender de delivered ni read ───────────────────────────────

describe('takeover — no depende de delivered/read (§4/§15)', () => {
  it('business_app sent pausa INMEDIATAMENTE, sin esperar ningún lifecycle', async () => {
    await route('whatsapp.message.sent', sentPayload(), store);

    // Con un solo evento ya está pausada. En Coexistence delivered/read pueden
    // no llegar nunca; esperarlos dejaría a la IA hablando sobre una persona.
    expect(store.conversations[0].state).toBe('paused');
    expect(store.controlEvents).toHaveLength(1);
  });

  it('delivered y read del MISMO WAMID no crean otro mensaje ni otra pausa', async () => {
    await route('whatsapp.message.sent', sentPayload(), store);
    const snapshot = { ...store.conversations[0] };

    await route('whatsapp.message.delivered', sentPayload(), store);
    await route('whatsapp.message.read', sentPayload(), store);
    await route('whatsapp.message.failed', sentPayload(), store);

    expect(store.messages).toHaveLength(1);
    expect(store.controlEvents).toHaveLength(1);
    expect(store.conversations[0]).toEqual(snapshot);
  });

  it('un lifecycle sin sent previo tampoco pausa nada por su cuenta', async () => {
    await route('whatsapp.message.delivered', sentPayload(), store);

    expect(store.conversations).toHaveLength(0);
  });
});

// ── Convergencia ante fallos parciales (microfase 6D.2F.2B.1) ────────────────

/**
 * Envuelve el store y hace fallar UNA vez el paso indicado. Reproduce lo que
 * pasa de verdad cuando Supabase se cae a mitad de la secuencia: la ejecución
 * muere, el webhook marca el evento `failed` y Kapso reentrega.
 */
function failOnce(store: FakeAgentStore, step: keyof AgentStore): AgentStore {
  let pending = 1;
  const guard = <T>(name: keyof AgentStore, run: () => Promise<T>): Promise<T> => {
    if (name === step && pending > 0) {
      pending -= 1;
      return Promise.reject(new Error(`fallo simulado en ${String(step)}`));
    }
    return run();
  };

  return {
    upsertConversation: (i) => guard('upsertConversation', () => store.upsertConversation(i)),
    insertMessage: (i) => guard('insertMessage', () => store.insertMessage(i)),
    touchCustomerMessageAt: (id, ts) =>
      guard('touchCustomerMessageAt', () => store.touchCustomerMessageAt(id, ts)),
    touchHumanMessageAt: (id, ts) =>
      guard('touchHumanMessageAt', () => store.touchHumanMessageAt(id, ts)),
    pauseConversation: (i) => guard('pauseConversation', () => store.pauseConversation(i)),
    resumeConversation: (i) => guard('resumeConversation', () => store.resumeConversation(i)),
    insertControlEvent: (i) => guard('insertControlEvent', () => store.insertControlEvent(i)),
    hasResumeEvent: (id, ts) => guard('hasResumeEvent', () => store.hasResumeEvent(id, ts)),
    findPauseStateByPhone: (p) => guard('findPauseStateByPhone', () => store.findPauseStateByPhone(p)),
  };
}

describe('takeover — convergencia ante fallos parciales', () => {
  it('CASO A · falla la pausa: el reintento pausa sin duplicar el mensaje', async () => {
    const flaky = failOnce(store, 'pauseConversation');

    await expect(route('whatsapp.message.sent', sentPayload(), flaky)).rejects.toThrow(
      /pauseConversation/,
    );
    // Estado intermedio real: el mensaje humano ya está, la pausa no.
    expect(store.messages).toHaveLength(1);
    expect(store.conversations[0].state).toBe('active');
    expect(store.controlEvents).toHaveLength(0);

    const { takeover } = await route('whatsapp.message.sent', sentPayload(), flaky);

    expect(takeover).toMatchObject({
      result: 'ok',
      message: 'duplicate', // no se reinserta
      pause: 'paused', // ahora sí
      controlEvent: 'inserted', // exactamente uno
    });
    expect(store.messages).toHaveLength(1);
    expect(store.controlEvents).toHaveLength(1);
    expect(store.conversations[0].state).toBe('paused');
  });

  it('CASO B · falla el evento de control: el reintento lo repara y conserva la pausa', async () => {
    const flaky = failOnce(store, 'insertControlEvent');

    await expect(route('whatsapp.message.sent', sentPayload(), flaky)).rejects.toThrow(
      /insertControlEvent/,
    );
    // Estado intermedio: mensaje y pausa sí, historial de control no.
    expect(store.messages).toHaveLength(1);
    expect(store.conversations[0].state).toBe('paused');
    expect(store.controlEvents).toHaveLength(0);
    const pausedAt = store.conversations[0].paused_at;

    // El reintento llega con un instante POSTERIOR (Kapso reentrega más tarde):
    // aun así `paused_at` no debe moverse.
    const later = sentPayload();
    (later.message as Record<string, unknown>).timestamp = 1_770_000_000;
    const { takeover } = await route('whatsapp.message.sent', later, flaky);

    expect(takeover).toMatchObject({
      result: 'ok',
      message: 'duplicate',
      pause: 'already_paused', // no se reabre ni se pierde
      controlEvent: 'inserted', // la escritura que faltaba
    });
    expect(store.conversations[0].paused_at).toBe(pausedAt);
    expect(store.conversations[0].state).toBe('paused');
    expect(store.messages).toHaveLength(1);
    expect(store.controlEvents).toHaveLength(1);
  });

  it('CASO C · reejecución completa tras converger: ningún efecto nuevo', async () => {
    await route('whatsapp.message.sent', sentPayload(), store);
    const snapshot = { ...store.conversations[0] };

    const { takeover } = await route('whatsapp.message.sent', sentPayload(), store);

    expect(takeover).toMatchObject({
      result: 'ok',
      message: 'duplicate',
      pause: 'already_paused',
      controlEvent: 'duplicate',
    });
    expect(store.messages).toHaveLength(1);
    expect(store.controlEvents).toHaveLength(1);
    expect(store.conversations[0]).toEqual(snapshot);
  });

  it('§3 · con la conversación YA pausada se sigue reparando el evento que falta', async () => {
    // Escenario exacto que se quiere descartar: una implementación que hiciera
    // `if (alreadyPaused) return` abandonaría la secuencia y dejaría el
    // historial de control incompleto para siempre.
    const conversation = await store.upsertConversation({
      customerPhone: PHONE_DIGITS,
      providerConversationId: 'kapso-conv-1',
      providerPhoneNumberId: null,
    });
    await store.pauseConversation({
      agentConversationId: conversation.id,
      pausedAt: '2026-08-13T09:00:00.000Z',
      reason: PAUSE_REASON_HUMAN_BUSINESS_APP,
      source: 'business_app',
    });
    expect(store.controlEvents).toHaveLength(0);

    const { takeover } = await route('whatsapp.message.sent', sentPayload(), store);

    expect(takeover).toMatchObject({ pause: 'already_paused', controlEvent: 'inserted' });
    expect(store.controlEvents).toHaveLength(1);
    // La pausa preexistente se respeta: no se reabre con el instante nuevo.
    expect(store.conversations[0].paused_at).toBe('2026-08-13T09:00:00.000Z');
  });

  it('la idempotencia es por PASO, no por abandono: cada fallo se repara solo', async () => {
    // Se recorre la secuencia entera fallando en cada paso, uno por ejecución.
    for (const step of ['insertMessage', 'touchHumanMessageAt', 'pauseConversation', 'insertControlEvent'] as const) {
      const fresh = new FakeAgentStore();
      const flaky = failOnce(fresh, step);

      await expect(route('whatsapp.message.sent', sentPayload(), flaky)).rejects.toThrow();
      const { takeover } = await route('whatsapp.message.sent', sentPayload(), flaky);

      expect(takeover, `paso ${step}`).toMatchObject({ result: 'ok' });
      expect(fresh.messages, `paso ${step}`).toHaveLength(1);
      expect(fresh.controlEvents, `paso ${step}`).toHaveLength(1);
      expect(fresh.conversations[0].state, `paso ${step}`).toBe('paused');
    }
  });

  it('si falla el upsert inicial no queda ningún rastro a medias', async () => {
    const flaky = failOnce(store, 'upsertConversation');

    await expect(route('whatsapp.message.sent', sentPayload(), flaky)).rejects.toThrow();
    expect(store.conversations).toHaveLength(0);
    expect(store.messages).toHaveLength(0);

    const { takeover } = await route('whatsapp.message.sent', sentPayload(), flaky);
    expect(takeover).toMatchObject({ message: 'inserted', pause: 'paused', controlEvent: 'inserted' });
  });

  it('un mensaje humano NUEVO sobre una pausa vigente sí registra su propio evento', async () => {
    // Semántica congelada: la deduplicación es por WAMID, así que dos mensajes
    // humanos distintos dejan dos entradas en el historial de control aunque la
    // conversación ya estuviera pausada. Es un registro fiel de la intervención,
    // no una segunda pausa: `paused_at` no se toca.
    await route('whatsapp.message.sent', sentPayload(), store);
    const pausedAt = store.conversations[0].paused_at;

    await route('whatsapp.message.sent', sentPayload({ wamid: 'wamid.HUMANO_2' }), store);

    expect(store.messages).toHaveLength(2);
    expect(store.controlEvents).toHaveLength(2);
    expect(store.conversations[0].paused_at).toBe(pausedAt);
  });
});
