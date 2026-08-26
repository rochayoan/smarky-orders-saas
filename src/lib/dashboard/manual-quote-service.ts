import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { getKapsoClient } from '@/lib/kapso/client';
import {
  createKapsoNotificationSender,
  createSupabaseNotificationStore,
} from '@/lib/orders/notifications/service';
import { dispatchSingleNotification } from '@/lib/orders/notifications/web-notify';
import type { ManualQuoteApplied, ManualQuoteResult } from './manual-quote';

/**
 * Wiring server-only de la cotización manual (Subfase C).
 *
 * Un único camino de escritura: `apply_manual_delivery_quote`. NO hay UPDATE
 * directo sobre `orders` en ninguna parte de este flujo — el total lo recalcula
 * la base desde el subtotal, la transición a `quoted`/`confirmed` es atómica y
 * el `for update` de la RPC es lo que serializa a dos operadores pulsando a la
 * vez. Escribir aquí sería quedarse sin esa garantía.
 *
 * == El QR sale por el flujo de SIEMPRE ======================================
 *
 * `dispatchConfirmation` es exactamente la misma llamada que hace el
 * orquestador automático: `dispatchSingleNotification(..., 'confirmation')`.
 * No hay un segundo camino paralelo para el caso manual, y por eso la
 * idempotencia de `order_notifications` —el unique(order_id,'confirmation')—
 * sigue valiendo igual: por muchas veces que se reanude, sale UN QR.
 */

/** `numeric` de Postgres llega como string por PostgREST; se normaliza o se descarta. */
function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Traduce el sobre JSON de la RPC. Si falta cualquier dato que la reanudación
 * del QR necesita, se degrada a `error`: es preferible que el personal reintente
 * a que el flujo siga adelante con un total a medias.
 */
export function parseManualQuoteEnvelope(data: unknown): ManualQuoteResult {
  const row = asRecord(data);
  const result = row?.result;
  if (result !== 'applied' && result !== 'already_applied' && result !== 'conflict') {
    return { outcome: 'error' };
  }

  const deliveryAmount = asFiniteNumber(row?.delivery_amount);
  const totalAmount = asFiniteNumber(row?.total_amount);
  const orderId = typeof row?.order_id === 'string' ? row.order_id : null;
  const orderNumber = typeof row?.order_number === 'string' ? row.order_number : null;
  const status = typeof row?.status === 'string' ? row.status : null;
  const quote = typeof row?.delivery_quote_status === 'string' ? row.delivery_quote_status : null;

  if (
    deliveryAmount === null ||
    totalAmount === null ||
    orderId === null ||
    orderNumber === null ||
    status === null ||
    quote === null
  ) {
    return { outcome: 'error' };
  }

  const applied: ManualQuoteApplied = {
    orderId,
    orderNumber,
    deliveryAmount,
    totalAmount,
    status,
    deliveryQuoteStatus: quote,
  };

  return result === 'conflict'
    ? { outcome: 'conflict', data: applied }
    : { outcome: result, data: applied };
}

export interface ManualQuotePort {
  /**
   * Único punto de escritura: la RPC. Nunca un UPDATE.
   *
   * Entra por NÚMERO de pedido, no por uuid: el detalle del dashboard no expone
   * `orders.id` —hay un invariante de saneamiento que lo prohíbe— así que el
   * identificador interno se resuelve aquí, en el servidor, y no viaja al
   * navegador ni de ida ni de vuelta.
   */
  applyManualQuote(orderNumber: string, deliveryAmount: number): Promise<ManualQuoteResult>;
  /** Reutiliza el flujo de confirmación existente para mandar el QR. */
  dispatchConfirmation(orderId: string): Promise<void>;
}

export function createManualQuotePort(
  supabase: SupabaseClient = getSupabaseAdmin(),
): ManualQuotePort {
  return {
    async applyManualQuote(orderNumber, deliveryAmount): Promise<ManualQuoteResult> {
      const { data: fila, error: errBusqueda } = await supabase
        .from('orders')
        .select('id')
        .eq('order_number', orderNumber)
        .maybeSingle();
      if (errBusqueda) return { outcome: 'error' };
      const orderId = typeof fila?.id === 'string' ? fila.id : null;
      if (orderId === null) return { outcome: 'not_found' };

      const { data, error } = await supabase.rpc('apply_manual_delivery_quote', {
        p_order_id: orderId,
        p_delivery_amount: deliveryAmount,
      });

      if (error) {
        // P1001 es el errcode que la RPC usa para "order not found". El resto de
        // RAISE (estado incompatible, distancia ≤ 16 km, monto inválido) se
        // degrada a 'error' SIN propagar el mensaje de PostgreSQL: puede citar
        // columnas y estados internos que no tienen por qué llegar al navegador.
        return { outcome: error.code === 'P1001' ? 'not_found' : 'error' };
      }

      return parseManualQuoteEnvelope(data);
    },

    async dispatchConfirmation(orderId: string): Promise<void> {
      const store = createSupabaseNotificationStore(supabase);
      const sender = createKapsoNotificationSender(getKapsoClient());
      await dispatchSingleNotification(store, sender, orderId, 'confirmation');
    },
  };
}
