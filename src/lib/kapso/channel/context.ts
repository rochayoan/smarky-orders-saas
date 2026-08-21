/**
 * MENSAJE CITADO — parseo PURO (Fase 6D.2F.5D.3).
 *
 * Cuando alguien responde a un mensaje concreto en WhatsApp, el evento trae:
 *
 *   message.context = { from: '<número>', id: '<wamid del mensaje citado>' }
 *
 * Observado en Production durante 5D.0: las DOS capturas del comprobante en
 * respuesta al QR llegaron con `context` y con las dos claves.
 *
 * ── Para qué sirve, y qué NO hace todavía ───────────────────────────────────
 *
 * `context.id` es el WAMID del mensaje al que se responde. Cuando el cliente
 * contesta al mensaje del QR con su comprobante, ese WAMID es EXACTAMENTE el que
 * quedó guardado en `order_notifications.external_message_id` al enviar el QR.
 * O sea: un JOIN exacto, no una heurística de tiempo ni de proximidad.
 *
 * Aquí solo se EXTRAE. La asociación con el pedido es 5D.4 y vive en otro sitio:
 * este módulo no conoce pedidos, ni notificaciones, ni comprobantes.
 *
 * ── Solo el id ──────────────────────────────────────────────────────────────
 *
 * `context.from` es el número de quien mandó el mensaje citado. No se extrae:
 * no hace falta para el JOIN, y el teléfono del cliente ya llega por
 * `conversation.phone_number`, que es la identidad durable del sistema. Un
 * segundo sitio de donde sacar un teléfono es un segundo sitio donde
 * equivocarse.
 */

function rec(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/**
 * WAMID del mensaje al que este responde, o `null` si no es una respuesta.
 *
 * `null` significa «no se está respondiendo a nada», y es un caso normal: la
 * mayoría de los mensajes no citan a ninguno. No es un error ni una ausencia
 * sospechosa.
 */
export function extractContextMessageId(
  message: Record<string, unknown> | undefined | null,
): string | null {
  return str(rec(message?.context)?.id);
}
