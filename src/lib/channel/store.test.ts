import { describe, it, expect } from 'vitest';
import { buildTenantContext } from '@/lib/tenant/context';
import { CONN_A, TENANT_A } from './__fixtures__/memory-channel';
import type { DeliveryStatusEvent, InboundMessageEvent } from './provider';
import { ChannelStoreError, classifyRpcError, createRpcChannelStore, type ChannelRpcClient } from './store';

const CTX = buildTenantContext({
  tenantId: TENANT_A,
  phoneNumberId: CONN_A.phoneNumberId,
  locationId: null,
  connectionId: CONN_A.id,
});

const MSG: InboundMessageEvent = {
  kind: 'message',
  phoneNumberId: CONN_A.phoneNumberId,
  providerMessageId: 'wamid.1',
  contactWaId: '5491100000001',
  contactName: 'Ana',
  messageType: 'text',
  body: 'hola',
  timestamp: new Date('2026-12-05T10:00:00Z'),
  payload: { id: 'wamid.1' },
};

const STATUS: DeliveryStatusEvent = {
  kind: 'status',
  phoneNumberId: CONN_A.phoneNumberId,
  providerMessageId: 'wamid.OUT',
  status: 'failed',
  timestamp: new Date('2026-12-05T10:00:01Z'),
  error: { code: '131047', title: 'Re-engagement message' },
};

function cliente(respuesta: { data: unknown; error: { code?: string; message?: string } | null } | Error) {
  const llamadas: { fn: string; args: Record<string, unknown> }[] = [];
  const client: ChannelRpcClient = {
    rpc: async (fn, args) => {
      llamadas.push({ fn, args });
      if (respuesta instanceof Error) throw respuesta;
      return respuesta;
    },
  };
  return { client, llamadas };
}

describe('createRpcChannelStore — contrato con las funciones SQL', () => {
  it('recordInbound pasa tenant, conexión y PROVEEDOR del contexto, nunca del evento', async () => {
    const { client, llamadas } = cliente({ data: 'inserted', error: null });
    await expect(createRpcChannelStore(client).recordInbound(CTX, 'meta_cloud', MSG)).resolves.toBe('inserted');
    expect(llamadas).toEqual([
      {
        fn: 'channel_record_inbound_message',
        args: {
          p_tenant_id: TENANT_A,
          p_connection_id: CONN_A.id,
          p_provider: 'meta_cloud',
          p_provider_message_id: 'wamid.1',
          p_contact_wa_id: '5491100000001',
          p_contact_name: 'Ana',
          p_message_type: 'text',
          p_body: 'hola',
          p_payload: { id: 'wamid.1' },
          p_message_timestamp: '2026-12-05T10:00:00.000Z',
        },
      },
    ]);
  });

  it('applyDeliveryStatus pasa el error solo como código y título', async () => {
    const { client, llamadas } = cliente({ data: 'applied', error: null });
    await expect(createRpcChannelStore(client).applyDeliveryStatus(CTX, 'meta_cloud', STATUS)).resolves.toBe('applied');
    expect(llamadas[0]).toEqual({
      fn: 'channel_apply_delivery_status',
      args: {
        p_tenant_id: TENANT_A,
        p_connection_id: CONN_A.id,
        p_provider: 'meta_cloud',
        p_provider_message_id: 'wamid.OUT',
        p_status: 'failed',
        p_status_timestamp: '2026-12-05T10:00:01.000Z',
        p_error_code: '131047',
        p_error_title: 'Re-engagement message',
      },
    });
  });

  it('una respuesta imprevista es reintentable: no se sabe si escribió', async () => {
    for (const data of [null, 'ok', 1, { r: 'inserted' }]) {
      const { client } = cliente({ data, error: null });
      const err = await createRpcChannelStore(client).recordInbound(CTX, 'meta_cloud', MSG).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ChannelStoreError);
      expect((err as ChannelStoreError).retryable).toBe(true);
    }
  });

  it('una excepción de transporte es reintentable y no filtra su mensaje', async () => {
    const { client } = cliente(new Error('fetch failed: https://secret-host/rest?key=abc'));
    const err = (await createRpcChannelStore(client)
      .applyDeliveryStatus(CTX, 'meta_cloud', STATUS)
      .catch((e: unknown) => e)) as ChannelStoreError;
    expect(err.retryable).toBe(true);
    expect(err.message).toBe('channel_store:rpc_transport');
  });
});

describe('classifyRpcError', () => {
  it.each([
    ['channel_provider_mismatch', 'P0001'],
    ['channel_connection_not_found', 'P0001'],
    ['channel_connection_not_connected', 'P0001'],
    ['channel_tenant_not_active', 'P0001'],
    ['channel_invalid_input:status', '22023'],
  ])('%s → terminal', (message, code) => {
    const e = classifyRpcError({ code, message });
    expect(e.retryable).toBe(false);
    expect(e.reason).toBe(message.split(':')[0]);
  });

  it.each(['23514', '23503', '23502', '22P02'])('SQLSTATE %s → terminal', (code) => {
    expect(classifyRpcError({ code, message: 'texto con datos' }).retryable).toBe(false);
  });

  it.each(['23505', '40001', '40P01', '57014', '08006', 'PGRST301', '', undefined])(
    'SQLSTATE %s → reintentable',
    (code) => {
      expect(classifyRpcError({ code, message: 'x' }).retryable).toBe(true);
    },
  );

  it('nunca copia el mensaje crudo de Postgres', () => {
    const e = classifyRpcError({ code: '23514', message: 'new row violates check … (5491100000001)' });
    expect(e.message).toBe('channel_store:sqlstate_23514');
    expect(e.message).not.toContain('5491100000001');
  });

  it('un mensaje que solo EMPIEZA parecido no se toma por un motivo con nombre', () => {
    expect(classifyRpcError({ code: 'XX000', message: 'channel_provider_mismatchX' }).retryable).toBe(true);
  });
});
