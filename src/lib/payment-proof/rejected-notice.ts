/**
 * AVISO AL CLIENTE TRAS RECHAZAR EL PAGO (Fase 6D.2F.5D.9K) — lógica pura.
 *
 * ── Gemelo de `accepted-notice.ts`, y por los mismos motivos ────────────────
 *
 * Igual que el aviso de aceptación, detrás de éste hay una acción humana
 * EXPLÍCITA: alguien del mostrador miró el comprobante, pulsó «Rechazar» y
 * confirmó. Por eso comparte las dos decisiones que definen a aquel:
 *
 *   · NO consulta la pausa del agente. Suprimirlo por takeover sería
 *     desobedecer a la persona que lo ordenó. La pausa impide que el agente
 *     hable solo; esto no es el agente hablando solo.
 *
 *   · NUNCA lanza, y su fallo NO revierte nada. Cuando esto se ejecuta, el
 *     episodio YA está `rejected` en la base. Lo peor que puede pasar es que el
 *     cliente no se entere por WhatsApp, y eso no se arregla deshaciendo una
 *     decisión financiera ni fingiendo que no se tomó.
 *
 * ── Por qué es un módulo aparte y no un parámetro de aquél ─────────────────
 *
 * Los dos textos dicen cosas opuestas y tienen consecuencias opuestas: uno
 * cierra el episodio y el otro pide al cliente que actúe. Fundirlos en una
 * función con un `kind` habría dejado una sola línea entre «tu pago está
 * confirmado» y «tu pago no se pudo confirmar», y esa línea es exactamente
 * donde no quiero que quepa un error de un carácter.
 */

/**
 * Texto literal, aprobado palabra por palabra. Sin interpolación: ni monto, ni
 * número de pedido, ni motivo del rechazo.
 *
 * El motivo se calla a propósito. Quien rechaza no rellena ningún campo —el
 * panel ofrece un botón, no un formulario— así que cualquier causa que
 * dijéramos aquí sería inventada. Y el motivo real casi siempre es algo que el
 * cliente puede corregir mirando su propio comprobante.
 *
 * Las tres frases responden a las tres preguntas de quien lo recibe: ¿qué pasó?
 * no se pudo confirmar. ¿qué hago? revisa y manda otro por el mismo QR. ¿pierdo
 * el pedido? no.
 *
 * «respondiendo al mismo QR» no es un detalle de cortesía: es lo que hace que
 * el comprobante nuevo entre por `reply_to_qr` y se asocie solo. Sin esa
 * instrucción, el reenvío cae al routing estructural y puede acabar en la
 * bandeja de excepciones.
 */
export const PAYMENT_REJECTED_NOTICE_TEXT =
  'No pudimos confirmar el pago con el comprobante enviado. Por favor, verifica que ' +
  'corresponda a este pedido y envía un nuevo comprobante respondiendo al mismo QR. ' +
  'No necesitas crear otro pedido.';

export type RejectedNoticeOutcome = 'sent' | 'failed';

export interface RejectedNoticeSendPort {
  send(input: {
    customerPhone: string;
    text: string;
  }): Promise<{ ok: boolean; wamid: string | null }>;
}

export interface RejectedNoticeMemoryPort {
  /** Deja el saliente en el historial con `actor='automation'`. */
  record(input: {
    customerPhone: string;
    providerMessageId: string | null;
    sentAt: string;
  }): Promise<void>;
}

export interface RejectedNoticeDeps {
  send: RejectedNoticeSendPort;
  /** Ausente = no se persiste el saliente. El mensaje se manda igual. */
  memory?: RejectedNoticeMemoryPort;
  clock: () => Date;
}

/**
 * Manda el aviso. NUNCA lanza.
 *
 * Que devuelva `failed` no es un error del flujo: el rechazo YA está escrito
 * cuando esto se ejecuta, y con él la ranura del índice vivo ya quedó libre
 * para que el cliente pueda intentarlo otra vez. Lo único que se pierde si esto
 * falla es que el cliente lo sepa por WhatsApp — y para eso el panel avisa a
 * quien decidió, que puede llamarle.
 */
export async function sendPaymentRejectedNotice(
  customerPhone: string,
  deps: RejectedNoticeDeps,
): Promise<RejectedNoticeOutcome> {
  if (customerPhone.trim() === '') return 'failed';

  let enviado: { ok: boolean; wamid: string | null };
  try {
    enviado = await deps.send.send({
      customerPhone,
      text: PAYMENT_REJECTED_NOTICE_TEXT,
    });
  } catch {
    // Sin `error.message`: podría traer detalle del cliente HTTP.
    return 'failed';
  }

  if (!enviado.ok) return 'failed';

  // Solo se recuerda lo que el cliente REALMENTE recibió. Persistir un mensaje
  // que no salió le daría al agente una conversación que nunca ocurrió — y en
  // este caso concreto le haría creer que ya le explicamos al cliente por qué
  // debe reenviar el comprobante.
  if (deps.memory) {
    try {
      await deps.memory.record({
        customerPhone,
        providerMessageId: enviado.wamid,
        sentAt: deps.clock().toISOString(),
      });
    } catch {
      // El cliente ya lo vio: el desenlace sigue siendo `sent`.
    }
  }

  return 'sent';
}
