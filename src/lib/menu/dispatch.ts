import { classifyKapsoSendFailure } from '@/lib/kapso/send-outcome';

/**
 * SHARED MENU DISPATCH — módulo PURO (Fase 6D.2F.5A).
 *
 * Única autoridad sobre el efecto "mandarle el menú a un cliente". Hoy entra
 * por la ruta determinística; en 6D.2F.5B entrará también `send_menu()` desde
 * el agente. Las dos puertas atraviesan esta función, porque si cada una
 * llevara su propia idempotencia acabarían discrepando justo el día en que un
 * cliente escriba dos veces.
 *
 * ── Dos protecciones que NO son la misma ────────────────────────────────────
 *
 *   IDEMPOTENCIA TÉCNICA   mismo WAMID entrante → jamás dos CTAs.
 *   ANTI-REPEAT DE UX      WAMID nuevo → puede haber CTA nuevo.
 *
 * Confundirlas es el error caro: un bloqueo de 24 h "por idempotencia" dejaría
 * sin menú a quien lo pide otra vez porque no le cargó, que es de las cosas
 * más normales que pasan en WhatsApp.
 *
 * ── Por qué el orden es este ────────────────────────────────────────────────
 *
 *   1. política (lectura)   ← solo `agent_suggestion` puede quedar bloqueada
 *   2. sesión de menú       ← idempotente por `source_message_id`, sin efecto visible
 *   3. CLAIM                ← inmediatamente antes del envío
 *   4. Kapso                ← el único efecto irreversible
 *   5. cierre + memoria
 *
 * El claim va lo más TARDE posible sin dejar de ir antes del envío. Así, si la
 * fila queda en `pending`, solo puede significar "nos caímos durante la llamada
 * a Kapso" — el caso ambiguo en el que no reenviar es exactamente lo correcto.
 * Si el claim fuera antes de crear la sesión, un fallo transitorio de base
 * dejaría ese mensaje del cliente sin menú para siempre.
 */

/** Quién pide el menú y con qué autoridad. Lo decide el BACKEND, nunca el modelo. */
export type MenuSendReason =
  /** El cliente lo pidió en este mensaje. */
  | 'explicit_request'
  /** El cliente pide que se lo manden otra vez ("no me llegó"). */
  | 'explicit_resend'
  /** Nadie lo pidió: al agente le pareció útil. ÚNICO motivo con cooldown. */
  | 'agent_suggestion'
  /** Trigger interno de QA (TESTMENU9842). */
  | 'qa_trigger';

export type MenuDeliveryStatus =
  | 'pending'
  | 'sent'
  | 'failed'
  | 'send_unknown'
  | 'blocked_recent';

/**
 * Cooldown del envío NO solicitado, en minutos.
 *
 * Política, no invariante: vive aquí y no en un CHECK de la base, igual que el
 * tope de rondas de `agent_runs`. Cambiarlo no debe exigir una migración.
 *
 * Quince minutos cubren el ciclo "abro el enlace, miro, pido o pregunto" sin
 * convertirse en un bloqueo: quien vuelve después de comer recibe sugerencia
 * fresca. NO aplica a lo que el cliente pide explícitamente.
 */
export const MENU_SUGGESTION_COOLDOWN_MINUTES = 15;

export interface ClaimMenuDeliveryInput {
  customerPhone: string;
  sourceMessageId: string;
  reason: MenuSendReason;
  claimedAt: string;
}

/** `exists` = otra ejecución ya reclamó este WAMID. No se envía nada. */
export type ClaimMenuDeliveryResult =
  | { result: 'claimed'; deliveryId: string }
  | { result: 'exists'; deliveryId: string; status: MenuDeliveryStatus };

export interface FinishMenuDeliveryInput {
  deliveryId: string;
  status: Exclude<MenuDeliveryStatus, 'pending'>;
  completedAt: string;
  providerMessageId?: string | null;
  errorCode?: string | null;
}

export interface MenuDeliveryStore {
  /** INSERT ... ON CONFLICT DO NOTHING sobre `source_message_id`. */
  claim(input: ClaimMenuDeliveryInput): Promise<ClaimMenuDeliveryResult>;
  finish(input: FinishMenuDeliveryInput): Promise<void>;
  /** `completed_at` del último envío CONFIRMADO a ese teléfono, o null. */
  lastSentAt(customerPhone: string): Promise<string | null>;
}

export interface MenuSessionPort {
  createUrl(input: {
    sourceMessageId: string;
    customerPhone: string;
    phoneNumberIdFromEvent: string | null;
  }): Promise<{ sessionUrl: string; effectivePhoneNumberId: string }>;
}

export type MenuSendResult =
  | { ok: true; wamid: string }
  | { ok: false; error: string; status?: number };

export interface MenuSendPort {
  sendCta(input: {
    customerPhone: string;
    menuUrl: string;
    phoneNumberId: string;
  }): Promise<MenuSendResult>;
}

/**
 * Memoria conversacional del automatismo. OPCIONAL: sin ella el despacho se
 * comporta exactamente como antes de esta fase (envía y no recuerda).
 */
export interface MenuAutomationMemoryPort {
  recordMenuSent(input: {
    customerPhone: string;
    providerMessageId: string;
    phoneNumberId: string;
    sentAt: string;
  }): Promise<void>;
}

export interface MenuDispatchDeps {
  deliveries: MenuDeliveryStore;
  session: MenuSessionPort;
  send: MenuSendPort;
  /** Ausente = no se persiste el saliente automático. */
  memory?: MenuAutomationMemoryPort;
  now?: () => string;
  cooldownMinutes?: number;
}

export interface DispatchMenuInput {
  /** Dígitos ya normalizados. */
  customerPhone: string;
  /** WAMID REAL del entrante. Sin él no hay idempotencia posible. */
  sourceMessageId: string;
  phoneNumberId: string | null;
  reason: MenuSendReason;
}

export type DispatchMenuResult =
  | { result: 'sent'; deliveryId: string; wamid: string }
  /** Este WAMID ya fue procesado. Nunca se reenvía. */
  | { result: 'duplicate'; deliveryId: string; status: MenuDeliveryStatus }
  | { result: 'blocked_recent'; deliveryId: string }
  | { result: 'failed'; deliveryId: string; error: string }
  | { result: 'send_unknown'; deliveryId: string; error: string };

function minutesBetween(fromIso: string, toIso: string): number {
  return (Date.parse(toIso) - Date.parse(fromIso)) / 60_000;
}

/** ¿La política deja pasar este envío? Solo la sugerencia del agente enfría. */
async function isBlockedByCooldown(
  input: DispatchMenuInput,
  deps: MenuDispatchDeps,
  nowIso: string,
): Promise<boolean> {
  if (input.reason !== 'agent_suggestion') return false;

  const lastSentAt = await deps.deliveries.lastSentAt(input.customerPhone);
  if (lastSentAt === null) return false;

  const cooldown = deps.cooldownMinutes ?? MENU_SUGGESTION_COOLDOWN_MINUTES;
  const elapsed = minutesBetween(lastSentAt, nowIso);
  // Un `elapsed` negativo (reloj hacia atrás) no bloquea: ante la duda, atender.
  return elapsed >= 0 && elapsed < cooldown;
}

export async function dispatchMenu(
  input: DispatchMenuInput,
  deps: MenuDispatchDeps,
): Promise<DispatchMenuResult> {
  const now = deps.now ?? (() => new Date().toISOString());

  // ── 1. Política ───────────────────────────────────────────────────────────
  if (await isBlockedByCooldown(input, deps, now())) {
    // Se reclama igual para dejar constancia: una decisión no es un no-evento,
    // y sin fila no habría forma de auditar por qué el cliente no recibió nada.
    const claim = await deps.deliveries.claim({
      customerPhone: input.customerPhone,
      sourceMessageId: input.sourceMessageId,
      reason: input.reason,
      claimedAt: now(),
    });
    if (claim.result === 'exists') {
      return { result: 'duplicate', deliveryId: claim.deliveryId, status: claim.status };
    }
    await deps.deliveries.finish({
      deliveryId: claim.deliveryId,
      status: 'blocked_recent',
      completedAt: now(),
    });
    return { result: 'blocked_recent', deliveryId: claim.deliveryId };
  }

  // ── 2. Sesión ─────────────────────────────────────────────────────────────
  // Antes del claim a propósito: es idempotente por `source_message_id` y no
  // produce ningún efecto que el cliente pueda ver. Si falla, no queda fila
  // reclamada y el reintento del webhook puede volver a intentarlo.
  const { sessionUrl, effectivePhoneNumberId } = await deps.session.createUrl({
    sourceMessageId: input.sourceMessageId,
    customerPhone: input.customerPhone,
    phoneNumberIdFromEvent: input.phoneNumberId,
  });

  // ── 3. Claim ──────────────────────────────────────────────────────────────
  const claim = await deps.deliveries.claim({
    customerPhone: input.customerPhone,
    sourceMessageId: input.sourceMessageId,
    reason: input.reason,
    claimedAt: now(),
  });
  if (claim.result === 'exists') {
    // Incluye el caso `pending`: otra ejecución está —o estuvo— dentro de la
    // llamada a Kapso. Reenviar aquí es justo lo que este ledger impide.
    return { result: 'duplicate', deliveryId: claim.deliveryId, status: claim.status };
  }
  const deliveryId = claim.deliveryId;

  // ── 4. Envío ──────────────────────────────────────────────────────────────
  const sent = await deps.send.sendCta({
    customerPhone: input.customerPhone,
    menuUrl: sessionUrl,
    phoneNumberId: effectivePhoneNumberId,
  });

  if (!sent.ok) {
    const status = classifyKapsoSendFailure(sent.error, sent.status);
    const errorCode = `send.${sent.error}`;
    await deps.deliveries.finish({ deliveryId, status, completedAt: now(), errorCode });
    return status === 'failed'
      ? { result: 'failed', deliveryId, error: errorCode }
      : { result: 'send_unknown', deliveryId, error: errorCode };
  }

  // ── 5. Cierre y memoria ───────────────────────────────────────────────────
  // El ledger PRIMERO: es la evidencia del efecto. La memoria conversacional
  // es contabilidad nuestra y no puede provocar un reenvío si falla.
  const sentAt = now();
  await deps.deliveries.finish({
    deliveryId,
    status: 'sent',
    completedAt: sentAt,
    providerMessageId: sent.wamid,
  });

  if (deps.memory) {
    try {
      await deps.memory.recordMenuSent({
        customerPhone: input.customerPhone,
        providerMessageId: sent.wamid,
        phoneNumberId: effectivePhoneNumberId,
        sentAt,
      });
    } catch {
      // El CTA ya está en el teléfono del cliente. Que no hayamos podido
      // anotarlo no lo des-envía: se traga el error y el ledger conserva la
      // verdad. Reconciliar esa fila queda pendiente explícito.
    }
  }

  return { result: 'sent', deliveryId, wamid: sent.wamid };
}
