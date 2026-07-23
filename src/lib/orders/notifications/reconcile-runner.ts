import {
  reconcileOutbound,
  DEFAULT_MATCH_WINDOW_MS,
  DEFAULT_CLOCK_SKEW_MS,
} from './reconciliation';
import {
  normalizeOutboundMessage,
  type MessageHistoryResult,
  type ListOutboundQuery,
} from '@/lib/kapso/message-history';
import type { RecoveryStatus, NotificationType } from './recovery-state';

/**
 * Orquestador PURO de la reconciliación manual de un pedido (Fase 5.2D.5C).
 *
 * Para cada notificación `pending_reconciliation` (o `reconciling` abandonada)
 * decide, mediante `GET /messages` + `reconcileOutbound`, si el mensaje ya salió.
 * NUNCA envía: solo consulta el historial y persiste con las RPC de 0005.
 *
 * Garantías:
 *  - a lo sumo UNA consulta de historial por notificación;
 *  - CERO envíos;
 *  - `confirmation` antes de `location_request`; la ubicación no se reconcilia
 *    si la confirmación no quedó `sent`/`matched`;
 *  - un error consultando el historial se reprograma, jamás se disfraza de
 *    `not_found`.
 */

/** Resultado saneado por notificación. */
export type ReconcileOutcome =
  | 'matched'
  | 'not_found'
  | 'ambiguous'
  | 'provider_failed'
  | 'not_applicable'
  | 'already_sent';

/** Vista mínima de una fila para reconciliar. Sin datos sensibles. */
export interface ReconcileRow {
  notificationType: NotificationType;
  status: RecoveryStatus;
  /** Inicio del intento de envío: ancla de la ventana de búsqueda. */
  lastAttemptAt: string | null;
}

/** Contexto del pedido necesario para reconciliar. */
export interface ReconcileContext {
  orderNumber: string;
  /** Teléfono del pedido, normalizado a dígitos. */
  normalizedRecipient: string;
  /** phone_number_id del negocio (de menu_sessions). */
  phoneNumberId: string;
  confirmation: ReconcileRow | null;
  locationRequest: ReconcileRow | null;
}

/** Reclamo de reconciliación (`claim_notification_reconciliation`). */
export type ClaimReconResult =
  | { claimed: true; notificationId: string; claimToken: string }
  | { claimed: false; reason?: string; status?: string };

/** Resultado de una RPC que reporta `{ scheduled, reason }`. */
export interface ScheduleResult {
  scheduled: boolean;
  reason?: string;
}

/** Resultado de una RPC que reporta `{ rescheduled, reason }`. */
export interface RescheduleResult {
  rescheduled: boolean;
  reason?: string;
}

/**
 * Dependencias inyectadas. Ninguna envía mensajes. La implementación real vive
 * en `service.ts` (Supabase + `GET /messages` de Kapso).
 */
export interface ReconcileDeps {
  loadContext(orderId: string): Promise<ReconcileContext | null>;
  claim(orderId: string, notificationType: NotificationType): Promise<ClaimReconResult>;
  listOutbound(query: ListOutboundQuery): Promise<MessageHistoryResult>;
  /** `mark_reconciliation_sent` con source `history`. */
  markSent(
    notificationId: string,
    claimToken: string,
    externalMessageId: string,
  ): Promise<boolean>;
  /** `schedule_notification_retry` (solo se llama con outcome `not_found`). */
  scheduleRetry(
    notificationId: string,
    claimToken: string,
    errorCode: string,
  ): Promise<ScheduleResult>;
  /** `reschedule_notification_reconciliation`. */
  reschedule(notificationId: string, claimToken: string): Promise<RescheduleResult>;
  /** `mark_notification_terminal` (cierre con posible revisión manual). */
  markTerminal(
    notificationId: string,
    claimToken: string,
    errorCode: string,
    manualReview: boolean,
  ): Promise<boolean>;
  now?(): number;
}

export interface OrderReconcileResult {
  ok: boolean;
  confirmation: ReconcileOutcome;
  locationRequest: ReconcileOutcome;
  reason: string | null;
}

/** Código no ambiguo que queda en la fila cuando el historial confirma que no salió. */
const NOT_FOUND_CODE = 'reconciled_not_found';
/** Código de cierre cuando la reconciliación no puede concluir. */
const UNRESOLVED_CODE = 'reconciliation_unresolved';
const PROVIDER_FAILED_CODE = 'provider_failed';

/** Estados que ya no requieren reconciliación (nada que hacer aquí). */
function nonReconcilableOutcome(status: RecoveryStatus): ReconcileOutcome {
  return status === 'sent' ? 'already_sent' : 'not_applicable';
}

/** Un claim rechazado se traduce a un outcome saneado, nunca a un envío. */
function outcomeFromDeniedClaim(claim: Extract<ClaimReconResult, { claimed: false }>): ReconcileOutcome {
  if (claim.status === 'sent') return 'already_sent';
  // terminal / manual_review_required / max_attempts_reached: requieren humano.
  if (
    claim.reason === 'terminal' ||
    claim.reason === 'manual_review_required' ||
    claim.reason === 'max_attempts_reached'
  ) {
    return 'ambiguous';
  }
  // confirmation_not_sent, not_available, o simplemente no vencida: nada que hacer.
  return 'not_applicable';
}

/**
 * Reconcilia UNA notificación ya reclamada consultando el historial una sola vez.
 */
async function reconcileClaimed(
  ctx: ReconcileContext,
  type: NotificationType,
  row: ReconcileRow,
  claim: Extract<ClaimReconResult, { claimed: true }>,
  deps: ReconcileDeps,
  now: number,
): Promise<ReconcileOutcome> {
  const startMs = row.lastAttemptAt !== null ? Date.parse(row.lastAttemptAt) : NaN;
  const anchorMs = Number.isFinite(startMs) ? startMs : now - DEFAULT_MATCH_WINDOW_MS;
  const since = new Date(anchorMs - DEFAULT_CLOCK_SKEW_MS).toISOString();
  const until = new Date(now).toISOString();

  const history = await deps.listOutbound({
    since,
    until,
    phoneNumberId: ctx.phoneNumberId,
    limit: 100,
  });

  // Error consultando el historial: se reprograma. NUNCA se disfraza de not_found.
  if (!history.ok) {
    await deps.reschedule(claim.notificationId, claim.claimToken);
    return 'ambiguous';
  }

  const candidates = history.messages
    .map((raw) => normalizeOutboundMessage(raw))
    .filter((m): m is NonNullable<typeof m> => m !== null);

  const decision = reconcileOutbound({
    orderNumber: ctx.orderNumber,
    normalizedRecipient: ctx.normalizedRecipient,
    notificationType: type,
    attemptStartedAt: new Date(anchorMs).toISOString(),
    candidates,
  });

  switch (decision.result) {
    case 'matched': {
      await deps.markSent(claim.notificationId, claim.claimToken, decision.externalMessageId);
      return 'matched';
    }
    case 'not_found': {
      // Único resultado que autoriza reintento (queda next_attempt_at para el
      // futuro worker). No se envía aquí.
      const scheduled = await deps.scheduleRetry(
        claim.notificationId,
        claim.claimToken,
        NOT_FOUND_CODE,
      );
      return scheduled.scheduled ? 'not_found' : 'ambiguous';
    }
    case 'provider_failed': {
      // Evidencia de un mensaje fallido: no hay un id único que reenviar sin
      // decisión humana y la RPC no autoriza reintento desde 'reconciling' salvo
      // not_found. Se cierra para revisión manual; nunca se envía.
      await deps.markTerminal(
        claim.notificationId,
        claim.claimToken,
        PROVIDER_FAILED_CODE,
        true,
      );
      return 'provider_failed';
    }
    case 'ambiguous': {
      // No se elige candidato. Se reprograma una revisión; si ya no quedan
      // intentos, se cierra a revisión manual.
      const re = await deps.reschedule(claim.notificationId, claim.claimToken);
      if (!re.rescheduled && re.reason === 'max_attempts_reached') {
        await deps.markTerminal(claim.notificationId, claim.claimToken, UNRESOLVED_CODE, true);
      }
      return 'ambiguous';
    }
  }
}

/**
 * Reconcilia un pedido completo. Respeta el orden confirmation → location_request
 * y la dependencia DB-side (la ubicación no se reconcilia si la confirmación no
 * quedó enviada).
 */
export async function reconcileOrder(
  orderId: string,
  deps: ReconcileDeps,
): Promise<OrderReconcileResult> {
  const now = deps.now ? deps.now() : Date.now();
  const ctx = await deps.loadContext(orderId);

  // Sin contexto o sin ninguna notificación: no se inicializa nada.
  if (ctx === null || (ctx.confirmation === null && ctx.locationRequest === null)) {
    return {
      ok: false,
      confirmation: 'not_applicable',
      locationRequest: 'not_applicable',
      reason: 'not_found',
    };
  }

  const confirmation = await reconcileConfirmation(orderId, ctx, deps, now);

  // La ubicación solo procede si la confirmación quedó enviada o coincidió.
  const confirmationReady =
    confirmation === 'matched' ||
    confirmation === 'already_sent' ||
    ctx.confirmation?.status === 'sent';

  let locationRequest: ReconcileOutcome = 'not_applicable';
  if (ctx.locationRequest !== null) {
    locationRequest = confirmationReady
      ? await reconcileLocation(orderId, ctx, deps, now)
      : 'not_applicable';
  }

  return { ok: true, confirmation, locationRequest, reason: null };
}

// Envolturas por tipo que llaman al claim con la firma correcta (orderId, type).
async function reconcileConfirmation(
  orderId: string,
  ctx: ReconcileContext,
  deps: ReconcileDeps,
  now: number,
): Promise<ReconcileOutcome> {
  return runType(orderId, ctx, ctx.confirmation, 'confirmation', deps, now);
}

async function reconcileLocation(
  orderId: string,
  ctx: ReconcileContext,
  deps: ReconcileDeps,
  now: number,
): Promise<ReconcileOutcome> {
  return runType(orderId, ctx, ctx.locationRequest, 'location_request', deps, now);
}

async function runType(
  orderId: string,
  ctx: ReconcileContext,
  row: ReconcileRow | null,
  type: NotificationType,
  deps: ReconcileDeps,
  now: number,
): Promise<ReconcileOutcome> {
  if (row === null) return 'not_applicable';
  if (row.status === 'sent') return 'already_sent';
  if (row.status !== 'pending_reconciliation' && row.status !== 'reconciling') {
    return nonReconcilableOutcome(row.status);
  }

  const claim = await deps.claim(orderId, type);
  if (!claim.claimed) return outcomeFromDeniedClaim(claim);

  return reconcileClaimed(ctx, type, row, claim, deps, now);
}
