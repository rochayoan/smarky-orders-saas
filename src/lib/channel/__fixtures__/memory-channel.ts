/**
 * DOBLE DE PRUEBA del canal: resolver + almacén en memoria.
 *
 * Reproduce la semántica de `20261205100400_channel_ingest.sql` —la guarda de
 * conexión, la deduplicación por (canal, WAMID) y las transiciones de estado—
 * para probar la ingesta y el webhook sin base. Lo que aquí se simula, en SQL
 * lo garantiza la transacción; `channel-ingest-sql.test.ts` comprueba que el
 * SQL dice lo mismo.
 *
 * Solo lo importan tests.
 */

import { resolveTenantByPhoneNumberId, type TenantResolverRepository } from '@/lib/tenant/resolver';
import type { TenantContext } from '@/lib/tenant/context';
import type { MessageStatus, MessageType, WhatsAppProviderId } from '../providers';
import { canApplyDeliveryStatus } from '../status-transitions';
import { ChannelStoreError, type ChannelStore } from '../store';

export interface MemoryConnection {
  readonly id: string;
  readonly tenantId: string;
  readonly phoneNumberId: string;
  readonly provider: WhatsAppProviderId;
  readonly status: string;
  readonly tenantStatus: string;
  readonly locationId: string | null;
}

export interface StoredConversation {
  readonly id: string;
  readonly tenantId: string;
  readonly connectionId: string;
  readonly contactWaId: string;
  contactName: string | null;
  lastInboundAt: Date | null;
  lastMessageAt: Date | null;
}

export interface StoredMessage {
  readonly tenantId: string;
  readonly connectionId: string;
  readonly conversationId: string;
  readonly provider: WhatsAppProviderId;
  readonly direction: 'inbound' | 'outbound';
  readonly providerMessageId: string;
  readonly messageType: MessageType;
  readonly body: string | null;
  status: MessageStatus;
  statusUpdatedAt: Date | null;
  errorCode: string | null;
}

export function createMemoryChannel(connections: readonly MemoryConnection[]) {
  const conversations: StoredConversation[] = [];
  const messages: StoredMessage[] = [];
  let writes = 0;

  const repository: TenantResolverRepository = {
    async findByPhoneNumberId(phoneNumberId) {
      return connections
        .filter((c) => c.phoneNumberId === phoneNumberId)
        .map((c) => ({
          connectionId: c.id,
          tenantId: c.tenantId,
          locationId: c.locationId,
          connectionStatus: c.status,
          tenantStatus: c.tenantStatus,
        }));
    },
  };

  /** Gemela de `channel_assert_connection`. */
  function assertConnection(ctx: TenantContext, provider: WhatsAppProviderId): void {
    const c = connections.find((x) => x.id === ctx.connectionId && x.tenantId === ctx.tenantId);
    if (!c) throw new ChannelStoreError('channel_connection_not_found', false);
    if (c.provider !== provider) throw new ChannelStoreError('channel_provider_mismatch', false);
    if (c.status !== 'connected') throw new ChannelStoreError('channel_connection_not_connected', false);
    if (c.tenantStatus !== 'active') throw new ChannelStoreError('channel_tenant_not_active', false);
  }

  const store: ChannelStore = {
    async recordInbound(ctx, provider, event) {
      assertConnection(ctx, provider);
      if (messages.some((m) => m.connectionId === ctx.connectionId && m.providerMessageId === event.providerMessageId)) {
        return 'duplicate';
      }
      let conv = conversations.find(
        (c) => c.connectionId === ctx.connectionId && c.contactWaId === event.contactWaId,
      );
      if (!conv) {
        conv = {
          id: `conv-${conversations.length + 1}`,
          tenantId: ctx.tenantId,
          connectionId: ctx.connectionId,
          contactWaId: event.contactWaId,
          contactName: event.contactName,
          lastInboundAt: null,
          lastMessageAt: null,
        };
        conversations.push(conv);
      } else if (event.contactName) {
        conv.contactName = event.contactName;
      }
      messages.push({
        tenantId: ctx.tenantId,
        connectionId: ctx.connectionId,
        conversationId: conv.id,
        provider,
        direction: 'inbound',
        providerMessageId: event.providerMessageId,
        messageType: event.messageType,
        body: event.body,
        status: 'received',
        statusUpdatedAt: null,
        errorCode: null,
      });
      const t = event.timestamp;
      conv.lastInboundAt = !conv.lastInboundAt || t > conv.lastInboundAt ? t : conv.lastInboundAt;
      conv.lastMessageAt = !conv.lastMessageAt || t > conv.lastMessageAt ? t : conv.lastMessageAt;
      writes += 1;
      return 'inserted';
    },

    async applyDeliveryStatus(ctx, provider, event) {
      assertConnection(ctx, provider);
      const m = messages.find(
        (x) =>
          x.tenantId === ctx.tenantId &&
          x.connectionId === ctx.connectionId &&
          x.providerMessageId === event.providerMessageId &&
          x.direction === 'outbound',
      );
      if (!m) return 'unknown_message';
      if (!canApplyDeliveryStatus(m.status, event.status)) return 'stale';
      m.status = event.status;
      m.statusUpdatedAt = event.timestamp;
      m.errorCode = event.status === 'failed' ? (event.error?.code ?? null) : null;
      writes += 1;
      return 'applied';
    },
  };

  /** Un saliente ya registrado (lo que en F4 hará el envío). */
  function seedOutbound(connectionId: string, providerMessageId: string, status: MessageStatus = 'sent'): StoredMessage {
    const c = connections.find((x) => x.id === connectionId);
    if (!c) throw new Error('fixture: conexión inexistente');
    const m: StoredMessage = {
      tenantId: c.tenantId,
      connectionId,
      conversationId: 'conv-seed',
      provider: c.provider,
      direction: 'outbound',
      providerMessageId,
      messageType: 'text',
      body: 'hola',
      status,
      statusUpdatedAt: null,
      errorCode: null,
    };
    messages.push(m);
    return m;
  }

  return {
    repository,
    store,
    conversations,
    messages,
    seedOutbound,
    writes: () => writes,
    resolveTenant: (phoneNumberId: string) => resolveTenantByPhoneNumberId(phoneNumberId, { repository }),
  };
}

// ── Datos comunes ────────────────────────────────────────────────────────────

export const TENANT_A = '11111111-1111-4111-8111-111111111111';
export const TENANT_B = '22222222-2222-4222-8222-222222222222';

export const CONN_A: MemoryConnection = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  tenantId: TENANT_A,
  phoneNumberId: '100000000000001',
  provider: 'meta_cloud',
  status: 'connected',
  tenantStatus: 'active',
  locationId: null,
};

export const CONN_B: MemoryConnection = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  tenantId: TENANT_B,
  phoneNumberId: '200000000000002',
  provider: 'meta_cloud',
  status: 'connected',
  tenantStatus: 'active',
  locationId: null,
};

/** Un canal de KAPSO: un evento firmado por Meta nunca debe escribir aquí. */
export const CONN_KAPSO: MemoryConnection = {
  id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  tenantId: TENANT_B,
  phoneNumberId: '300000000000003',
  provider: 'kapso',
  status: 'connected',
  tenantStatus: 'active',
  locationId: null,
};

/** Sobre de Meta con mensajes y/o estados para un canal. */
export function metaEnvelope(opts: {
  phoneNumberId: string;
  messages?: readonly unknown[];
  statuses?: readonly unknown[];
  contacts?: readonly unknown[];
}): Record<string, unknown> {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '900000000000009',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550000000', phone_number_id: opts.phoneNumberId },
              ...(opts.contacts ? { contacts: opts.contacts } : {}),
              ...(opts.messages ? { messages: opts.messages } : {}),
              ...(opts.statuses ? { statuses: opts.statuses } : {}),
            },
          },
        ],
      },
    ],
  };
}

export function textMessage(id: string, from = '5491100000001', body = 'hola', timestamp = '1764900000') {
  return { from, id, timestamp, type: 'text', text: { body } };
}
