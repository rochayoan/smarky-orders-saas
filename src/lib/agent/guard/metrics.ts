import { isCustomerConversationalText, type ContextMessage } from '@/lib/agent/core/context';
import { hasAbusiveLanguage } from './abuse';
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

/**
 * Ventana de SESIÓN para las señales de handoff (Fase 6D.2F.7.1).
 *
 * ── El falso positivo que esto cierra ───────────────────────────────────────
 *
 * `history` llega con la ventana de CONTEXTO: 24 mensajes de las últimas 24
 * HORAS (`CONTEXT_WINDOW_HOURS`). Eso está bien para que el modelo entienda de
 * qué se habla, y está MAL para contar insistencia, porque mezcla días.
 *
 * El caso concreto, que en La Fija es de los más comunes: un cliente frecuente
 * pidió ayer por la tarde —dos menús— y hoy vuelve a escribir. Manda "hola",
 * "están abiertos?" y "quería pedir", se le manda el menú una vez, y de golpe
 * `menuSends` vale 3 con los dos de ayer dentro. Sumado a tres turnos en media
 * hora, el Guard lo trataba como a alguien que no entiende el botón y lo pasaba
 * a una persona. Al mejor cliente.
 *
 * Lo mismo con la agresión: un "puta que tardan" de ayer más otro de hoy no son
 * una andanada, son dos días distintos.
 *
 * Media hora, igual que `turns30m`, para que las dos mitades de la regla hablen
 * exactamente del mismo rato. Alguien atascado con el botón insiste en minutos
 * —el caso real del 20-08-2026 duró ocho— no a lo largo de un día.
 */
export const GUARD_SESSION_WINDOW_MINUTES = 30;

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
  /** Último texto nuestro, ya normalizado. Es contra lo que compara el anti-eco. */
  lastAiNormalized: string | null;
  /**
   * Cuántas veces se le MANDÓ EL MENÚ al cliente en los últimos 30 MINUTOS
   * (Fases 6D.2F.7 y 6D.2F.7.1).
   *
   * Se cuenta sobre filas `actor='automation'` con la acción `send_menu`, que
   * es la evidencia durable de que el botón salió de verdad — no de que el
   * modelo dijera que lo mandaba. Es la señal de "ya se le indicó el botón N
   * veces", y no depende de qué palabras acompañaran a cada envío.
   *
   * La ventana es de SESIÓN, no la de contexto: un cliente frecuente acumula
   * menús a lo largo del día sin que eso signifique nada. Ver
   * `GUARD_SESSION_WINDOW_MINUTES`.
   */
  menuSends: number;
  /**
   * Mensajes del cliente POSTERIORES al último menú enviado, dentro de la
   * ventana de sesión (Fase 6D.2F.7.2).
   *
   * Es la mitad que faltaba de "no entiende el botón". Tres menús solos no
   * dicen nada: pueden ser tres momentos en los que el cliente pidió ver la
   * carta y la vio. Lo que distingue a alguien atascado es que DESPUÉS del
   * último botón siga escribiendo por chat en vez de usarlo.
   *
   * Se cuentan dos y no uno a propósito. Un solo mensaje después del menú es lo
   * más normal del mundo —"gracias", "ahí veo", "perdón, ya lo abro"—, y el
   * flujo del 28-08-2026 terminó exactamente así: tres menús en dos minutos, un
   * cliente que entendió y se disculpó. Con el umbral en uno, ese cliente se
   * habría quedado sin agente.
   */
  customerMessagesAfterLastMenu: number;
  /**
   * Mensajes del cliente con agresión léxica en los últimos 30 MINUTOS (Fases
   * 6D.2F.7 y 6D.2F.7.1).
   *
   * No es una medida de enfado: es cuántos mensajes contienen algún término de
   * la lista cerrada de `abuse.ts`. Un cliente molesto que no insulta cuenta
   * cero, y así debe seguir siendo. La ventana de sesión es la que impide que
   * un exabrupto de ayer se sume a otro de hoy.
   */
  abusiveMessages: number;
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
 * ¿Este mensaje cae dentro de la ventana de sesión?
 *
 * Una fecha ilegible NO cuenta. Es la misma dirección que en `countTurns`:
 * ante la duda se subestima, y subestimar aleja del auto-pause.
 */
function enSesion(message: ContextMessage, nowIso: string): boolean {
  const at = Date.parse(message.messageTimestamp);
  if (Number.isNaN(at)) return false;
  return at >= windowStartMs(nowIso, GUARD_SESSION_WINDOW_MINUTES);
}

/**
 * Cuántos envíos del menú hay en la ventana.
 *
 * Mira `automationAction` y no el texto de la fila: el cuerpo del CTA puede
 * cambiar —de hecho cambió en 6D.2F.7— y un contador que dependiera de esas
 * palabras se habría puesto a cero en silencio el día del cambio.
 */
function countMenuSends(history: readonly ContextMessage[], nowIso: string): number {
  let total = 0;
  for (const m of history) {
    if (m.actor !== 'automation' || m.automationAction !== 'send_menu') continue;
    // Los de AYER no cuentan: ver `GUARD_SESSION_WINDOW_MINUTES`.
    if (!enSesion(m, nowIso)) continue;
    total += 1;
  }
  return total;
}

/**
 * Cuántos mensajes del cliente hay DESPUÉS del último `send_menu`.
 *
 * Recorre desde el final y se detiene en el primer menú que encuentra: lo que
 * queda por encima es lo que el cliente escribió teniendo ya el botón delante.
 * Si no hay ningún menú en la ventana, no hay nada que contar — la regla que lo
 * usa exige tres, así que devolver cero aquí no puede pausar a nadie.
 *
 * Solo cuenta lo que son palabras suyas de verdad (`isCustomerConversationalText`):
 * un pin de GPS o una reacción no son insistir, y con el evento de ubicación ya
 * proyectado, el agente sabe contestar a eso sin volver a mandar el menú.
 */
function countCustomerMessagesAfterLastMenu(
  history: readonly ContextMessage[],
  nowIso: string,
): number {
  let total = 0;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const m = history[i];
    if (m.actor === 'automation' && m.automationAction === 'send_menu' && enSesion(m, nowIso)) {
      return total;
    }
    if (m.actor !== 'customer') continue;
    if (!isCustomerConversationalText(m)) continue;
    if (!enSesion(m, nowIso)) continue;
    total += 1;
  }
  // Sin menú en la ventana: da igual cuántos mensajes haya, no hay insistencia
  // que medir.
  return 0;
}

/**
 * Cuántos mensajes del cliente contienen agresión léxica.
 *
 * Solo se miran los que cuentan como palabras SUYAS —el mismo filtro que usa
 * el modelo—, así que una reacción o el copy de Kapso no pueden acusar a nadie
 * de insultar. Cuenta MENSAJES, no aciertos: cinco insultos en una sola línea
 * siguen siendo un mensaje, porque lo que la regla quiere medir es insistencia.
 */
function countAbusiveMessages(history: readonly ContextMessage[], nowIso: string): number {
  let total = 0;
  for (const m of history) {
    if (m.actor !== 'customer') continue;
    if (!isCustomerConversationalText(m)) continue;
    if (!enSesion(m, nowIso)) continue;
    if (hasAbusiveLanguage(m.content)) total += 1;
  }
  return total;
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
    lastAiNormalized: aiTexts[0] ?? null,
    menuSends: countMenuSends(history, nowIso),
    customerMessagesAfterLastMenu: countCustomerMessagesAfterLastMenu(history, nowIso),
    abusiveMessages: countAbusiveMessages(history, nowIso),
    historySize: history.length,
    saturated: history.length >= input.historyLimit || runs.length >= input.runsLimit,
  };
}
