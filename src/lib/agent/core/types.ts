import type { ProvenanceContentType, ProvenanceMessage } from '@/lib/kapso/channel/provenance';
import type {
  AgentControlAction,
  AgentControlSource,
  AgentConversationState,
  AgentMessageActor,
  AgentMessageDirection,
  AgentMessageRole,
} from '@/types';

/**
 * Contratos del Agent Core (Fase 6D.2F.2B) — módulo de tipos PURO.
 *
 * El core no conoce Supabase ni Kapso: recibe un `AgentStore` inyectado. Eso
 * permite probar takeover, persistencia y pausa sin base de datos, igual que
 * hace el resto del repositorio con `WebhookEventStore` u `OutboundReconciliationStore`.
 */

/** Motivo canónico de la pausa por respuesta humana desde WhatsApp Business App. */
export const PAUSE_REASON_HUMAN_BUSINESS_APP = 'human_whatsapp_business_app';

/**
 * Motivo canónico del resume manual por la API interna. Respeta el formato que
 * exige `agent_control_events_reason_format` en 0014: `[A-Za-z0-9._:-]{1,64}`.
 */
export const RESUME_REASON_MANUAL_API = 'manual_api_resume';

export interface AgentConversationRef {
  id: string;
  state: AgentConversationState;
}

/** Estado de control actual. `agent_control_events` guarda el historial. */
export interface AgentPauseState {
  conversationId: string;
  state: AgentConversationState;
  pausedAt: string | null;
  pauseExpiresAt: string | null;
  pauseReason: string | null;
  pauseSource: string | null;
  /**
   * Instante del último resume, o `null` si nunca se reanudó. 0014 solo lo
   * permite poblado mientras la conversación está `active`, así que identifica
   * de forma única la ÚLTIMA operación de resume: es la clave de idempotencia
   * del historial de control, que para un resume no tiene WAMID.
   */
  resumedAt: string | null;
}

export interface UpsertConversationInput {
  /** Identidad durable: dígitos, ya normalizados. */
  customerPhone: string;
  /** Referencia técnica volátil del proveedor. `null` = no sobrescribir. */
  providerConversationId: string | null;
  /** Número del negocio por el que responder. `null` = no sobrescribir. */
  providerPhoneNumberId: string | null;
}

export interface InsertAgentMessageInput {
  agentConversationId: string;
  providerMessageId: string | null;
  providerConversationId: string | null;
  direction: AgentMessageDirection;
  role: AgentMessageRole;
  actor: AgentMessageActor;
  content: string | null;
  contentType: ProvenanceContentType;
  metadata: Record<string, unknown> | null;
  /** ISO 8601. El fallback a "ahora" se decide en el core, nunca en la base. */
  messageTimestamp: string;
}

/** Una reentrega del mismo wamid es `duplicate`, jamás un error. */
export type InsertMessageResult = 'inserted' | 'duplicate';

export interface PauseConversationInput {
  agentConversationId: string;
  pausedAt: string;
  reason: string;
  source: AgentControlSource;
}

/** `already_paused` = la conversación ya estaba pausada; no se toca `paused_at`. */
export type PauseConversationResult = 'paused' | 'already_paused';

export interface ResumeConversationInput {
  agentConversationId: string;
  /** ISO 8601. Se escribe en `resumed_at` solo si esta ejecución gana la transición. */
  resumedAt: string;
}

/** `already_active` = la conversación ya estaba activa; no se toca `resumed_at`. */
export type ResumeConversationResult = 'resumed' | 'already_active';

export interface InsertControlEventInput {
  agentConversationId: string;
  action: AgentControlAction;
  source: AgentControlSource;
  reason: string | null;
  providerMessageId: string | null;
  metadata: Record<string, unknown> | null;
}

export type InsertControlEventResult = 'inserted' | 'duplicate';

/**
 * Acceso a datos de las tablas `agent_*`. La implementación real usa Supabase
 * con `service_role`; en pruebas se inyecta un doble.
 *
 * Ninguna operación envía mensajes ni llama a OpenAI.
 */
export interface AgentStore {
  upsertConversation(input: UpsertConversationInput): Promise<AgentConversationRef>;
  insertMessage(input: InsertAgentMessageInput): Promise<InsertMessageResult>;
  /**
   * Avanza `last_customer_message_at` con semántica `greatest` y retrocede
   * `first_customer_message_at` con `least`, SIN romper nunca la pareja
   * first/last que exige el CHECK de 0014.
   */
  touchCustomerMessageAt(agentConversationId: string, timestamp: string): Promise<void>;
  /** Avanza `last_human_message_at` con semántica `greatest`. */
  touchHumanMessageAt(agentConversationId: string, timestamp: string): Promise<void>;
  pauseConversation(input: PauseConversationInput): Promise<PauseConversationResult>;
  /**
   * Transición `paused → active`: limpia TODOS los campos de pausa y sella
   * `resumed_at`. Guardada por `state='paused'`, así que solo una ejecución
   * concurrente puede ganarla. No borra mensajes ni eventos de control: la
   * historia de pausas vive en `agent_control_events`.
   */
  resumeConversation(input: ResumeConversationInput): Promise<ResumeConversationResult>;
  insertControlEvent(input: InsertControlEventInput): Promise<InsertControlEventResult>;
  /**
   * ¿Ya existe el evento de control de ESE resume concreto? Se identifica por
   * `metadata->>'resumed_at'`, porque un resume no tiene WAMID con el que
   * apoyarse en el UNIQUE parcial de 0014.
   */
  hasResumeEvent(agentConversationId: string, resumedAt: string): Promise<boolean>;
  findPauseStateByPhone(customerPhone: string): Promise<AgentPauseState | null>;
}

// ── Resultados saneados (nunca llevan teléfono ni contenido) ─────────────────

export type TakeoverRejection = 'missing_phone' | 'missing_message_id';

export type HumanTakeoverResult =
  | {
      result: 'ok';
      conversationId: string;
      message: InsertMessageResult;
      pause: PauseConversationResult;
      controlEvent: InsertControlEventResult;
    }
  | { result: 'rejected'; reason: TakeoverRejection };

export type PersistInboundResult =
  | { result: 'persisted' | 'duplicate'; conversationId: string }
  | { result: 'rejected'; reason: 'missing_phone' };

export type ResumeAgentResult =
  | {
      result: 'ok';
      conversationId: string;
      /** `resumed` = esta ejecución hizo la transición; `already_active` = ya lo estaba. */
      transition: ResumeConversationResult;
      /** `inserted` = se registró el evento; `duplicate` = ya estaba registrado. */
      controlEvent: InsertControlEventResult;
    }
  | { result: 'not_found' }
  | { result: 'rejected'; reason: 'missing_phone' };

/**
 * Puerto que el webhook recibe inyectado. Opcional: sin él, el webhook conserva
 * EXACTAMENTE el comportamiento previo a 6D.2F.2B.
 */
export interface AgentChannelPort {
  /** Persiste el saliente humano y pausa la conversación de forma indefinida. */
  handleHumanTakeover(message: ProvenanceMessage): Promise<HumanTakeoverResult>;
  /** Persiste un mensaje real entrante del cliente. Se ejecuta AUNQUE esté pausada. */
  persistCustomerInbound(message: ProvenanceMessage): Promise<PersistInboundResult>;
}
