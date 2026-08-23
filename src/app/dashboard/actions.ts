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
  createSupabaseProofReviewPort,
  UNASSIGNED_TRAY_LIMIT,
} from '@/lib/dashboard/proofs-data-source';
import {
  assignProof,
  ASSIGN_ID_PATTERN,
  type AssignFailure,
  type AssignmentCandidate,
} from '@/lib/dashboard/proof-assignment';
import {
  PROOF_ID_PATTERN,
  isReviewDecision,
  reviewPaymentProof,
  type ReviewDecision,
  type ReviewFailure,
  type ReviewNotification,
} from '@/lib/dashboard/proof-review';
import { createPaymentProofAcceptedNotice } from '@/lib/payment-proof/service';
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

export type ReviewProofActionResult =
  | {
      ok: true;
      reviewStatus: ReviewDecision;
      reviewedAt: string;
      /**
       * Aviso al cliente. Va SEPARADO de `ok` a proposito: la decision
       * financiera y el WhatsApp son dos hechos distintos, y un envio caido no
       * puede hacer que un pago confirmado parezca no confirmado.
       *
       * `undefined` = no tocaba mandarlo (rechazo, o repeticion de una decision
       * ya tomada), que no es lo mismo que haber fallado.
       */
      notification?: ReviewNotification;
    }
  | {
      ok: false;
      reason: ReviewFailure | 'unauthorized' | 'invalid_decision' | 'error';
      /** Estado vigente cuando se conoce. Permite al panel decir qué quedó. */
      current?: PaymentProofReviewStatus | null;
    };

/**
 * Revision humana de un comprobante de pago (Fase 6D.2F.5D.8).
 *
 * La PRIMERA escritura del dashboard sobre `payment_proofs`. Hasta aqui el
 * panel solo leia comprobantes; lo unico que escribia era `orders.status`.
 *
 * Como `updateOrderStatusAction`: valida sesion en servidor, valida la entrada
 * y delega. Y como aquella, NUNCA toca order_notifications ni envia WhatsApp —
 * el unico mensaje de 5D.8 sale del webhook al RECIBIR el comprobante, no de
 * este clic. Tampoco toca `orders.status`: dinero y operacion van separados, y
 * ademas `preparing` ni siquiera es alcanzable desde `confirmed`.
 *
 * `proofId` es un handle, no una credencial: la sesion se comprueba ANTES de
 * leerlo, y la autorizacion no depende en ningun momento de conocer el UUID.
 */
export async function reviewPaymentProofAction(
  proofId: string,
  decision: string,
): Promise<ReviewProofActionResult> {
  if (!(await hasValidSession())) return { ok: false, reason: 'unauthorized' };
  if (!isReviewDecision(decision)) return { ok: false, reason: 'invalid_decision' };
  if (typeof proofId !== 'string' || !PROOF_ID_PATTERN.test(proofId)) {
    return { ok: false, reason: 'not_found', current: null };
  }

  try {
    const outcome = await reviewPaymentProof(
      { proofId, decision },
      {
        port: createSupabaseProofReviewPort(),
        clock: () => new Date(),
        // Solo se invoca cuando ESTE CAS gano por primera vez con `accepted`.
        // El telefono lo pone el servidor —sale de la fila que el CAS gano— y
        // nunca vuelve en la respuesta: aqui entra y aqui muere.
        notifyAccepted: (customerPhone) =>
          createPaymentProofAcceptedNotice().notify(customerPhone),
      },
    );

    if (outcome.ok) {
      revalidatePath('/dashboard');
      return {
        ok: true,
        reviewStatus: outcome.reviewStatus,
        reviewedAt: outcome.reviewedAt,
        notification: outcome.notification,
      };
    }
    return { ok: false, reason: outcome.reason, current: outcome.current };
  } catch {
    return { ok: false, reason: 'error' };
  }
}

export type AssignProofActionResult =
  | { ok: true; orderNumber: string; repeated: boolean }
  | { ok: false; reason: AssignFailure; currentOrderNumber?: string };

/**
 * Asignacion manual de un comprobante ambiguo (Fase 6D.2F.5D.9I).
 *
 * La SEGUNDA escritura del dashboard sobre `payment_proofs`, y la unica que
 * pasa por una RPC. Responde «de que pedido es este comprobante», no «este pago
 * es bueno»: al terminar, `review_status` sigue `pending_review` y hace falta la
 * misma decision humana de 5D.8.
 *
 * NO manda WhatsApp. El cliente ya recibio el acuse cuando llego el
 * comprobante, y el aviso de pago confirmado cuelga exclusivamente de
 * `reviewPaymentProofAction`. Tampoco toca `orders.status`.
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
