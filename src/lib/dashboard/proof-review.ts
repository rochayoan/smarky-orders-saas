/**
 * ADJUDICACIÓN DE UN COMPROBANTE — lo que queda de 5D.8 tras 5D.9J.
 *
 * ── Este módulo TENÍA el CAS de revisión. Ya no ────────────────────────────
 *
 * Hasta 5D.9H aquí vivía `reviewPaymentProof`: un compare-and-swap sobre
 * `payment_proofs.review_status` que era la autoridad humana sobre el dinero.
 * Funcionaba mientras la unidad de revisión fuera el ARCHIVO, y esa premisa era
 * el bug: un cliente que manda una foto, un PDF y una captura del mismo pago
 * generaba tres filas independientes, con tres botones, y nada impedía aceptar
 * una y rechazar otra.
 *
 * Desde 5D.9J la decisión se toma sobre el EPISODIO. El CAS vive en
 * `attempt-review.ts` y escribe en `payment_attempts`, donde
 * `uq_payment_attempts_live` garantiza que un pedido no puede tener dos pagos
 * vivos a la vez — algo que ninguna cantidad de código sobre `payment_proofs`
 * podía garantizar.
 *
 * ── Por qué el CAS viejo se borró en vez de dejarse «por si acaso» ──────────
 *
 * Porque puede escribir en una columna de dinero. Mientras existiera, un flujo
 * nuevo podría llamarlo sin querer y habría DOS autoridades sobre el mismo
 * pago, cada una capaz de decir lo contrario que la otra. Un camino muerto que
 * todavía escribe no es código muerto: es una segunda verdad esperando.
 *
 * Los DATOS no se tocaron. `payment_proofs.review_status` conserva todo lo que
 * se decidió antes del corte y se sigue mostrando en el panel. Lo que se retiró
 * es la capacidad de escribirlo, no lo escrito.
 *
 * ── Qué sigue vivo aquí ─────────────────────────────────────────────────────
 *
 * Solo lo que responde a «¿este comprobante pertenece a un pedido?», que es una
 * pregunta de ADJUDICACIÓN y no de revisión. La sigue necesitando la asignación
 * manual y la sigue comprobando la base.
 */

/**
 * Los `match_method` que significan «este comprobante pertenece a un pedido
 * concreto».
 *
 * `ambiguous` (histórico) y `unresolved` (excepciones de 5D.9J) quedan fuera
 * porque son exactamente los dos que van con `order_id NULL`: no adjudican
 * nada, y se resuelven asignándolos, no revisándolos.
 *
 * `manual` ENTRA. Que un humano eligiera el pedido no lo hace menos adjudicado
 * que si lo hubiera deducido el sistema; al contrario, es la evidencia más
 * fuerte de todas.
 *
 * `attached` y `duplicate` también: no eligieron nada —heredaron un episodio—
 * pero el comprobante queda tan adjudicado como los demás.
 */
export const ASSIGNED_MATCH_METHODS = [
  'reply_to_qr',
  'single_open_qr_order',
  'current_qr_order',
  'attached',
  'duplicate',
  'manual',
] as const;

/** Identificador de comprobante. Es un handle, JAMÁS una autorización. */
export const PROOF_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** ¿El `match_method` de este comprobante lo ata a un pedido? */
export function isAssignedMatchMethod(matchMethod: string): boolean {
  return (ASSIGNED_MATCH_METHODS as readonly string[]).includes(matchMethod);
}
