import { normalizePhone } from '@/lib/phone';

/**
 * Puerta de elegibilidad del agente — módulo puro (Fase 6D.2F.3).
 *
 * Se evalúa ANTES de tocar la base y mucho antes de OpenAI. Es la primera de
 * las dos barreras: aquí se decide si este cliente concreto entra siquiera en
 * el circuito del agente.
 *
 * Despliegue deliberadamente diminuto: una lista CERRADA de teléfonos, por
 * coincidencia EXACTA sobre dígitos normalizados. Nada de prefijos ni comodines
 * — un error de configuración no puede acabar respondiendo a clientes reales.
 * La lista existe para poder probar desde más de un teléfono, no para crecer.
 */

export interface AgentEligibilityConfig {
  /** Interruptor general. Solo `true` enciende el agente. */
  enabled: boolean;
  /**
   * Teléfonos admitidos, ya normalizados a dígitos. Lista VACÍA = nadie.
   *
   * Es una lista y no un `string | null` desde que hacen falta dos números de
   * prueba. Que el caso "nadie" sea la lista vacía —y no un `null` que hay que
   * acordarse de comprobar— es lo que mantiene el fail-closed por construcción.
   */
  testPhones: readonly string[];
  /** ¿Hay clave de OpenAI configurada? Sin ella no se intenta llamar. */
  hasApiKey: boolean;
}

export type AgentEligibility =
  | 'eligible'
  /** `AI_ENABLED` apagado: cero llamadas a OpenAI, cero runs. */
  | 'disabled'
  /** Falta la clave: se trata como apagado, no como error. */
  | 'not_configured'
  /** Encendido, pero este teléfono no está en la lista de prueba. */
  | 'phone_not_allowed';

/**
 * Lee la allowlist de teléfonos desde su forma de entorno: números separados
 * por coma.
 *
 * Reglas, todas en la dirección de no habilitar de más:
 *
 *   · se recortan los espacios de cada entrada — `"a, b"` y `"a,b"` son iguales
 *   · las entradas vacías se ignoran, así que una coma suelta o final no cuenta
 *   · cada número pasa por `normalizePhone`, el MISMO formato con el que llega
 *     el teléfono del cliente; comparar formatos distintos sería no comparar
 *   · lo que tras normalizar no deja dígitos se descarta: una entrada basura no
 *     puede convertirse en `''` y empatar con un teléfono ilegible
 *   · sin valor, lista vacía — y lista vacía es NADIE, nunca "todos"
 */
export function parseTestPhones(raw: string | null | undefined): string[] {
  if (!raw) return [];

  const permitidos: string[] = [];
  for (const entrada of raw.split(',')) {
    const digitos = normalizePhone(entrada.trim());
    if (digitos !== '' && !permitidos.includes(digitos)) permitidos.push(digitos);
  }
  return permitidos;
}

/**
 * Decide si un mensaje entrante puede llegar al agente.
 *
 * Un `no` NO crea `agent_runs`: la tabla mide ejecuciones del agente, y si se
 * anotara cada mensaje de cada cliente mientras el despliegue está limitado a
 * unos pocos teléfonos, dejaría de significar nada.
 */
export function evaluateAgentEligibility(
  customerPhone: string,
  config: AgentEligibilityConfig,
): AgentEligibility {
  if (!config.enabled) return 'disabled';
  if (!config.hasApiKey) return 'not_configured';
  if (config.testPhones.length === 0) return 'phone_not_allowed';
  // Un teléfono vacío no puede colarse por una lista que contuviera `''`:
  // `parseTestPhones` ya descarta esas entradas, pero el guard es barato.
  if (customerPhone === '') return 'phone_not_allowed';
  // Coincidencia exacta sobre dígitos: sin prefijos ni "empieza por".
  return config.testPhones.includes(customerPhone) ? 'eligible' : 'phone_not_allowed';
}
