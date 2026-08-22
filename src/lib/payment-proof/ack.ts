import type { ProvenanceMessage } from '@/lib/kapso/channel/provenance';

/**
 * ACUSE DE RECEPCIÓN DEL COMPROBANTE (Fase 6D.2F.5D.8) — lógica pura.
 *
 * ── Qué dice, y sobre todo qué NO dice ──────────────────────────────────────
 *
 * Dice que el archivo llegó y que alguien lo va a mirar. No dice que el pago
 * esté confirmado, ni que el pedido esté pagado, porque en el instante en que
 * se manda nadie lo ha revisado todavía. La autoridad sigue siendo el clic de
 * una persona en el panel, y un mensaje automático no puede adelantarlo.
 *
 * El texto es una CONSTANTE. Sin interpolación, sin monto, sin número de pedido:
 * nada que pueda quedar mal si la asociación resultó ser `ambiguous`.
 */
export const PAYMENT_PROOF_ACK_TEXT =
  'Recibimos tu comprobante. Enseguida verificamos el pago para comenzar a preparar tu pedido.';

export type PaymentProofAckOutcome =
  | 'sent'
  | 'skipped_no_phone'
  /** Hay una persona atendiendo esta conversación ahora mismo. */
  | 'skipped_paused'
  /** No se pudo saber si la hay. Se calla, que es la dirección segura. */
  | 'skipped_pause_unreadable'
  | 'send_failed';

export interface AckPausePort {
  /** `true` si la conversación está en manos de una persona. PUEDE lanzar. */
  isPaused(customerPhone: string): Promise<boolean>;
}

export interface AckSendPort {
  send(input: {
    customerPhone: string;
    text: string;
    phoneNumberId: string | null;
  }): Promise<{ ok: boolean; wamid: string | null }>;
}

export interface AckMemoryPort {
  /** Deja el saliente en el historial con `actor='automation'`. */
  record(input: {
    customerPhone: string;
    providerMessageId: string | null;
    phoneNumberId: string | null;
    sentAt: string;
  }): Promise<void>;
}

export interface PaymentProofAckDeps {
  /**
   * `null` = el Agent Core no está cableado en esta ejecución. Entonces no
   * existe el concepto de takeover y se envía: callar por la ausencia de una
   * pieza opcional sería callar siempre.
   */
  pause: AckPausePort | null;
  send: AckSendPort;
  /** Ausente = no se persiste el saliente. El mensaje se manda igual. */
  memory?: AckMemoryPort;
  clock: () => Date;
}

/**
 * Manda el acuse. NUNCA lanza: devuelve siempre un desenlace.
 *
 * ── Las dos reglas de fallo son OPUESTAS, y a propósito ─────────────────────
 *
 *   pausa AUSENTE  (no hay agente)      → enviar
 *   pausa ILEGIBLE (la lectura falla)   → NO enviar
 *
 * No es una incoherencia. En el primer caso sabemos que nadie tiene el control;
 * en el segundo no sabemos nada, y hablar encima de una persona que está
 * atendiendo al cliente cuesta más que perder un mensaje de cortesía. El dato
 * financiero ya está guardado en las dos ramas.
 */
export async function sendPaymentProofAck(
  message: ProvenanceMessage,
  deps: PaymentProofAckDeps,
): Promise<PaymentProofAckOutcome> {
  const customerPhone = message.customerPhone;
  if (customerPhone === '') return 'skipped_no_phone';

  if (deps.pause !== null) {
    let pausada: boolean;
    try {
      pausada = await deps.pause.isPaused(customerPhone);
    } catch {
      return 'skipped_pause_unreadable';
    }
    if (pausada) return 'skipped_paused';
  }

  const enviado = await deps.send.send({
    customerPhone,
    text: PAYMENT_PROOF_ACK_TEXT,
    phoneNumberId: message.providerPhoneNumberId,
  });

  if (!enviado.ok) return 'send_failed';

  // El cliente YA lo vio. Que no consigamos recordarlo no puede convertir un
  // mensaje entregado en un fallo, así que la memoria va aparte y con su propio
  // catch. Es exactamente el mismo criterio que en el CTA del menú.
  if (deps.memory) {
    try {
      await deps.memory.record({
        customerPhone,
        providerMessageId: enviado.wamid,
        phoneNumberId: message.providerPhoneNumberId,
        sentAt: deps.clock().toISOString(),
      });
    } catch {
      // Silencio deliberado: el desenlace sigue siendo `sent`.
    }
  }

  return 'sent';
}
