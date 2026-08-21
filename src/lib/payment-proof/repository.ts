import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { normalizePhone } from '@/lib/phone';
import type { OrderStatus, PaymentMethod, PaymentProofMatchMethod } from '@/types/database';
import {
  QR_MATCH_FUTURE_SKEW_MS,
  QR_MATCH_WINDOW_MS,
  type OrderCandidate,
} from './association';

/**
 * REPOSITORIO DE PAYMENT PROOF — server-only (Fase 6D.2F.5D.5).
 *
 * Reúne los datos que necesita el resolver puro y ejecuta el claim, el reclamo y
 * los dos cierres. Ninguna decisión de negocio vive aquí: este módulo consulta y
 * escribe, y quien decide es `association.ts` y `intake.ts`.
 *
 * ── Sin RPC, y sin que haga falta ───────────────────────────────────────────
 *
 * Cada paso del claim es UNA sentencia, y una sentencia en Postgres ya es
 * atómica. El INSERT se defiende con el UNIQUE de `source_message_id`; los tres
 * UPDATE llevan su condición dentro del propio `WHERE`, así que son
 * compare-and-swap sin necesidad de transacción ni de bloqueo. Añadir un RPC
 * exigiría otra migración y no compraría ninguna garantía que no esté ya.
 *
 * ── Dos consultas para la asociación, no una ────────────────────────────────
 *
 * El nivel 1 NO tiene ventana temporal y el nivel 2 sí. Una sola consulta
 * tendría que renunciar a una de las dos: con filtro de fecha, un pago tardío
 * que responde al QR no encontraría nada; sin él, la consulta estructural
 * recorrería la tabla entera.
 *
 * La exacta va por `uq_order_notifications_external_message_id` —índice ÚNICO y
 * parcial que ya existe desde 0004—, así que devuelve como mucho una fila. Aun
 * así se filtran `notification_type` y `status` en la consulta: el índice
 * identifica la notificación, pero no garantiza que sea la confirmación.
 *
 * Eso último importa más de lo que parece. `order_received` es otra notificación
 * CON SU PROPIO WAMID: sin el filtro de tipo, un cliente que respondiera al
 * mensaje de «pedido recibido» casaría contra él.
 */

/** Columnas de `orders` que necesita el resolver. */
interface OrderRow {
  id: string;
  customer_phone: string | null;
  payment_method: string | null;
  status: string | null;
}

/** Una notificación de confirmación con su pedido embebido. */
interface NotificationRow {
  external_message_id: string | null;
  sent_at: string | null;
  orders: OrderRow | OrderRow[] | null;
}

export interface FindCandidatesInput {
  /** Ya normalizado a dígitos. */
  customerPhone: string;
  /** `message.context.id`, o `null`. */
  contextMessageId: string | null;
  /** Instante del PROVEEDOR. `null` = sin referencia temporal fiable. */
  receivedAt: Date | null;
}

/** Datos del claim inicial. Todo sale del mensaje y de la asociación. */
export interface NewProofClaim {
  sourceMessageId: string;
  customerPhone: string;
  contextMessageId: string | null;
  orderId: string | null;
  matchMethod: PaymentProofMatchMethod;
  candidateCount: number;
  contentType: 'image' | 'document';
  mediaId: string | null;
  mediaSha256: string | null;
  mediaMimeType: string | null;
  mediaByteSize: number | null;
  mediaFilename: string | null;
  receivedAt: Date;
  claimedAt: Date;
}

/** La fila recién reclamada: lo justo para capturar y cerrar con fencing. */
export interface ClaimedProof {
  proofId: string;
  createdAt: string;
  attempt: number;
  maxAttempts: number;
  mediaMimeType: string | null;
  mediaByteSize: number | null;
}

/** Estado de una fila que ya existía cuando llegó una reentrega. */
export interface ExistingProof {
  proofId: string;
  createdAt: string;
  captureStatus: string;
  captureErrorCode: string | null;
  captureAttemptCount: number;
  captureMaxAttempts: number;
  captureClaimedAt: string | null;
  mediaMimeType: string | null;
  mediaByteSize: number | null;
}

export type InsertClaimResult =
  | { ok: true; proof: ClaimedProof }
  | { ok: false; conflict: true };

export interface MarkStoredInput {
  proofId: string;
  attempt: number;
  provider: string;
  namespace: string;
  key: string;
  storedAt: string;
  expiresAt: string;
}

export interface PaymentProofRepository {
  findOrderCandidates(input: FindCandidatesInput): Promise<readonly OrderCandidate[]>;
  insertClaim(input: NewProofClaim): Promise<InsertClaimResult>;
  readProof(sourceMessageId: string): Promise<ExistingProof | null>;
  /** CAS de reclamo: `attempt → attempt + 1`. `false` = lo reclamó otro. */
  reclaim(input: { proofId: string; attempt: number; claimedAt: Date }): Promise<boolean>;
  /** CAS de éxito. `false` = claim perdido; NO se insiste. */
  markStored(input: MarkStoredInput): Promise<boolean>;
  /** CAS de fallo. `false` = claim perdido; NO se pisa al ganador. */
  markFailed(input: { proofId: string; attempt: number; errorCode: string }): Promise<boolean>;
}

/** Código de violación de UNIQUE en Postgres. Es el claim funcionando. */
const UNIQUE_VIOLATION = '23505';

/** PostgREST devuelve la relación embebida como objeto o como array de uno. */
function firstOrder(orders: OrderRow | OrderRow[] | null): OrderRow | null {
  if (orders === null) return null;
  return Array.isArray(orders) ? (orders[0] ?? null) : orders;
}

/**
 * Convierte filas del proveedor en candidatos, descartando lo que no tenga
 * forma. NO decide elegibilidad: eso es de `association.ts`.
 */
function toCandidates(rows: readonly NotificationRow[]): OrderCandidate[] {
  const out: OrderCandidate[] = [];
  for (const row of rows) {
    const order = firstOrder(row.orders);
    if (order === null || order.customer_phone === null || order.status === null) continue;
    if (order.payment_method === null) continue;

    out.push({
      orderId: order.id,
      // Se normaliza AQUI, en la frontera. El contrato del resolver dice que
      // recibe identidad durable ya normalizada, y `orders.customer_phone` no
      // lo garantiza por schema: el resto del proyecto tambien lo normaliza al
      // leer (`confirm.ts`, `attach-location.ts`). En la practica llega en
      // digitos porque nace de `menu_sessions`, que a su vez lo toma del
      // webhook ya normalizado; esto cubre cualquier fila que no lo cumpla.
      customerPhone: normalizePhone(order.customer_phone),
      paymentMethod: order.payment_method as PaymentMethod,
      status: order.status as OrderStatus,
      confirmationExternalMessageId: row.external_message_id,
      confirmationSentAt: row.sent_at === null ? null : new Date(row.sent_at),
      // Se rellena después, con una consulta aparte.
      hasAcceptedProof: false,
    });
  }
  return out;
}

/**
 * Une los dos conjuntos por `orderId`.
 *
 * El contrato del resolver exige COMO MUCHO UNO por pedido: un repetido
 * inflaría `candidateCount` y convertiría un `single_open_qr_order` en
 * `ambiguous`. Aquí es donde se garantiza, y no dentro de `association.ts`.
 *
 * Un mismo pedido puede aparecer en las dos consultas —el que responde al QR
 * suele ser también candidato estructural— y eso es normal: es la MISMA fila,
 * porque `unique (order_id, notification_type)` impide que un pedido tenga dos
 * confirmaciones. Que las dos consultas coincidan no es un duplicado.
 */
export function mergeCandidates(
  ...conjuntos: readonly (readonly OrderCandidate[])[]
): OrderCandidate[] {
  const porPedido = new Map<string, OrderCandidate>();

  for (const conjunto of conjuntos) {
    // Un duplicado DENTRO de una misma consulta es otra cosa: significa que el
    // JOIN se multiplico, y hoy eso no deberia poder ocurrir porque
    // `unique (order_id, notification_type)` de 0004 lo impide. Si algun dia
    // ocurriera, esconderlo con un Map lo volveria invisible justo donde mas
    // caro sale — un pedido contado dos veces convierte un veredicto resuelto
    // en `ambiguous`. Falla ruidosamente.
    const vistos = new Set<string>();
    for (const candidato of conjunto) {
      if (vistos.has(candidato.orderId)) {
        throw new Error('payment_proof_repo:duplicate_order_in_result_set');
      }
      vistos.add(candidato.orderId);
    }

    // Entre conjuntos SI se fusiona: que un pedido salga en la consulta exacta
    // y tambien en la estructural es lo normal, y es la MISMA fila.
    for (const candidato of conjunto) {
      if (!porPedido.has(candidato.orderId)) porPedido.set(candidato.orderId, candidato);
    }
  }

  return [...porPedido.values()];
}

/**
 * Límites de la consulta estructural, derivados del instante del PROVEEDOR.
 *
 * Son la traducción exacta de la regla de `association.ts`:
 *
 *     ageMs = receivedAt - confirmationSentAt
 *     -SKEW <= ageMs <= WINDOW
 *
 * despejando `confirmationSentAt`:
 *
 *     receivedAt - WINDOW  <=  confirmationSentAt  <=  receivedAt + SKEW
 *
 * El skew ensancha SOLO el lado futuro. Restarlo también del límite histórico
 * traería filas que el resolver descartaría igualmente — no sería incorrecto,
 * pero sí una consulta que no dice lo que quiere decir.
 *
 * Y son límites de ACOTADO, no de decisión: la autoridad sigue siendo el
 * resolver, que vuelve a medir la edad con los dos límites.
 */
export function structuralBounds(receivedAt: Date): { lower: Date; upper: Date } {
  return {
    lower: new Date(receivedAt.getTime() - QR_MATCH_WINDOW_MS),
    upper: new Date(receivedAt.getTime() + QR_MATCH_FUTURE_SKEW_MS),
  };
}

/** Selección compartida por las dos consultas de asociación. */
const NOTIFICATION_SELECT =
  'external_message_id, sent_at, orders!inner(id, customer_phone, payment_method, status)';

export function createSupabasePaymentProofRepository(
  supabase: SupabaseClient,
): PaymentProofRepository {
  return {
    async findOrderCandidates(input) {
      const conjuntos: OrderCandidate[][] = [];

      // ── Consulta A · respuesta exacta al QR. SIN ventana temporal ──────────
      if (input.contextMessageId !== null) {
        const { data, error } = await supabase
          .from('order_notifications')
          .select(NOTIFICATION_SELECT)
          .eq('external_message_id', input.contextMessageId)
          .eq('notification_type', 'confirmation')
          .eq('status', 'sent')
          .not('sent_at', 'is', null);

        if (error) throw new Error(`payment_proof_repo:exact_lookup_failed:${error.code ?? ''}`);
        conjuntos.push(toCandidates((data ?? []) as unknown as NotificationRow[]));
      }

      // ── Consulta B · candidatos estructurales. Solo si hay reloj de evento ─
      if (input.receivedAt !== null) {
        const { lower, upper } = structuralBounds(input.receivedAt);
        const { data, error } = await supabase
          .from('order_notifications')
          .select(NOTIFICATION_SELECT)
          .eq('notification_type', 'confirmation')
          .eq('status', 'sent')
          .gte('sent_at', lower.toISOString())
          .lte('sent_at', upper.toISOString())
          .eq('orders.customer_phone', input.customerPhone)
          .eq('orders.payment_method', 'qr');

        if (error) {
          throw new Error(`payment_proof_repo:structural_lookup_failed:${error.code ?? ''}`);
        }
        conjuntos.push(toCandidates((data ?? []) as unknown as NotificationRow[]));
      }

      const candidatos = mergeCandidates(...conjuntos);
      if (candidatos.length === 0) return candidatos;

      // ── Consulta C · ¿alguno ya tiene un comprobante ACEPTADO? ─────────────
      //
      // Solo `review_status='accepted'`, o sea, solo lo que decidió una persona.
      // NUNCA `analysis_classification` ni `analysis_status`: la IA describe, no
      // decide, y dejarla bloquear un candidato sería darle autoridad.
      const { data: aceptados, error: errorAceptados } = await supabase
        .from('payment_proofs')
        .select('order_id')
        .in(
          'order_id',
          candidatos.map((c) => c.orderId),
        )
        .eq('review_status', 'accepted');

      if (errorAceptados) {
        throw new Error(`payment_proof_repo:accepted_lookup_failed:${errorAceptados.code ?? ''}`);
      }

      const conAceptado = new Set(
        ((aceptados ?? []) as { order_id: string | null }[])
          .map((r) => r.order_id)
          .filter((id): id is string => id !== null),
      );

      return candidatos.map((c) =>
        conAceptado.has(c.orderId) ? { ...c, hasAcceptedProof: true } : c,
      );
    },

    async insertClaim(input) {
      const { data, error } = await supabase
        .from('payment_proofs')
        .insert({
          source_message_id: input.sourceMessageId,
          customer_phone: input.customerPhone,
          context_message_id: input.contextMessageId,
          order_id: input.orderId,
          match_method: input.matchMethod,
          candidate_count: input.candidateCount,
          content_type: input.contentType,
          media_id: input.mediaId,
          media_sha256: input.mediaSha256,
          media_mime_type: input.mediaMimeType,
          media_byte_size: input.mediaByteSize,
          media_filename: input.mediaFilename,
          received_at: input.receivedAt.toISOString(),
          // El claim NACE reclamado: quien inserta es quien va a trabajar.
          capture_status: 'capturing',
          capture_claimed_at: input.claimedAt.toISOString(),
        })
        .select(
          'id, created_at, capture_attempt_count, capture_max_attempts, media_mime_type, media_byte_size',
        )
        .single();

      if (error) {
        // El UNIQUE de `source_message_id` NO es un fallo: es el claim
        // funcionando. Significa que este WAMID ya tiene fila.
        if (error.code === UNIQUE_VIOLATION) return { ok: false, conflict: true };
        throw new Error(`payment_proof_repo:insert_failed:${error.code ?? ''}`);
      }

      const row = data as {
        id: string;
        created_at: string;
        capture_attempt_count: number;
        capture_max_attempts: number;
        media_mime_type: string | null;
        media_byte_size: number | null;
      };

      return {
        ok: true,
        proof: {
          proofId: row.id,
          createdAt: row.created_at,
          attempt: row.capture_attempt_count,
          maxAttempts: row.capture_max_attempts,
          mediaMimeType: row.media_mime_type,
          mediaByteSize: row.media_byte_size,
        },
      };
    },

    async readProof(sourceMessageId) {
      const { data, error } = await supabase
        .from('payment_proofs')
        .select(
          'id, created_at, capture_status, capture_error_code, capture_attempt_count, capture_max_attempts, capture_claimed_at, media_mime_type, media_byte_size',
        )
        .eq('source_message_id', sourceMessageId)
        .maybeSingle();

      if (error) throw new Error(`payment_proof_repo:read_failed:${error.code ?? ''}`);
      if (data === null) return null;

      const row = data as {
        id: string;
        created_at: string;
        capture_status: string;
        capture_error_code: string | null;
        capture_attempt_count: number;
        capture_max_attempts: number;
        capture_claimed_at: string | null;
        media_mime_type: string | null;
        media_byte_size: number | null;
      };

      return {
        proofId: row.id,
        createdAt: row.created_at,
        captureStatus: row.capture_status,
        captureErrorCode: row.capture_error_code,
        captureAttemptCount: row.capture_attempt_count,
        captureMaxAttempts: row.capture_max_attempts,
        captureClaimedAt: row.capture_claimed_at,
        mediaMimeType: row.media_mime_type,
        mediaByteSize: row.media_byte_size,
      };
    },

    async reclaim(input) {
      // CAS: si otro reclamador ya movió el contador, este actualiza 0 filas.
      const { data, error } = await supabase
        .from('payment_proofs')
        .update({
          capture_status: 'capturing',
          capture_attempt_count: input.attempt + 1,
          capture_claimed_at: input.claimedAt.toISOString(),
          capture_error_code: null,
        })
        .eq('id', input.proofId)
        .eq('capture_attempt_count', input.attempt)
        .select('id');

      if (error) throw new Error(`payment_proof_repo:reclaim_failed:${error.code ?? ''}`);
      return (data ?? []).length === 1;
    },

    async markStored(input) {
      const { data, error } = await supabase
        .from('payment_proofs')
        .update({
          capture_status: 'stored',
          capture_claimed_at: null,
          capture_error_code: null,
          storage_provider: input.provider,
          storage_namespace: input.namespace,
          storage_key: input.key,
          storage_stored_at: input.storedAt,
          storage_expires_at: input.expiresAt,
          // El archivo existe: recién ahora el análisis tiene algo que mirar.
          analysis_status: 'pending',
        })
        .eq('id', input.proofId)
        .eq('capture_status', 'capturing')
        .eq('capture_attempt_count', input.attempt)
        .select('id');

      if (error) throw new Error(`payment_proof_repo:mark_stored_failed:${error.code ?? ''}`);
      return (data ?? []).length === 1;
    },

    async markFailed(input) {
      const { data, error } = await supabase
        .from('payment_proofs')
        .update({
          capture_status: 'failed',
          // Lo exige `payment_proofs_capture_claim_coherence`: solo `capturing`
          // puede tener `capture_claimed_at`.
          capture_claimed_at: null,
          capture_error_code: input.errorCode,
        })
        .eq('id', input.proofId)
        .eq('capture_status', 'capturing')
        .eq('capture_attempt_count', input.attempt)
        .select('id');

      if (error) throw new Error(`payment_proof_repo:mark_failed_failed:${error.code ?? ''}`);
      return (data ?? []).length === 1;
    },
  };
}
