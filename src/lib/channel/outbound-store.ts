/**
 * ALMACÉN DE SALIENTES — los tres pasos transaccionales de un envío.
 *
 *   beginOutbound   channel_begin_outbound        registrar `pending` (o
 *                                                 devolver el de la misma
 *                                                 clave, o «ventana cerrada»)
 *   markSent        channel_mark_outbound_sent    WAMID + estados en espera
 *   markFailed      channel_mark_outbound_failed  `pending` → `failed`
 *
 * Misma clasificación de errores que `store.ts` (terminal vs reintentable).
 */

import type { MessageStatus, WhatsAppProviderId } from './providers';
import { MESSAGE_STATUSES } from './providers';
import type { OutboundMessage } from './provider';
import { ChannelStoreError, callChannelRpc, type ChannelRpcClient } from './store';

export interface OutboundRef {
  readonly tenantId: string;
  readonly connectionId: string;
  readonly provider: WhatsAppProviderId;
  readonly messageId: string;
}

export interface BeginOutboundInput {
  readonly tenantId: string;
  readonly connectionId: string;
  readonly provider: WhatsAppProviderId;
  readonly clientRequestId: string;
  readonly message: OutboundMessage;
}

export type BeginOutboundResult =
  | {
      readonly outcome: 'created';
      readonly messageId: string;
      /** De la CONEXIÓN en la base. Es el número por el que sale. */
      readonly phoneNumberId: string;
      /** REFERENCIA a la credencial (`env:…`/`vault:…`), nunca el secreto. */
      readonly credentialRef: string | null;
      readonly locationId: string | null;
    }
  | {
      readonly outcome: 'existing';
      readonly messageId: string;
      readonly status: MessageStatus;
      readonly providerMessageId: string | null;
    }
  | { readonly outcome: 'window_closed' };

export interface OutboundStore {
  beginOutbound(input: BeginOutboundInput): Promise<BeginOutboundResult>;
  /** Devuelve el estado FINAL (puede ser más que `sent` si había estados en espera). */
  markSent(ref: OutboundRef, providerMessageId: string): Promise<MessageStatus>;
  markFailed(ref: OutboundRef, errorCode: string | null, errorTitle: string | null): Promise<MessageStatus>;
}

/**
 * Lo que se guarda en `payload` de un saliente: la forma del mensaje, sin el
 * destinatario (ya está en la conversación) ni el cuerpo (ya está en `body`).
 */
export function outboundPayload(message: OutboundMessage): Record<string, unknown> | null {
  if (message.kind === 'text') return null;
  return {
    template: {
      name: message.name,
      language: message.language,
      ...(message.components ? { components: message.components } : {}),
    },
  };
}

type Obj = Record<string, unknown>;
const esObjeto = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const esTexto = (v: unknown): v is string => typeof v === 'string' && v !== '';
const textoONull = (v: unknown): v is string | null => v === null || typeof v === 'string';

function esEstado(v: unknown): v is MessageStatus {
  return typeof v === 'string' && (MESSAGE_STATUSES as readonly string[]).includes(v);
}

function inesperada(): never {
  // No se sabe qué hizo la base: reintentar el paso es seguro (idempotente).
  throw new ChannelStoreError('unexpected_response', true);
}

function leerBegin(data: unknown): BeginOutboundResult {
  if (!esObjeto(data)) return inesperada();
  switch (data.outcome) {
    case 'created':
      if (
        esTexto(data.message_id) &&
        esTexto(data.phone_number_id) &&
        textoONull(data.credential_ref) &&
        textoONull(data.location_id)
      ) {
        return {
          outcome: 'created',
          messageId: data.message_id,
          phoneNumberId: data.phone_number_id,
          credentialRef: data.credential_ref,
          locationId: data.location_id,
        };
      }
      return inesperada();
    case 'existing':
      if (esTexto(data.message_id) && esEstado(data.status) && textoONull(data.provider_message_id)) {
        return {
          outcome: 'existing',
          messageId: data.message_id,
          status: data.status,
          providerMessageId: data.provider_message_id,
        };
      }
      return inesperada();
    case 'window_closed':
      return { outcome: 'window_closed' };
    default:
      return inesperada();
  }
}

function args(ref: OutboundRef): Record<string, unknown> {
  return {
    p_tenant_id: ref.tenantId,
    p_connection_id: ref.connectionId,
    p_provider: ref.provider,
    p_message_id: ref.messageId,
  };
}

export function createRpcOutboundStore(client: ChannelRpcClient): OutboundStore {
  return {
    async beginOutbound(input) {
      const m = input.message;
      const data = await callChannelRpc(client, 'channel_begin_outbound', {
        p_tenant_id: input.tenantId,
        p_connection_id: input.connectionId,
        p_provider: input.provider,
        p_client_request_id: input.clientRequestId,
        p_contact_wa_id: m.to,
        p_message_type: m.kind,
        p_body: m.kind === 'text' ? m.body : (m.preview ?? null),
        p_template_name: m.kind === 'template' ? m.name : null,
        p_template_language: m.kind === 'template' ? m.language : null,
        p_payload: outboundPayload(m),
      });
      return leerBegin(data);
    },

    async markSent(ref, providerMessageId) {
      const data = await callChannelRpc(client, 'channel_mark_outbound_sent', {
        ...args(ref),
        p_provider_message_id: providerMessageId,
      });
      return esEstado(data) ? data : inesperada();
    },

    async markFailed(ref, errorCode, errorTitle) {
      const data = await callChannelRpc(client, 'channel_mark_outbound_failed', {
        ...args(ref),
        p_error_code: errorCode,
        p_error_title: errorTitle,
      });
      return esEstado(data) ? data : inesperada();
    },
  };
}
