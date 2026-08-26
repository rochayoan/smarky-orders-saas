'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { ORDER_STATUSES, type OrderStatus } from '@/types';
import {
  verifyDashboardPassword,
  establishSession,
  clearSession,
  hasValidSession,
  isDashboardAuthConfigured,
} from '@/lib/dashboard/auth';
import { createOrdersRepository } from '@/lib/dashboard/orders-repository';
import { createSupabaseOrdersDataSource } from '@/lib/dashboard/data-source';
import {
  createSupabaseProofAssignmentPort,
  UNASSIGNED_TRAY_LIMIT,
} from '@/lib/dashboard/proofs-data-source';
import {
  assignProof,
  ASSIGN_ID_PATTERN,
  type AssignFailure,
  type AssignmentCandidate,
} from '@/lib/dashboard/proof-assignment';
import {
  ATTEMPT_ID_PATTERN,
  isAttemptDecision,
  type AttemptDecision,
  type AttemptNotification,
  type AttemptReviewFailure,
} from '@/lib/dashboard/attempt-review';
import { decidePaymentAttempt } from '@/lib/payment-proof/decide-attempt';
import { parseManualAmount } from '@/lib/dashboard/manual-quote';
import { createManualQuotePort } from '@/lib/dashboard/manual-quote-service';
import type { PaymentProofReviewStatus } from '@/types/database';

export interface LoginState {
  error: 'invalid' | 'not_configured' | null;
}

/** Login por contrasena. Establece la cookie y redirige al panel. */
export async function loginAction(_prev: LoginState, formData: FormData): Promise<LoginState> {
  if (!isDashboardAuthConfigured()) return { error: 'not_configured' };
  const password = String(formData.get('password') ?? '');
  if (!verifyDashboardPassword(password)) return { error: 'invalid' };
  await establishSession();
  redirect('/dashboard');
}

export async function logoutAction(): Promise<void> {
  await clearSession();
  redirect('/dashboard/login');
}

export type UpdateActionResult =
  | { ok: true; status: OrderStatus }
  | { ok: false; reason: 'unauthorized' | 'invalid_status' | 'not_found' | 'terminal' | 'invalid_transition' | 'conflict' | 'error' };

/**
 * Cambia el estado de un pedido. Valida sesion en servidor, valida el estado
 * destino y delega en el repositorio (que valida la transicion y usa guarda
 * optimista). Nunca toca order_notifications ni envia WhatsApp.
 */
export async function updateOrderStatusAction(
  orderNumber: string,
  to: string,
): Promise<UpdateActionResult> {
  if (!(await hasValidSession())) return { ok: false, reason: 'unauthorized' };
  if (!ORDER_STATUSES.includes(to as OrderStatus)) return { ok: false, reason: 'invalid_status' };
  if (typeof orderNumber !== 'string' || !/^[A-Za-z0-9-]{1,40}$/.test(orderNumber)) {
    return { ok: false, reason: 'not_found' };
  }

  try {
    const repo = createOrdersRepository(createSupabaseOrdersDataSource());
    const result = await repo.updateStatus(orderNumber, to as OrderStatus);
    if (result.ok) {
      revalidatePath('/dashboard');
      return { ok: true, status: result.status };
    }
    return { ok: false, reason: result.reason };
  } catch {
    // Error de base sanitizado: nunca se expone SQL ni stack al navegador.
    return { ok: false, reason: 'error' };
  }
}

export type ReviewAttemptActionResult =
  | {
      ok: true;
      reviewStatus: AttemptDecision;
      /** Instante REAL de la decision. En una repeticion, el de la original. */
      reviewedAt: string | null;
      /**
       * Aviso al cliente. Va SEPARADO de `ok` a proposito: la decision
       * financiera y el WhatsApp son dos hechos distintos, y un envio caido no
       * puede hacer que un pago confirmado parezca no confirmado.
       *
       * `undefined` = no tocaba mandarlo (rechazo, o repeticion de una decision
       * ya tomada), que no es lo mismo que haber fallado.
       */
      notification?: AttemptNotification;
    }
  | {
      ok: false;
      reason: AttemptReviewFailure | 'unauthorized' | 'invalid_decision' | 'error';
      /** Estado vigente cuando se conoce. Permite al panel decir que quedo. */
      current?: PaymentProofReviewStatus | null;
    };

/**
 * DECISION HUMANA SOBRE UN INTENTO DE PAGO (Fase 6D.2F.5D.9J).
 *
 * Sucede a `reviewPaymentProofAction`, que decidia sobre ARCHIVOS y ya no
 * existe. La diferencia es la que da nombre a la fase: un cliente que manda
 * tres archivos del mismo pago genera UNA tarea, no tres, y por tanto una sola
 * decision. Antes se podia aceptar la foto y rechazar el PDF del mismo dinero.
 *
 * Escribe por `decide_payment_attempt` (0022) y no por un `.update()`: PostgREST
 * abre una transaccion por llamada HTTP, asi que un CAS desde aqui no podria ni
 * capturar el 23505 del indice vivo ni devolver el telefono de la fila ganada
 * sin abrir una ventana entre escritura y lectura.
 *
 * Como sus predecesoras: valida sesion en servidor, valida la entrada y delega.
 * NUNCA toca `order_notifications`. NUNCA toca `orders.status` — dinero y
 * operacion van separados. Los unicos WhatsApp que salen de aqui son los avisos
 * de pago confirmado y de pago rechazado (5D.9K), y solo cuando ESTE CAS gano
 * por primera vez: un doble clic sale por `repeated` y no manda nada.
 *
 * `attemptId` es un handle, no una credencial: la sesion se comprueba ANTES de
 * leerlo, y la autorizacion no depende en ningun momento de conocer el UUID.
 *
 * ── 6D.3.B: el cableado se fue; la frontera se queda ────────────────────────
 *
 * Desde la subfase B, la decision en si la ejecuta `decidePaymentAttempt`, que
 * comparte con el futuro webhook de Telegram. Lo que sigue aqui es exactamente
 * lo que NO es del dominio: la sesion del panel, la forma de la entrada, la
 * revalidacion de la ruta de Next y la traduccion al contrato que ya consume el
 * navegador. El contrato de esta accion no cambia en nada.
 *
 * `repeated` se recibe y se TIRA a proposito. El panel no lo necesitaba antes y
 * no lo necesita ahora: lo que muestra es que el pago quedo decidido y si hubo
 * aviso. Quien si lo necesita es Telegram, para no escribir «confirmado ahora»
 * sobre una decision que se tomo ayer.
 */
export async function reviewPaymentAttemptAction(
  attemptId: string,
  decision: string,
): Promise<ReviewAttemptActionResult> {
  if (!(await hasValidSession())) return { ok: false, reason: 'unauthorized' };
  if (!isAttemptDecision(decision)) return { ok: false, reason: 'invalid_decision' };
  if (typeof attemptId !== 'string' || !ATTEMPT_ID_PATTERN.test(attemptId)) {
    return { ok: false, reason: 'not_found', current: null };
  }

  // El `try` se queda aunque `decidePaymentAttempt` no lance: lo que puede
  // fallar aqui dentro es `revalidatePath`, y antes de la extraccion ese fallo
  // ya salia como `error`. Quitarlo cambiaria lo que ve el navegador en un caso
  // que esta subfase no tiene por que tocar.
  try {
    const outcome = await decidePaymentAttempt({ attemptId, decision });

    if (outcome.ok) {
      revalidatePath('/dashboard');
      return {
        ok: true,
        reviewStatus: outcome.reviewStatus,
        reviewedAt: outcome.reviewedAt,
        notification: outcome.notification,
      };
    }

    // Un fallo de persistencia sale SIN `current`, igual que antes: no se
    // conoce el estado vigente y decir `null` afirmaria que no hay ninguno.
    if (outcome.reason === 'error') return { ok: false, reason: 'error' };

    return { ok: false, reason: outcome.reason, current: outcome.current };
  } catch {
    // Error de base sanitizado: nunca se expone SQL ni stack al navegador.
    return { ok: false, reason: 'error' };
  }
}

export type AssignProofActionResult =
  | { ok: true; orderNumber: string; repeated: boolean }
  | { ok: false; reason: AssignFailure; currentOrderNumber?: string };

/**
 * Asignacion manual de un comprobante sin adjudicar (5D.9I, v2 en 5D.9J).
 *
 * Responde «de que pedido es este comprobante», no «este pago es bueno»: al
 * terminar hay un intento en `pending_review` y hace falta la misma decision
 * humana, que ahora se toma con `reviewPaymentAttemptAction`.
 *
 * Desde 5D.9J escribe por `assign_payment_proof_to_order_v2` (0022), que ademas
 * de asignar CREA O REUTILIZA el episodio de pago. Asignar sin abrirlo dejaria
 * un comprobante con pedido y sin tarea: el pago invisible que esta fase existe
 * para impedir. Y admite las excepciones de routing, que es donde vive la mitad
 * de los casos que necesitan a una persona.
 *
 * NO manda WhatsApp. El cliente ya recibio el acuse cuando llego el
 * comprobante, y el aviso de pago confirmado cuelga exclusivamente de
 * `reviewPaymentAttemptAction`. Tampoco toca `orders.status`.
 *
 * El navegador PROPONE `orderId`; el servidor lo demuestra dos veces: contra la
 * lista de candidatos recalculada aqui, y otra vez dentro de la transaccion de
 * la RPC, que es la que de verdad manda.
 */
export async function assignPaymentProofAction(
  proofId: string,
  orderId: string,
): Promise<AssignProofActionResult> {
  if (!(await hasValidSession())) return { ok: false, reason: 'unauthorized' };
  if (typeof proofId !== 'string' || !ASSIGN_ID_PATTERN.test(proofId)) {
    return { ok: false, reason: 'not_found' };
  }
  if (typeof orderId !== 'string' || !ASSIGN_ID_PATTERN.test(orderId)) {
    return { ok: false, reason: 'invalid_input' };
  }

  try {
    const outcome = await assignProof(proofId, orderId, {
      port: createSupabaseProofAssignmentPort(),
    });

    if (outcome.ok) {
      revalidatePath('/dashboard');
      return { ok: true, orderNumber: outcome.orderNumber, repeated: outcome.repeated };
    }
    return {
      ok: false,
      reason: outcome.reason,
      ...(outcome.currentOrderNumber !== undefined
        ? { currentOrderNumber: outcome.currentOrderNumber }
        : {}),
    };
  } catch {
    return { ok: false, reason: 'error' };
  }
}

export type ProofCandidatesActionResult =
  | { ok: true; candidates: Record<string, AssignmentCandidate[]> }
  | { ok: false };

/**
 * Candidatos de los comprobantes sin asignar, para pintar la bandeja (5D.9I).
 *
 * Lectura, no mutacion. Va por Server Action y NO dentro del endpoint que
 * refresca la bandeja cada 30 s: reconstruir candidatos son tres consultas por
 * comprobante, y meterlas en el ciclo de polling encarecaria una vista que casi
 * siempre esta vacia. Se piden una vez, cuando alguien ABRE la bandeja.
 *
 * Devuelve solo lo que la pantalla necesita —numero, total y hora del QR—.
 * Nunca telefono, ni WAMID de la notificacion, ni columnas internas.
 */
export async function listProofCandidatesAction(
  proofIds: string[],
): Promise<ProofCandidatesActionResult> {
  if (!(await hasValidSession())) return { ok: false };
  if (!Array.isArray(proofIds)) return { ok: false };

  // Cota dura: la bandeja muestra como mucho `UNASSIGNED_TRAY_LIMIT`, asi que
  // una peticion con mas ids no viene de nuestra pantalla.
  const ids = proofIds
    .filter((id): id is string => typeof id === 'string' && ASSIGN_ID_PATTERN.test(id))
    .slice(0, UNASSIGNED_TRAY_LIMIT);

  try {
    const port = createSupabaseProofAssignmentPort();
    const candidates: Record<string, AssignmentCandidate[]> = {};
    for (const id of ids) {
      const load = await port.loadCandidates(id);
      if (load !== null) candidates[id] = [...load.candidates];
    }
    return { ok: true, candidates };
  } catch {
    return { ok: false };
  }
}

/**
 * Numero de pedido, el MISMO patron que usa `updateOrderStatusAction`.
 *
 * La accion entra por numero y no por uuid porque el detalle del dashboard no
 * expone `orders.id`: hay un invariante de saneamiento que lo prohibe, y el
 * identificador interno se resuelve en el servidor.
 */
const ORDER_NUMBER_PATTERN = /^[A-Za-z0-9-]{1,40}$/;

export type ManualQuoteActionResult =
  | {
      ok: true;
      outcome: 'applied' | 'already_applied';
      orderNumber: string;
      deliveryAmount: number;
      totalAmount: number;
    }
  | { ok: false; reason: 'conflict'; deliveryAmount: number; totalAmount: number }
  | { ok: false; reason: 'not_found' | 'unauthorized' | 'invalid_amount' | 'error' };

/**
 * Aplica la tarifa de delivery que pone una persona (Subfase C).
 *
 * Valida sesion y monto en el SERVIDOR y delega en `apply_manual_delivery_quote`.
 * NO hace UPDATE sobre `orders`: el total lo recalcula la base desde el subtotal
 * y la transicion a `quoted`/`confirmed` es atomica bajo `for update`.
 *
 * Los tres desenlaces se tratan distinto a proposito:
 *
 *   applied         la tarifa acaba de ganar  → se dispara el QR;
 *   already_applied ya estaba aplicada IGUAL  → se dispara el QR igualmente,
 *                   porque es el caso de reanudacion: si el proceso murio entre
 *                   el commit y el despacho, este segundo intento es lo unico
 *                   que puede completarlo. La idempotencia de
 *                   order_notifications impide que salga un segundo QR;
 *   conflict        otro monto ya gano        → NO se envia nada y NO se pisa.
 *                   Se devuelve el importe ganador para que el personal vea con
 *                   que se resolvio, en vez de un error mudo.
 *
 * Un fallo del envio NO revierte la tarifa: ya esta persistida, y el episodio
 * queda recuperable por la reconciliacion existente.
 */
export async function applyManualDeliveryQuoteAction(
  orderNumber: string,
  amount: unknown,
): Promise<ManualQuoteActionResult> {
  if (!(await hasValidSession())) return { ok: false, reason: 'unauthorized' };
  if (typeof orderNumber !== 'string' || !ORDER_NUMBER_PATTERN.test(orderNumber)) {
    return { ok: false, reason: 'not_found' };
  }

  const parsed = parseManualAmount(amount);
  if (!parsed.ok) return { ok: false, reason: 'invalid_amount' };

  try {
    const port = createManualQuotePort();
    const result = await port.applyManualQuote(orderNumber, parsed.amount);

    if (result.outcome === 'applied' || result.outcome === 'already_applied') {
      // El uuid sale del sobre de la RPC, no del navegador.
      // Best-effort: si el despacho falla, la tarifa NO se revierte.
      try {
        await port.dispatchConfirmation(result.data.orderId);
      } catch {
        // La reconciliacion existente recoge el episodio pendiente.
      }
      revalidatePath('/dashboard');
      return {
        ok: true,
        outcome: result.outcome,
        orderNumber: result.data.orderNumber,
        deliveryAmount: result.data.deliveryAmount,
        totalAmount: result.data.totalAmount,
      };
    }

    if (result.outcome === 'conflict') {
      // Ni se envia QR ni se sobrescribe: solo se muestra el estado real.
      revalidatePath('/dashboard');
      return {
        ok: false,
        reason: 'conflict',
        deliveryAmount: result.data.deliveryAmount,
        totalAmount: result.data.totalAmount,
      };
    }

    return { ok: false, reason: result.outcome };
  } catch {
    return { ok: false, reason: 'error' };
  }
}
