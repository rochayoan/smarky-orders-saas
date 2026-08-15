/**
 * Puerta de elegibilidad del agente — módulo puro (Fase 6D.2F.3).
 *
 * Se evalúa ANTES de tocar la base y mucho antes de OpenAI. Es la primera de
 * las dos barreras: aquí se decide si este cliente concreto entra siquiera en
 * el circuito del agente.
 *
 * Despliegue deliberadamente diminuto: un único teléfono, por coincidencia
 * EXACTA sobre dígitos normalizados. Nada de prefijos, listas ni comodines —
 * un error de configuración no puede acabar respondiendo a clientes reales.
 */

export interface AgentEligibilityConfig {
  /** Interruptor general. Solo `true` enciende el agente. */
  enabled: boolean;
  /** Único teléfono admitido, ya normalizado a dígitos. */
  testPhone: string | null;
  /** ¿Hay clave de OpenAI configurada? Sin ella no se intenta llamar. */
  hasApiKey: boolean;
}

export type AgentEligibility =
  | 'eligible'
  /** `AI_ENABLED` apagado: cero llamadas a OpenAI, cero runs. */
  | 'disabled'
  /** Falta la clave: se trata como apagado, no como error. */
  | 'not_configured'
  /** Encendido, pero este teléfono no es el de prueba. */
  | 'phone_not_allowed';

/**
 * Decide si un mensaje entrante puede llegar al agente.
 *
 * Un `no` NO crea `agent_runs`: la tabla mide ejecuciones del agente, y si se
 * anotara cada mensaje de cada cliente mientras el despliegue está limitado a
 * un teléfono, dejaría de significar nada.
 */
export function evaluateAgentEligibility(
  customerPhone: string,
  config: AgentEligibilityConfig,
): AgentEligibility {
  if (!config.enabled) return 'disabled';
  if (!config.hasApiKey) return 'not_configured';
  if (config.testPhone === null || config.testPhone === '') return 'phone_not_allowed';
  // Coincidencia exacta sobre dígitos: sin prefijos ni "empieza por".
  return customerPhone === config.testPhone ? 'eligible' : 'phone_not_allowed';
}
