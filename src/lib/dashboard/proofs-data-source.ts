import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { getPaymentProofStream } from '@/lib/storage/payment-proof-storage';
import {
  toUnassignedProofView,
  type RawProofRow,
  type RawUnassignedProofRow,
  type UnassignedProofView,
} from './proof-view';
import { ASSIGNED_MATCH_METHODS, type ProofReviewPort, type ReviewRow } from './proof-review';
import type { ProofFileRow, ProofStreamResult } from './proofs-handler';

/**
 * Acceso a `payment_proofs` para el panel operativo — server-only (5D.6).
 *
 * Fino a propósito, igual que `data-source.ts`: traduce a PostgREST y nada más.
 * La sanitización vive en `proof-view.ts` y las decisiones HTTP en
 * `proofs-handler.ts`.
 *
 * `service_role` solo tiene SELECT/INSERT/UPDATE sobre esta tabla —0017 no le
 * concede DELETE— así que ninguna lectura del panel puede destruir evidencia ni
 * por accidente ni por bug.
 */

/**
 * Columnas que alimentan `ProofView`. Es la lista COMPLETA de lo que el panel
 * lee, y se queda muy corta a propósito: `payment_proofs` tiene 48 columnas y
 * seleccionar `*` metería WAMIDs, claves de storage y todo el bloque de análisis
 * en un objeto que luego alguien podría reenviar entero sin darse cuenta.
 *
 * Lo que no se selecciona no se puede filtrar por error.
 */
export const PROOF_VIEW_COLUMNS =
  'id,received_at,content_type,media_mime_type,media_byte_size,' +
  'match_method,candidate_count,capture_status,storage_expires_at,' +
  'review_status,reviewed_at';

/** La bandeja necesita además el teléfono, que se enmascara al mapear. */
const UNASSIGNED_COLUMNS = `${PROOF_VIEW_COLUMNS},customer_phone`;

/**
 * Columnas para servir el archivo. `storage_key` aparece AQUÍ y solo aquí, y
 * viaja hasta `getPaymentProofStream`. No entra en ninguna respuesta HTTP.
 */
const PROOF_FILE_COLUMNS = 'capture_status,storage_key,storage_expires_at,media_mime_type';

/**
 * Lo justo para clasificar un CAS de revisión fallido (5D.8). Ni `detected_*`,
 * ni `customer_phone`, ni `storage_key`: nada de esto sale hacia el navegador,
 * pero tampoco hace falta traerlo para responder «otra persona ya decidió».
 */
const REVIEW_ROW_COLUMNS = 'review_status,reviewed_at,order_id,match_method';

/**
 * Cuántos comprobantes sin asignar se muestran.
 *
 * Sin paginación: si alguna vez hubiera más de veinte comprobantes sin asignar a
 * la vez, el problema que hay que resolver no es la paginación de la bandeja.
 */
export const UNASSIGNED_TRAY_LIMIT = 20;

export interface ProofsDataSource {
  findProofForFile(proofId: string): Promise<ProofFileRow | null>;
  listUnassigned(now: number): Promise<UnassignedProofView[]>;
}

export function createSupabaseProofsDataSource(
  client: SupabaseClient = getSupabaseAdmin(),
): ProofsDataSource {
  return {
    async findProofForFile(proofId) {
      const { data, error } = await client
        .from('payment_proofs')
        .select(PROOF_FILE_COLUMNS)
        .eq('id', proofId)
        .maybeSingle();

      // El mensaje se traga a propósito: el handler responde algo genérico y el
      // detalle de PostgREST no tiene por qué existir fuera de aquí.
      if (error) throw new Error('proof_lookup_failed');
      if (data === null) return null;

      const row = data as unknown as {
        capture_status: string;
        storage_key: string | null;
        storage_expires_at: string | null;
        media_mime_type: string | null;
      };

      return {
        captureStatus: row.capture_status,
        storageKey: row.storage_key,
        storageExpiresAt: row.storage_expires_at,
        mediaMimeType: row.media_mime_type,
      };
    },

    async listUnassigned(now) {
      // `ambiguous` y `order_id is null` son el MISMO hecho: la constraint
      // `payment_proofs_match_coherence` de 0017 los ata. Se piden los dos
      // igualmente — cuestan cero, documentan la intención, y hacen que un
      // comprobante ya asociado no pueda aparecer aquí ni aunque la constraint
      // desapareciera algún día.
      const { data, error } = await client
        .from('payment_proofs')
        .select(UNASSIGNED_COLUMNS)
        .eq('match_method', 'ambiguous')
        .is('order_id', null)
        .order('received_at', { ascending: false })
        .limit(UNASSIGNED_TRAY_LIMIT);

      if (error) throw new Error('unassigned_lookup_failed');

      return ((data ?? []) as unknown as RawUnassignedProofRow[]).map((row) =>
        toUnassignedProofView(row, now),
      );
    },
  };
}

/**
 * Puerto de revisión humana (5D.8). Separado de `ProofsDataSource` porque
 * aquella sirve a los dos GET del panel y esta es la ÚNICA escritura que el
 * dashboard hace sobre `payment_proofs`.
 */
export function createSupabaseProofReviewPort(
  client: SupabaseClient = getSupabaseAdmin(),
): ProofReviewPort {
  return {
    async casReview({ proofId, decision, reviewedAt }) {
      // Las cuatro condiciones van en el WHERE, no en quien llama:
      //
      //   id                → esta fila
      //   review_status     → nadie ha decidido todavía  (la valla del CAS)
      //   order_id not null → hay un pedido al que imputar el pago
      //   match_method      → y el vínculo es real, no `ambiguous`
      //
      // Las dos últimas son la protección de servidor: quien invoque la Server
      // Action a mano con el UUID de un comprobante sin asignar no actualiza
      // nada. Esconder el botón no es una defensa; esto sí.
      //
      // `updated_at` lo mueve el trigger de 0001; no se toca aquí. Tampoco se
      // tocan `capture_*`, `analysis_*`, `storage_*`, `match_method` ni
      // `order_id`: revisar es decir qué opina una persona, no reescribir cómo
      // llegó el archivo.
      const { data, error } = await client
        .from('payment_proofs')
        .update({ review_status: decision, reviewed_at: reviewedAt })
        .eq('id', proofId)
        .eq('review_status', 'pending_review')
        .not('order_id', 'is', null)
        .in('match_method', [...ASSIGNED_MATCH_METHODS])
        // `customer_phone` viene de la fila que ESTE update ganó, no de una
        // lectura aparte. Es server-only: sirve para avisar al cliente y no
        // entra en ningún valor de retorno que llegue al navegador.
        .select('id,customer_phone');

      if (error) throw new Error('proof_review_failed');

      const filas = (data ?? []) as unknown as Array<{ customer_phone: string }>;
      if (filas.length !== 1) return null;
      return { customerPhone: filas[0].customer_phone };
    },

    async findReviewRow(proofId) {
      const { data, error } = await client
        .from('payment_proofs')
        .select(REVIEW_ROW_COLUMNS)
        .eq('id', proofId)
        .maybeSingle();

      if (error) throw new Error('proof_review_lookup_failed');
      return data === null ? null : (data as unknown as ReviewRow);
    },
  };
}

/**
 * Lee los comprobantes de un pedido. La usa `data-source.ts` dentro del
 * `Promise.all` de `getDetail`, con el `row.id` que NUNCA sale del servidor.
 *
 * Va por `ix_payment_proofs_order (order_id, received_at desc) where order_id is
 * not null`, el índice parcial que 0017 creó exactamente para esta consulta.
 */
export async function selectProofsForOrder(
  client: SupabaseClient,
  orderId: string,
): Promise<RawProofRow[]> {
  const { data, error } = await client
    .from('payment_proofs')
    .select(PROOF_VIEW_COLUMNS)
    .eq('order_id', orderId)
    .order('received_at', { ascending: false });

  if (error) throw new Error('order_proofs_failed');
  return (data ?? []) as unknown as RawProofRow[];
}

/**
 * Qué pedidos de ESTA página tienen algún comprobante por revisar (5D.8).
 *
 * UNA consulta por página, no una por pedido: mismo patrón que el `.in()` de
 * `order_items` y `order_notifications` con el que ya comparte el `Promise.all`
 * de `listOrders`. Va por `ix_payment_proofs_order (order_id, received_at desc)
 * where order_id is not null`; el filtro por `review_status` recomprueba en el
 * heap sobre un puñado de filas por pedido.
 *
 * Devuelve un conjunto de `order_id` y NADA más. Ni `id`, ni MIME, ni monto, ni
 * teléfono: al navegador solo llegará un booleano derivado de aquí, y lo que no
 * se selecciona no se puede filtrar mal más adelante.
 */
export async function selectOrderIdsWithPendingReview(
  client: SupabaseClient,
  orderIds: readonly string[],
): Promise<Set<string>> {
  if (orderIds.length === 0) return new Set();

  const { data, error } = await client
    .from('payment_proofs')
    .select('order_id')
    .in('order_id', [...orderIds])
    .eq('review_status', 'pending_review');

  if (error) throw new Error('pending_review_lookup_failed');

  const ids = new Set<string>();
  for (const fila of (data ?? []) as Array<{ order_id: string | null }>) {
    if (fila.order_id !== null) ids.add(fila.order_id);
  }
  return ids;
}

/**
 * Abre el objeto en R2 reutilizando la primitiva de 5D.2, sin añadir nada.
 *
 * Sin presigned URL, sin URL pública, sin SDK nuevo, sin bucket nuevo y sin
 * `fetch` contra nuestro propio R2. Y nuestro bucket NO se añade a
 * `ALLOWED_MEDIA_HOSTS`: esa lista gobierna la descarga SSRF-guardada desde el
 * proveedor, un camino distinto que este no usa.
 *
 * Los códigos de storage se colapsan a tres: al panel solo le cambia la
 * respuesta en `not_found` (410) y en `not_configured` (503 con otro texto). El
 * resto es «no se pudo», y distinguirlos en la respuesta sería contarle a un
 * navegador cómo está montado el almacenamiento.
 */
export async function openProofStream(storageKey: string): Promise<ProofStreamResult> {
  const result = await getPaymentProofStream(storageKey);

  if (!result.ok) {
    if (result.error === 'not_found') return { ok: false, error: 'not_found' };
    if (result.error === 'not_configured') return { ok: false, error: 'not_configured' };
    return { ok: false, error: 'unavailable' };
  }

  return { ok: true, body: result.body, byteSize: result.byteSize };
}
