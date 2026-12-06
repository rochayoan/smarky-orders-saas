/**
 * ENVÍO desde la consola — de un formulario a `sendChannelMessage` (F4).
 *
 * Lo que el cliente manda: conversación, contenido, clave de petición y, si
 * hace falta, la confirmación de que asume el riesgo de duplicar. Lo que NO
 * manda y no se le acepta: tenant, conexión, número de envío ni destinatario.
 * Los cuatro salen de la sesión y de la conversación leída DENTRO del tenant.
 *
 * ── Evitar el reenvío duplicado ─────────────────────────────────────────────
 *
 * Tres barreras, de más fina a más gruesa:
 *
 *   1. la misma clave de petición nunca envía dos veces (F4, en la base);
 *   2. el formulario conserva la clave mientras el borrador no cambie, así que
 *      pulsar «Enviar» otra vez tras un timeout reutiliza la misma;
 *   3. si el último saliente de la conversación no tiene desenlace
 *      (`sending`/`unknown`), cualquier envío nuevo exige confirmación
 *      explícita. Se comprueba AQUÍ, en el servidor, no solo en la interfaz.
 */

import type { SendMessageOutcome, SendMessageRequest } from '@/lib/channel/send';
import type { OutboundMessage } from '@/lib/channel/provider';
import { ConsoleRepositoryError, type ConsoleRepository } from './repository';
import { lastOutboundNeedsAcknowledgment, type DeliveryState } from './view';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ConsoleSendInput {
  readonly conversationId: string;
  readonly clientRequestId: string;
  readonly kind: string;
  readonly body?: string;
  readonly templateName?: string;
  readonly templateLanguage?: string;
  readonly acknowledgeUnknown: boolean;
}

export type ConsoleSendResult =
  | { readonly ok: true; readonly status: string; readonly reused: boolean }
  | {
      readonly ok: false;
      readonly reason:
        | 'invalid_request'
        | 'not_found'
        | 'needs_acknowledgment'
        | 'window_closed'
        | 'in_progress'
        | 'previously_failed'
        | 'provider_rejected'
        | 'delivery_unknown'
        | 'record_failed'
        | 'connection_unavailable'
        | 'credential_unavailable'
        | 'unavailable';
      readonly detail?: string | null;
      readonly pendingState?: DeliveryState | null;
    };

export interface ConsoleSendDeps {
  readonly repo: ConsoleRepository;
  readonly send: (request: SendMessageRequest) => Promise<SendMessageOutcome>;
  readonly nowMs: number;
}

function mapear(o: SendMessageOutcome): ConsoleSendResult {
  if (o.ok) return { ok: true, status: o.status, reused: o.reused };
  switch (o.error) {
    case 'invalid_request':
      return { ok: false, reason: 'invalid_request', detail: o.reason };
    case 'provider_rejected':
      return { ok: false, reason: 'provider_rejected', detail: o.providerErrorCode };
    case 'connection_unavailable':
      return { ok: false, reason: 'connection_unavailable', detail: o.reason };
    case 'credential_unavailable':
      return { ok: false, reason: 'credential_unavailable', detail: o.reason };
    case 'store_unavailable':
      return { ok: false, reason: 'unavailable' };
    default:
      return { ok: false, reason: o.error };
  }
}

export async function sendFromConsole(
  tenantId: string,
  input: ConsoleSendInput,
  deps: ConsoleSendDeps,
): Promise<ConsoleSendResult> {
  if (!UUID.test(input.conversationId) || !UUID.test(input.clientRequestId)) {
    return { ok: false, reason: 'invalid_request', detail: 'invalid_ids' };
  }

  let thread;
  try {
    thread = await deps.repo.getThread(tenantId, input.conversationId);
  } catch (error) {
    if (error instanceof ConsoleRepositoryError) return { ok: false, reason: 'unavailable' };
    throw error;
  }
  // De otro tenant o inexistente: lo mismo. No se revela cuál.
  if (!thread) return { ok: false, reason: 'not_found' };

  const to = thread.conversation.contactWaId;
  let message: OutboundMessage;
  if (input.kind === 'text') {
    message = { kind: 'text', to, body: input.body ?? '' };
  } else if (input.kind === 'template') {
    message = {
      kind: 'template',
      to,
      name: (input.templateName ?? '').trim(),
      language: (input.templateLanguage ?? '').trim(),
    };
  } else {
    return { ok: false, reason: 'invalid_request', detail: 'unsupported_kind' };
  }

  const pendiente = lastOutboundNeedsAcknowledgment(thread.messages, deps.nowMs);
  if (pendiente.required && !input.acknowledgeUnknown) {
    return { ok: false, reason: 'needs_acknowledgment', pendingState: pendiente.state };
  }

  return mapear(
    await deps.send({
      tenantId,
      connectionId: thread.conversation.connectionId,
      clientRequestId: input.clientRequestId,
      message,
    }),
  );
}
