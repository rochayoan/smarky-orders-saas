import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { getPaymentProofStream } from '@/lib/storage/payment-proof-storage';
import {
  toExceptionProofView,
  toUnassignedProofView,
  type ExceptionProofView,
  type RawExceptionProofRow,
  type RawProofRow,
  type RawUnassignedProofRow,
  type UnassignedProofView,
} from './proof-view';
import type { RawAttemptRow } from './attempt-view';
import type { AttemptReviewPort } from './attempt-review';
import type { PaymentProofReviewStatus } from '@/types/database';
import {
  isAssignable,
  type AssignmentCandidate,
  type ProofAssignmentPort,
} from './proof-assignment';
import {
  createSupabasePaymentProofRepository,
  structuralBounds,
} from '@/lib/payment-proof/repository';
import { structuralCandidates } from '@/lib/payment-proof/association';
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
  // `attempt_id` decide EN QUÉ TARJETA se pinta el archivo, y `routing_
  // exception` explica por qué no hay tarjeta. Son los dos únicos campos que
  // 5D.9J añade a esta lista: ninguna columna sensible entra con ellos.
  'review_status,reviewed_at,attempt_id,routing_exception,duplicate_of_id';

/** Columnas de `payment_attempts` que alimentan `AttemptView`. Nada más. */
export const ATTEMPT_VIEW_COLUMNS = 'id,opened_at,opened_as,review_status,reviewed_at';

/** La bandeja necesita además el teléfono, que se enmascara al mapear. */
const UNASSIGNED_COLUMNS = `${PROOF_VIEW_COLUMNS},customer_phone`;

/**
 * Columnas para servir el archivo. `storage_key` aparece AQUÍ y solo aquí, y
 * viaja hasta `getPaymentProofStream`. No entra en ninguna respuesta HTTP.
 */
const PROOF_FILE_COLUMNS = 'capture_status,storage_key,storage_expires_at,media_mime_type';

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
  /** Bandeja de EXCEPCIONES (5D.9J). Ver `listExceptions`. */
  listExceptions(now: number): Promise<ExceptionProofView[]>;
}

/**
 * Cuántas excepciones de routing se muestran.
 *
 * Igual que la bandeja de sin asignar y por el mismo motivo: si alguna vez
 * hubiera más de veinte casos financieros excepcionales a la vez, el problema
 * que hay que resolver no es la paginación.
 */
export const EXCEPTION_TRAY_LIMIT = 20;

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

    /**
     * BANDEJA DE EXCEPCIONES (5D.9J): todo lo que tiene `routing_exception`.
     *
     * ── Por qué existe ────────────────────────────────────────────────────
     *
     * Una excepción de routing es un comprobante que SÍ se guardó y que a
     * propósito NO generó tarea de cobro. Sin esta lista, el archivo quedaría
     * en la base y en R2 sin que nadie lo viera nunca: un pago invisible. Es
     * exactamente el caso que 5D.9J existe para impedir, y por eso la lista es
     * requisito del primer deploy y no una mejora posterior.
     *
     * El filtro es UNO y estructural —`routing_exception is not null`— y no una
     * enumeración de tipos: si mañana se añadiera un motivo nuevo al dominio,
     * aparecería aquí solo, sin que nadie tenga que acordarse. Una lista de
     * casos habría dejado el motivo nuevo invisible justo el día que se
     * estrena.
     *
     * El `order_number` se resuelve en una SEGUNDA consulta y solo para los que
     * tienen pedido: `payment_proofs` no tiene ninguna columna con el número, y
     * el UUID no puede salir hacia el navegador.
     */
    async listExceptions(now) {
      const { data, error } = await client
        .from('payment_proofs')
        .select(`${UNASSIGNED_COLUMNS},order_id`)
        .not('routing_exception', 'is', null)
        .order('received_at', { ascending: false })
        .limit(EXCEPTION_TRAY_LIMIT);

      if (error) throw new Error('exceptions_lookup_failed');

      const filas = (data ?? []) as unknown as Array<
        RawUnassignedProofRow & { order_id: string | null }
      >;

      const pedidoIds = [...new Set(filas.map((f) => f.order_id).filter((id): id is string => id !== null))];

      const numeros = new Map<string, string>();
      if (pedidoIds.length > 0) {
        const { data: pedidos, error: errorPedidos } = await client
          .from('orders')
          .select('id,order_number')
          .in('id', pedidoIds);

        if (errorPedidos) throw new Error('exceptions_orders_failed');
        for (const p of (pedidos ?? []) as Array<{ id: string; order_number: string }>) {
          numeros.set(p.id, p.order_number);
        }
      }

      return filas.map((fila) => {
        const { order_id, ...resto } = fila;
        const row: RawExceptionProofRow = {
          ...resto,
          // `null` cuando el routing no supo de qué pedido es, y ese `null`
          // llega intacto hasta la pantalla: no se sustituye por un candidato
          // «probable». Ver `toExceptionProofView`.
          order_number: order_id === null ? null : numeros.get(order_id) ?? null,
        };
        return toExceptionProofView(row, now);
      });
    },
  };
}

/**
 * Puerto de DECISIÓN SOBRE EL INTENTO (5D.9J). Sustituye al CAS de 5D.8 sobre
 * `payment_proofs`, que ya no existe.
 *
 * Por qué RPC y no `.update()`: PostgREST abre una transacción por llamada HTTP
 * y la suelta al terminar, así que un CAS desde JavaScript no puede ni capturar
 * el 23505 del índice vivo ni devolver el teléfono de la fila que ganó sin
 * abrir una ventana entre la escritura y la lectura. `decide_payment_attempt`
 * (0022) hace las dos cosas dentro de la misma transacción.
 *
 * La RPC nunca lanza por una carrera: las carreras vuelven como desenlace
 * tipado. Lo único que puede lanzar aquí es un fallo de transporte, y entonces
 * la Server Action responde `error` sin tocar nada.
 */
export function createSupabaseAttemptReviewPort(
  client: SupabaseClient = getSupabaseAdmin(),
): AttemptReviewPort {
  return {
    async decide({ attemptId, decision, reviewedAt }) {
      const { data, error } = await client.rpc('decide_payment_attempt', {
        p_attempt_id: attemptId,
        p_decision: decision,
        p_reviewed_at: reviewedAt,
      });

      // El mensaje se traga a propósito: el detalle de PostgREST no tiene por
      // qué existir fuera de aquí.
      if (error) throw new Error('attempt_decide_failed');

      const r = (data ?? {}) as {
        outcome?: string;
        customer_phone?: string | null;
        review_status?: string | null;
        reviewed_at?: string | null;
      };

      switch (r.outcome) {
        case 'won':
          // `customer_phone` sale de la fila que ESTE CAS ganó. Es server-only:
          // llega hasta el notificador y no entra en ningún valor de retorno
          // que vea el navegador.
          return {
            outcome: 'won',
            customerPhone: r.customer_phone ?? '',
            reviewedAt: r.reviewed_at ?? reviewedAt,
          };
        case 'repeated':
          return {
            outcome: 'repeated',
            reviewStatus: (r.review_status === 'accepted' ? 'accepted' : 'rejected'),
            reviewedAt: r.reviewed_at ?? null,
          };
        case 'not_found':
          return { outcome: 'not_found' };
        case 'already_settled':
          return { outcome: 'already_settled' };
        default:
          // `conflict` y cualquier cosa que no reconozcamos. Fail-closed: se
          // trata como conflicto y se enseña el estado vigente, nunca se
          // reintenta ni se asume que la decisión se aplicó.
          return {
            outcome: 'conflict',
            reviewStatus: (r.review_status ?? null) as PaymentProofReviewStatus | null,
          };
      }
    },
  };
}

/**
 * Los intentos de pago de un pedido, del más reciente al más antiguo.
 *
 * Va en el mismo `Promise.all` de `getDetail` que los comprobantes: son la
 * misma pregunta partida en dos tablas, y pedirlas en serie dejaría el panel
 * esperando dos veces por algo que se puede resolver a la vez.
 */
export async function selectAttemptsForOrder(
  client: SupabaseClient,
  orderId: string,
): Promise<RawAttemptRow[]> {
  const { data, error } = await client
    .from('payment_attempts')
    .select(ATTEMPT_VIEW_COLUMNS)
    .eq('order_id', orderId)
    .order('opened_at', { ascending: false });

  if (error) throw new Error('order_attempts_failed');
  return (data ?? []) as unknown as RawAttemptRow[];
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
 * Qué pedidos de ESTA página tienen un pago POR DECIDIR (5D.8, rehecho en 5D.9J).
 *
 * ── Cambió la tabla, y con ella la pregunta ────────────────────────────────
 *
 * Antes se preguntaba a `payment_proofs.review_status`, que contaba ARCHIVOS
 * pendientes. Tres fotos del mismo pago encendían el chip tres veces sobre un
 * pedido que solo tiene una decisión que tomar — y peor: tras el corte esa
 * columna deja de recibir escrituras, así que un pago ya aceptado en
 * `payment_attempts` habría seguido encendiendo el chip para siempre.
 *
 * Ahora se pregunta a `payment_attempts`, que es donde vive la autoridad. Un
 * pedido enciende el chip si tiene un EPISODIO abierto: ni más de una vez, ni
 * después de decidirlo.
 *
 * UNA consulta por página, no una por pedido: mismo patrón que el `.in()` de
 * `order_items` y `order_notifications` con el que comparte el `Promise.all` de
 * `listOrders`.
 *
 * Devuelve un conjunto de `order_id` y NADA más. Al navegador solo llega un
 * booleano derivado de aquí, y lo que no se selecciona no se puede filtrar mal
 * más adelante.
 */
export async function selectOrderIdsWithPendingReview(
  client: SupabaseClient,
  orderIds: readonly string[],
): Promise<Set<string>> {
  if (orderIds.length === 0) return new Set();

  const { data, error } = await client
    .from('payment_attempts')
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

/**
 * Puerto de ASIGNACIÓN MANUAL (5D.9I). La segunda —y última— escritura del
 * dashboard sobre `payment_proofs`, y la única que pasa por una RPC.
 *
 * Por qué RPC y no `.update()`: la pregunta «¿sigue siendo este pedido un
 * candidato válido?» necesita mirar `orders`, `order_notifications` y
 * `payment_proofs` a la vez, y PostgREST no puede meter eso en el WHERE de un
 * UPDATE. Sin la transacción habría que leer primero y escribir después,
 * dejando un hueco en el que el pedido puede ser cancelado o recibir un pago
 * assigned. `assign_payment_proof_to_order_v2` de 0022 cierra ese hueco, y
 * además abre el episodio de pago en la misma transacción: asignar sin abrirlo
 * dejaría un comprobante con pedido y sin tarea, que es justo el pago invisible
 * que 5D.9J persigue.
 *
 * El teléfono del comprobante se usa AQUÍ DENTRO para reconstruir los
 * candidatos y no sale: `CandidateLoad` no lo transporta.
 */
export function createSupabaseProofAssignmentPort(
  client: SupabaseClient = getSupabaseAdmin(),
): ProofAssignmentPort {
  return {
    async loadCandidates(proofId) {
      const { data, error } = await client
        .from('payment_proofs')
        .select(
          'id,customer_phone,received_at,match_method,review_status,order_id,' +
            'attempt_id,routing_exception',
        )
        .eq('id', proofId)
        .maybeSingle();

      if (error) throw new Error('proof_assign_lookup_failed');
      if (data === null) return null;

      const fila = data as unknown as {
        customer_phone: string;
        received_at: string;
        match_method: string;
        review_status: string;
        order_id: string | null;
        attempt_id: string | null;
        routing_exception: string | null;
      };

      const receivedAt = new Date(fila.received_at);
      const { lower, upper } = structuralBounds(receivedAt);

      // El número del pedido que ya consta, si consta. Hace falta en las DOS
      // ramas: para explicar un conflicto, y porque una excepción puede llevar
      // pedido y seguir siendo asignable.
      let orderNumber: string | null = null;
      if (fila.order_id !== null) {
        const { data: pedido } = await client
          .from('orders')
          .select('order_number')
          .eq('id', fila.order_id)
          .maybeSingle();
        orderNumber = (pedido as { order_number: string } | null)?.order_number ?? null;
      }

      const current = {
        matchMethod: fila.match_method,
        reviewStatus: fila.review_status,
        orderId: fila.order_id,
        orderNumber,
        attemptId: fila.attempt_id,
        routingException: fila.routing_exception,
      };
      const vacio = {
        current,
        confirmationFrom: lower,
        confirmationTo: upper,
        candidates: [],
      };

      // Ya adjudicado: no hay nada que elegir y ni siquiera se pagan las
      // consultas de candidatos. La guarda mira `attemptId`, NO `orderId` — una
      // excepción de routing puede llevar pedido sin llevar episodio, y ésa sí
      // se puede asignar.
      if (!isAssignable(current)) return vacio;

      // ── Reconstrucción con EL RELOJ DEL COMPROBANTE ─────────────────────────
      //
      // `receivedAt` sale de la fila, nunca de `Date.now()`. Con el reloj de
      // ahora, un comprobante de anteayer se quedaría sin candidatos por
      // caducidad de la ventana y la bandeja sería una trampa sin salida.
      //
      // `contextMessageId: null` a propósito, también para las excepciones. En
      // un `ambiguous` es que no hubo respuesta al QR. En un `signal_conflict`
      // o un `payment_already_accepted` SÍ la hubo, y precisamente por eso no
      // se vuelve a usar: rehacer el nivel 1 devolvería el mismo pedido que ya
      // se descartó, y lo que esta persona necesita es la lista completa de
      // pedidos plausibles para elegir ella. Así la consulta A del repositorio
      // ni se ejecuta.
      const repo = createSupabasePaymentProofRepository(client);
      const encontrados = await repo.findOrderCandidates({
        customerPhone: fila.customer_phone,
        contextMessageId: null,
        receivedAt,
      });

      // El MISMO predicado que produjo el `ambiguous`. Aquí no se reescribe
      // ninguna regla: si un pedido fue cancelado, entregado o ya tiene un pago
      // aceptado, desaparece de la lista. Fail-closed.
      const vivos = structuralCandidates({
        customerPhone: fila.customer_phone,
        contextMessageId: null,
        receivedAt,
        orders: encontrados,
      });

      if (vivos.length === 0) return vacio;

      // Solo ahora se piden los datos de PRESENTACIÓN, y solo de los que
      // sobrevivieron: número, total y nada más. Ni teléfono, ni WAMID de la
      // notificación, ni columnas internas.
      const { data: pedidos, error: errorPedidos } = await client
        .from('orders')
        .select('id,order_number,total_amount')
        .in(
          'id',
          vivos.map((c) => c.orderId),
        );

      if (errorPedidos) throw new Error('proof_assign_orders_failed');

      const porId = new Map(
        ((pedidos ?? []) as unknown as Array<{
          id: string;
          order_number: string;
          total_amount: number | string;
        }>).map((p) => [p.id, p]),
      );

      const candidates: AssignmentCandidate[] = [];
      for (const c of vivos) {
        const p = porId.get(c.orderId);
        // Sin fila de pedido no se puede enseñar nada reconocible. Antes que
        // ofrecer un botón con un UUID, se omite.
        if (p === undefined || c.confirmationSentAt === null) continue;
        candidates.push({
          orderId: c.orderId,
          orderNumber: p.order_number,
          totalAmount: Number(p.total_amount),
          confirmationSentAt: c.confirmationSentAt.toISOString(),
        });
      }

      // Más reciente primero: es el orden en que la persona los reconoce.
      candidates.sort((a, b) => b.confirmationSentAt.localeCompare(a.confirmationSentAt));

      return { current, confirmationFrom: lower, confirmationTo: upper, candidates };
    },

    async assign({ proofId, orderId, confirmationFrom, confirmationTo }) {
      // `_v2` (0022), NUNCA la de 0019. La diferencia no es de nombre: ésta
      // crea o reutiliza el `payment_attempt` en la misma transacción, así que
      // no puede quedar un comprobante con pedido y sin tarea de cobro.
      //
      // Los límites los calcula el servidor a partir de `received_at`. NUNCA
      // llegan del navegador: son la política de 24 h, y dejar que el cliente
      // la propusiera sería dejarle ensanchar la ventana a su gusto.
      const { data, error } = await client.rpc('assign_payment_proof_to_order_v2', {
        p_proof_id: proofId,
        p_order_id: orderId,
        p_confirmation_from: confirmationFrom.toISOString(),
        p_confirmation_to: confirmationTo.toISOString(),
      });

      if (error) throw new Error('proof_assign_failed');

      const r = (data ?? {}) as { outcome?: string; attempt_id?: string | null };

      switch (r.outcome) {
        case 'assigned':
          return { assigned: true, attemptId: r.attempt_id ?? '' };
        case 'already_settled':
          return { assigned: false, reason: 'already_settled' };
        case 'not_a_candidate':
          return { assigned: false, reason: 'not_candidate' };
        case 'not_found':
          return { assigned: false, reason: 'not_found' };
        default:
          // `already_assigned` y cualquier cosa que no reconozcamos. Fail-closed:
          // se trata como «ya está adjudicado» y la pantalla se recarga, nunca
          // se reintenta ni se asume que la asignación se aplicó.
          return { assigned: false, reason: 'already_assigned' };
      }
    },
  };
}
