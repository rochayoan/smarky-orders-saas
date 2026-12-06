import { describe, it, expect, vi } from 'vitest';
import type { SendMessageOutcome, SendMessageRequest } from '@/lib/channel/send';
import { createConsoleRepository } from './repository';
import { sendFromConsole, type ConsoleSendInput } from './service';
import {
  CONN_A,
  CONV_A,
  CONV_B,
  NOW,
  T_A,
  createFakeDb,
  iso,
  mensajeFila,
  tablasBase,
  type Tablas,
} from './__fixtures__/fake-db';

const REQ = 'f0000000-0000-4000-8000-000000000001';
const OK: SendMessageOutcome = { ok: true, messageId: 'm', providerMessageId: 'wamid.N', status: 'sent', reused: false };

function preparar(mutar?: (t: Tablas) => void, outcome: SendMessageOutcome = OK) {
  const t = tablasBase();
  mutar?.(t);
  const send = vi.fn<(r: SendMessageRequest) => Promise<SendMessageOutcome>>(async () => outcome);
  const deps = { repo: createConsoleRepository(createFakeDb(t).db), send, nowMs: NOW };
  return { send, deps };
}

const input = (over: Partial<ConsoleSendInput> = {}): ConsoleSendInput => ({
  conversationId: CONV_A,
  clientRequestId: REQ,
  kind: 'text',
  body: 'hola',
  acknowledgeUnknown: false,
  ...over,
});

/** Saliente sin WAMID en la conversación A, creado hace `msAntes`. */
const conPendiente = (msAntes: number) => (t: Tablas) => {
  t.whatsapp_messages.push(
    mensajeFila({
      id: 'e0000000-0000-4000-8000-0000000000a9',
      direction: 'outbound',
      status: 'pending',
      provider_message_id: null,
      body: 'quizá llegó',
      message_timestamp: iso(msAntes),
      created_at: iso(msAntes),
    }),
  );
};

describe('envío desde la consola', () => {
  it('tenant y conexión salen de la sesión; destinatario de la conversación', async () => {
    const { send, deps } = preparar();
    expect(await sendFromConsole(T_A, input(), deps)).toEqual({ ok: true, status: 'sent', reused: false });
    expect(send).toHaveBeenCalledWith({
      tenantId: T_A,
      connectionId: CONN_A,
      clientRequestId: REQ,
      message: { kind: 'text', to: '59170000001', body: 'hola' },
    });
  });

  it('una conversación de OTRO tenant da not_found y no se envía nada', async () => {
    const { send, deps } = preparar();
    expect(await sendFromConsole(T_A, input({ conversationId: CONV_B }), deps)).toEqual({
      ok: false,
      reason: 'not_found',
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('plantilla: nombre e idioma recortados', async () => {
    const { send, deps } = preparar();
    await sendFromConsole(T_A, input({ kind: 'template', templateName: ' bienvenida ', templateLanguage: ' es ' }), deps);
    expect(send.mock.calls[0][0].message).toEqual({
      kind: 'template',
      to: '59170000001',
      name: 'bienvenida',
      language: 'es',
    });
  });

  it('ids inválidos o tipo desconocido no tocan el proveedor', async () => {
    const { send, deps } = preparar();
    expect(await sendFromConsole(T_A, input({ clientRequestId: 'x' }), deps)).toMatchObject({
      reason: 'invalid_request',
    });
    expect(await sendFromConsole(T_A, input({ kind: 'image' }), deps)).toMatchObject({ reason: 'invalid_request' });
    expect(send).not.toHaveBeenCalled();
  });

  describe('entrega desconocida', () => {
    it('si el último saliente es DESCONOCIDO exige confirmación y no envía', async () => {
      const { send, deps } = preparar(conPendiente(5 * 60_000));
      expect(await sendFromConsole(T_A, input(), deps)).toEqual({
        ok: false,
        reason: 'needs_acknowledgment',
        pendingState: 'unknown',
      });
      expect(send).not.toHaveBeenCalled();
    });

    it('también mientras el anterior se está enviando', async () => {
      const { send, deps } = preparar(conPendiente(5_000));
      expect(await sendFromConsole(T_A, input(), deps)).toMatchObject({ pendingState: 'sending' });
      expect(send).not.toHaveBeenCalled();
    });

    it('con confirmación explícita sí envía', async () => {
      const { send, deps } = preparar(conPendiente(5 * 60_000));
      expect((await sendFromConsole(T_A, input({ acknowledgeUnknown: true }), deps)).ok).toBe(true);
      expect(send).toHaveBeenCalledOnce();
    });
  });

  it('traduce los desenlaces de F4', async () => {
    const casos: Array<[SendMessageOutcome, object]> = [
      [{ ok: false, error: 'delivery_unknown', messageId: 'm' }, { reason: 'delivery_unknown' }],
      [{ ok: false, error: 'window_closed' }, { reason: 'window_closed' }],
      [{ ok: false, error: 'in_progress', messageId: 'm' }, { reason: 'in_progress' }],
      [
        { ok: false, error: 'provider_rejected', messageId: 'm', providerErrorCode: '131047' },
        { reason: 'provider_rejected', detail: '131047' },
      ],
      [{ ok: false, error: 'store_unavailable' }, { reason: 'unavailable' }],
      [{ ok: false, error: 'record_failed', messageId: 'm', providerMessageId: 'w' }, { reason: 'record_failed' }],
    ];
    for (const [o, esperado] of casos) {
      const { deps } = preparar(undefined, o);
      expect(await sendFromConsole(T_A, input(), deps)).toMatchObject({ ok: false, ...esperado });
    }
  });
});
