import type { TelegramInlineKeyboard } from '@/lib/alerts/telegram';
import { TELEGRAM_CAPTION_MAX_CHARS, TELEGRAM_KEYBOARD_REMOVED } from '@/lib/alerts/telegram';
import {
  ATTEMPT_REVIEW_ACTION_LABEL,
  ATTEMPT_REVIEW_ERROR_TEXT,
  type AttemptDecision,
} from '@/lib/dashboard/attempt-review';
import type { DecideAttemptOutcome } from '@/lib/payment-proof/decide-attempt';
import { fitCaption, unaLinea } from '@/lib/payment-proof/staff-notice';
import { formatBoliviaTime } from '@/lib/notifications/telegram-format';
import type { PaymentProofReviewStatus } from '@/types/database';
import { buildCallbackToken, type CallbackAction } from './callback-token';

/**
 * LA MÁQUINA DE DOS PASOS (Fase 6D.3.C) — lógica pura.
 *
 * Qué teclado toca, qué dice el mensaje después de decidir, y cómo se reescribe
 * el caption sin romperlo. No conoce HTTP, ni Supabase, ni el transporte: recibe
 * un desenlace y devuelve texto y botones.
 *
 * ── Por qué dos pasos ───────────────────────────────────────────────────────
 *
 * Porque un toque en el móvil es fácil de dar sin querer, y la decisión gasta
 * la única que ese episodio va a admitir nunca. El primer toque NO toca la base:
 * solo cambia el teclado. Es la misma confirmación que el panel ya pide, con
 * las mismas palabras.
 *
 * ── El estado mostrado sale del RESULTADO, nunca del botón ──────────────────
 *
 * Quien pulsa «Sí, confirmar» no sabe si va a ganar el CAS. Si otra persona
 * rechazó el pago hace dos segundos, el mensaje tiene que decir «rechazado»
 * aunque el botón dijera lo contrario. Por eso `describeOutcome` recibe el
 * desenlace y no la acción.
 */

// ── TEXTOS ──────────────────────────────────────────────────────────────────

/** Etiquetas del teclado inicial. Las mismas del panel, con su emoji. */
export const BOTON_CONFIRMAR = `✅ ${ATTEMPT_REVIEW_ACTION_LABEL.accepted}`;
export const BOTON_RECHAZAR = `❌ ${ATTEMPT_REVIEW_ACTION_LABEL.rejected}`;

/**
 * Etiquetas del segundo paso.
 *
 * La confirmación se comunica SOLO con las etiquetas. No se toca el caption en
 * este paso porque `editMessageReplyMarkup` no lo modifica, y añadir texto
 * temporal exigiría restaurarlo después — una restauración frágil que se
 * rompería en cuanto un `Volver` fallara.
 */
export const BOTON_SI_CONFIRMAR = '✅ Sí, confirmar pago';
export const BOTON_SI_RECHAZAR = '❌ Sí, rechazar pago';
export const BOTON_VOLVER = '↩️ Volver';

/** Aviso instantáneo mientras corre la decisión. Es el ÚNICO ACK que se gasta. */
export const ACK_PROCESANDO = 'Procesando…';
export const ACK_SIN_CUERPO =
  'No se puede decidir desde este mensaje. Usa el panel.';

/**
 * Los DOS avisos de la puerta de membresía (Fase 6D.3.E).
 *
 * Están separados porque significan cosas distintas y quien pulsa necesita
 * saber cuál le tocó. Sustituyen al antiguo «No estás autorizado para decidir
 * pagos», que se quedó corto el día que la autorización dejó de ser una lista:
 * afirmaba un hecho sobre la persona incluso cuando lo que había fallado era
 * nuestra consulta a Telegram.
 *
 *   ACK_NO_ES_MIEMBRO  Telegram CONFIRMÓ que está fuera. Se le dice, y no
 *                      volver a pulsar no arregla nada: hay que volver al grupo.
 *   ACK_SIN_VERIFICAR  no lo sabemos. Nada afirma sobre la persona y sí invita
 *                      a reintentar, porque un reintento probablemente funcione.
 */
export const ACK_NO_ES_MIEMBRO =
  'Solo los miembros actuales de LA FIJA PEDIDOS pueden realizar esta acción.';

export const ACK_SIN_VERIFICAR = 'No pudimos verificar tu acceso al grupo. Intenta nuevamente.';

/**
 * Aviso cuando el botón no se puede verificar.
 *
 * NO dice que fallara la firma. Dice que la acción ya no vale, que es cierto
 * sea cual sea el motivo —secreto rotado, versión antigua del formato, botón de
 * otro entorno— y no le sirve de nada a quien esté probando tokens.
 */
export const ACK_ACCION_INVALIDA =
  'Esta acción ya no es válida. Actualiza el mensaje o usa el dashboard.';

/** La advertencia cuando el pago quedó decidido pero el cliente no se enteró. */
export const AVISO_WHATSAPP_FALLIDO =
  '⚠️ No se pudo avisar al cliente por WhatsApp. Contactar manualmente.';

/**
 * Texto del fallo de persistencia.
 *
 * NO se reutiliza el del panel —«No se pudo registrar la decisión»— porque
 * afirma algo que no sabemos. Aquí el reintento es seguro por construcción: si
 * la decisión llegó a escribirse, el siguiente intento sale por `repeated`, no
 * manda un segundo WhatsApp y enseña el estado verdadero.
 */
export const NOTA_REINTENTO =
  'Vuelve a intentarlo. Si la decisión ya fue registrada, el sistema mostrará el estado real sin duplicar el aviso.';

/** Cómo se nombra cada estado en el mensaje del grupo. */
export const ESTADO_ETIQUETA: Readonly<Record<PaymentProofReviewStatus, string>> = Object.freeze({
  pending_review: 'Pendiente de revisión',
  accepted: 'Pago confirmado',
  rejected: 'Pago rechazado',
});

/**
 * El estado cuando la persistencia falló (hardening M1).
 *
 * NO es uno de `ESTADO_ETIQUETA` a propósito, y ese es todo el punto. La llamada
 * a la RPC pudo agotar el tiempo DESPUÉS de que PostgreSQL confirmara la
 * decisión: entonces el pago está decidido y nosotros no lo sabemos. Decir
 * «Pendiente de revisión» sería afirmar lo contrario de lo que pudo pasar, y
 * decir «confirmado» o «rechazado» sería inventarse cuál.
 *
 * Así que se nombra la ignorancia. Es la única frase que no puede ser falsa, y
 * el teclado sigue puesto para que la siguiente pulsación —protegida por el
 * mismo CAS— resuelva la duda con el estado verdadero.
 */
export const ESTADO_NO_VERIFICADO = 'No se pudo verificar la decisión';

const PREFIJO_ESTADO = 'Estado: ';
const PREFIJO_DECIDIDO = 'Decidido: ';
const PREFIJO_NOTA = 'Nota: ';
const PREFIJO_ENLACE = '💬';
const PREFIJO_PRODUCTO = '• ';
const MARCA_RECORTE = '…';

/** Tope de `editMessageText`. Muy por encima del del caption. */
export const TELEGRAM_TEXT_MAX_CHARS = 4096;

// ── ACCIONES ────────────────────────────────────────────────────────────────

/** `prompt` pide confirmación, `commit` decide, `back` deshace. */
export type FlowStep = 'prompt' | 'commit' | 'back';

export function stepForAction(action: CallbackAction): FlowStep {
  if (action === 'a' || action === 'r') return 'prompt';
  if (action === 'A' || action === 'R') return 'commit';
  return 'back';
}

/** Qué decisión representa la acción. `null` para `b`, que no decide nada. */
export function decisionForAction(action: CallbackAction): AttemptDecision | null {
  if (action === 'a' || action === 'A') return 'accepted';
  if (action === 'r' || action === 'R') return 'rejected';
  return null;
}

// ── TECLADOS ────────────────────────────────────────────────────────────────

/**
 * El teclado inicial. `null` si algún token no se puede firmar — y entonces no
 * se pinta teclado, que es preferible a pintar un botón que no funcionará.
 */
export function initialKeyboard(
  attemptId: string,
  secret: string,
): TelegramInlineKeyboard | null {
  const aceptar = buildCallbackToken('a', attemptId, secret);
  const rechazar = buildCallbackToken('r', attemptId, secret);
  if (aceptar === null || rechazar === null) return null;

  return {
    inlineKeyboard: [
      [
        { text: BOTON_CONFIRMAR, callbackData: aceptar },
        { text: BOTON_RECHAZAR, callbackData: rechazar },
      ],
    ],
  };
}

/** El teclado del segundo paso: confirmar de verdad, o volver. */
export function confirmKeyboard(
  decision: AttemptDecision,
  attemptId: string,
  secret: string,
): TelegramInlineKeyboard | null {
  const confirmar = buildCallbackToken(decision === 'accepted' ? 'A' : 'R', attemptId, secret);
  const volver = buildCallbackToken('b', attemptId, secret);
  if (confirmar === null || volver === null) return null;

  return {
    inlineKeyboard: [
      [
        {
          text: decision === 'accepted' ? BOTON_SI_CONFIRMAR : BOTON_SI_RECHAZAR,
          callbackData: confirmar,
        },
        { text: BOTON_VOLVER, callbackData: volver },
      ],
    ],
  };
}

// ── QUÉ ENSEÑAR DESPUÉS DE DECIDIR ──────────────────────────────────────────

export interface DecisionDisplay {
  /** Lo que va detrás de `Estado: `. */
  estado: string;
  /** Líneas añadidas debajo del estado: fecha, nota y advertencia. */
  extras: readonly string[];
  /** `true` = el episodio está cerrado y los botones se retiran. */
  final: boolean;
}

function horaDe(iso: string | null, now: number): string {
  const t = iso === null ? Number.NaN : Date.parse(iso);
  return formatBoliviaTime(Number.isNaN(t) ? now : t);
}

/**
 * Traduce el desenlace compartido a lo que se ve en el grupo.
 *
 * Los fallos se recorren con `switch` exhaustivo: si mañana la unión ganara un
 * miembro, esto deja de compilar en vez de enseñar una pantalla en blanco.
 */
export function describeOutcome(outcome: DecideAttemptOutcome, now: number): DecisionDisplay {
  if (outcome.ok) {
    const extras = [`${PREFIJO_DECIDIDO}${horaDe(outcome.reviewedAt, now)}`];
    // Solo cuando ESTA ejecución avisó y el aviso falló. Una repetición no
    // manda nada, así que tampoco puede haber fallado ahora.
    if (outcome.notification === 'failed') extras.push(AVISO_WHATSAPP_FALLIDO);

    return { estado: ESTADO_ETIQUETA[outcome.reviewStatus], extras, final: true };
  }

  switch (outcome.reason) {
    case 'conflict':
      return {
        // El estado REAL, no el que se pulsó. Es el caso que da sentido a que
        // esta función reciba el desenlace y no la acción.
        estado:
          outcome.current === null
            ? ESTADO_ETIQUETA.pending_review
            : ESTADO_ETIQUETA[outcome.current],
        extras: [`${PREFIJO_NOTA}${ATTEMPT_REVIEW_ERROR_TEXT.conflict}`],
        final: true,
      };

    case 'not_found':
      return {
        estado: 'Pago no disponible',
        extras: [`${PREFIJO_NOTA}${ATTEMPT_REVIEW_ERROR_TEXT.not_found}`],
        final: true,
      };

    case 'already_settled':
      return {
        estado: 'Pedido con pago resuelto',
        extras: [`${PREFIJO_NOTA}${ATTEMPT_REVIEW_ERROR_TEXT.already_settled}`],
        final: true,
      };

    case 'error':
      return {
        // Ni «pendiente», ni «confirmado», ni «rechazado»: NO SE SABE. Un
        // timeout pudo llegar después del commit de PostgreSQL, así que
        // cualquiera de los tres podría ser mentira.
        estado: ESTADO_NO_VERIFICADO,
        extras: [`${PREFIJO_NOTA}${NOTA_REINTENTO}`],
        // Único desenlace no final: el teclado vuelve y la duda se resuelve
        // pulsando otra vez, sin segunda RPC automática ni rollback.
        final: false,
      };
  }
}

// ── REESCRITURA DEL CUERPO ──────────────────────────────────────────────────

/**
 * ¿Es una línea que añadió el FLUJO DE DECISIÓN en un intento anterior?
 *
 * Solo esas cuatro cosas: la fecha, la nota, la advertencia de WhatsApp y el
 * estado —que no se lista aquí porque no se borra, se sustituye en su sitio—.
 *
 * La marca de recorte NO entra (hardening B1). Un `…` suelto puede venir del
 * propio aviso original, donde significa «aquí faltan productos». Borrarlo
 * dejaría un mensaje que parece completo y no lo está, y como nuestra marca y
 * la suya son el mismo carácter, no hay forma de distinguirlas: se conservan
 * las dos y `recortarProductos` se encarga de no añadir una segunda.
 */
function esAnadida(linea: string): boolean {
  return (
    linea.startsWith(PREFIJO_DECIDIDO) ||
    linea.startsWith(PREFIJO_NOTA) ||
    linea === AVISO_WHATSAPP_FALLIDO
  );
}

/** `• … y 3 productos más`: la señal de omisión que ya escribe el aviso. */
const RESUMEN_OMITIDOS = /^• … y \d+ productos? más$/;

/** ¿El mensaje ya avisa, de alguna forma, de que faltan productos? */
function tieneSenalDeOmision(lineas: readonly string[]): boolean {
  return lineas.some((l) => l === MARCA_RECORTE || RESUMEN_OMITIDOS.test(l));
}

/**
 * Suelta líneas de producto —y SOLO de producto— hasta que quepa.
 *
 * `fitCaption` recorta desde el final del bloque de detalle, y ahí es donde
 * viven el estado, la advertencia, el total, la hora y el enlace. Dejarle
 * elegir sacrificaría justo lo que no se puede perder. Así que el recorte lo
 * decide esta función, que solo toca lo que se puede reponer mirando el panel.
 *
 * Se sueltan líneas ENTERAS: nunca se parte un carácter, así que ningún par
 * sustituto ni emoji puede quedar a medias.
 */
function recortarProductos(lineas: readonly string[], max: number): string[] {
  const salida = [...lineas];
  const cabe = (): boolean => salida.join('\n').length <= max;
  if (cabe()) return salida;

  for (;;) {
    let i = -1;
    for (let n = salida.length - 1; n >= 0; n--) {
      if (salida[n].startsWith(PREFIJO_PRODUCTO)) {
        i = n;
        break;
      }
    }
    if (i < 0) break;

    salida.splice(i, 1);
    // Se comprueba DESPUÉS de quitar, y en cada vuelta. Si el aviso ya traía un
    // `• … y N productos más`, esa línea hace de señal y no se añade otra al
    // lado; pero si la que acabamos de soltar era justo esa, el mensaje se
    // quedó sin aviso de omisión y hay que reponerlo.
    if (!tieneSenalDeOmision(salida)) salida.splice(i, 0, MARCA_RECORTE);
    if (cabe()) break;
  }

  return salida;
}

/**
 * Reescribe el cuerpo del aviso con el resultado de la decisión.
 *
 * DETERMINISTA e IDEMPOTENTE: antes de añadir nada retira lo que se añadió en
 * un intento anterior, así que reintentar no acumula tres «Decidido:» ni dos
 * advertencias. Sustituye la línea `Estado:` en su sitio y conserva todo lo
 * demás —pedido, cliente, modalidad, productos, envío, total, hora y enlace—.
 *
 * Sin `parse_mode`: para Telegram esto es texto literal y no hay nada que
 * escapar. Lo que sí se sanea es el estado y las notas, con la misma utilidad
 * que ya usa el aviso original.
 */
export function applyDecisionToCaption(
  body: string,
  display: DecisionDisplay,
  max = TELEGRAM_CAPTION_MAX_CHARS,
): string {
  const limpias = body.split('\n').filter((l) => !esAnadida(l));

  const bloque = [
    `${PREFIJO_ESTADO}${unaLinea(display.estado, 60)}`,
    ...display.extras.map((l) => unaLinea(l, 160)),
  ];

  const iEstado = limpias.findIndex((l) => l.startsWith(PREFIJO_ESTADO));

  let lineas: string[];
  if (iEstado >= 0) {
    lineas = [...limpias.slice(0, iEstado), ...bloque, ...limpias.slice(iEstado + 1)];
  } else {
    // Sin ancla: se añade al final, pero SIEMPRE por delante del enlace, que es
    // lo único accionable del aviso y tiene que quedar el último.
    const iEnlace = limpias.findIndex((l) => l.startsWith(PREFIJO_ENLACE));
    lineas =
      iEnlace >= 0
        ? [...limpias.slice(0, iEnlace), ...bloque, ...limpias.slice(iEnlace)]
        : [...limpias, ...bloque];
  }

  // El recorte va DESPUÉS de añadir estado, fecha, nota y advertencia: es lo
  // que se acaba de añadir lo que puede desbordar el tope.
  const recortadas = recortarProductos(lineas, max);

  // Red de seguridad. Con el recorte anterior ya cabe, así que aquí no cambia
  // nada; existe para que un aviso con una forma que no previmos no se mande
  // pasado de largo y Telegram lo rechace entero.
  return fitCaption(recortadas, max);
}

/** El teclado que corresponde tras un desenlace. `null` = no tocar el teclado. */
export function keyboardAfterOutcome(
  display: DecisionDisplay,
  attemptId: string,
  secret: string,
): TelegramInlineKeyboard | null {
  if (display.final) return TELEGRAM_KEYBOARD_REMOVED;
  // No final: se restaura el teclado INICIAL, no el de confirmación. Reintentar
  // vuelve a pedir los dos toques, que es lo que impide que un dedo torcido
  // sobre un mensaje ya abierto decida un pago sin confirmarlo.
  return initialKeyboard(attemptId, secret);
}
