import 'server-only';
import type { PostgrestError, SupabaseClient } from '@supabase/supabase-js';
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
import type { AgentConversationState } from '@/types';

/**
 * Repositorio de las tablas `agent_*` sobre Supabase (server-only, Fase 6D.2F.2B).
 *
 * Se apoya en las garantías de la migración 0014:
 *  - `agent_conversations.customer_phone` UNIQUE  → upsert por identidad durable;
 *  - `agent_messages.provider_message_id` UNIQUE parcial → dedupe de wamid;
 *  - `agent_control_events` UNIQUE parcial (conversación, action, wamid).
 *
 * Los grants de 0014 son deliberadamente estrechos: `agent_control_events` solo
 * admite SELECT e INSERT, así que aquí NUNCA se hace upsert sobre esa tabla; un
 * conflicto de unicidad se interpreta como duplicado y se ignora.
 *
 * `last_message_at` no se escribe jamás desde aquí: lo deriva el trigger
 * `trg_agent_conversations_last_message_at`.
 */

/** Código Postgres de violación de unicidad. */
const UNIQUE_VIOLATION = '23505';

function isUniqueViolation(error: PostgrestError | null): boolean {
  return (error as (PostgrestError & { code?: string }) | null)?.code === UNIQUE_VIOLATION;
}

export function createAgentStore(supabase: SupabaseClient): AgentStore {
  /**
   * Semántica `greatest`/`least` sin escribir SQL: en vez de leer y recalcular
   * (que abriría una carrera entre dos mensajes simultáneos), se emiten UPDATE
   * condicionales. Cada uno es atómico a nivel de fila y un no-op cuando el
   * valor guardado ya es mejor.
   */
  async function advanceTimestamp(
    id: string,
    column: 'last_customer_message_at' | 'last_human_message_at' | 'last_ai_message_at',
    timestamp: string,
  ): Promise<void> {
    // Primer mensaje de ese actor.
    const nullCase = await supabase
      .from('agent_conversations')
      .update({ [column]: timestamp })
      .eq('id', id)
      .is(column, null);
    if (nullCase.error) throw new Error(`agent.advance(${column}): ${nullCase.error.message}`);

    // greatest(actual, entrante): solo avanza, nunca retrocede.
    const advance = await supabase
      .from('agent_conversations')
      .update({ [column]: timestamp })
      .eq('id', id)
      .lt(column, timestamp);
    if (advance.error) throw new Error(`agent.advance(${column}): ${advance.error.message}`);
  }

  return {
    async upsertConversation(input: UpsertConversationInput): Promise<AgentConversationRef> {
      // Solo se envían las referencias del proveedor cuando llegan con valor: un
      // evento sin `conversation.id` no debe borrar el que ya teníamos.
      const payload: Record<string, unknown> = { customer_phone: input.customerPhone };
      if (input.providerConversationId !== null) {
        payload.last_provider_conversation_id = input.providerConversationId;
      }
      if (input.providerPhoneNumberId !== null) {
        payload.provider_phone_number_id = input.providerPhoneNumberId;
      }

      const { data, error } = await supabase
        .from('agent_conversations')
        .upsert(payload, { onConflict: 'customer_phone' })
        .select('id, state')
        .single();

      if (error) throw new Error(`agent.upsertConversation: ${error.message}`);
      return { id: data.id as string, state: data.state as AgentConversationState };
    },

    async insertMessage(input: InsertAgentMessageInput): Promise<InsertMessageResult> {
      const { error } = await supabase.from('agent_messages').insert({
        agent_conversation_id: input.agentConversationId,
        provider_message_id: input.providerMessageId,
        provider_conversation_id: input.providerConversationId,
        direction: input.direction,
        role: input.role,
        actor: input.actor,
        content: input.content,
        content_type: input.contentType,
        metadata: input.metadata as never,
        message_timestamp: input.messageTimestamp,
      });

      // Reentrega del mismo wamid: no es un error, es el dedupe funcionando.
      if (isUniqueViolation(error)) return 'duplicate';
      if (error) throw new Error(`agent.insertMessage: ${error.message}`);
      return 'inserted';
    },

    async touchCustomerMessageAt(id: string, timestamp: string): Promise<void> {
      // El CHECK `customer_first_last_paired` exige que first y last sean ambos
      // NULL o ambos no-NULL, así que la inicialización debe fijar LOS DOS en la
      // misma sentencia. Poblar uno solo dejaría la fila en un estado ilegal.
      const init = await supabase
        .from('agent_conversations')
        .update({ first_customer_message_at: timestamp, last_customer_message_at: timestamp })
        .eq('id', id)
        .is('first_customer_message_at', null);
      if (init.error) throw new Error(`agent.touchCustomer(init): ${init.error.message}`);

      await advanceTimestamp(id, 'last_customer_message_at', timestamp);

      // least(actual, entrante): una reentrega tardía sí puede retroceder `first`.
      const retreat = await supabase
        .from('agent_conversations')
        .update({ first_customer_message_at: timestamp })
        .eq('id', id)
        .gt('first_customer_message_at', timestamp);
      if (retreat.error) throw new Error(`agent.touchCustomer(first): ${retreat.error.message}`);
    },

    async touchHumanMessageAt(id: string, timestamp: string): Promise<void> {
      // Sin `first_human_message_at` en 0014: no hay pareja que mantener.
      await advanceTimestamp(id, 'last_human_message_at', timestamp);
    },

    async pauseConversation(input: PauseConversationInput): Promise<PauseConversationResult> {
      // Guardado por `state='active'`: una reentrega no reescribe `paused_at` y
      // por tanto no falsea el "tiempo hasta el takeover".
      const { data, error } = await supabase
        .from('agent_conversations')
        .update({
          state: 'paused',
          paused_at: input.pausedAt,
          pause_expires_at: null, // pausa INDEFINIDA
          pause_reason: input.reason,
          pause_source: input.source,
          resumed_at: null, // obligatorio: el CHECK de 0014 lo exige en 'paused'
        })
        .eq('id', input.agentConversationId)
        .eq('state', 'active')
        .select('id');

      if (error) throw new Error(`agent.pauseConversation: ${error.message}`);
      return (data?.length ?? 0) > 0 ? 'paused' : 'already_paused';
    },

    async resumeConversation(input: ResumeConversationInput): Promise<ResumeConversationResult> {
      // Guardado por `state='paused'`: contraparte exacta del guard de la pausa.
      // Una reejecución no reescribe `resumed_at` ni falsea el momento en que se
      // devolvió el control al agente.
      //
      // Los cinco campos de pausa se limpian en la MISMA sentencia porque el
      // CHECK `agent_conversations_state_coherence` exige que un `active` los
      // tenga todos a NULL: dejarlos para una segunda escritura abortaría.
      const { data, error } = await supabase
        .from('agent_conversations')
        .update({
          state: 'active',
          paused_at: null,
          pause_expires_at: null,
          pause_reason: null,
          pause_source: null,
          resumed_at: input.resumedAt,
        })
        .eq('id', input.agentConversationId)
        .eq('state', 'paused')
        .select('id');

      if (error) throw new Error(`agent.resumeConversation: ${error.message}`);
      return (data?.length ?? 0) > 0 ? 'resumed' : 'already_active';
    },

    async hasResumeEvent(id: string, resumedAt: string): Promise<boolean> {
      // `metadata->>'resumed_at'` identifica la operación: un resume no tiene
      // WAMID sobre el que apoyar el UNIQUE parcial de 0014.
      const { data, error } = await supabase
        .from('agent_control_events')
        .select('id')
        .eq('agent_conversation_id', id)
        .eq('action', 'resume')
        .eq('metadata->>resumed_at', resumedAt)
        .limit(1);

      if (error) throw new Error(`agent.hasResumeEvent: ${error.message}`);
      return (data?.length ?? 0) > 0;
    },

    async insertControlEvent(input: InsertControlEventInput): Promise<InsertControlEventResult> {
      // INSERT plano, nunca upsert: 0014 no concede UPDATE sobre esta tabla.
      const { error } = await supabase.from('agent_control_events').insert({
        agent_conversation_id: input.agentConversationId,
        action: input.action,
        source: input.source,
        reason: input.reason,
        provider_message_id: input.providerMessageId,
        expires_at: null,
        metadata: input.metadata as never,
      });

      if (isUniqueViolation(error)) return 'duplicate';
      if (error) throw new Error(`agent.insertControlEvent: ${error.message}`);
      return 'inserted';
    },

    async findPauseStateByPhone(customerPhone: string): Promise<AgentPauseState | null> {
      const { data, error } = await supabase
        .from('agent_conversations')
        .select('id, state, paused_at, pause_expires_at, pause_reason, pause_source, resumed_at')
        .eq('customer_phone', customerPhone)
        .maybeSingle();

      if (error) throw new Error(`agent.findPauseStateByPhone: ${error.message}`);
      if (!data) return null;

      return {
        conversationId: data.id as string,
        state: data.state as AgentConversationState,
        pausedAt: (data.paused_at as string | null) ?? null,
        pauseExpiresAt: (data.pause_expires_at as string | null) ?? null,
        pauseReason: (data.pause_reason as string | null) ?? null,
        pauseSource: (data.pause_source as string | null) ?? null,
        resumedAt: (data.resumed_at as string | null) ?? null,
      };
    },
  };
}

export type AgentRepository = ReturnType<typeof createAgentStore>;
