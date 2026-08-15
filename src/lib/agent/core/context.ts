import type { AgentModelMessage } from './model';
import type { AgentMessageActor, AgentMessageRole } from '@/types';

/**
 * Ventana de contexto del modelo — módulo puro (Fase 6D.2F.3).
 *
 * Principio congelado: la base guarda el historial COMPLETO; el modelo recibe
 * solo una ventana. Historial completo ≠ contexto completo. Mandar todo sería
 * caro, lento y acabaría chocando con el límite del modelo justo cuando la
 * conversación se vuelve importante.
 *
 * La higiene no se hace aquí a base de borrar campos: el repositorio
 * directamente NO SELECCIONA `metadata`, `provider_message_id`,
 * `provider_conversation_id` ni el payload del webhook. Lo que nunca se lee no
 * puede filtrarse. Este módulo solo recorta y ordena.
 */

/** Ventana temporal por defecto: la conversación de hoy, no la de la semana pasada. */
export const CONTEXT_WINDOW_HOURS = 24;
/** Tope de mensajes visibles. */
export const CONTEXT_MAX_MESSAGES = 24;

/**
 * Mensaje tal como lo devuelve el repositorio para construir contexto. Es un
 * subconjunto DELIBERADO de `agent_messages`: aquí no hay identificadores del
 * proveedor ni metadata.
 */
export interface ContextMessage {
  /**
   * Actor REAL: `customer`, `ai`, `human` o `automation`. Se conserva aunque
   * el modelo no lo reciba, porque `role` NO los distingue —los tres salientes
   * colapsan en `assistant`— y las políticas y la observabilidad futuras sí
   * necesitan saber si habló una persona, la IA o el backend.
   */
  actor: AgentMessageActor;
  role: AgentMessageRole;
  content: string | null;
  messageTimestamp: string;
}

/**
 * Proyección al modelo: `customer` habla como `user`, y todo lo saliente
 * (ai, human, automation) como `assistant`.
 *
 * Es una pérdida DELIBERADA de información en esta fase: el modelo no necesita
 * saber quién de los tres escribió, solo que ya se dijo. Cuando haga falta
 * distinguirlo, el dato sigue estando en `actor` y en la base.
 */
export function actorToModelRole(actor: AgentMessageActor): AgentMessageRole {
  return actor === 'customer' ? 'user' : 'assistant';
}

export interface WorkingContextOptions {
  maxMessages?: number;
}

/**
 * Convierte el historial reciente en mensajes para el modelo.
 *
 * - Conserva el orden CRONOLÓGICO: sin él, el modelo lee la conversación al revés.
 * - Descarta lo que no tiene texto (un pin de GPS, un sticker, un audio sin
 *   transcripción). Nunca se sustituye por un marcador inventado: el modelo no
 *   debe creer que el cliente escribió "[LOCATION]".
 * - Se queda con los ÚLTIMOS `maxMessages`, no con los primeros: lo reciente es
 *   lo que da sentido al turno actual.
 *
 * El rol que ve el modelo se PROYECTA desde `actor` (ver `actorToModelRole`),
 * no se copia de `role`. Ambos coinciden hoy, pero la proyección deja explícito
 * que los tres actores salientes colapsan en `assistant` y que esa pérdida es
 * una decisión, no un descuido. Un mensaje escrito a mano desde WhatsApp
 * Business App llega así como `assistant`, que es justo lo que el modelo
 * necesita para no repetir lo que ya dijo una persona.
 */
export function buildWorkingContext(
  messages: readonly ContextMessage[],
  options: WorkingContextOptions = {},
): AgentModelMessage[] {
  const max = options.maxMessages ?? CONTEXT_MAX_MESSAGES;
  if (max <= 0) return [];

  const usable = messages.filter(
    (m): m is ContextMessage & { content: string } =>
      typeof m.content === 'string' && m.content.trim() !== '',
  );

  return usable
    .slice(-max)
    .map((m) => ({ role: actorToModelRole(m.actor), content: m.content }));
}

/** Instante a partir del cual se lee historial, en ISO. */
export function contextWindowStart(now: string, hours: number = CONTEXT_WINDOW_HOURS): string {
  return new Date(new Date(now).getTime() - hours * 60 * 60 * 1000).toISOString();
}
