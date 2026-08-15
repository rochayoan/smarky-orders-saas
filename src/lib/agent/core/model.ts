/**
 * Puerto del MODELO — módulo puro (Fase 6D.2F.3).
 *
 * Agent Core no conoce OpenAI: habla con esta interfaz. El adaptador real vive
 * en `@/lib/agent/openai/adapter`, y en pruebas se inyecta un doble. Así la
 * lógica del turno (barreras, run, contexto, envío) se prueba entera sin red y
 * sin gastar tokens.
 *
 * Sin streaming: WhatsApp recibe un único mensaje ya terminado, así que emitir
 * en trozos no aporta nada y complicaría el envío y la persistencia.
 */

/** Rol tal como lo entiende el modelo. Coincide con `agent_messages.role`. */
export type AgentModelRole = 'system' | 'user' | 'assistant';

export interface AgentModelMessage {
  role: AgentModelRole;
  content: string;
}

/**
 * Errores del modelo, ya saneados. NUNCA llevan el cuerpo de la respuesta, ni
 * la clave, ni el prompt: van a `agent_runs.error_code`, cuyo CHECK solo admite
 * `[A-Za-z0-9._:-]{1,64}`.
 */
export type AgentModelError =
  /** Falta configuración (clave o modelo): jamás se llamó a la red. */
  | 'not_configured'
  | 'timeout'
  | 'network_error'
  | 'http_error'
  | 'invalid_response'
  /** Respondió, pero sin texto utilizable. No se inventa una respuesta. */
  | 'empty_response'
  /**
   * `status='incomplete'`: el texto está CORTADO (tope de tokens, filtro de
   * contenido). Se descarta: media frase a un cliente es peor que el silencio.
   */
  | 'incomplete_response'
  /** El modelo se negó a responder. No hay texto que enviar. */
  | 'refused'
  /** `status='failed'` reportado por el propio proveedor. */
  | 'provider_failed';

export type AgentModelResult =
  | { ok: true; text: string; model: string }
  | { ok: false; error: AgentModelError; status?: number };

export interface AgentModelOptions {
  /** Techo de tokens de la respuesta. WhatsApp premia lo breve. */
  maxOutputTokens?: number;
  timeoutMs?: number;
}

export interface AgentModel {
  /** Nombre del modelo configurado; se persiste en `agent_runs.model`. */
  readonly model: string;
  complete(
    messages: readonly AgentModelMessage[],
    options?: AgentModelOptions,
  ): Promise<AgentModelResult>;
}
