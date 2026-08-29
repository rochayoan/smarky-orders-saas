import { whatsappChatLink } from '@/lib/notifications/telegram-format';

/**
 * TEXTO del aviso interno cuando una conversación escala a una persona
 * (Fase 6D.2F.7) — módulo PURO.
 *
 * NO envía nada: solo arma el mensaje. El transporte es el mismo `AlertSender`
 * de Telegram que ya usan las alertas de pedidos, sin tocar su configuración.
 *
 * ── Qué dice y qué NO ───────────────────────────────────────────────────────
 *
 * Dice a QUÉ conversación ir, POR QUÉ dejó de contestar el agente y HASTA
 * CUÁNDO estará callado. Con eso alguien puede abrir el chat y seguir.
 *
 * No lleva NI UNA palabra del cliente. Ni el mensaje que disparó la regla, ni
 * los insultos, ni lo que pidió. Dos razones, y las dos bastan por separado:
 * copiar el texto de un cliente a un grupo interno es publicarlo, y para saber
 * qué pasó está la conversación entera, que quien atiende va a abrir de todas
 * formas.
 *
 * ── Por qué el motivo se traduce ────────────────────────────────────────────
 *
 * `guard.menu_insistence` es un identificador para la base y los logs. Quien
 * lee este mensaje está en un grupo de WhatsApp mental, no en un dashboard: lo
 * que necesita saber es "no entiende cómo pedir" o "está insultando", que es lo
 * que cambia cómo va a abrir esa conversación.
 *
 * Fail-closed: un motivo que no esté en la tabla se muestra tal cual. Nunca se
 * inventa una explicación para una regla que este módulo no conoce.
 */

/** Cómo se le cuenta cada regla a una persona. Lista cerrada. */
const RAZONES: Record<string, string> = {
  'guard.menu_insistence':
    'El cliente no sabe armar su pedido: se le mandó el botón tres veces y sigue escribiendo por chat.',
  'guard.abuse': 'Mensajes agresivos. El agente dejó de responder para no discutir.',
};

/** Encabezado por regla. Lo primero que se lee en el grupo. */
const TITULOS: Record<string, string> = {
  'guard.menu_insistence': '🙋 Cliente no sabe armar su pedido',
  'guard.abuse': '🚫 Conversación cortada por agresión',
};

export interface HandoffAlertInput {
  /** Teléfono del cliente, ya normalizado a dígitos. */
  customerPhone: string;
  /** La regla del Guard que escaló, tal cual se escribió en `pause_reason`. */
  rule: string;
  /** Hasta cuándo dura la pausa, en ISO. */
  expiresAt: string;
}

/**
 * Formato humano del vencimiento, en la zona del negocio.
 *
 * `America/La_Paz` va escrito y no se toma del servidor: en Vercel el proceso
 * corre en UTC, así que dejarlo al entorno mostraría una hora que no es la de
 * nadie. Una fecha ilegible se degrada a la cadena original en vez de romper el
 * aviso: es preferible un ISO crudo a no avisar.
 */
export function formatHandoffExpiry(expiresAt: string): string {
  const ms = Date.parse(expiresAt);
  if (Number.isNaN(ms)) return expiresAt;
  return new Intl.DateTimeFormat('es-BO', {
    timeZone: 'America/La_Paz',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

export function buildHandoffAlertMessage(input: HandoffAlertInput): string {
  const link = whatsappChatLink(input.customerPhone);
  const razon = RAZONES[input.rule] ?? input.rule;

  const lineas = [
    TITULOS[input.rule] ?? '🙋 Conversación para atender a mano',
    '',
    razon,
    '',
    `Cliente: +${input.customerPhone}`,
    link === null ? null : `Chat: ${link}`,
    `El agente no responde hasta: ${formatHandoffExpiry(input.expiresAt)}`,
    '',
    'Si le contestás desde WhatsApp Business, el agente sigue callado mientras dure la conversación.',
  ];

  return lineas.filter((l): l is string => l !== null).join('\n');
}
