import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { normalizePhone } from '@/lib/phone';
import type {
  DeliveryType,
  OrderStatus,
  PaymentMethod,
  PaymentProofMatchMethod,
  PaymentProofRoutingException,
} from '@/types/database';
import {
  QR_DISCOVERY_WINDOW_MS,
  QR_MATCH_FUTURE_SKEW_MS,
  type AssociationResult,
  type OrderCandidate,
  type PriorSameFile,
} from './association';

/**
 * REPOSITORIO DE PAYMENT PROOF — server-only (Fase 6D.2F.5D.5).
 *
 * Reúne los datos que necesita el resolver puro y ejecuta el claim, el reclamo y
 * los dos cierres. Ninguna decisión de negocio vive aquí: este módulo consulta y
 * escribe, y quien decide es `association.ts` y `intake.ts`.
 *
 * ── Una RPC, y solo una ────────────────────────────────────────────────────
 *
 * Los tres cierres siguen siendo UNA sentencia cada uno, y una sentencia en
 * Postgres ya es atómica: llevan su condición dentro del propio `WHERE`, así
 * que son compare-and-swap sin necesidad de transacción ni de bloqueo. Eso no
 * ha cambiado y no necesita RPC.
 *
 * El CLAIM sí. Desde 5D.9J no basta con insertar: hay que LEER el estado vivo
 * del pedido —¿tiene episodio abierto? ¿ya está pagado?— y ESCRIBIR en función
 * de lo leído. Supabase habla PostgREST por HTTP, y cada llamada del cliente es
 * su propia transacción que suelta sus bloqueos al terminar; entre la lectura y
 * la escritura cabe otra petición entera. Un `SELECT ... FOR UPDATE` desde aquí
 * sería un candado que se abre solo antes de usarse.
 *
 * Por eso `routeAndClaim` es `route_and_claim_payment_proof` (0022) y no una
 * cadena de llamadas. Y por eso el intento se resuelve DENTRO de la misma
 * transacción que el INSERT: si el claim pierde el UNIQUE del WAMID, la
 * subtransacción deshace también el intento, y no queda una tarea de pago sin
 * dueño.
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
  contentType: 'image' | 'document';
  mediaId: string | null;
  mediaSha256: string | null;
  mediaMimeType: string | null;
  mediaByteSize: number | null;
  mediaFilename: string | null;
  receivedAt: Date;
  claimedAt: Date;
  /**
   * El veredicto de IDENTIDAD del resolver puro.
   *
   * La RPC puede DEGRADARLO bajo lock —a `attached` si el pedido ya tenía
   * episodio abierto, o a `payment_already_accepted` si lo aceptaron entre la
   * decisión y el candado—. Lo que llega aquí es una propuesta informada, no
   * una orden.
   */
  association: AssociationResult;
  /** Cuánto se suprime un segundo aviso de pago tardío al mismo teléfono. */
  lateNoticeWindowMs: number;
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
  /**
   * El routing YA decidido cuando la fila nació. Se lee, no se recalcula: una
   * reentrega reintenta la CAPTURA, no la adjudicación. Recalcularla haría que
   * el mismo mensaje pudiera acabar en pedidos distintos según cuándo se
   * procese, que es justo lo que los dos relojes existen para impedir.
   */
  attemptId: string | null;
  matchMethod: PaymentProofMatchMethod;
  routingException: PaymentProofRoutingException | null;
}

/**
 * Lo que la RPC decidió DE VERDAD, que puede no ser lo que se propuso.
 *
 * Se devuelve completo —y no solo el `proofId`— porque el resto del intake
 * necesita saber qué quedó escrito: si hay episodio, si acabó en excepción, y
 * si a este archivo le toca avisar de un pago tardío.
 */
export interface RoutedClaim extends ClaimedProof {
  /** `null` cuando el archivo quedó como excepción o sin pedido. */
  attemptId: string | null;
  matchMethod: PaymentProofMatchMethod;
  routingException: PaymentProofRoutingException | null;
  /** `true` solo si ESTE claim abrió el episodio. Nunca al unirse a uno. */
  attemptCreated: boolean;
  /**
   * ¿Le toca a este archivo mandar el aviso de pago tardío?
   *
   * Lo decide la RPC bajo el lock del teléfono, no TypeScript: si dos archivos
   * tardíos llegaran a la vez, los dos leerían «no hay ninguno antes» y los dos
   * avisarían.
   */
  notifyLate: boolean;
  /**
   * ¿Este claim ABRIO un episodio `late`?
   *
   * Es el otro caso tardio, y no se puede confundir con `notifyLate`:
   *
   *   notifyLate         `expired_target` · NO hay episodio · el pedido vencio
   *   notifyLateAttempt  `reply_to_qr`    · SI hay episodio · el pago espera
   *
   * Los dos textos son distintos porque las dos situaciones lo son, y son
   * mutuamente excluyentes por construccion: una excepcion de routing nunca
   * lleva episodio, asi que la RPC no puede poner los dos a `true`.
   *
   * Lo decide la RPC bajo el lock, en la rama que inserta el episodio. No es
   * una ventana temporal: es «esta transaccion lo creo», que es exacto.
   */
  notifyLateAttempt: boolean;
}

export type RouteAndClaimResult =
  | { ok: true; proof: RoutedClaim }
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
  /**
   * Archivos idénticos anteriores del MISMO teléfono, más recientes primero.
   *
   * La cota al teléfono no es una optimización: una coincidencia de sha entre
   * clientes distintos imputaría el pago de uno al pedido de otro.
   */
  findPriorSameFile(input: {
    customerPhone: string;
    mediaSha256: string;
  }): Promise<readonly PriorSameFile[]>;
  /**
   * Claim del comprobante Y resolución de su episodio, en UNA transacción.
   *
   * Es una RPC y no dos llamadas encadenadas porque Supabase habla PostgREST:
   * cada llamada del cliente es su propia transacción y suelta sus bloqueos al
   * terminar. Entre leer «¿hay episodio abierto?» y escribir cabe otra petición
   * entera.
   */
  routeAndClaim(input: NewProofClaim): Promise<RouteAndClaimResult>;
  readProof(sourceMessageId: string): Promise<ExistingProof | null>;
  /** CAS de reclamo: `attempt → attempt + 1`. `false` = lo reclamó otro. */
  reclaim(input: { proofId: string; attempt: number; claimedAt: Date }): Promise<boolean>;
  /** CAS de éxito. `false` = claim perdido; NO se insiste. */
  markStored(input: MarkStoredInput): Promise<boolean>;
  /** CAS de fallo. `false` = claim perdido; NO se pisa al ganador. */
  markFailed(input: { proofId: string; attempt: number; errorCode: string }): Promise<boolean>;
  /**
   * Resumen del pedido de un comprobante, para el aviso al mostrador (5D.9L.2).
   *
   * Se busca por `proofId` y NO por un `orderId` que traiga quien llama: la
   * columna `order_id` de la fila es la autoridad, y la RPC pudo degradar el
   * veredicto que el resolver propuso. `null` cuando el comprobante no tiene
   * pedido, que es un caso normal y no un fallo.
   *
   * Solo LEE. Este camino no escribe nunca en `payment_proofs` ni en
   * `payment_attempts`.
   *
   * `signal` ACOTA la consulta (5D.9L.2) y no es opcional por comodidad: quien
   * la llama desde el aviso al mostrador tiene que pasarlo. Sin señal la
   * consulta no tiene techo — ni de red ni de reintentos del cliente — y
   * colgaría de la invocación un tramo sin cota.
   */
  readOrderSummary(
    proofId: string,
    options?: { signal?: AbortSignal },
  ): Promise<ProofOrderSummary | null>;
}

/**
 * Una línea del pedido, tal como quedó congelada al crearlo.
 *
 * Sale de los *snapshots* de `order_items`, no de `menu_items`: si el plato
 * cambia de nombre o de precio después, el aviso sigue describiendo lo que el
 * cliente compró.
 */
export interface ProofOrderItem {
  name: string;
  quantity: number;
  subtotal: number;
}

/** Lo mínimo del pedido para redactar el aviso al mostrador. */
export interface ProofOrderSummary {
  orderNumber: string;
  customerName: string | null;
  deliveryType: DeliveryType;
  deliveryAmount: number;
  totalAmount: number;
  /**
   * Punto de entrega ya guardado en el pedido. Viaja en el MISMO embed que el
   * resto del resumen: no añade ni una consulta al presupuesto del aviso.
   * `null` en pedidos para recoger y en deliveries que aún no tienen GPS.
   */
  deliveryLatitude: number | null;
  deliveryLongitude: number | null;
  /** Vacío si el pedido no tiene líneas o si el embed no las trajo. */
  items: ProofOrderItem[];
}

/**
 * Cuántos archivos idénticos anteriores se traen como mucho.
 *
 * El resolver solo usa el primero que tenga episodio. El tope existe para que
 * un cliente que reenvía el mismo comprobante veinte veces no convierta una
 * consulta de routing en una lectura creciente — y con `ix_payment_proofs_sha`
 * ordenando por `received_at desc`, los que importan van delante.
 */
const PRIOR_SAME_FILE_LIMIT = 10;

/**
 * Las líneas del pedido, saneadas.
 *
 * El embed puede llegar como array, como `null` o ausente —un pedido sin líneas
 * es raro pero no imposible—, así que nada de esto se da por hecho: lo que no
 * tenga forma se descarta en silencio y el aviso sale igual, solo que sin el
 * bloque de productos. Perder el aviso por un item mal formado sería mucho peor
 * que perder el detalle.
 */
function toProofItems(value: unknown): ProofOrderItem[] {
  if (!Array.isArray(value)) return [];

  const out: ProofOrderItem[] = [];
  for (const crudo of value) {
    if (typeof crudo !== 'object' || crudo === null) continue;
    const it = crudo as {
      product_name_snapshot?: unknown;
      quantity?: unknown;
      subtotal?: unknown;
    };

    const name = typeof it.product_name_snapshot === 'string' ? it.product_name_snapshot.trim() : '';
    const quantity = Number(it.quantity ?? 0);
    const subtotal = Number(it.subtotal ?? 0);

    // Sin nombre o sin cantidad utilizable no hay línea que escribir.
    if (name === '' || !Number.isFinite(quantity) || quantity <= 0) continue;

    // El subtotal degrada a 0 en vez de descartar la línea: el mostrador
    // necesita saber QUÉ pidió el cliente aunque el importe llegue ilegible, y
    // el total del pedido —que sale de otra columna— sigue siendo correcto.
    //
    // Un negativo se trata igual que NaN o que texto basura. `order_items` lo
    // impide con `check (subtotal >= 0)`, así que llegar aquí ya significaría
    // que la fila no es de esa tabla; imprimir «Bs -50,00» sería propagar el
    // desconcierto hasta Telegram.
    const subtotalValido = Number.isFinite(subtotal) && subtotal >= 0;

    out.push({ name, quantity, subtotal: subtotalValido ? subtotal : 0 });
  }
  return out;
}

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
 *
 * ── 5D.9J: aquí va la ventana de DESCUBRIMIENTO, no la automática ──────────
 *
 * La consulta sigue trayendo 24 h, exactamente igual que antes. Lo que cambió
 * es qué se hace con lo que trae: un QR de entre 4 y 24 h ya no adjudica solo,
 * pero tiene que LLEGAR hasta el resolver para que este pueda decir
 * `expired_target` en vez de perder el archivo. Estrechar esta consulta a 4 h
 * dejaría al resolver ciego justo en el caso que 5D.9J vino a arreglar.
 */
export function structuralBounds(receivedAt: Date): { lower: Date; upper: Date } {
  return {
    lower: new Date(receivedAt.getTime() - QR_DISCOVERY_WINDOW_MS),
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

      // ── Consulta C · ¿alguno ya tiene un pago ACEPTADO? ────────────────────
      //
      // Solo `review_status='accepted'`, o sea, solo lo que decidió una persona.
      // NUNCA `analysis_classification` ni `analysis_status`: la IA describe, no
      // decide, y dejarla bloquear un candidato sería darle autoridad.
      //
      // 5D.9J: se lee de `payment_attempts`, que es la autoridad desde el corte.
      // Leerlo de `payment_proofs` haría que tres archivos del mismo pago
      // pudieran contradecirse entre sí, y que una decisión tomada sobre el
      // episodio no se viera aquí.
      const { data: aceptados, error: errorAceptados } = await supabase
        .from('payment_attempts')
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

    async findPriorSameFile(input) {
      const { data, error } = await supabase
        .from('payment_proofs')
        .select('id, order_id, attempt_id, received_at')
        .eq('customer_phone', input.customerPhone)
        .eq('media_sha256', input.mediaSha256)
        .order('received_at', { ascending: false })
        .limit(PRIOR_SAME_FILE_LIMIT);

      if (error) throw new Error(`payment_proof_repo:sha_lookup_failed:${error.code ?? ''}`);

      const filas = (data ?? []) as Array<{
        id: string;
        order_id: string | null;
        attempt_id: string | null;
        received_at: string;
      }>;

      return filas.map((f) => ({
        proofId: f.id,
        orderId: f.order_id,
        attemptId: f.attempt_id,
        receivedAt: new Date(f.received_at),
      }));
    },

    async routeAndClaim(input) {
      const a = input.association;

      const { data, error } = await supabase.rpc('route_and_claim_payment_proof', {
        p_source_message_id: input.sourceMessageId,
        p_customer_phone: input.customerPhone,
        p_context_message_id: input.contextMessageId,
        p_order_id: a.orderId,
        p_match_method: a.match,
        p_candidate_count: a.candidateCount,
        p_routing_exception: a.routingException,
        p_duplicate_of_id: a.duplicateOfProofId,
        p_opened_as: a.openedAs ?? 'normal',
        p_content_type: input.contentType,
        p_media_id: input.mediaId,
        p_media_sha256: input.mediaSha256,
        p_media_mime_type: input.mediaMimeType,
        p_media_byte_size: input.mediaByteSize,
        p_media_filename: input.mediaFilename,
        p_received_at: input.receivedAt.toISOString(),
        p_claimed_at: input.claimedAt.toISOString(),
        p_late_notice_window_seconds: Math.round(input.lateNoticeWindowMs / 1000),
      });

      if (error) {
        // El UNIQUE de `source_message_id` lo maneja la RPC por dentro y sale
        // como `already_claimed`, no como error. Si llega uno aquí, es otra
        // cosa y no se disfraza de reentrega.
        throw new Error(`payment_proof_repo:route_failed:${error.code ?? ''}`);
      }

      const row = data as {
        outcome: 'claimed' | 'already_claimed';
        proof_id: string;
        attempt_id: string | null;
        match_method: PaymentProofMatchMethod;
        routing_exception: PaymentProofRoutingException | null;
        attempt_created: boolean;
        notify_late: boolean;
        late_attempt_opened: boolean;
        created_at: string | null;
        capture_attempt_count: number | null;
        capture_max_attempts: number | null;
      } | null;

      if (row === null) throw new Error('payment_proof_repo:route_empty');

      // Reentrega del mismo WAMID: la fila ya existía y este proceso no reclamó
      // nada. Quien decide qué hacer con ella es `intake.ts`, igual que antes.
      if (row.outcome === 'already_claimed') return { ok: false, conflict: true };

      return {
        ok: true,
        proof: {
          proofId: row.proof_id,
          createdAt: row.created_at ?? new Date().toISOString(),
          attempt: row.capture_attempt_count ?? 1,
          maxAttempts: row.capture_max_attempts ?? 1,
          mediaMimeType: input.mediaMimeType,
          mediaByteSize: input.mediaByteSize,
          attemptId: row.attempt_id,
          matchMethod: row.match_method,
          routingException: row.routing_exception,
          attemptCreated: row.attempt_created,
          notifyLate: row.notify_late,
          notifyLateAttempt: row.late_attempt_opened,
        },
      };
    },

    async readProof(sourceMessageId) {
      const { data, error } = await supabase
        .from('payment_proofs')
        .select(
          'id, created_at, capture_status, capture_error_code, capture_attempt_count, capture_max_attempts, capture_claimed_at, media_mime_type, media_byte_size, attempt_id, match_method, routing_exception',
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
        attempt_id: string | null;
        match_method: PaymentProofMatchMethod;
        routing_exception: PaymentProofRoutingException | null;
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
        attemptId: row.attempt_id,
        matchMethod: row.match_method,
        routingException: row.routing_exception,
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

    async readOrderSummary(proofId, options) {
      // Embed por la FK del comprobante: una sola ida, y el `order_id` que se
      // usa es el de la fila, no uno que traiga quien llama.
      //
      // `items:order_items` va ANIDADO dentro del embed del pedido: la cadena
      // payment_proofs → orders → order_items se resuelve en la MISMA ida, así
      // que el detalle de productos no añade ni una consulta más al presupuesto
      // de la notificación (5D.9L.2). El alias y las columnas son los mismos
      // que usa `ORDER_SELECT` en las notificaciones de WhatsApp.
      const consulta = supabase
        .from('payment_proofs')
        .select(
          'order:orders ( order_number, customer_name, delivery_type, delivery_amount, total_amount, ' +
            'delivery_latitude, delivery_longitude, ' +
            'items:order_items ( product_name_snapshot, quantity, subtotal ) )',
        )
        .eq('id', proofId);

      // ── El techo de tiempo (5D.9L.2) ───────────────────────────────────────
      //
      // `abortSignal` y no un `Promise.race`: la carrera devolvería antes, pero
      // la petición seguiría viva por debajo, y con ella los reintentos del
      // cliente y su backoff. Lo que hay que cortar es el trabajo, no la espera.
      //
      // Y hay trabajo que cortar. postgrest-js reintenta los GET hasta tres
      // veces ante 503/520 y ante errores de red, con backoff exponencial
      // (1 s + 2 s + 4 s). Sin señal, esta consulta no tiene cota superior.
      // Con ella, el propio bucle de reintentos la respeta: el `sleep` la
      // escucha y un `AbortError` se propaga sin reintentar.
      const conTecho = options?.signal === undefined ? consulta : consulta.abortSignal(options.signal);

      const { data, error } = await conTecho.maybeSingle();

      if (error) throw new Error(`payment_proof_repo:order_summary_failed:${error.code ?? ''}`);
      if (data === null) return null;

      // Doble casteo por `unknown`: con el cliente sin genéricos, el parser de
      // tipos de supabase-js no resuelve un select anidado y devuelve
      // `GenericStringError`. Es un artefacto del tipado, no de la consulta —
      // que se fija literalmente en el test del repositorio.
      const pedido = firstOrder(
        (data as unknown as { order: unknown }).order as never,
      ) as unknown as {
        order_number: string;
        customer_name: string | null;
        delivery_type: DeliveryType;
        delivery_amount: number | null;
        total_amount: number | null;
        delivery_latitude?: unknown;
        delivery_longitude?: unknown;
        items?: unknown;
      } | null;

      // Sin pedido asociado: es un caso NORMAL (excepción de routing, ambiguo,
      // sin resolver), no un fallo. Quien llama lo cuenta como tal.
      if (pedido === null) return null;

      return {
        orderNumber: String(pedido.order_number ?? ''),
        customerName: pedido.customer_name ?? null,
        deliveryType: pedido.delivery_type,
        deliveryAmount: Number(pedido.delivery_amount ?? 0),
        totalAmount: Number(pedido.total_amount ?? 0),
        // `double precision` llega como número JSON; lo que no lo sea se
        // descarta aquí y el aviso sale sin la línea de ubicación.
        deliveryLatitude: typeof pedido.delivery_latitude === 'number' ? pedido.delivery_latitude : null,
        deliveryLongitude:
          typeof pedido.delivery_longitude === 'number' ? pedido.delivery_longitude : null,
        items: toProofItems(pedido.items),
      };
    },
  };
}
