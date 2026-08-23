/**
 * AVISO AL CLIENTE TRAS CONFIRMAR EL PAGO (Fase 6D.2F.5D.9H) — lógica pura.
 *
 * ── En qué se diferencia del acuse de recepción ─────────────────────────────
 *
 * El acuse de 5D.8 lo dispara un mensaje del cliente y lo redacta el sistema
 * por su cuenta, así que respeta el takeover humano: si hay una persona
 * atendiendo esa conversación, callamos.
 *
 * Este es lo contrario. Detrás hay una acción humana EXPLÍCITA —alguien del
 * mostrador pulsó «Confirmar pago» y confirmó el aviso—, así que no se suprime
 * por pausa: suprimirlo sería desobedecer a la persona que lo ordenó. La pausa
 * sigue impidiendo que el agente hable solo; esto no es el agente hablando
 * solo, es una notificación operativa iniciada por un humano.
 *
 * Por eso aquí no hay puerto de pausa. No es un olvido.
 */

/**
 * Texto literal. Sin interpolación: ni nombre, ni monto, ni número de pedido,
 * ni banco, ni referencia. Lo único que el cliente necesita saber es que su
 * pago quedó confirmado y que su pedido avanza.
 *
 * Dice «está siendo preparado» describiendo la realidad operativa —en el panel,
 * `confirmed` y `preparing` se muestran ambos como «En preparación»— sin que
 * nadie toque `orders.status`. El dinero y el estado del pedido siguen
 * separados.
 */
export const PAYMENT_ACCEPTED_NOTICE_TEXT = 'Pago confirmado ✅. Tu pedido está siendo preparado.';

export type AcceptedNoticeOutcome = 'sent' | 'failed';

export interface AcceptedNoticeSendPort {
  send(input: { customerPhone: string; text: string }): Promise<{ ok: boolean; wamid: string | null }>;
}

export interface AcceptedNoticeMemoryPort {
  /** Deja el saliente en el historial con `actor='automation'`. */
  record(input: {
    customerPhone: string;
    providerMessageId: string | null;
    sentAt: string;
  }): Promise<void>;
}

export interface AcceptedNoticeDeps {
  send: AcceptedNoticeSendPort;
  /** Ausente = no se persiste el saliente. El mensaje se manda igual. */
  memory?: AcceptedNoticeMemoryPort;
  clock: () => Date;
}

/**
 * Manda el aviso. NUNCA lanza.
 *
 * Que devuelva `failed` no es un error del flujo: el pago YA está aceptado en
 * la base cuando esto se ejecuta. Lo peor que puede pasar aquí es que el
 * cliente no se entere por WhatsApp, y eso no se arregla deshaciendo una
 * decisión financiera ni fingiendo que no se tomó.
 */
export async function sendPaymentAcceptedNotice(
  customerPhone: string,
  deps: AcceptedNoticeDeps,
): Promise<AcceptedNoticeOutcome> {
  if (customerPhone.trim() === '') return 'failed';

  let enviado: { ok: boolean; wamid: string | null };
  try {
    enviado = await deps.send.send({
      customerPhone,
      text: PAYMENT_ACCEPTED_NOTICE_TEXT,
    });
  } catch {
    // Sin `error.message`: podría traer detalle del cliente HTTP.
    return 'failed';
  }

  if (!enviado.ok) return 'failed';

  // Solo se recuerda lo que el cliente REALMENTE recibió. Persistir un mensaje
  // que no salió le daría al agente una conversación que nunca ocurrió, y a
  // nosotros un historial que miente.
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
