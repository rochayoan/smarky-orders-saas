import type { AgentPauseState, AgentStore } from '@/lib/agent/core/types';

/**
 * Barreras de pausa del Agent Core — primitivas PURAS (Fase 6D.2F.2B).
 *
 * En esta fase todavía NO existe OpenAI, así que aquí no se llama a ningún
 * modelo ni se envía nada. Lo que queda fijado es el CONTRATO que consumirán
 * las dos barreras de 6D.2F.3:
 *
 *   Barrera #1 — antes de arrancar una ejecución cara (OpenAI).
 *   Barrera #2 — inmediatamente antes de CUALQUIER efecto comunicacional de IA.
 *
 * Aviso para quien implemente la barrera #2: una lectura seguida de un envío
 * deja una ventana en la que un humano puede tomar el control. La barrera #2
 * deberá ser una escritura condicional sobre `agent_runs`
 * (`... where status='processing' and exists(conversación active)`), no una
 * simple lectura. Estas primitivas sirven para la barrera #1 y para diagnóstico.
 *
 * IMPORTANTE: la pausa es SOLO del Agent Core. Las comunicaciones
 * determinísticas del sistema (confirmación de pedido, solicitud de ubicación,
 * QR, CTA del menú) no pasan por aquí y deben seguir saliendo con normalidad
 * aunque un humano esté atendiendo la conversación.
 */

/** `true` si el agente puede actuar. Una conversación desconocida está activa. */
export function isAgentConversationActive(state: AgentPauseState | null): boolean {
  if (state === null) return true;
  return state.state === 'active';
}

/** `true` si un humano (o el panel/API) tiene el control. */
export function isAgentConversationPaused(state: AgentPauseState | null): boolean {
  return !isAgentConversationActive(state);
}

/**
 * Estado de control de la conversación de un teléfono, o `null` si todavía no
 * existe conversación. La ausencia NO es una pausa: un cliente nuevo puede ser
 * atendido por el agente.
 */
export async function getConversationPauseState(
  customerPhone: string,
  store: AgentStore,
): Promise<AgentPauseState | null> {
  if (customerPhone === '') return null;
  return store.findPauseStateByPhone(customerPhone);
}
