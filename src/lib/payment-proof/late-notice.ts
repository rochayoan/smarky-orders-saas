import type { ProvenanceMessage } from '@/lib/kapso/channel/provenance';

/**
 * AVISO DE PAGO FUERA DE PLAZO (Fase 6D.2F.5D.9J) — lógica pura.
 *
 * ── Qué problema resuelve ───────────────────────────────────────────────────
 *
 * Desde 5D.9J, un comprobante cuyo QR tiene entre 4 y 24 h se DESCUBRE pero no
 * se adjudica: se guarda, se marca `expired_target` y lo mira una persona. El
 * archivo queda a salvo, pero el cliente se quedaba sin saber nada — o peor,
 * recibía el acuse normal de 5D.8, que le promete que su pedido va a empezar a
 * prepararse. Para un pedido cuyo plazo ya venció, esa promesa es falsa.
 *
 * ── UN SOLO MENSAJE, NUNCA DOS ──────────────────────────────────────────────
 *
 * Este aviso SUSTITUYE al acuse; no se suma a él. Ver `paymentProofReply`, que
 * es donde esa exclusividad está escrita una sola vez y se puede probar.
 *
 * El texto empieza por «Recibimos tu comprobante» precisamente para poder
 * sustituirlo: dice todo lo que decía el acuse —el archivo llegó y alguien lo
 * va a mirar— y además dice la verdad sobre el plazo.
 *
 * ── Respeta el takeover humano, igual que el acuse ──────────────────────────
 *
 * Y por el mismo motivo: lo dispara un mensaje del cliente y lo redacta el
 * sistema por su cuenta. Si hay una persona atendiendo esa conversación,
 * callamos. Es la diferencia con `accepted-notice.ts`, que NO consulta la pausa
 * porque detrás hay alguien que pulsó un botón.
 *
 * ── Un envío fallido NO deshace nada ────────────────────────────────────────
 *
 * Cuando esto se ejecuta, el archivo ya está en R2 y la fila ya lleva su
 * `routing_exception`. Un WhatsApp caído deja al cliente sin enterarse; no
 * borra la evidencia, no revierte el routing y no cierra el intento. La
 * garantía que importa —que el caso se vea en la bandeja de excepciones— no
 * depende de este mensaje.
 */

/**
 * Texto literal, aprobado palabra por palabra. Sin interpolación: ni número de
 * pedido, ni monto, ni plazo concreto en horas.
 *
 * Las tres frases responden a las tres preguntas que se hace quien lo recibe:
 * ¿llegó mi comprobante? sí. ¿y entonces? lo mira una persona. ¿qué hago yo?
 * si no habías pagado, vuelve a pedir.
 */
export const PAYMENT_PROOF_LATE_NOTICE_TEXT =
  'Recibimos tu comprobante, pero el tiempo para completar este pedido ya terminó. ' +
  'En un momento verificaremos el caso. Si aún no realizaste el pago, vuelve a generar ' +
  'tu pedido para continuar.';

/**
 * EL OTRO CASO TARDÍO, y por qué NO puede compartir texto con el de arriba.
 *
 * El cliente respondió al QR pasadas las 4 h. La identidad es la señal más
 * fuerte que existe —él mismo dijo qué está pagando— así que el pago SÍ se
 * adjudica: nace `payment_attempt` con `opened_as='late'` y
 * `review_status='pending_review'`, con su tarjeta y sus botones en el panel.
 *
 * Mandarle el texto de `expired_target` le diría «vuelve a generar tu pedido»
 * a alguien cuyo pago está en la cola de revisión — y si lo hace, acabamos con
 * dos pedidos y un solo pago. Mandarle el acuse normal le prometería que ya se
 * está preparando, que tampoco es verdad hasta que alguien lo confirme.
 *
 * Las cuatro frases responden a las cuatro preguntas de quien lo recibe:
 * ¿llegó? sí. ¿hay problema? llegó tarde. ¿y entonces? lo mira una persona.
 * ¿qué hago yo? nada, por ahora.
 */
export const PAYMENT_PROOF_LATE_ATTEMPT_NOTICE_TEXT =
  'Recibimos tu comprobante. Llegó fuera del tiempo previsto para completar el pedido, ' +
  'así que lo verificaremos manualmente. No necesitas volver a generar el pedido por ahora; ' +
  'te confirmaremos cuando termine la revisión.';

/**
 * Cuál de los dos avisos tardíos. El nombre dice el HECHO que lo provoca, no
 * el texto, para que el día que cambie la redacción no haya que renombrar nada.
 */
export type PaymentProofNoticeKind =
  /** Ventana vencida y NINGÚN episodio: el pedido ya no se puede completar. */
  | 'expired_target'
  /** Respuesta exacta al QR fuera de plazo: episodio abierto, pago en revisión. */
  | 'late_attempt';

export const PAYMENT_PROOF_NOTICE_TEXT: Readonly<Record<PaymentProofNoticeKind, string>> =
  Object.freeze({
    expired_target: PAYMENT_PROOF_LATE_NOTICE_TEXT,
    late_attempt: PAYMENT_PROOF_LATE_ATTEMPT_NOTICE_TEXT,
  });

export type LateNoticeOutcome =
  | 'sent'
  | 'skipped_no_phone'
  /** Hay una persona atendiendo esta conversación ahora mismo. */
  | 'skipped_paused'
  /** No se pudo saber si la hay. Se calla, que es la dirección segura. */
  | 'skipped_pause_unreadable'
  | 'send_failed';

export interface LateNoticePausePort {
  /** `true` si la conversación está en manos de una persona. PUEDE lanzar. */
  isPaused(customerPhone: string): Promise<boolean>;
}

export interface LateNoticeSendPort {
  send(input: {
    customerPhone: string;
    text: string;
    phoneNumberId: string | null;
  }): Promise<{ ok: boolean; wamid: string | null }>;
}

export interface LateNoticeMemoryPort {
  /** Deja el saliente en el historial con `actor='automation'`. */
  record(input: {
    customerPhone: string;
    providerMessageId: string | null;
    phoneNumberId: string | null;
    sentAt: string;
    /** Qué se mandó de verdad. El historial no puede guardar el otro texto. */
    kind: PaymentProofNoticeKind;
  }): Promise<void>;
}

export interface LateNoticeDeps {
  /** `null` = sin Agent Core cableado: no existe el concepto de takeover. */
  pause: LateNoticePausePort | null;
  send: LateNoticeSendPort;
  /** Ausente = no se persiste el saliente. El mensaje se manda igual. */
  memory?: LateNoticeMemoryPort;
  clock: () => Date;
}

/**
 * QUÉ SE LE CONTESTA AL CLIENTE POR UN COMPROBANTE. Decisión ÚNICA y pura.
 *
 * Existe para que «acuse normal» y «aviso de pago tardío» no puedan ocurrir a
 * la vez. Antes de 5D.9J la regla era una condición suelta en el webhook; con
 * dos mensajes posibles, dos condiciones sueltas habrían podido decir que sí
 * las dos, y el cliente habría recibido «vamos a preparar tu pedido» seguido de
 * «el plazo ya terminó».
 *
 * Las CUATRO respuestas y por qué:
 *
 *   ack                    captura normal. Es el comportamiento de 5D.8,
 *                          intacto: los métodos que adjudican Y las excepciones
 *                          que NO son de plazo (`signal_conflict`,
 *                          `payment_already_accepted`, `closed_order`). En
 *                          todas ellas «alguien lo va a verificar» es
 *                          exactamente lo que va a pasar.
 *
 *   late_attempt_notice    este archivo ABRIÓ un episodio `late`. Hay pago, hay
 *                          tarea y hay revisión pendiente: se le dice eso.
 *
 *   expired_target_notice  la RPC, bajo el lock del teléfono, dijo que a ESTE
 *                          archivo le toca avisar de que el plazo venció. NO
 *                          hay episodio.
 *
 *   silent                 dos casos distintos con la misma conclusión:
 *
 *                          · No hubo captura (`skipped`, `failed`,
 *                            `lost_claim`, `already_captured`). Es 5D.8 sin
 *                            cambios: solo `captured` prueba que hubo
 *                            asociación, descarga, R2 y sello.
 *
 *                          · SÍ hubo captura, es `expired_target`, y la RPC
 *                            dijo que NO avisa: ya se avisó por otro archivo
 *                            dentro de la ventana de supresión. Aquí callar es
 *                            lo correcto y mandar el acuse normal sería peor
 *                            que callar — le prometería al cliente lo contrario
 *                            de lo que acaba de leer.
 *
 * ── Los dos avisos NO pueden salir juntos, y no por el orden de los `if` ────
 *
 * Es estructural: `notifyLateAttempt` exige que la RPC haya INSERTADO un
 * episodio, y `notifyLate` exige `routing_exception = 'expired_target'`. La
 * propia RPC anula el episodio en cuanto hay excepción
 * (`if v_exception is not null then v_attempt_id := null`), así que no existe
 * el estado en que las dos banderas sean `true`. El orden de abajo solo hace
 * explícita una exclusión que ya era imposible de violar.
 */
export type PaymentProofReply =
  | 'ack'
  | 'late_attempt_notice'
  | 'expired_target_notice'
  | 'silent';

/**
 * Lo mínimo del desenlace del intake para decidir qué se contesta.
 *
 * ESTRUCTURAL y no `IntakeOutcome`, por el mismo motivo por el que el webhook
 * define su propio `PaymentProofIntake` en vez de importar el tipo real: el
 * webhook es un módulo puro y no debe acabar acoplado al módulo de captura. Un
 * `IntakeOutcome` de verdad encaja aquí sin conversión, así que los tests
 * pueden pasar el objeto real.
 */
export interface CaptureReplyFacts {
  result: string;
  notifyLate?: boolean;
  notifyLateAttempt?: boolean;
  routingException?: string | null;
}

export function paymentProofReply(outcome: CaptureReplyFacts): PaymentProofReply {
  if (outcome.result !== 'captured') return 'silent';
  if (outcome.notifyLateAttempt) return 'late_attempt_notice';
  if (outcome.notifyLate) return 'expired_target_notice';
  // La supresión se mide contra el motivo, no contra la bandera: así sigue
  // siendo correcta aunque algún día `notifyLate` deje de calcularse aquí.
  if (outcome.routingException === 'expired_target') return 'silent';
  return 'ack';
}

/**
 * Manda el aviso. NUNCA lanza: devuelve siempre un desenlace.
 *
 * Mismas dos reglas OPUESTAS que el acuse, y por el mismo motivo:
 *
 *   pausa AUSENTE  (no hay agente)      → enviar
 *   pausa ILEGIBLE (la lectura falla)   → NO enviar
 */
export async function sendPaymentProofLateNotice(
  message: ProvenanceMessage,
  deps: LateNoticeDeps,
  /**
   * OBLIGATORIO y sin valor por defecto. Un default habría hecho que un caller
   * despistado mandara el texto de plazo vencido —«vuelve a generar tu
   * pedido»— sobre un pago que sí está en revisión, que es exactamente el bug
   * que este cambio arregla.
   */
  kind: PaymentProofNoticeKind,
): Promise<LateNoticeOutcome> {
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

  let enviado: { ok: boolean; wamid: string | null };
  try {
    enviado = await deps.send.send({
      customerPhone,
      text: PAYMENT_PROOF_NOTICE_TEXT[kind],
      phoneNumberId: message.providerPhoneNumberId,
    });
  } catch {
    // Sin `error.message`: podría traer detalle del cliente HTTP.
    return 'send_failed';
  }

  if (!enviado.ok) return 'send_failed';

  // Solo se recuerda lo que el cliente REALMENTE recibió. Que la memoria falle
  // no convierte un mensaje entregado en un fallo.
  if (deps.memory) {
    try {
      await deps.memory.record({
        customerPhone,
        providerMessageId: enviado.wamid,
        phoneNumberId: message.providerPhoneNumberId,
        sentAt: deps.clock().toISOString(),
        kind,
      });
    } catch {
      // Silencio deliberado: el desenlace sigue siendo `sent`.
    }
  }

  return 'sent';
}
