import type { PaymentProofReviewStatus } from '@/types/database';

/**
 * REVISIÓN HUMANA DEL COMPROBANTE (Fase 6D.2F.5D.8) — lógica pura.
 *
 * Aquí no hay Supabase, ni Next, ni cookies: solo las reglas. El puerto se
 * inyecta, así que todo lo de abajo se prueba con dobles y sin base de datos —
 * el mismo reparto que `orders-repository.ts` con `OrdersDataSource`.
 *
 * ── Por qué la transición es de un solo sentido ─────────────────────────────
 *
 * `pending_review → accepted` o `pending_review → rejected`, y se acabó. No hay
 * vuelta atrás ni corrección.
 *
 * El motivo no es purismo: es que 0017 no tiene `reviewed_by` ni historial de
 * decisiones, y la autenticación del panel es una contraseña compartida. Una
 * corrección sobrescribiría la decisión anterior sin dejar quién la tomó, cuándo
 * ni cuál era. Para dinero, un dato que se puede cambiar sin rastro es peor que
 * un dato equivocado: el equivocado al menos se nota.
 *
 * Cuando existan usuarios y un log de auditoría, corregir será posible sin
 * mentir. Hasta entonces, la única transición segura es la que no se puede
 * deshacer.
 *
 * ── Y por qué `review_status` es su propio fencing token ────────────────────
 *
 * La captura necesitaba `capture_attempt_count` como valla porque un mismo
 * estado (`capturing`) se repite entre reintentos. Aquí no hace falta: el
 * dominio ya es monótono, `pending_review` no se puede recuperar, y por tanto
 * la propia columna sirve de guarda. Un CAS con `review_status='pending_review'`
 * en el WHERE solo puede ganarlo un escritor, y una sola vez en toda la vida de
 * la fila.
 */

export const REVIEW_DECISIONS = ['accepted', 'rejected'] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

export function isReviewDecision(value: unknown): value is ReviewDecision {
  return typeof value === 'string' && (REVIEW_DECISIONS as readonly string[]).includes(value);
}

/**
 * Los `match_method` que significan «este comprobante pertenece a un pedido
 * concreto». `ambiguous` queda fuera a propósito: es el único del dominio que va
 * con `order_id NULL`.
 *
 * `manual` (0019) ENTRA, y omitirlo sería un fallo silencioso: la UI enseña los
 * botones cuando `matchMethod !== 'ambiguous'`, así que un comprobante asignado
 * a mano mostraría «Confirmar pago» y el CAS lo rechazaría con `unassigned` al
 * pulsarlo. Botones que se ven y no funcionan — la clase de error que solo
 * aparece cuando alguien lo usa de verdad.
 *
 * Que un humano eligiera el pedido no lo hace menos asignado que si lo hubiera
 * deducido el sistema; al contrario, es la evidencia más fuerte de las tres.
 */
export const ASSIGNED_MATCH_METHODS = [
  'reply_to_qr',
  'single_open_qr_order',
  'manual',
] as const;

/** Identificador de comprobante. Es un handle, JAMÁS una autorización. */
export const PROOF_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Lo mínimo para clasificar un CAS fallido. Ni un campo sensible más. */
export interface ReviewRow {
  review_status: string;
  reviewed_at: string | null;
  order_id: string | null;
  match_method: string;
}

export type ReviewFailure = 'not_found' | 'unassigned' | 'conflict';

/**
 * Desenlace del aviso al cliente. `undefined` = no tocaba mandarlo (rechazo,
 * repetición, o sin notificador cableado), que es distinto de «falló».
 *
 * Va SEPARADO de `ok` a propósito: la decisión financiera y el mensaje son dos
 * hechos independientes, y un WhatsApp caído no puede hacer que un pago
 * confirmado parezca no confirmado.
 */
export type ReviewNotification = 'sent' | 'failed';

export type ReviewOutcome =
  /**
   * `repeated` distingue «yo acabo de decidirlo» de «ya estaba así». El
   * desenlace es idéntico y por eso ambos son `ok`; el matiz solo sirve para no
   * volver a contar el evento en el log —y, desde 5D.9H, para no mandar un
   * segundo WhatsApp por un doble clic.
   */
  | {
      ok: true;
      reviewStatus: ReviewDecision;
      reviewedAt: string;
      repeated: boolean;
      notification?: ReviewNotification;
    }
  | { ok: false; reason: ReviewFailure; current: PaymentProofReviewStatus | null };

/**
 * Un comprobante está asignado si tiene pedido Y su método lo dice. Se preguntan
 * las dos cosas aunque `payment_proofs_match_coherence` las ate en 0017: cuestan
 * cero y sobreviven a que alguien relaje la constraint algún día.
 */
export function isAssignedProof(row: ReviewRow): boolean {
  return (
    row.order_id !== null &&
    (ASSIGNED_MATCH_METHODS as readonly string[]).includes(row.match_method)
  );
}

function decidedStatus(value: string): PaymentProofReviewStatus | null {
  return value === 'accepted' || value === 'rejected' || value === 'pending_review'
    ? (value as PaymentProofReviewStatus)
    : null;
}

/**
 * Por qué el CAS no tocó ninguna fila. Cinco causas, y confundirlas sería
 * contarle al operador algo que no pasó.
 *
 * El orden importa: `unassigned` se comprueba ANTES que el estado, porque un
 * `ambiguous` en `pending_review` no es un conflicto —nadie compitió— sino una
 * operación que no debería haberse intentado.
 */
export function classifyReviewMiss(row: ReviewRow | null, decision: ReviewDecision): ReviewOutcome {
  if (row === null) return { ok: false, reason: 'not_found', current: null };

  if (!isAssignedProof(row)) {
    return { ok: false, reason: 'unassigned', current: decidedStatus(row.review_status) };
  }

  // Ya estaba en el estado pedido: mismo desenlace, sin error. Es lo que ve
  // quien pulsa dos veces el mismo botón, y llamarlo «conflicto» sería asustar
  // por un doble clic.
  //
  // `reviewed_at` no puede ser null aquí —lo prohíbe `payment_proofs_review_
  // coherence`—, pero si lo fuera preferimos el conflicto a inventarnos una
  // fecha: la respuesta lleva el instante REAL de la decisión, no el de ahora.
  if (row.review_status === decision) {
    if (row.reviewed_at === null) {
      return { ok: false, reason: 'conflict', current: decidedStatus(row.review_status) };
    }
    return { ok: true, reviewStatus: decision, reviewedAt: row.reviewed_at, repeated: true };
  }

  // Otra decisión (otra persona ganó), o `pending_review` con el CAS fallido por
  // una invariante que no esperábamos. Las dos salen por `conflict`: fail-closed
  // y con el estado vigente, para que la UI muestre lo que de verdad quedó.
  return { ok: false, reason: 'conflict', current: decidedStatus(row.review_status) };
}

export interface ProofReviewPort {
  /**
   * El UPDATE condicional. Devuelve la fila ganada, o `null` si no tocó nada.
   *
   * La guarda completa vive DENTRO del WHERE, no en quien llama: id, estado
   * pendiente, pedido presente y método asignado. Así, una llamada directa a la
   * Server Action con el UUID de un `ambiguous` no actualiza nada, aunque la UI
   * jamás haya enseñado ese botón.
   *
   * Devuelve el teléfono porque es el de LA FILA QUE ESTE CAS GANÓ. Leerlo
   * aparte abriría una ventana en la que el destinatario podría no ser el de la
   * decisión que acabamos de tomar.
   */
  casReview(input: {
    proofId: string;
    decision: ReviewDecision;
    reviewedAt: string;
  }): Promise<{ customerPhone: string } | null>;
  /** Lectura ÚNICA para clasificar un CAS fallido. */
  findReviewRow(proofId: string): Promise<ReviewRow | null>;
}

export interface ProofReviewDeps {
  port: ProofReviewPort;
  clock: () => Date;
  /**
   * Aviso al cliente, SOLO cuando este CAS ganó por primera vez con `accepted`.
   *
   * Es una función y no un dato de salida a propósito: así el teléfono nunca
   * entra en `ReviewOutcome` y, por tanto, no puede acabar en el navegador por
   * un descuido. Lo que sale de aquí es un desenlace, no un destinatario.
   *
   * NUNCA lanza: un fallo de WhatsApp no puede deshacer un pago confirmado.
   */
  notifyAccepted?(customerPhone: string): Promise<ReviewNotification>;
}

/**
 * Escribe primero y pregunta después.
 *
 * Leer antes para «validar» abriría una ventana entre la comprobación y la
 * escritura en la que la otra persona decide — exactamente la carrera que el CAS
 * existe para cerrar. La lectura solo ocurre cuando ya sabemos que no escribimos,
 * y entonces no compite con nadie.
 *
 * `reviewedAt` lo pone el servidor. El navegador no propone la hora de una
 * decisión de dinero.
 */
export async function reviewPaymentProof(
  input: { proofId: string; decision: ReviewDecision },
  deps: ProofReviewDeps,
): Promise<ReviewOutcome> {
  const reviewedAt = deps.clock().toISOString();

  const ganada = await deps.port.casReview({
    proofId: input.proofId,
    decision: input.decision,
    reviewedAt,
  });

  if (ganada !== null) {
    // La señal para avisar es HABER GANADO EL CAS, no que el estado final sea
    // `accepted`. Una repetición también termina en `accepted` y no vuelve por
    // aquí: sale más abajo por `classifyReviewMiss` con `repeated: true`, sin
    // llamar a nadie. Es lo que impide que un doble clic mande dos WhatsApp.
    let notification: ReviewNotification | undefined;
    if (input.decision === 'accepted' && deps.notifyAccepted) {
      notification = await deps.notifyAccepted(ganada.customerPhone);
    }
    return { ok: true, reviewStatus: input.decision, reviewedAt, repeated: false, notification };
  }

  return classifyReviewMiss(await deps.port.findReviewRow(input.proofId), input.decision);
}
