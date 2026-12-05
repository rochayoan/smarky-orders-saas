import { describe, it, expect } from 'vitest';
import { TenantResolverUnavailableError } from '@/lib/tenant/resolver';
import {
  CONN_A,
  CONN_B,
  CONN_KAPSO,
  TENANT_A,
  TENANT_B,
  createMemoryChannel,
  metaEnvelope,
  textMessage,
} from './__fixtures__/memory-channel';
import { ChannelIngestRetryableError, ingestChannelEvents } from './ingest';
import type { ChannelEvent } from './provider';
import { parseMetaWebhook } from './providers/meta-cloud/parse';
import { ChannelStoreError, type ChannelStore } from './store';

function eventos(sobre: unknown): readonly ChannelEvent[] {
  const r = parseMetaWebhook(sobre);
  if (!r.ok) throw new Error(r.reason);
  return r.events;
}

describe('ingesta — idempotencia', () => {
  it('el mismo lote dos veces no duplica mensajes ni conversaciones', async () => {
    const ch = createMemoryChannel([CONN_A]);
    const lote = eventos(
      metaEnvelope({ phoneNumberId: CONN_A.phoneNumberId, messages: [textMessage('wamid.1'), textMessage('wamid.2')] }),
    );
    const deps = { provider: 'meta_cloud' as const, resolveTenant: ch.resolveTenant, store: ch.store };

    const primero = await ingestChannelEvents(lote, deps);
    const segundo = await ingestChannelEvents(lote, deps);

    expect(primero).toMatchObject({ inserted: 2, duplicate: 0, rejected: 0 });
    expect(segundo).toMatchObject({ inserted: 0, duplicate: 2, rejected: 0 });
    expect(ch.messages).toHaveLength(2);
    expect(ch.conversations).toHaveLength(1);
  });

  it('un WAMID repetido DENTRO del lote se escribe una vez', async () => {
    const ch = createMemoryChannel([CONN_A]);
    const lote = eventos(
      metaEnvelope({ phoneNumberId: CONN_A.phoneNumberId, messages: [textMessage('wamid.1'), textMessage('wamid.1')] }),
    );
    const r = await ingestChannelEvents(lote, { provider: 'meta_cloud', resolveTenant: ch.resolveTenant, store: ch.store });
    expect(r).toMatchObject({ inserted: 1, duplicate: 1 });
    expect(ch.messages).toHaveLength(1);
  });

  it('fallo a mitad de lote → reintentable; el reenvío completa sin duplicar', async () => {
    const ch = createMemoryChannel([CONN_A]);
    let caida = true;
    const store: ChannelStore = {
      recordInbound: async (ctx, p, e) => {
        if (caida && e.providerMessageId === 'wamid.2') throw new ChannelStoreError('rpc_transport', true);
        return ch.store.recordInbound(ctx, p, e);
      },
      applyDeliveryStatus: ch.store.applyDeliveryStatus,
    };
    const lote = eventos(
      metaEnvelope({
        phoneNumberId: CONN_A.phoneNumberId,
        messages: [textMessage('wamid.1'), textMessage('wamid.2'), textMessage('wamid.3')],
      }),
    );
    const deps = { provider: 'meta_cloud' as const, resolveTenant: ch.resolveTenant, store };

    await expect(ingestChannelEvents(lote, deps)).rejects.toBeInstanceOf(ChannelIngestRetryableError);
    expect(ch.messages.map((m) => m.providerMessageId)).toEqual(['wamid.1']);

    caida = false;
    const r = await ingestChannelEvents(lote, deps);
    expect(r).toMatchObject({ inserted: 2, duplicate: 1 });
    expect(ch.messages.map((m) => m.providerMessageId)).toEqual(['wamid.1', 'wamid.2', 'wamid.3']);
  });
});

describe('ingesta — aislamiento por tenant y proveedor', () => {
  it('cada evento cae en el tenant de SU canal, aunque el contacto sea el mismo', async () => {
    const ch = createMemoryChannel([CONN_A, CONN_B]);
    const mismoCliente = '5491100000001';
    const lote = [
      ...eventos(metaEnvelope({ phoneNumberId: CONN_A.phoneNumberId, messages: [textMessage('wamid.A', mismoCliente)] })),
      ...eventos(metaEnvelope({ phoneNumberId: CONN_B.phoneNumberId, messages: [textMessage('wamid.B', mismoCliente)] })),
    ];
    await ingestChannelEvents(lote, { provider: 'meta_cloud', resolveTenant: ch.resolveTenant, store: ch.store });

    expect(ch.messages.map((m) => [m.providerMessageId, m.tenantId, m.connectionId])).toEqual([
      ['wamid.A', TENANT_A, CONN_A.id],
      ['wamid.B', TENANT_B, CONN_B.id],
    ]);
    // Dos conversaciones: una por canal, no una global por teléfono.
    expect(ch.conversations.map((c) => c.tenantId).sort()).toEqual([TENANT_A, TENANT_B].sort());
  });

  it('el mismo WAMID en dos canales distintos no se confunde', async () => {
    const ch = createMemoryChannel([CONN_A, CONN_B]);
    const lote = [
      ...eventos(metaEnvelope({ phoneNumberId: CONN_A.phoneNumberId, messages: [textMessage('wamid.X')] })),
      ...eventos(metaEnvelope({ phoneNumberId: CONN_B.phoneNumberId, messages: [textMessage('wamid.X')] })),
    ];
    const r = await ingestChannelEvents(lote, { provider: 'meta_cloud', resolveTenant: ch.resolveTenant, store: ch.store });
    expect(r).toMatchObject({ inserted: 2, duplicate: 0 });
  });

  it('un estado del canal A no toca el saliente con el mismo WAMID del canal B', async () => {
    const ch = createMemoryChannel([CONN_A, CONN_B]);
    const deB = ch.seedOutbound(CONN_B.id, 'wamid.OUT', 'sent');
    const lote = eventos(
      metaEnvelope({
        phoneNumberId: CONN_A.phoneNumberId,
        statuses: [{ id: 'wamid.OUT', status: 'read', timestamp: '1764900000' }],
      }),
    );
    const r = await ingestChannelEvents(lote, { provider: 'meta_cloud', resolveTenant: ch.resolveTenant, store: ch.store });
    // En A no hay saliente con ese WAMID: queda en el buffer DE A, no toca B.
    expect(r).toMatchObject({ buffered: 1, applied: 0 });
    expect(deB.status).toBe('sent');
    expect(ch.pendingStatuses).toEqual([
      expect.objectContaining({ tenantId: TENANT_A, connectionId: CONN_A.id, providerMessageId: 'wamid.OUT' }),
    ]);
  });

  it('un estado que llega antes que su saliente se guarda, no se pierde; repetido no se apila', async () => {
    const ch = createMemoryChannel([CONN_A]);
    const lote = eventos(
      metaEnvelope({
        phoneNumberId: CONN_A.phoneNumberId,
        statuses: [
          { id: 'wamid.EARLY', status: 'sent', timestamp: '1764900000' },
          { id: 'wamid.EARLY', status: 'delivered', timestamp: '1764900001' },
        ],
      }),
    );
    const deps = { provider: 'meta_cloud' as const, resolveTenant: ch.resolveTenant, store: ch.store };
    expect(await ingestChannelEvents(lote, deps)).toMatchObject({ buffered: 2, unknown_message: 0 });
    expect(await ingestChannelEvents(lote, deps)).toMatchObject({ buffered: 2 });
    expect(ch.pendingStatuses).toHaveLength(2);
  });

  it('un evento de Meta para un canal de KAPSO se rechaza sin escribir', async () => {
    const ch = createMemoryChannel([CONN_A, CONN_KAPSO]);
    const lote = eventos(
      metaEnvelope({ phoneNumberId: CONN_KAPSO.phoneNumberId, messages: [textMessage('wamid.K')] }),
    );
    const r = await ingestChannelEvents(lote, { provider: 'meta_cloud', resolveTenant: ch.resolveTenant, store: ch.store });
    expect(r).toMatchObject({ inserted: 0, rejected: 1, rejectedReasons: { channel_provider_mismatch: 1 } });
    expect(ch.messages).toEqual([]);
    expect(ch.writes()).toBe(0);
  });

  it('canal desconocido, desconectado o tenant suspendido: terminal, sin escribir, y el resto sigue', async () => {
    const desconectado = { ...CONN_B, status: 'disconnected' };
    const suspendido = {
      ...CONN_KAPSO,
      provider: 'meta_cloud' as const,
      tenantStatus: 'suspended',
    };
    const ch = createMemoryChannel([CONN_A, desconectado, suspendido]);
    const lote = [
      ...eventos(metaEnvelope({ phoneNumberId: '999999999999999', messages: [textMessage('wamid.U')] })),
      ...eventos(metaEnvelope({ phoneNumberId: desconectado.phoneNumberId, messages: [textMessage('wamid.D')] })),
      ...eventos(metaEnvelope({ phoneNumberId: suspendido.phoneNumberId, messages: [textMessage('wamid.S')] })),
      ...eventos(metaEnvelope({ phoneNumberId: CONN_A.phoneNumberId, messages: [textMessage('wamid.OK')] })),
    ];
    const r = await ingestChannelEvents(lote, { provider: 'meta_cloud', resolveTenant: ch.resolveTenant, store: ch.store });
    expect(r).toMatchObject({
      inserted: 1,
      rejected: 3,
      rejectedReasons: {
        tenant_unknown_channel: 1,
        tenant_connection_not_connected: 1,
        tenant_tenant_not_active: 1,
      },
    });
    expect(ch.messages.map((m) => m.providerMessageId)).toEqual(['wamid.OK']);
  });

  it('un contexto que no es del canal del evento se rechaza (defensa en profundidad)', async () => {
    const ch = createMemoryChannel([CONN_A, CONN_B]);
    const lote = eventos(metaEnvelope({ phoneNumberId: CONN_A.phoneNumberId, messages: [textMessage('wamid.1')] }));
    const r = await ingestChannelEvents(lote, {
      provider: 'meta_cloud',
      // Un resolver defectuoso que devolviera el canal B.
      resolveTenant: () => ch.resolveTenant(CONN_B.phoneNumberId),
      store: ch.store,
    });
    expect(r).toMatchObject({ rejected: 1, rejectedReasons: { context_channel_mismatch: 1 } });
    expect(ch.messages).toEqual([]);
  });
});

describe('ingesta — reintentable vs terminal', () => {
  it('resolver caído → reintentable (500), no terminal', async () => {
    const ch = createMemoryChannel([CONN_A]);
    const lote = eventos(metaEnvelope({ phoneNumberId: CONN_A.phoneNumberId, messages: [textMessage('wamid.1')] }));
    const err = await ingestChannelEvents(lote, {
      provider: 'meta_cloud',
      resolveTenant: async () => {
        throw new TenantResolverUnavailableError('PGRST000');
      },
      store: ch.store,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChannelIngestRetryableError);
    expect((err as ChannelIngestRetryableError).reason).toBe('resolver_unavailable');
  });

  it('un error no reconocido del almacén es REINTENTABLE', async () => {
    const ch = createMemoryChannel([CONN_A]);
    const lote = eventos(metaEnvelope({ phoneNumberId: CONN_A.phoneNumberId, messages: [textMessage('wamid.1')] }));
    await expect(
      ingestChannelEvents(lote, {
        provider: 'meta_cloud',
        resolveTenant: ch.resolveTenant,
        store: { ...ch.store, recordInbound: async () => Promise.reject(new Error('boom')) },
      }),
    ).rejects.toBeInstanceOf(ChannelIngestRetryableError);
  });

  it('se resuelve UNA vez por canal y lote', async () => {
    const ch = createMemoryChannel([CONN_A]);
    let llamadas = 0;
    const lote = eventos(
      metaEnvelope({
        phoneNumberId: CONN_A.phoneNumberId,
        messages: [textMessage('w1'), textMessage('w2'), textMessage('w3')],
      }),
    );
    await ingestChannelEvents(lote, {
      provider: 'meta_cloud',
      resolveTenant: (p) => {
        llamadas += 1;
        return ch.resolveTenant(p);
      },
      store: ch.store,
    });
    expect(llamadas).toBe(1);
  });

  it('los estados de plantilla no se persisten', async () => {
    const ch = createMemoryChannel([CONN_A]);
    const r = await ingestChannelEvents(
      [{ kind: 'template_status', wabaId: '900000000000009', templateName: 't', language: 'es', status: 'APPROVED', reason: null }],
      { provider: 'meta_cloud', resolveTenant: ch.resolveTenant, store: ch.store },
    );
    expect(r).toMatchObject({ ignored: 1 });
    expect(ch.writes()).toBe(0);
  });
});

describe('ingesta — estados de entrega', () => {
  it('solo avanzan: read antes que delivered deja read; repetir es stale', async () => {
    const ch = createMemoryChannel([CONN_A]);
    const m = ch.seedOutbound(CONN_A.id, 'wamid.OUT', 'sent');
    const lote = eventos(
      metaEnvelope({
        phoneNumberId: CONN_A.phoneNumberId,
        statuses: [
          { id: 'wamid.OUT', status: 'read', timestamp: '1764900002' },
          { id: 'wamid.OUT', status: 'delivered', timestamp: '1764900001' },
          { id: 'wamid.OUT', status: 'read', timestamp: '1764900002' },
          { id: 'wamid.OUT', status: 'failed', timestamp: '1764900003' },
        ],
      }),
    );
    const r = await ingestChannelEvents(lote, { provider: 'meta_cloud', resolveTenant: ch.resolveTenant, store: ch.store });
    expect(r).toMatchObject({ applied: 1, stale: 3 });
    expect(m.status).toBe('read');
  });

  it('un estado nunca toca un ENTRANTE con ese WAMID', async () => {
    const ch = createMemoryChannel([CONN_A]);
    const deps = { provider: 'meta_cloud' as const, resolveTenant: ch.resolveTenant, store: ch.store };
    await ingestChannelEvents(
      eventos(metaEnvelope({ phoneNumberId: CONN_A.phoneNumberId, messages: [textMessage('wamid.IN')] })),
      deps,
    );
    const r = await ingestChannelEvents(
      eventos(
        metaEnvelope({
          phoneNumberId: CONN_A.phoneNumberId,
          statuses: [{ id: 'wamid.IN', status: 'read', timestamp: '1764900000' }],
        }),
      ),
      deps,
    );
    expect(r).toMatchObject({ unknown_message: 1 });
    expect(ch.messages[0].status).toBe('received');
  });
});
