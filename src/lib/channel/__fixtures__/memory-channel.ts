/**
 * DOBLE DE PRUEBA del canal: resolver + almacenes en memoria.
 *
 * Reproduce la semántica de las RPC del sandbox —la guarda de conexión, la
 * deduplicación por (canal, WAMID), las transiciones de estado, el buffer de
 * estados tempranos, la ventana de 24 h y la idempotencia del envío— para
 * probar ingesta, webhook y envío sin base. Lo que aquí se simula, en SQL lo
 * garantiza la transacción; `channel-ingest-sql.test.ts` y
 * `channel-outbound-sql.test.ts` comprueban que el SQL dice lo mismo.
 *
 * Solo lo importan tests.
 */

import { resolveTenantByPhoneNumberId, type TenantResolverRepository } from '@/lib/tenant/resolver';
import type { TenantContext } from '@/lib/tenant/context';
import type { OutboundStore } from '../outbound-store';
import type { DeliveryStatus, MessageStatus, MessageType, WhatsAppProviderId } from '../providers';
import { canApplyDeliveryStatus } from '../status-transitions';
import { ChannelStoreError, type ChannelStore } from '../store';
import { isCustomerServiceWindowOpen } from '../window';

export interface MemoryConnection {
  readonly id: string;
  readonly tenantId: string;
  readonly phoneNumberId: string;
  readonly provider: WhatsAppProviderId;
  readonly status: string;
  readonly tenantStatus: string;
  readonly locationId: string | null;
  readonly credentialRef?: string | null;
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
  readonly id: string;
  readonly tenantId: string;
  readonly connectionId: string;
  readonly conversationId: string;
  readonly provider: WhatsAppProviderId;
  readonly direction: 'inbound' | 'outbound';
  providerMessageId: string | null;
  readonly messageType: MessageType;
  readonly body: string | null;
  readonly templateName: string | null;
  readonly clientRequestId: string | null;
  status: MessageStatus;
  statusUpdatedAt: Date | null;
  errorCode: string | null;
}

export interface PendingStatus {
  readonly tenantId: string;
  readonly connectionId: string;
  readonly providerMessageId: string;
  readonly status: DeliveryStatus;
  readonly statusTimestamp: Date;
  readonly errorCode: string | null;
  consumed: boolean;
}

const RANGO: Record<DeliveryStatus, number> = { sent: 1, delivered: 2, read: 3, failed: 4 };

export function createMemoryChannel(
  connections: readonly MemoryConnection[],
  options: { now?: () => Date } = {},
) {
  const now = options.now ?? (() => new Date());
  const conversations: StoredConversation[] = [];
  const messages: StoredMessage[] = [];
  const pendingStatuses: PendingStatus[] = [];
  let writes = 0;
  let ids = 0;
  const nuevoId = () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`;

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

  /** Gemela de `channel_assert_connection_owner`. */
  function assertOwner(tenantId: string, connectionId: string, provider: WhatsAppProviderId): MemoryConnection {
    const c = connections.find((x) => x.id === connectionId && x.tenantId === tenantId);
    if (!c) throw new ChannelStoreError('channel_connection_not_found', false);
    if (c.provider !== provider) throw new ChannelStoreError('channel_provider_mismatch', false);
    return c;
  }

  /** Gemela de `channel_assert_connection`. */
  function assertConnection(tenantId: string, connectionId: string, provider: WhatsAppProviderId): MemoryConnection {
    const c = assertOwner(tenantId, connectionId, provider);
    if (c.status !== 'connected') throw new ChannelStoreError('channel_connection_not_connected', false);
    if (c.tenantStatus !== 'active') throw new ChannelStoreError('channel_tenant_not_active', false);
    return c;
  }

  function conversacion(tenantId: string, connectionId: string, contactWaId: string): StoredConversation {
    let conv = conversations.find((c) => c.connectionId === connectionId && c.contactWaId === contactWaId);
    if (!conv) {
      conv = {
        id: nuevoId(),
        tenantId,
        connectionId,
        contactWaId,
        contactName: null,
        lastInboundAt: null,
        lastMessageAt: null,
      };
      conversations.push(conv);
    }
    return conv;
  }

  const store: ChannelStore = {
    async recordInbound(ctx: TenantContext, provider, event) {
      assertConnection(ctx.tenantId, ctx.connectionId, provider);
      if (messages.some((m) => m.connectionId === ctx.connectionId && m.providerMessageId === event.providerMessageId)) {
        return 'duplicate';
      }
      const conv = conversacion(ctx.tenantId, ctx.connectionId, event.contactWaId);
      if (event.contactName) conv.contactName = event.contactName;
      messages.push({
        id: nuevoId(),
        tenantId: ctx.tenantId,
        connectionId: ctx.connectionId,
        conversationId: conv.id,
        provider,
        direction: 'inbound',
        providerMessageId: event.providerMessageId,
        messageType: event.messageType,
        body: event.body,
        templateName: null,
        clientRequestId: null,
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

    /** Gemela de la versión de 20261205100500 (con buffer). */
    async applyDeliveryStatus(ctx, provider, event) {
      assertConnection(ctx.tenantId, ctx.connectionId, provider);
      const m = messages.find(
        (x) =>
          x.tenantId === ctx.tenantId &&
          x.connectionId === ctx.connectionId &&
          x.providerMessageId === event.providerMessageId,
      );
      if (m && m.direction === 'outbound') {
        if (!canApplyDeliveryStatus(m.status, event.status)) return 'stale';
        m.status = event.status;
        m.statusUpdatedAt = event.timestamp;
        m.errorCode = event.status === 'failed' ? (event.error?.code ?? null) : null;
        writes += 1;
        return 'applied';
      }
      if (m) return 'unknown_message'; // WAMID de un entrante
      const existe = pendingStatuses.some(
        (p) =>
          p.connectionId === ctx.connectionId &&
          p.providerMessageId === event.providerMessageId &&
          p.status === event.status,
      );
      if (!existe) {
        pendingStatuses.push({
          tenantId: ctx.tenantId,
          connectionId: ctx.connectionId,
          providerMessageId: event.providerMessageId,
          status: event.status,
          statusTimestamp: event.timestamp,
          errorCode: event.status === 'failed' ? (event.error?.code ?? null) : null,
          consumed: false,
        });
        writes += 1;
      }
      return 'buffered';
    },
  };

  const outbound: OutboundStore = {
    async beginOutbound(input) {
      const c = assertConnection(input.tenantId, input.connectionId, input.provider);
      const previo = messages.find(
        (m) =>
          m.tenantId === input.tenantId &&
          m.connectionId === input.connectionId &&
          m.clientRequestId === input.clientRequestId,
      );
      if (previo) {
        return {
          outcome: 'existing',
          messageId: previo.id,
          status: previo.status,
          providerMessageId: previo.providerMessageId,
        };
      }
      const m = input.message;
      const existente = conversations.find(
        (x) => x.connectionId === input.connectionId && x.contactWaId === m.to,
      );
      if (m.kind !== 'template' && !isCustomerServiceWindowOpen(existente?.lastInboundAt ?? null, now())) {
        return { outcome: 'window_closed' };
      }
      const conv = conversacion(input.tenantId, input.connectionId, m.to);
      const id = nuevoId();
      messages.push({
        id,
        tenantId: input.tenantId,
        connectionId: input.connectionId,
        conversationId: conv.id,
        provider: input.provider,
        direction: 'outbound',
        providerMessageId: null,
        messageType: m.kind,
        body: m.kind === 'text' ? m.body : null,
        templateName: m.kind === 'template' ? m.name : null,
        clientRequestId: input.clientRequestId,
        status: 'pending',
        statusUpdatedAt: null,
        errorCode: null,
      });
      const t = now();
      conv.lastMessageAt = !conv.lastMessageAt || t > conv.lastMessageAt ? t : conv.lastMessageAt;
      writes += 1;
      return {
        outcome: 'created',
        messageId: id,
        phoneNumberId: c.phoneNumberId,
        credentialRef: c.credentialRef ?? null,
        locationId: c.locationId,
      };
    },

    /** Gemela de `channel_mark_outbound_sent`. */
    async markSent(ref, providerMessageId) {
      assertOwner(ref.tenantId, ref.connectionId, ref.provider);
      const m = messages.find(
        (x) =>
          x.id === ref.messageId &&
          x.tenantId === ref.tenantId &&
          x.connectionId === ref.connectionId &&
          x.direction === 'outbound',
      );
      if (!m) throw new ChannelStoreError('channel_outbound_not_found', false);
      if (m.providerMessageId !== null) {
        if (m.providerMessageId === providerMessageId) return m.status;
        throw new ChannelStoreError('channel_outbound_conflict', false);
      }
      if (m.status !== 'pending') throw new ChannelStoreError('channel_outbound_conflict', false);
      m.status = 'sent';
      m.providerMessageId = providerMessageId;
      m.statusUpdatedAt = now();
      const pendientes = pendingStatuses
        .filter(
          (p) =>
            !p.consumed &&
            p.tenantId === ref.tenantId &&
            p.connectionId === ref.connectionId &&
            p.providerMessageId === providerMessageId,
        )
        .sort(
          (a, b) =>
            a.statusTimestamp.getTime() - b.statusTimestamp.getTime() || RANGO[a.status] - RANGO[b.status],
        );
      for (const p of pendientes) {
        if (canApplyDeliveryStatus(m.status, p.status)) {
          m.status = p.status;
          m.statusUpdatedAt = p.statusTimestamp;
          m.errorCode = p.status === 'failed' ? p.errorCode : null;
        }
        p.consumed = true;
      }
      writes += 1;
      return m.status;
    },

    /** Gemela de `channel_mark_outbound_failed`. */
    async markFailed(ref, errorCode) {
      assertOwner(ref.tenantId, ref.connectionId, ref.provider);
      const m = messages.find(
        (x) =>
          x.id === ref.messageId &&
          x.tenantId === ref.tenantId &&
          x.connectionId === ref.connectionId &&
          x.direction === 'outbound',
      );
      if (!m) throw new ChannelStoreError('channel_outbound_not_found', false);
      if (m.status === 'pending' && m.providerMessageId === null) {
        m.status = 'failed';
        m.errorCode = errorCode && errorCode.trim() !== '' ? errorCode : 'unknown';
        m.statusUpdatedAt = now();
        writes += 1;
      }
      return m.status;
    },
  };

  /** Un saliente ya registrado con WAMID, sin pasar por el envío. */
  function seedOutbound(connectionId: string, providerMessageId: string, status: MessageStatus = 'sent'): StoredMessage {
    const c = connections.find((x) => x.id === connectionId);
    if (!c) throw new Error('fixture: conexión inexistente');
    const m: StoredMessage = {
      id: nuevoId(),
      tenantId: c.tenantId,
      connectionId,
      conversationId: 'conv-seed',
      provider: c.provider,
      direction: 'outbound',
      providerMessageId,
      messageType: 'text',
      body: 'hola',
      templateName: null,
      clientRequestId: null,
      status,
      statusUpdatedAt: null,
      errorCode: null,
    };
    messages.push(m);
    return m;
  }

  /** Un cliente que escribió en `at` (abre la ventana de 24 h). */
  function seedInboundAt(connectionId: string, contactWaId: string, at: Date): StoredConversation {
    const c = connections.find((x) => x.id === connectionId);
    if (!c) throw new Error('fixture: conexión inexistente');
    const conv = conversacion(c.tenantId, connectionId, contactWaId);
    conv.lastInboundAt = at;
    conv.lastMessageAt = at;
    return conv;
  }

  return {
    repository,
    store,
    outbound,
    conversations,
    messages,
    pendingStatuses,
    seedOutbound,
    seedInboundAt,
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
  credentialRef: 'env:META_SYSTEM_USER_TOKEN',
};

export const CONN_B: MemoryConnection = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  tenantId: TENANT_B,
  phoneNumberId: '200000000000002',
  provider: 'meta_cloud',
  status: 'connected',
  tenantStatus: 'active',
  locationId: null,
  credentialRef: 'env:META_SYSTEM_USER_TOKEN',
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
