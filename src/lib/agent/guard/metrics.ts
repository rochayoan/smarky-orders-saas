import { isCustomerConversationalText, type ContextMessage } from '@/lib/agent/core/context';
import type { AgentRunSummary } from '@/lib/agent/core/types';

/**
 * MÉTRICAS DEL CONVERSATION GUARD (Fase 6D.2F.6) — módulo PURO.
 *
 * Todo lo que hay aquí es una función de datos ya durables. No hay contadores
 * en memoria, ni caché, ni estado que sobreviva a la llamada: el nivel se
 * recalcula entero en cada turno desde `agent_runs` y `agent_messages`.
 *
 * Esa no es una decisión estética. Un contador en memoria en un entorno
 * serverless no protege nada —cada invocación empieza en cero— y además sería
 * un lock en memoria disfrazado. Recalcular cuesta una consulta indexada.
 */

/**
 * Ventana de la lectura de runs: la más larga que mira alguna regla
 * (`turn_flood`, 30 min). Leer una sola vez y derivar de ahí las dos ventanas
 * evita una segunda consulta para los 5 minutos.
 */
export const GUARD_RUNS_WINDOW_MINUTES = 30;

/**
 * Tope de filas de la lectura de runs. Muy por encima de cualquier umbral, así
 * que solo puede saturar una conversación que ya lo habría disparado. Saturar
 * SUBESTIMA, nunca sobreestima: el fallo va hacia NORMAL.
 */
export const GUARD_RUNS_LIMIT = 64;

/** Inicio de la ventana de runs, en ISO. */
export function guardRunsWindowStart(nowIso: string): string {
  return new Date(Date.parse(nowIso) - GUARD_RUNS_WINDOW_MINUTES * 60_000).toISOString();
}

// ── Qué cuenta como TURNO ────────────────────────────────────────────────────

/**
 * ¿Este run representa actividad REAL del Agent Core?
 *
 * La pregunta importa porque `guard.turn_flood` pausa por volumen, y un fallo
 * de infraestructura NUESTRO no puede acumular volumen contra el cliente. Si
 * OpenAI devuelve 503 cuarenta veces seguidas, el cliente no ha hecho nada.
 *
 * ── La evidencia durable es `tool_rounds` ───────────────────────────────────
 *
 * No hace falta inventar ninguna columna: `run.ts` escribe `tool_rounds = 1`
 * justo DESPUÉS de que la ronda de decisión devuelva una respuesta buena, y
 * nunca antes. Eso convierte esa columna en la prueba de que el modelo llegó a
 * responder al menos una vez:
 *
 *   failed + model.http_error.503 en la 1ª ronda → tool_rounds = 0  no contó
 *   failed + selection.no_action                → tool_rounds = 1  el modelo habló
 *   failed + model.* en la 2ª ronda             → tool_rounds = 1  ya se pagó una
 *   send_unknown + send.timeout                 → tool_rounds = 1  hubo texto
 *
 * `completed` cuenta siempre, incluido el cierre en silencio tras un efecto
 * confirmado: ahí el cliente recibió algo real aunque no hubiera texto.
 *
 * `skipped_paused` no cuenta nunca. Da igual el barrier: si el turno murió en
 * una pausa, no fue una interacción del agente con nadie.
 *
 * `processing` y `sending` no cuentan. Un run colgado por un crash se quedaría
 * en `processing` para siempre y contaría eternamente. El turno ACTUAL —que
 * está en `processing` ahora mismo— lo suma `computeGuardMetrics` aparte y
 * exactamente una vez, sin depender de su estado.
 *
 * Ante cualquier duda, NO se cuenta: subestimar aleja del auto-pause.
 */
export function isGuardCountableRun(run: AgentRunSummary): boolean {
  switch (run.status) {
    case 'completed':
      return true;
    case 'failed':
    case 'send_unknown':
      // Solo con evidencia durable de que el modelo respondió alguna vez.
      return run.toolRounds >= 1;
    case 'skipped_paused':
    case 'processing':
    case 'sending':
      return false;
  }
}

// ── Comparación de texto ─────────────────────────────────────────────────────

/**
 * Normalización MÍNIMA para comparar dos textos: recorte, minúsculas y espacios
 * colapsados. Después, igualdad EXACTA.
 *
 * Deliberadamente no hay distancia de edición ni umbral de similitud. Un "85 %
 * parecido" es una perilla subjetiva, y su falso positivo silencia a un cliente
 * real; "iguales salvo mayúsculas y espacios" no admite discusión. Tampoco se
 * quitan tildes: `papa` y `papá` son palabras distintas y no nos toca decidirlo.
 */
export function normalizeForCompare(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

// ── Métricas ─────────────────────────────────────────────────────────────────

export interface GuardMetrics {
  /** Turnos contables en los últimos 5 minutos, incluido el actual. */
  turns5m: number;
  /** Turnos contables en los últimos 30 minutos, incluido el actual. */
  turns30m: number;
  /** Mensajes conversacionales del cliente idénticos y consecutivos al final. */
  customerRepeatRun: number;
  /** Salientes de IA idénticos y consecutivos al final. */
  aiRepeatRun: number;
  /** Pares customer↔ai alternando sin interrupción al final del historial. */
  alternationPairs: number;
  /** Último texto nuestro, ya normalizado. Es contra lo que compara el anti-eco. */
  lastAiNormalized: string | null;
  /** Cuántos mensajes se miraron. Diagnóstico. */
  historySize: number;
  /**
   * ¿Alguna de las dos lecturas llegó a su tope?
   *
   * Si llegó, las métricas SUBESTIMAN. Eso es seguro —aleja del auto-pause—
   * pero hay que saberlo al leer los logs de calibración, o se interpretará un
   * techo como una medición.
   */
  saturated: boolean;
}

function windowStartMs(nowIso: string, minutes: number): number {
  return Date.parse(nowIso) - minutes * 60_000;
}

/**
 * Cuenta cuántos runs contables hay en la ventana, y le suma EL TURNO ACTUAL.
 *
 * El run actual se excluye por `id` y no por su estado: acaba de reclamarse,
 * así que está en `processing` y `isGuardCountableRun` ya lo rechazaría, pero
 * apoyarse en eso sería apoyarse en un detalle que puede cambiar. Excluir por
 * id y sumar uno hace que se cuente exactamente una vez, pase lo que pase.
 */
function countTurns(
  runs: readonly AgentRunSummary[],
  currentRunId: string,
  nowIso: string,
  minutes: number,
): number {
  const since = windowStartMs(nowIso, minutes);
  let total = 0;
  for (const run of runs) {
    if (run.id === currentRunId) continue;
    if (!isGuardCountableRun(run)) continue;
    const at = Date.parse(run.createdAt);
    // Una fecha ilegible no cuenta: no se adivina hacia el lado que pausa.
    if (Number.isNaN(at) || at < since) continue;
    total += 1;
  }
  // El turno actual. Se suma incondicionalmente porque el Guard se está
  // evaluando precisamente porque hay un turno ocurriendo.
  return total + 1;
}

/** Textos del actor dado, del final hacia atrás, ya normalizados. */
function trailingTexts(
  history: readonly ContextMessage[],
  actor: 'customer' | 'ai',
): string[] {
  const out: string[] = [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const m = history[i];
    if (m.actor !== actor) continue;
    // Para el cliente vale exactamente lo que el modelo consideraría palabras
    // suyas: texto, o caption de imagen. Una REACCIÓN se guarda con
    // content_type='unknown' y content NULL, así que queda fuera aquí — no por
    // una regla que haya que acordarse de mantener, sino porque no tiene texto.
    if (actor === 'customer') {
      if (!isCustomerConversationalText(m)) continue;
      out.push(normalizeForCompare(m.content));
      continue;
    }
    if (m.content === null || m.content.trim() === '') continue;
    out.push(normalizeForCompare(m.content));
  }
  return out;
}

/** Cuántos elementos iniciales de la lista son iguales al primero. */
function leadingRun(texts: readonly string[]): number {
  if (texts.length === 0) return 0;
  let run = 1;
  while (run < texts.length && texts[run] === texts[0]) run += 1;
  return run;
}

/**
 * Pares customer↔ai alternando sin interrupción al final de la conversación.
 *
 * `automation` es transparente: un CTA del menú por la ruta determinística no
 * rompe una alternancia ni la crea. `human` SÍ la rompe, y en seco: si una
 * persona escribió, lo que hubiera antes ya no es un bucle entre máquinas.
 */
function trailingAlternationPairs(history: readonly ContextMessage[]): number {
  const seq: ('customer' | 'ai')[] = [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const actor = history[i].actor;
    if (actor === 'human') break;
    if (actor === 'automation') continue;
    if (actor === 'customer' || actor === 'ai') seq.push(actor);
  }

  let length = 0;
  for (let i = 0; i < seq.length; i += 1) {
    if (i > 0 && seq[i] === seq[i - 1]) break;
    length += 1;
  }
  return Math.floor(length / 2);
}

export interface GuardMetricsInput {
  history: readonly ContextMessage[];
  runs: readonly AgentRunSummary[];
  currentRunId: string;
  nowIso: string;
  /** Topes de las dos lecturas, para poder declarar saturación. */
  historyLimit: number;
  runsLimit: number;
}

export function computeGuardMetrics(input: GuardMetricsInput): GuardMetrics {
  const { history, runs, currentRunId, nowIso } = input;

  const customerTexts = trailingTexts(history, 'customer');
  const aiTexts = trailingTexts(history, 'ai');

  return {
    turns5m: countTurns(runs, currentRunId, nowIso, 5),
    turns30m: countTurns(runs, currentRunId, nowIso, 30),
    customerRepeatRun: leadingRun(customerTexts),
    aiRepeatRun: leadingRun(aiTexts),
    alternationPairs: trailingAlternationPairs(history),
    lastAiNormalized: aiTexts[0] ?? null,
    historySize: history.length,
    saturated: history.length >= input.historyLimit || runs.length >= input.runsLimit,
  };
}
