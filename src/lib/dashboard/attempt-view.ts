/**
 * EL INTENTO DE PAGO COMO UNIDAD DE REVISIÓN — módulo PURO (5D.9J).
 *
 * ── El cambio de unidad, y por qué era necesario ────────────────────────────
 *
 * Hasta 5D.9J el mostrador veía UNA TAREA POR ARCHIVO. Un cliente que manda una
 * foto, un PDF y una captura del mismo pago generaba tres tareas, y nada impedía
 * aceptar una y rechazar otra: tres decisiones financieras contradictorias sobre
 * el mismo dinero, cada una con su propio botón.
 *
 * Desde aquí la unidad es el EPISODIO (`payment_attempts`):
 *
 *     PaymentAttempt              ← UNA tarea, UNA decisión
 *       ├── pedido
 *       ├── estado + apertura
 *       └── proofs[]              ← N evidencias
 *
 * Una tarjeta por intento. Nunca una por comprobante.
 *
 * ── Qué NO se esconde nunca ─────────────────────────────────────────────────
 *
 * Un intento se ve aunque NINGUNA de sus evidencias esté disponible. La captura
 * puede estar en curso, puede haber fallado o el archivo puede haber caducado en
 * R2 — y en los tres casos sigue existiendo una tarea de dinero que alguien
 * tiene que decidir. Esconderla porque el archivo no se puede pintar convertiría
 * un fallo de almacenamiento en una deuda congelada para siempre.
 *
 * Por el mismo motivo `evidenceState` es un dato DERIVADO y no un filtro: dice
 * qué se puede enseñar, no si la tarea existe.
 *
 * ── Los comprobantes sin episodio también se ven ────────────────────────────
 *
 * Un archivo puede llevar `order_id` y NO llevar `attempt_id`: es una excepción
 * de routing —el cliente citó el QR de un pedido ya pagado, por ejemplo—. No
 * genera tarea, y por eso NO puede colgarse de ningún intento; pero se muestra
 * en el pedido, aparte y sin botones, porque quien mira ese pedido necesita
 * saber que llegó otro comprobante y por qué no se adjudicó.
 */
import type {
  PaymentAttemptOpenedAs,
  PaymentProofReviewStatus,
  PaymentProofRoutingException,
} from '@/types/database';
import {
  sortProofsByReceivedAtDesc,
  toProofView,
  type ProofView,
  type RawProofRow,
} from './proof-view';

/** Columnas de `payment_attempts` que la vista necesita. NADA más se selecciona. */
export interface RawAttemptRow {
  id: string;
  opened_at: string;
  opened_as: string;
  review_status: string;
  reviewed_at: string | null;
}

/**
 * Qué evidencia hay que enseñar, resumido para el intento entero.
 *
 * Es un RESUMEN, no el estado de un archivo: un intento con un comprobante
 * fallido y otro guardado está `available`, y las dos evidencias se listan
 * igualmente con su propio estado. Se resume solo para decidir qué frase
 * acompaña a la tarjeta.
 */
export type AttemptEvidenceState =
  /** Al menos un archivo se puede abrir ahora mismo. */
  | 'available'
  /** Ninguno disponible todavía, pero alguno se está guardando. */
  | 'capturing'
  /** Ninguno se puede abrir: fallaron, caducaron, o no hay ninguno. */
  | 'unavailable';

export interface AttemptView {
  /**
   * Handle estable del intento. Es lo que viaja al navegador y vuelve en la
   * decisión, exactamente como `proofId`: un identificador para nombrar una
   * fila, JAMÁS una autorización. La sesión es lo que autoriza, y se comprueba
   * antes de mirar este valor.
   */
  attemptId: string;
  reviewStatus: PaymentProofReviewStatus;
  reviewedAt: string | null;
  /** TIEMPO DE EVENTO del primer archivo del episodio. Nunca `now()`. */
  openedAt: string;
  openedAs: PaymentAttemptOpenedAs;
  /** Atajo de `openedAs === 'late'`. El QR se envió fuera de la ventana automática. */
  late: boolean;
  /** Las evidencias, de la más reciente a la más antigua. */
  proofs: ProofView[];
  /** Cuántos archivos cuelgan de este intento. */
  proofCount: number;
  /** De esos, cuántos son el MISMO archivo recibido otra vez. */
  duplicateCount: number;
  evidenceState: AttemptEvidenceState;
}

/**
 * Lo que el panel del pedido enseña de la parte de pagos.
 *
 * Los dos campos van juntos porque responden a la misma pregunta —«¿qué se sabe
 * del pago de este pedido?»— y separarlos en dos consultas dejaría abierta la
 * posibilidad de pintar una y olvidar la otra.
 */
export interface OrderPaymentView {
  /** Del más reciente al más antiguo. Como mucho uno está vivo. */
  attempts: AttemptView[];
  /**
   * Comprobantes de este pedido que NO cuelgan de ningún intento.
   *
   * Son excepciones de routing con identidad conocida. Se enseñan SIN botones:
   * decidir un pago exige un episodio, y estas filas existen precisamente
   * porque no se abrió ninguno. La salida es la asignación manual.
   */
  unattached: ProofView[];
}

/** ¿Se puede decidir sobre este intento? Solo lo que nadie ha decidido aún. */
export function isAttemptDecidable(attempt: Pick<AttemptView, 'reviewStatus'>): boolean {
  return attempt.reviewStatus === 'pending_review';
}

/**
 * Resume el estado de la evidencia de un intento.
 *
 * El orden de preferencia no es arbitrario: si hay ALGO que mirar, eso es lo
 * relevante; si no, saber que todavía se está guardando cambia lo que hace la
 * persona (esperar) frente a saber que no habrá nada (decidir con lo que tenga
 * en su propio WhatsApp).
 */
export function attemptEvidenceState(proofs: readonly ProofView[]): AttemptEvidenceState {
  if (proofs.some((p) => p.availability === 'available')) return 'available';
  if (proofs.some((p) => p.availability === 'pending')) return 'capturing';
  return 'unavailable';
}

/**
 * Agrupa comprobantes por intento y devuelve la vista del pedido.
 *
 * ── El `now` es reloj OPERATIVO ─────────────────────────────────────────────
 *
 * Decide si un archivo se puede ABRIR ahora mismo. No confundir con `openedAt`
 * ni con `receivedAt`, que son tiempo de evento y no dependen de cuándo se mire.
 *
 * ── Un intento sin comprobantes SÍ se devuelve ──────────────────────────────
 *
 * No debería ocurrir —la RPC crea el episodio y el comprobante en la misma
 * transacción— pero si una fila quedara sola por cualquier motivo, esconderla
 * dejaría una tarea de dinero invisible, que es exactamente lo que esta fase
 * existe para impedir.
 */
export function toOrderPaymentView(
  attemptRows: readonly RawAttemptRow[],
  proofRows: readonly RawProofRow[],
  now: number,
): OrderPaymentView {
  const porIntento = new Map<string, ProofView[]>();
  const unattached: ProofView[] = [];

  for (const row of proofRows) {
    const vista = toProofView(row, now);
    if (vista.attemptId === null) {
      unattached.push(vista);
      continue;
    }
    const lista = porIntento.get(vista.attemptId);
    if (lista === undefined) porIntento.set(vista.attemptId, [vista]);
    else lista.push(vista);
  }

  const attempts = attemptRows.map<AttemptView>((row) => {
    const proofs = sortProofsByReceivedAtDesc(porIntento.get(row.id) ?? []);
    return {
      attemptId: row.id,
      reviewStatus: row.review_status as PaymentProofReviewStatus,
      reviewedAt: row.reviewed_at,
      openedAt: row.opened_at,
      openedAs: row.opened_as as PaymentAttemptOpenedAs,
      late: row.opened_as === 'late',
      proofs,
      proofCount: proofs.length,
      duplicateCount: proofs.filter((p) => p.isDuplicate).length,
      evidenceState: attemptEvidenceState(proofs),
    };
  });

  // Más reciente primero. El desempate por `attemptId` hace el orden
  // determinista: dos episodios abiertos en el mismo milisegundo no pueden
  // aparecer en un orden distinto en cada carga.
  attempts.sort((a, b) => {
    const d = Date.parse(b.openedAt) - Date.parse(a.openedAt);
    if (d !== 0) return d;
    return a.attemptId < b.attemptId ? -1 : a.attemptId > b.attemptId ? 1 : 0;
  });

  return { attempts, unattached: sortProofsByReceivedAtDesc(unattached) };
}

// ── Textos ──────────────────────────────────────────────────────────────────

/** Estado del intento, en lenguaje de persona. */
export const ATTEMPT_REVIEW_LABEL: Readonly<Record<PaymentProofReviewStatus, string>> =
  Object.freeze({
    pending_review: 'Pendiente de revisión',
    accepted: 'Pago confirmado',
    rejected: 'Pago rechazado',
  });

/**
 * Se enseña SOLO cuando `openedAs === 'late'`.
 *
 * No es un error ni una alarma: el pago se asoció bien —el cliente respondió al
 * QR— y llegó fuera de la ventana automática. Quien decide necesita saberlo
 * porque el pedido pudo haberse cancelado entretanto.
 */
export const ATTEMPT_LATE_LABEL = 'Pago fuera de plazo';

/** Qué evidencia hay, resumido. Vacío cuando hay algo que abrir. */
export const ATTEMPT_EVIDENCE_MESSAGE: Readonly<Record<AttemptEvidenceState, string>> =
  Object.freeze({
    available: '',
    capturing: 'El comprobante se está guardando.',
    // Dice lo que le toca hacer a la persona, no solo lo que pasó: la decisión
    // sigue siendo suya y puede tomarla con la imagen que el cliente le enseñe
    // por otra vía.
    unavailable: 'No hay ningún comprobante disponible para ver.\nLa decisión sigue pendiente.',
  });

/** `3 comprobantes · 1 repetido`. */
export function attemptEvidenceSummary(attempt: AttemptView): string {
  if (attempt.proofCount === 0) return 'Sin comprobantes';
  const archivos = attempt.proofCount === 1 ? '1 comprobante' : `${attempt.proofCount} comprobantes`;
  if (attempt.duplicateCount === 0) return archivos;
  const repetidos =
    attempt.duplicateCount === 1 ? '1 repetido' : `${attempt.duplicateCount} repetidos`;
  return `${archivos} · ${repetidos}`;
}

const UNATTACHED_REASON_LABEL: Readonly<Record<PaymentProofRoutingException, string>> =
  Object.freeze({
    signal_conflict: 'No se pudo determinar el pedido: el archivo y la respuesta se contradicen.',
    expired_target: 'Llegó fuera del plazo de asociación automática.',
    payment_already_accepted: 'Este pedido ya tenía un pago confirmado.',
    closed_order: 'El pedido ya estaba cancelado o entregado.',
  });

/**
 * Los comprobantes sin episodio del pedido, explicados.
 *
 * Se usa en el panel del pedido, donde ya se sabe de qué pedido se habla, así
 * que el texto responde solo a «¿por qué este archivo no generó tarea?».
 */
export function unattachedProofReason(
  routingException: PaymentProofRoutingException | null,
): string {
  if (routingException === null) {
    // No debería ocurrir tras 0023 —`payment_proofs_adjudication_complete` lo
    // hace imposible— pero durante el corte una fila legacy puede estar a medio
    // reparar. Se dice lo que se sabe y no se inventa una causa.
    return 'Este comprobante todavía no está asignado a ningún pago.';
  }
  return UNATTACHED_REASON_LABEL[routingException];
}

export const UNATTACHED_SECTION_TITLE = 'Comprobantes sin asignar a un pago';
