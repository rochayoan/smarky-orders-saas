import type { PaymentProofMatchMethod } from '@/types/database';

/**
 * ASIGNACIÓN MANUAL DE UN COMPROBANTE AMBIGUO — módulo PURO (5D.9I).
 *
 * Un comprobante queda sin adjudicar por dos motivos: la asociación encontró
 * dos o más pedidos QR posibles y —correctamente— se negó a elegir
 * (`ambiguous`, histórico), o encontró uno pero no podía abrir tarea sobre él
 * (una `routing_exception` de 5D.9J). En ambos casos, sin esta salida el
 * archivo se vería y nadie podría hacer nada con él. Este módulo es la salida:
 * una persona autenticada dice a qué pedido pertenece.
 *
 * Desde 5D.9J escribe por `assign_payment_proof_to_order_v2` (0022), que además
 * de asignar CREA O REUTILIZA el episodio de pago. Asignar sin abrir episodio
 * habría dejado un comprobante con pedido y sin tarea: exactamente el pago
 * invisible que esta fase existe para impedir. La RPC de 0019 no se modifica ni
 * se borra —durante el corte sigue siendo la que puede llamar el código
 * viejo— pero el panel nuevo no la usa.
 *
 * ── Asignar NO es confirmar ─────────────────────────────────────────────────
 *
 * Después de asignar, `review_status` sigue `pending_review`. Son dos preguntas
 * distintas —«¿de qué pedido es?» y «¿este pago es bueno?»— y las contesta dos
 * veces una persona. Aquí no se manda ningún WhatsApp: el cliente ya recibió el
 * acuse cuando llegó el comprobante, y el aviso de pago confirmado sigue
 * colgando exclusivamente de la revisión de 5D.8/5D.9H.
 *
 * ── Quién manda: el navegador PROPONE, el servidor DEMUESTRA ────────────────
 *
 * El `orderId` que llega del panel no es autorización de nada. Se comprueba dos
 * veces y por motivos distintos:
 *
 *   1. AQUÍ, contra la lista de candidatos recalculada en el servidor. Sirve
 *      para dar un mensaje útil («ya no hay pedidos válidos») sin escribir.
 *   2. DENTRO DE LA RPC, en la misma transacción que la escritura. Esta es la
 *      autoridad: entre (1) y (2) el pedido puede ser cancelado o recibir un
 *      pago aceptado, y solo la transacción cierra ese hueco.
 *
 * La primera comprobación NO sustituye a la segunda. Es un atajo de mensajería,
 * y quitarla no rompería la seguridad — quitar la segunda, sí.
 *
 * ── La asignación es irreversible en este MVP ───────────────────────────────
 *
 * No existe «desasignar» ni «cambiar de pedido», por la misma razón que la
 * revisión de 5D.8 no se puede deshacer: no hay usuarios individuales, así que
 * una corrección anónima sobre dinero es peor que el error. Por eso la UI exige
 * confirmación antes de escribir.
 */

/** Un pedido que el comprobante PODRÍA estar pagando. Lo mínimo para elegir. */
export interface AssignmentCandidate {
  orderId: string;
  /** `ORD-000034`. Es lo que la persona reconoce, no el UUID. */
  orderNumber: string;
  /** Total del pedido, ya como número. Ayuda a distinguir dos pedidos parecidos. */
  totalAmount: number;
  /** Cuándo se envió el QR. ISO. La hora es la pista más útil para elegir. */
  confirmationSentAt: string;
}

/**
 * Estado actual del comprobante, con lo justo para decidir.
 *
 * NO lleva `customerPhone`, y es deliberado: el teléfono hace falta para
 * reconstruir los candidatos, pero esa reconstrucción ocurre entera dentro del
 * data source. Si el número entrara en esta estructura podría acabar en el
 * navegador por un descuido de serialización, igual que en 5D.9H.
 */
export interface AssignmentState {
  matchMethod: string;
  reviewStatus: string;
  orderId: string | null;
  /** `order_number` del pedido que ya tiene, si tiene. */
  orderNumber: string | null;
  // ── 5D.9J ──
  /**
   * Episodio de pago, o `null`. ES EL CRITERIO DE ADJUDICACIÓN, y `orderId` ya
   * no lo es: ver `isAssignable`.
   */
  attemptId: string | null;
  /** Por qué este archivo no abrió episodio. `null` en uno adjudicado. */
  routingException: string | null;
}

/** Lo que el data source reúne de una vez para poder decidir sin volver a leer. */
export interface CandidateLoad {
  current: AssignmentState;
  /**
   * Límites de la ventana estructural, calculados con `received_at` DEL
   * COMPROBANTE. Viajan a la RPC como parámetros: la política de 24 h vive en
   * TypeScript y no se duplica en SQL.
   */
  confirmationFrom: Date;
  confirmationTo: Date;
  candidates: readonly AssignmentCandidate[];
}

/**
 * Lo que devuelve `assign_payment_proof_to_order_v2` (0022), ya en TypeScript.
 *
 * Cinco desenlaces TIPADOS, ninguno un error de transporte: la RPC captura el
 * 23505 del índice vivo y lo devuelve como `already_settled` en vez de dejarlo
 * salir como excepción. Una carrera con «Confirmar pago» no puede convertirse
 * en un 500 genérico en el navegador.
 *
 * NO lleva `orderNumber`: la RPC devuelve UUIDs, y traducirlos a números de
 * pedido dentro de ella exigiría un JOIN que no aporta nada. El número lo pone
 * quien llama, que ya lo tenía en la lista de candidatos que enseñó.
 */
export type AssignRpcResult =
  | { assigned: true; attemptId: string }
  /** Ya tenía episodio. NO se reasigna: sería reescribir una adjudicación. */
  | { assigned: false; reason: 'already_assigned' }
  /** El pedido elegido ya tiene un pago aceptado. No se abre una segunda vía. */
  | { assigned: false; reason: 'already_settled' }
  | { assigned: false; reason: 'not_candidate' }
  | { assigned: false; reason: 'not_found' };

export type AssignFailure =
  | 'unauthorized'
  | 'invalid_input'
  | 'not_found'
  /** Existe, pero ya no está en el estado en el que se puede asignar. */
  | 'conflict'
  /** Ninguno de sus candidatos sigue siendo válido. Fail-closed. */
  | 'no_candidates'
  /** El pedido propuesto no está entre los candidatos válidos. */
  | 'not_candidate'
  /** El pedido elegido ya tiene un pago confirmado (5D.9J). */
  | 'already_settled'
  | 'error';

export type AssignOutcome =
  | { ok: true; orderNumber: string; repeated: boolean }
  | { ok: false; reason: AssignFailure; currentOrderNumber?: string };

export interface ProofAssignmentPort {
  /**
   * Estado del comprobante + sus candidatos + los límites de la ventana.
   * `null` si el comprobante no existe.
   *
   * El teléfono y el `received_at` se usan aquí dentro y no salen.
   */
  loadCandidates(proofId: string): Promise<CandidateLoad | null>;
  /** La RPC transaccional de 0022 (`_v2`), NUNCA la de 0019. */
  assign(input: {
    proofId: string;
    orderId: string;
    confirmationFrom: Date;
    confirmationTo: Date;
  }): Promise<AssignRpcResult>;
}

export interface ProofAssignmentDeps {
  port: ProofAssignmentPort;
}

/** Mismo patrón de UUID que la revisión. Es un handle, JAMÁS una autorización. */
export const ASSIGN_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * ¿Este comprobante está en el estado en el que se puede asignar a mano?
 *
 * ── ADJUDICADO = TIENE EPISODIO. `orderId` ya no basta ─────────────────────
 *
 * En 5D.9I la regla era «`ambiguous` y sin pedido», y con cuatro `match_method`
 * era correcta. Con las excepciones de routing dejó de serlo, y creerla era un
 * bug: una excepción PUEDE llevar pedido y NO llevar episodio. Es justo el caso
 * de `reply_to_qr` + `payment_already_accepted` — el cliente citó el QR, así
 * que sabemos de qué pedido habla, pero deliberadamente no se abrió tarea.
 *
 * Con la regla vieja, los comprobantes que MÁS necesitan a una persona eran
 * precisamente los que ninguna persona podía tocar. Y la RPC los habría
 * rechazado igual, así que la pantalla y el servidor coincidían... en negarse.
 *
 * Los dos casos que se admiten, y nada más:
 *
 *   ambiguous  + sin pedido      histórico (5D.9I). Dos candidatos y el sistema
 *                                se negó a elegir.
 *   excepción de routing         5D.9J. Con pedido o sin él: el `routing_
 *                                exception` dice literalmente «esto no se
 *                                adjudicó», así que asignarlo no reescribe
 *                                ninguna decisión — la toma por primera vez.
 *
 * `attemptId === null` es la guarda dura y va delante de las dos. La misma
 * comprobación se repite dentro de la RPC bajo `for update`, que es la que de
 * verdad manda.
 */
export function isAssignable(state: AssignmentState): boolean {
  if (state.attemptId !== null) return false;
  if (state.reviewStatus !== 'pending_review') return false;
  if (state.routingException !== null) return true;
  return state.matchMethod === 'ambiguous' && state.orderId === null;
}

/**
 * Asigna un comprobante ambiguo a uno de sus pedidos candidatos.
 *
 * El orden de las comprobaciones importa: lo que ya no se puede hacer se
 * responde ANTES de tocar la base, y lo que depende de una carrera se resuelve
 * DENTRO de la RPC.
 */
export async function assignProof(
  proofId: string,
  orderId: string,
  deps: ProofAssignmentDeps,
): Promise<AssignOutcome> {
  const load = await deps.port.loadCandidates(proofId);
  if (load === null) return { ok: false, reason: 'not_found' };

  const { current } = load;

  // ── Ya asignado ───────────────────────────────────────────────────────────
  // Al MISMO pedido: la petición pedía un estado que ya es cierto. Idempotente,
  // y es lo que ve quien pulsa dos veces el mismo botón. La RPC no tiene un
  // desenlace `repeated`: se resuelve aquí, antes de tocar la base.
  if (current.matchMethod === 'manual' && current.orderId === orderId) {
    return { ok: true, orderNumber: current.orderNumber ?? '', repeated: true };
  }
  // Con EPISODIO ya abierto no se reasigna nunca: eso sí sería reescribir una
  // adjudicación. Se devuelve el pedido que de verdad quedó, para que la
  // pantalla enseñe lo que pasó y no lo que esta persona intentó.
  //
  // Ojo: la condición es `attemptId`, NO `orderId`. Una excepción de routing
  // puede llevar pedido sin llevar episodio, y ésa sí se asigna.
  if (current.attemptId !== null) {
    return {
      ok: false,
      reason: 'conflict',
      ...(current.orderNumber !== null ? { currentOrderNumber: current.orderNumber } : {}),
    };
  }

  if (!isAssignable(current)) return { ok: false, reason: 'conflict' };

  // ── Fail-closed ───────────────────────────────────────────────────────────
  // Sin candidatos vivos no se asigna, y no se amplía ninguna regla para
  // rescatarlo. Un comprobante cuyos dos pedidos fueron cancelados no pertenece
  // a ninguno de los dos.
  if (load.candidates.length === 0) return { ok: false, reason: 'no_candidates' };

  const elegido = load.candidates.find((c) => c.orderId === orderId);
  if (elegido === undefined) return { ok: false, reason: 'not_candidate' };

  const r = await deps.port.assign({
    proofId,
    orderId,
    confirmationFrom: load.confirmationFrom,
    confirmationTo: load.confirmationTo,
  });

  // El número lo pone ESTE lado, del candidato que la persona eligió: la RPC
  // habla en UUIDs y traducirlos dentro exigiría un JOIN que no aporta nada.
  if (r.assigned) return { ok: true, orderNumber: elegido.orderNumber, repeated: false };

  switch (r.reason) {
    case 'already_assigned':
      // Entre `loadCandidates` y la RPC alguien lo adjudicó. Sin número: el que
      // teníamos ya no es de fiar, y la pantalla se recarga de todas formas.
      return { ok: false, reason: 'conflict' };
    case 'already_settled':
      // El pedido recibió un pago aceptado mientras esta persona elegía. NO es
      // un conflicto del comprobante: es que ese destino ya no admite cobro.
      return { ok: false, reason: 'already_settled', currentOrderNumber: elegido.orderNumber };
    case 'not_candidate':
      return { ok: false, reason: 'not_candidate' };
    case 'not_found':
      return { ok: false, reason: 'not_found' };
  }
}

/** Mensajes de la bandeja. Operativos: dicen qué pasó y qué se puede hacer. */
export const ASSIGN_ERROR_TEXT: Readonly<Record<AssignFailure, string>> = Object.freeze({
  unauthorized: 'Tu sesión expiró. Vuelve a entrar.',
  invalid_input: 'No se pudo asignar este comprobante.',
  not_found: 'Este comprobante ya no existe.',
  conflict: 'Este comprobante ya fue asignado. Se actualizó la vista.',
  no_candidates: 'Ya no hay pedidos válidos disponibles para asignar este comprobante.',
  not_candidate: 'Ese pedido ya no es válido para este comprobante. Se actualizó la lista.',
  // Dice qué hacer, no solo qué pasó: hay otros pedidos y el comprobante sigue
  // esperando. Asignarlo a un pedido ya pagado sería abrir una segunda vía de
  // cobro, y la base lo rechaza igual.
  already_settled: 'Ese pedido ya tiene un pago confirmado. Elige otro pedido.',
  error: 'No se pudo asignar. Intenta de nuevo.',
});

/** Lo que se enseña cuando la recomputación no dejó ningún candidato. */
export const NO_CANDIDATES_MESSAGE = ASSIGN_ERROR_TEXT.no_candidates;

export const ASSIGN_ACTION_LABEL = 'Asignar a este pedido';
export const ASSIGN_CONFIRM_LABEL = 'Sí, asignar';
export const ASSIGN_CANCEL_LABEL = 'Cancelar';

/** «¿Asignar este comprobante al pedido ORD-000034?» */
export function assignConfirmPrompt(orderNumber: string): string {
  return `¿Asignar este comprobante al pedido ${orderNumber}?`;
}

/** Los `match_method` que un comprobante puede tener tras una asignación manual. */
export const MANUAL_MATCH_METHOD: PaymentProofMatchMethod = 'manual';
