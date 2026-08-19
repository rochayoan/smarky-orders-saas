import type { GuardMetrics } from './metrics';

/**
 * POLÍTICA DEL CONVERSATION GUARD (Fase 6D.2F.6) — módulo PURO.
 *
 * La decisión de contener o pausar es DETERMINÍSTICA y del backend. El modelo
 * no participa: ni decide, ni aporta señales. Todo lo que se mira es
 * estructural —quién habló, en qué orden, con qué texto exacto, cuántos turnos
 * hubo— y por tanto discutible con datos, no con opiniones.
 *
 * Fuera quedan, a propósito y para siempre: preguntas tontas, cliente molesto,
 * preguntas repetidas legítimas, mala ortografía y lenguaje informal. Ninguna
 * de esas cosas es medible sin un juicio, y un juicio equivocado aquí silencia
 * a un cliente real.
 *
 * ── Por qué la tasa por minuto NO es una señal ──────────────────────────────
 *
 * Con buffering de 5 s y ~10 s de latencia por turno, un bucle bot↔bot NO es
 * más rápido que un humano impaciente: el bucle está estrangulado por NUESTRO
 * propio tiempo de respuesta. Lo que distingue a un bucle no es que vaya
 * rápido, es que no se acaba y que se repite. De ahí que las reglas fuertes
 * miren VOLUMEN en ventana larga y REPETICIÓN exacta, nunca velocidad.
 */

export type GuardLevel = 'normal' | 'containment' | 'auto_pause';

/**
 * Qué regla disparó. Es también el `pause_reason` que se escribe en
 * `agent_conversations` y en `agent_control_events`, así que encaja en
 * `^[A-Za-z0-9._:-]{1,64}$` (0014) sin transformarlo.
 */
export type GuardRule =
  /** Volumen sostenido: la firma de un consumo que no se acaba. */
  | 'guard.turn_flood'
  /** El mismo mensaje una y otra vez, con actividad real detrás. */
  | 'guard.repeat_loop'
  /** Alternancia sostenida entre dos máquinas diciendo siempre lo mismo. */
  | 'guard.bot_loop'
  /** Ritmo alto: anómalo, pero todavía plausible en una persona. */
  | 'guard.turn_rate'
  /** El cliente se repite. */
  | 'guard.customer_repeat'
  /** NOSOTROS nos repetimos. Esta regla no es sobre el cliente. */
  | 'guard.self_repeat';

export interface GuardThresholds {
  turnFlood30m: number;
  repeatLoopCustomer: number;
  repeatLoopTurns5m: number;
  botLoopPairs: number;
  botLoopCustomerRepeat: number;
  botLoopAiRepeat: number;
  turnRate5m: number;
  customerRepeat: number;
  aiRepeat: number;
}

/**
 * Umbrales INICIALES Y EXPERIMENTALES. No son un hecho medido: son un punto de
 * partida razonado para el modo `observe`, y la calibración con tráfico real es
 * la que decide los definitivos.
 *
 * Lo que sustenta cada uno hoy:
 *
 *   turnFlood30m 40   Un pedido de comida no llega a cuarenta turnos de IA en
 *                     media hora. A ~10 s por turno son varios minutos de
 *                     ping-pong continuo.
 *   turnRate5m   10   Anómalo pero plausible en alguien indeciso. Por eso
 *                     contención y no pausa.
 *   customerRepeat 3  Dos "hola" seguidos son normalísimos en WhatsApp. Tres
 *                     mensajes idénticos consecutivos ya no.
 *   repeatLoop 5 + 4  Cinco idénticos CON actividad sostenida. La segunda mitad
 *                     es la que impide pausar a quien reenvió y se fue.
 *   botLoop 6 pares   Doce mensajes alternando sin que nadie diga nada nuevo.
 *   aiRepeat 2        Sobre nosotros. Ver la nota de autolimitación abajo.
 */
export const GUARD_THRESHOLDS: GuardThresholds = {
  turnFlood30m: 40,
  repeatLoopCustomer: 5,
  repeatLoopTurns5m: 4,
  botLoopPairs: 6,
  botLoopCustomerRepeat: 3,
  botLoopAiRepeat: 2,
  turnRate5m: 10,
  customerRepeat: 3,
  aiRepeat: 2,
};

export interface GuardDecision {
  level: GuardLevel;
  /** `null` solo en `normal`. */
  rule: GuardRule | null;
}

/**
 * El nivel de este turno. Se evalúa de más grave a menos, y la primera regla
 * que se cumple manda.
 *
 * Las condiciones de AUTO_PAUSE son CONJUNTIVAS a propósito: ninguna señal
 * sola basta para callar al agente frente a un cliente que podría ser real.
 * Las de CONTAINMENT son sueltas porque contener no le quita nada a nadie.
 *
 * Nota sobre `guard.self_repeat`: con el anti-eco activo, un tercer texto
 * nuestro idéntico nunca llega a persistirse, así que `aiRepeatRun` no puede
 * crecer más allá de 2. La regla se autolimita; no hace falta un tope.
 */
export function decideGuard(
  metrics: GuardMetrics,
  thresholds: GuardThresholds = GUARD_THRESHOLDS,
): GuardDecision {
  // ── AUTO_PAUSE ────────────────────────────────────────────────────────────
  if (metrics.turns30m >= thresholds.turnFlood30m) {
    return { level: 'auto_pause', rule: 'guard.turn_flood' };
  }

  if (
    metrics.customerRepeatRun >= thresholds.repeatLoopCustomer &&
    metrics.turns5m >= thresholds.repeatLoopTurns5m
  ) {
    return { level: 'auto_pause', rule: 'guard.repeat_loop' };
  }

  if (
    metrics.alternationPairs >= thresholds.botLoopPairs &&
    (metrics.customerRepeatRun >= thresholds.botLoopCustomerRepeat ||
      metrics.aiRepeatRun >= thresholds.botLoopAiRepeat)
  ) {
    return { level: 'auto_pause', rule: 'guard.bot_loop' };
  }

  // ── CONTAINMENT ───────────────────────────────────────────────────────────
  if (metrics.turns5m >= thresholds.turnRate5m) {
    return { level: 'containment', rule: 'guard.turn_rate' };
  }
  if (metrics.customerRepeatRun >= thresholds.customerRepeat) {
    return { level: 'containment', rule: 'guard.customer_repeat' };
  }
  if (metrics.aiRepeatRun >= thresholds.aiRepeat) {
    return { level: 'containment', rule: 'guard.self_repeat' };
  }

  return { level: 'normal', rule: null };
}
