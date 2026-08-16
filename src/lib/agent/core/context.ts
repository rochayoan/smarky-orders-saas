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
 * Acciones de automatismo que el contexto sabe nombrar.
 *
 * Es una LISTA BLANCA, no un espejo de `metadata`, y es FAIL-CLOSED: lo que no
 * esté aquí no llega al modelo. Describir en genérico algo que no sabemos
 * interpretar sería inventar, y un automatismo futuro no debería aparecer en la
 * conversación hasta que alguien decida cómo se cuenta.
 */
export type AutomationAction = 'send_menu';

const AUTOMATION_ACTIONS: readonly AutomationAction[] = ['send_menu'];

/** ¿Es una acción conocida? Todo lo demás cae al evento genérico. */
export function toAutomationAction(raw: unknown): AutomationAction | null {
  return typeof raw === 'string' && (AUTOMATION_ACTIONS as readonly string[]).includes(raw)
    ? (raw as AutomationAction)
    : null;
}

/**
 * Mensaje tal como lo devuelve el repositorio para construir contexto. Es un
 * subconjunto DELIBERADO de `agent_messages`: aquí no hay identificadores del
 * proveedor ni metadata cruda.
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
  /**
   * Solo para `actor='automation'`: QUÉ hizo el sistema, ya reducido a la lista
   * blanca. El repositorio lo deriva de `metadata.action` y **nunca** entrega
   * la metadata entera. `null` = automatismo desconocido o sin acción.
   */
  automationAction?: AutomationAction | null;
}

/**
 * Proyección al modelo: `customer` habla como `user`, y lo que dijeron la IA o
 * una persona (`ai`, `human`) como `assistant`.
 *
 * `automation` NO está aquí: no lo dijo nadie, lo hizo el sistema, y se proyecta
 * aparte (ver `automationEventLine`).
 *
 * Que `human` siga entrando como `assistant` es deliberado: es lo que evita que
 * el agente repita lo que una persona ya contestó.
 */
export function actorToModelRole(actor: AgentMessageActor): AgentMessageRole {
  return actor === 'customer' ? 'user' : 'assistant';
}

/**
 * Lo que el modelo lee cuando el sistema hizo algo por su cuenta.
 * `null` = no hay nada que contarle y la fila se omite del contexto.
 *
 * ── Por qué el texto literal del automatismo NO puede llegar al modelo ───────
 *
 * `agent_messages` guarda el cuerpo REAL del mensaje interactivo, y hace bien:
 * es un mensaje que el cliente vio. Pero proyectarlo como si fuera una frase
 * del asistente le pone delante al modelo el copy exacto del CTA, listo para
 * copiar. Eso ocurrió en producción el 16-08-2026: ante "Que opciones tienen?"
 * el turno terminó SIN llamar a `send_menu` y con un texto que reproducía el
 * mensaje del menú — mismo copy, mismo emoji, sin botón. Un CTA falso.
 *
 * ── Y por qué es un HECHO, no una instrucción ───────────────────────────────
 *
 * La línea dice qué pasó y se calla lo demás. Nada de "no hace falta repetirlo"
 * ni "ya fue atendido": eso sería un cooldown escrito en prosa, justo después
 * de haber quitado el de verdad. Un mensaje NUEVO del cliente puede necesitar
 * el menú otra vez, y esa decisión es del turno actual — no de una frase que
 * arrastramos del pasado.
 *
 * No lleva URL, ni token, ni WAMID, ni id de entrega, ni metadata cruda: se
 * construye aquí a partir de una acción de la lista blanca, no se copia de
 * ningún sitio.
 */
export function automationEventLine(action: AutomationAction | null | undefined): string | null {
  return action === 'send_menu'
    ? 'Evento del canal: el sistema envió un menú interactivo al cliente.'
    : null;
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
 * ── Dos proyecciones distintas, y por qué ───────────────────────────────────
 *
 * Lo que alguien DIJO (`customer`, `ai`, `human`) viaja con su texto real: el
 * rol se proyecta desde `actor` y los dos salientes colapsan en `assistant`.
 * Un mensaje escrito a mano desde WhatsApp Business App llega así, que es justo
 * lo que el modelo necesita para no repetir lo que ya contestó una persona.
 *
 * Lo que el sistema HIZO (`automation`) no viaja con su texto. Se sustituye por
 * una línea de evento construida aquí, con rol `system`, porque no lo escribió
 * el asistente y ponerlo en su voz es lo que invita a imitarlo. El contenido
 * real de la fila ni se lee. Si la acción no está en la lista blanca, la fila
 * NO entra: fail-closed.
 *
 * El recorte se aplica DESPUÉS de proyectar, sobre lo que de verdad va a viajar.
 * Contar antes dejaría fuera mensajes reales para hacer sitio a filas que luego
 * se descartan.
 *
 * La base NO cambia: `agent_messages` sigue guardando el mensaje tal como lo
 * vio el cliente. Historial ≠ contexto, y esta es la diferencia.
 */
export function buildWorkingContext(
  messages: readonly ContextMessage[],
  options: WorkingContextOptions = {},
): AgentModelMessage[] {
  const max = options.maxMessages ?? CONTEXT_MAX_MESSAGES;
  if (max <= 0) return [];

  const projected = messages
    .map((m): AgentModelMessage | null => {
      // Un automatismo entra por lo que HIZO, no por lo que decía: su contenido
      // no se mira, así que tampoco se le exige tener texto.
      if (m.actor === 'automation') {
        const evento = automationEventLine(m.automationAction);
        return evento === null ? null : { role: 'system', content: evento };
      }
      // Sin texto no hay nada que contar: un pin de GPS, un sticker o un audio
      // se omiten, nunca se sustituyen por un marcador inventado.
      return typeof m.content === 'string' && m.content.trim() !== ''
        ? { role: actorToModelRole(m.actor), content: m.content }
        : null;
    })
    .filter((m): m is AgentModelMessage => m !== null);

  return projected.slice(-max);
}

/** Instante a partir del cual se lee historial, en ISO. */
export function contextWindowStart(now: string, hours: number = CONTEXT_WINDOW_HOURS): string {
  return new Date(new Date(now).getTime() - hours * 60 * 60 * 1000).toISOString();
}
