import { describe, it, expect } from 'vitest';
import { CONN_A, TENANT_A } from './__fixtures__/memory-channel';
import { createRpcOutboundStore, outboundPayload } from './outbound-store';
import { ChannelStoreError, type ChannelRpcClient } from './store';

const MSG_ID = '33333333-3333-4333-8333-333333333333';
const REQ_ID = '44444444-4444-4444-8444-444444444444';

function cliente(...respuestas: { data: unknown; error: { code?: string; message?: string } | null }[]) {
  const llamadas: { fn: string; args: Record<string, unknown> }[] = [];
  const client: ChannelRpcClient = {
    rpc: async (fn, args) => {
      llamadas.push({ fn, args });
      return respuestas[Math.min(llamadas.length - 1, respuestas.length - 1)];
    },
  };
  return { client, llamadas };
}

const REF = { tenantId: TENANT_A, connectionId: CONN_A.id, provider: 'meta_cloud' as const, messageId: MSG_ID };

describe('createRpcOutboundStore', () => {
  it('beginOutbound (texto): tenant, conexión, proveedor y clave; sin payload', async () => {
    const { client, llamadas } = cliente({
      data: {
        outcome: 'created',
        message_id: MSG_ID,
        phone_number_id: CONN_A.phoneNumberId,
        credential_ref: 'env:META_SYSTEM_USER_TOKEN',
        location_id: null,
      },
      error: null,
    });
    const r = await createRpcOutboundStore(client).beginOutbound({
      tenantId: TENANT_A,
      connectionId: CONN_A.id,
      provider: 'meta_cloud',
      clientRequestId: REQ_ID,
      message: { kind: 'text', to: '5491100000001', body: 'hola' },
    });
    expect(r).toEqual({
      outcome: 'created',
      messageId: MSG_ID,
      phoneNumberId: CONN_A.phoneNumberId,
      credentialRef: 'env:META_SYSTEM_USER_TOKEN',
      locationId: null,
    });
    expect(llamadas[0]).toEqual({
      fn: 'channel_begin_outbound',
      args: {
        p_tenant_id: TENANT_A,
        p_connection_id: CONN_A.id,
        p_provider: 'meta_cloud',
        p_client_request_id: REQ_ID,
        p_contact_wa_id: '5491100000001',
        p_message_type: 'text',
        p_body: 'hola',
        p_template_name: null,
        p_template_language: null,
        p_payload: null,
      },
    });
  });

  it('beginOutbound (plantilla): nombre, idioma y componentes en payload', async () => {
    const { client, llamadas } = cliente({ data: { outcome: 'window_closed' }, error: null });
    const message = {
      kind: 'template' as const,
      to: '5491100000001',
      name: 'pedido_listo',
      language: 'es',
      components: [{ type: 'body' }],
    };
    await createRpcOutboundStore(client).beginOutbound({
      tenantId: TENANT_A,
      connectionId: CONN_A.id,
      provider: 'meta_cloud',
      clientRequestId: REQ_ID,
      message,
    });
    expect(llamadas[0].args).toMatchObject({
      p_message_type: 'template',
      p_body: null,
      p_template_name: 'pedido_listo',
      p_template_language: 'es',
      p_payload: outboundPayload(message),
    });
    expect(JSON.stringify(outboundPayload(message))).not.toContain('5491100000001');
  });

  it('existing y window_closed se leen tal cual', async () => {
    const { client } = cliente(
      { data: { outcome: 'existing', message_id: MSG_ID, status: 'pending', provider_message_id: null }, error: null },
      { data: { outcome: 'window_closed' }, error: null },
    );
    const s = createRpcOutboundStore(client);
    const input = {
      tenantId: TENANT_A,
      connectionId: CONN_A.id,
      provider: 'meta_cloud' as const,
      clientRequestId: REQ_ID,
      message: { kind: 'text' as const, to: '5491100000001', body: 'x' },
    };
    expect(await s.beginOutbound(input)).toEqual({ outcome: 'existing', messageId: MSG_ID, status: 'pending', providerMessageId: null });
    expect(await s.beginOutbound(input)).toEqual({ outcome: 'window_closed' });
  });

  it('respuesta imprevista → reintentable', async () => {
    for (const data of [null, 'created', { outcome: 'created' }, { outcome: 'otro' }, { outcome: 'existing', message_id: MSG_ID, status: 'raro', provider_message_id: null }]) {
      const { client } = cliente({ data, error: null });
      const err = await createRpcOutboundStore(client)
        .beginOutbound({
          tenantId: TENANT_A,
          connectionId: CONN_A.id,
          provider: 'meta_cloud',
          clientRequestId: REQ_ID,
          message: { kind: 'text', to: '5491100000001', body: 'x' },
        })
        .catch((e: unknown) => e);
      expect(err, JSON.stringify(data)).toBeInstanceOf(ChannelStoreError);
      expect((err as ChannelStoreError).retryable).toBe(true);
    }
  });

  it('markSent y markFailed: argumentos y estado devuelto', async () => {
    const { client, llamadas } = cliente({ data: 'read', error: null }, { data: 'failed', error: null });
    const s = createRpcOutboundStore(client);
    expect(await s.markSent(REF, 'wamid.1')).toBe('read');
    expect(await s.markFailed(REF, '131030', 'Recipient not allowed')).toBe('failed');
    expect(llamadas).toEqual([
      {
        fn: 'channel_mark_outbound_sent',
        args: { p_tenant_id: TENANT_A, p_connection_id: CONN_A.id, p_provider: 'meta_cloud', p_message_id: MSG_ID, p_provider_message_id: 'wamid.1' },
      },
      {
        fn: 'channel_mark_outbound_failed',
        args: {
          p_tenant_id: TENANT_A,
          p_connection_id: CONN_A.id,
          p_provider: 'meta_cloud',
          p_message_id: MSG_ID,
          p_error_code: '131030',
          p_error_title: 'Recipient not allowed',
        },
      },
    ]);
  });

  it('los motivos nuevos del SQL son terminales', async () => {
    for (const message of ['channel_outbound_not_found', 'channel_outbound_conflict']) {
      const { client } = cliente({ data: null, error: { code: 'P0001', message } });
      const err = (await createRpcOutboundStore(client).markSent(REF, 'w').catch((e: unknown) => e)) as ChannelStoreError;
      expect(err.retryable).toBe(false);
      expect(err.reason).toBe(message);
    }
  });
});

describe('createRpcOutboundStore — texto final de plantillas (F6)', () => {
  it('el `preview` va a `p_body` para el historial, pero no al payload', async () => {
    const { client, llamadas } = cliente({ data: { outcome: 'window_closed' }, error: null });
    const message = {
      kind: 'template' as const,
      to: '5491100000001',
      name: 'pedido_listo',
      language: 'es',
      components: [{ type: 'body' }],
      preview: 'Hola Ana, tu pedido está listo.',
    };
    await createRpcOutboundStore(client).beginOutbound({
      tenantId: TENANT_A,
      connectionId: CONN_A.id,
      provider: 'meta_cloud',
      clientRequestId: REQ_ID,
      message,
    });
    expect(llamadas[0].args.p_body).toBe('Hola Ana, tu pedido está listo.');
    expect(JSON.stringify(llamadas[0].args.p_payload)).not.toContain('Hola Ana');
  });
});
