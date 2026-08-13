import type { ProvenanceMessage } from '@/lib/kapso/channel/provenance';
import {
  PAUSE_REASON_HUMAN_BUSINESS_APP,
  type AgentStore,
  type HumanTakeoverResult,
} from '@/lib/agent/core/types';

/**
 * Human takeover — lógica PURA sobre un `AgentStore` inyectado (Fase 6D.2F.2B).
 *
 * Se dispara SOLO con `whatsapp.message.sent` + `direction=outbound` +
 * `origin=business_app` (lo decide `parseKapsoProvenance`, no este módulo).
 *
 * Secuencia:
 *   1. upsert de la conversación por teléfono (identidad durable)
 *   2. persistir el mensaje humano REAL
 *   3. avanzar `last_human_message_at`
 *   4. pausar de forma INDEFINIDA (pause_expires_at = NULL)
 *   5. registrar el evento de control
 *
 * Nunca llama a OpenAI ni envía nada.
 *
 * Idempotencia: los pasos 2, 4 y 5 son individualmente idempotentes, así que una
 * reentrega del mismo wamid no duplica nada. Deliberadamente NO se corta al
 * detectar un mensaje duplicado: si una ejecución anterior murió después de
 * insertar el mensaje pero antes de pausar, el reintento debe poder completar la
 * pausa. Volver a pausar una conversación ya pausada es un no-op que conserva el
 * `paused_at` original (lo garantiza el store).
 */
export async function handleHumanTakeover(
  message: ProvenanceMessage,
  store: AgentStore,
  now: () => string = () => new Date().toISOString(),
): Promise<HumanTakeoverResult> {
  // Sin teléfono no hay identidad durable a la que asociar la conversación.
  if (message.customerPhone === '') {
    return { result: 'rejected', reason: 'missing_phone' };
  }
  // Sin wamid no hay idempotencia posible: una reentrega duplicaría el mensaje
  // y el evento de control. Se rechaza de forma determinista, sin reintento.
  if (message.providerMessageId === null) {
    return { result: 'rejected', reason: 'missing_message_id' };
  }

  const conversation = await store.upsertConversation({
    customerPhone: message.customerPhone,
    providerConversationId: message.providerConversationId,
    providerPhoneNumberId: message.providerPhoneNumberId,
  });

  // El instante del proveedor manda; el fallback a "ahora" se decide AQUÍ y de
  // forma explícita, nunca en la base (0014 no pone default a message_timestamp).
  const messageTimestamp = message.messageTimestamp ?? now();

  const inserted = await store.insertMessage({
    agentConversationId: conversation.id,
    providerMessageId: message.providerMessageId,
    providerConversationId: message.providerConversationId,
    direction: 'outbound',
    role: 'assistant',
    actor: 'human',
    content: message.content,
    contentType: message.contentType,
    metadata: message.metadata,
    messageTimestamp,
  });

  await store.touchHumanMessageAt(conversation.id, messageTimestamp);

  const pause = await store.pauseConversation({
    agentConversationId: conversation.id,
    pausedAt: messageTimestamp,
    reason: PAUSE_REASON_HUMAN_BUSINESS_APP,
    source: 'business_app',
  });

  const controlEvent = await store.insertControlEvent({
    agentConversationId: conversation.id,
    action: 'pause',
    source: 'business_app',
    reason: PAUSE_REASON_HUMAN_BUSINESS_APP,
    providerMessageId: message.providerMessageId,
    // Solo información estructural. Nunca contenido del mensaje ni teléfono.
    metadata: { trigger: 'whatsapp.message.sent' },
  });

  return {
    result: 'ok',
    conversationId: conversation.id,
    message: inserted,
    pause,
    controlEvent,
  };
}
