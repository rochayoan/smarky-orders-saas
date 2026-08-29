import type { GuardThresholds } from './policy';

/**
 * Configuración del Conversation Guard (Fase 6D.2F.6) — módulo PURO.
 *
 * No lee `process.env`: recibe cadenas crudas y decide qué significan. El
 * cableado con el entorno vive en `agent/service.ts`, igual que el resto.
 */

/**
 * Qué puede hacer el Guard.
 *
 *   off      ni siquiera evalúa. Cero consultas, cero logs.
 *   observe  evalúa y REGISTRA lo que habría hecho. No pausa, no suprime.
 *   enforce  actúa.
 */
export type GuardMode = 'off' | 'observe' | 'enforce';

/**
 * FAIL-SAFE HACIA `observe`, y en dirección contraria a `parseAccessMode`.
 *
 * Allí lo peligroso era abrir, así que solo la cadena exacta `'all'` abría.
 * Aquí lo peligroso es EFECTUAR: una pausa automática sobre un cliente real que
 * no hizo nada. Por eso solo la cadena exacta `'enforce'` habilita efectos.
 *
 * Ausente, vacía, `'ENFORCE'`, `'enfroce'`, `'true'`, `'1'` → `observe`. Nunca
 * se pausa a nadie por un typo en una variable de entorno.
 *
 * `'off'` también es exacta: apagar del todo la protección es una decisión, no
 * un accidente ortográfico. Cualquier valor irreconocible cae en el medio —
 * `observe` mide sin arriesgar, así que es el único default que no puede
 * equivocarse en ninguna de las dos direcciones.
 */
export function parseGuardMode(raw: string | null | undefined): GuardMode {
  if (raw === 'enforce') return 'enforce';
  if (raw === 'off') return 'off';
  return 'observe';
}

/**
 * Duración de la pausa automática, en minutos.
 *
 * 30 por defecto: la MISMA que `DEFAULT_HUMAN_TAKEOVER_PAUSE_MINUTES`, y no por
 * comodidad. Mientras las dos coincidan, un takeover humano sobre una pausa del
 * Guard nunca puede acortar la protección (ver `takeOverPause`), porque el
 * mensaje humano es siempre posterior al inicio de la pausa del Guard.
 *
 * Eso sigue valiendo para las reglas de BUCLE, que son las que usan este plazo.
 * La pausa de HANDOFF (720 min) ya no se apoya en esa coincidencia —dura mucho
 * más que cualquier takeover— y no la necesita: quien garantiza que contestar a
 * mano no la acorte es el guard de monotonía de `takeOverPause`, que reinicia el
 * vencimiento solo si eso lo alarga y, si no, cambia únicamente la atribución.
 */
export const DEFAULT_GUARD_PAUSE_MINUTES = 30;

/** Un minuto: por debajo, la pausa no llega a contener nada. */
export const MIN_GUARD_PAUSE_MINUTES = 1;
/** Un día. Más allá, lo que se quiere es apagar el agente, no contener un bucle. */
export const MAX_GUARD_PAUSE_MINUTES = 1440;

/**
 * Interpreta `AI_GUARD_PAUSE_MINUTES`. Mismo criterio exacto que
 * `humanTakeoverPauseMinutes`: cualquier valor que no sea un entero dentro del
 * rango cae al default y NO lanza. Fuera de rango cae al default en vez de
 * recortarse — honrar a medias un `5000` que casi seguro es un error de tecleo,
 * y en silencio, es peor que ignorarlo.
 */
export function guardPauseMinutes(raw: string | null | undefined): number {
  if (typeof raw !== 'string') return DEFAULT_GUARD_PAUSE_MINUTES;

  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) return DEFAULT_GUARD_PAUSE_MINUTES;

  const minutes = Number(trimmed);
  if (
    !Number.isSafeInteger(minutes) ||
    minutes < MIN_GUARD_PAUSE_MINUTES ||
    minutes > MAX_GUARD_PAUSE_MINUTES
  ) {
    return DEFAULT_GUARD_PAUSE_MINUTES;
  }
  return minutes;
}

/**
 * Duración de la pausa de HANDOFF, en minutos (Fase 6D.2F.7).
 *
 * DOCE HORAS, y no los 30 minutos del resto del Guard. La diferencia no es de
 * grado: las otras reglas contienen un bucle y después el agente vuelve solo,
 * porque lo más probable es que al otro lado hubiera una máquina. Aquí hay una
 * persona que necesita algo que el agente ya demostró —en esa misma
 * conversación— que no le puede dar. Volver a hablarle a la media hora no
 * arregla nada y reabre exactamente el problema que se acaba de cerrar.
 *
 * Doce y no "indefinida" porque una conversación sin vencimiento se queda
 * muerta si nadie se acuerda de reanimarla, y la forma normal de que el agente
 * vuelva no es el reloj: es que una persona conteste desde WhatsApp Business,
 * lo que RENUEVA la pausa por takeover humano cada vez (ver `takeOverPause`).
 * Las doce horas son solo el suelo por si nadie llega a atender.
 */
export const DEFAULT_GUARD_HANDOFF_PAUSE_MINUTES = 720;

/**
 * Interpreta `AI_GUARD_HANDOFF_PAUSE_MINUTES`. Mismo criterio EXACTO que
 * `guardPauseMinutes` —incluido el rango— y por las mismas razones: un valor
 * imposible cae al default y no lanza.
 */
export function guardHandoffPauseMinutes(raw: string | null | undefined): number {
  if (typeof raw !== 'string') return DEFAULT_GUARD_HANDOFF_PAUSE_MINUTES;

  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) return DEFAULT_GUARD_HANDOFF_PAUSE_MINUTES;

  const minutes = Number(trimmed);
  if (
    !Number.isSafeInteger(minutes) ||
    minutes < MIN_GUARD_PAUSE_MINUTES ||
    minutes > MAX_GUARD_PAUSE_MINUTES
  ) {
    return DEFAULT_GUARD_HANDOFF_PAUSE_MINUTES;
  }
  return minutes;
}

/**
 * Prefijo de todo motivo de pausa del Guard.
 *
 * Es lo que separa una pausa nuestra de un takeover humano o de un "IA OFF" del
 * panel, y por eso lo usan tres sitios: la promoción a takeover humano, la
 * atribución del resume por vencimiento y las consultas de diagnóstico. Encaja
 * en `agent_conversations_pause_reason_format` de 0014.
 */
export const GUARD_PAUSE_REASON_PREFIX = 'guard.';

/**
 * Lo que el core necesita saber del Guard. Se inyecta ya resuelto: el core no
 * lee el entorno, igual que no lo lee para el prompt ni para la elegibilidad.
 *
 * Ausente en `AgentTurnDeps` = el Guard no existe para ese turno. Es el
 * interruptor de apagado, y su ausencia NO es un error.
 */
export interface AgentGuardConfig {
  mode: GuardMode;
  pauseMinutes: number;
  /**
   * Minutos de la pausa cuando la regla es de HANDOFF (`isHandoffRule`).
   * Ausente = se usa `pauseMinutes`, o sea el comportamiento anterior a
   * 6D.2F.7: es el interruptor de apagado de la pausa larga.
   */
  handoffPauseMinutes?: number;
  /** Se inyectan solo en pruebas, para no fabricar cuarenta runs de mentira. */
  thresholds?: GuardThresholds;
}
