/**
 * Sanitización y presentación de COMPROBANTES DE PAGO — módulo PURO (5D.6).
 *
 * Hermano de `order-view.ts` y con el mismo encargo: una fila de
 * `payment_proofs` tiene 48 columnas y casi ninguna puede salir del servidor.
 * Aquí se decide, en un único sitio, qué ve el navegador.
 *
 * ── Lo que NUNCA cruza esta frontera ────────────────────────────────────────
 *
 *   storage_key · storage_namespace · storage_provider
 *   source_message_id (WAMID) · context_message_id · media_id · media_sha256
 *   capture_error_code · capture_attempt_count · capture_claimed_at
 *   capture_max_attempts
 *   analysis_* (los diez campos)
 *   order_id (UUID) · media_filename
 *
 * No es una lista de buenas intenciones: `proof-view.test.ts` construye una fila
 * con TODOS esos campos rellenos con valores centinela y comprueba que ninguno
 * aparece en el JSON de la vista.
 *
 * ── `media_filename` se queda fuera a propósito ─────────────────────────────
 *
 * Y no solo por seguridad de cabeceras. En una pantalla donde una persona decide
 * si un pago es válido, un archivo llamado `PAGO-CONFIRMADO-BCP.pdf` es
 * exactamente la clase de pista que no debería pesar en esa decisión. React lo
 * escaparía, así que no es XSS: es influencia. Que se juzgue el comprobante.
 *
 * ── `proofId` SÍ sale, y es la única excepción ──────────────────────────────
 *
 * El dashboard identifica pedidos por `order_number`, nunca por UUID. Un
 * comprobante no tiene equivalente: los de la bandeja no pertenecen a ningún
 * pedido, así que no hay número al que colgarlos. `proofId` es el handle, y es
 * SOLO un handle: la autorización es la cookie de sesión, verificada antes de
 * mirar siquiera el parámetro. Esta excepción no se extiende a `order_id` ni a
 * ningún otro identificador interno.
 */
import type {
  PaymentProofContentType,
  PaymentProofMatchMethod,
  PaymentProofReviewStatus,
} from '@/types/database';
import { maskPhone } from '@/lib/phone';
import type { ReviewDecision } from './proof-review';

/**
 * MIME que el panel sabe servir. Es LA MISMA lista cerrada de
 * `storage/object-key.ts`, replicada aquí a propósito y no importada.
 *
 * Aquella decide qué se GUARDA como evidencia; esta decide qué se SIRVE a un
 * navegador. Hoy coinciden, pero son decisiones distintas: si mañana se
 * admitiera un formato nuevo para almacenar, no debería empezar a servirse solo
 * por herencia. Un test comprueba que no se separen sin que nadie se entere.
 *
 * SVG no está, y no va a estar: es un documento ejecutable disfrazado de imagen.
 */
export const PROOF_SERVE_MIME_EXTENSIONS: Readonly<Record<string, string>> = Object.freeze({
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'application/pdf': 'pdf',
});

/** Estado de VISUALIZACIÓN del archivo. Derivado, nunca almacenado. */
export type ProofAvailability =
  /** El archivo está en R2 y todavía no ha caducado. */
  | 'available'
  /** La captura sigue en curso. Aún no hay nada que mirar. */
  | 'pending'
  /** Estuvo, y la Lifecycle Rule de R2 se lo llevó. */
  | 'expired'
  /** La captura falló: nunca llegó a haber archivo. */
  | 'unavailable';

/** Columnas de `payment_proofs` que la vista necesita. NADA más se selecciona. */
export interface RawProofRow {
  id: string;
  received_at: string;
  content_type: string;
  media_mime_type: string | null;
  media_byte_size: number | null;
  match_method: string;
  candidate_count: number;
  capture_status: string;
  storage_expires_at: string | null;
  review_status: string;
  reviewed_at: string | null;
}

/** Fila de la bandeja: lo mismo más el teléfono, que se enmascara al mapear. */
export interface RawUnassignedProofRow extends RawProofRow {
  customer_phone: string | null;
}

export interface ProofView {
  /** Handle estable. NO es autorización. */
  proofId: string;
  receivedAt: string;
  /** Tipo del MENSAJE de WhatsApp, no del archivo. Ver `isPreviewableImage`. */
  contentType: PaymentProofContentType;
  /** `null` si el MIME guardado no está en la lista que sabemos servir. */
  mimeType: string | null;
  byteSize: number | null;
  matchMethod: PaymentProofMatchMethod;
  candidateCount: number;
  availability: ProofAvailability;
  /** Solo cuando `availability === 'available'`. */
  expiresAt: string | null;
  reviewStatus: PaymentProofReviewStatus;
  reviewedAt: string | null;
}

export interface UnassignedProofView extends ProofView {
  /** `*******4203`. El número completo NO sale del servidor. */
  customerPhoneMasked: string;
}

/**
 * ¿Este comprobante se puede previsualizar como imagen?
 *
 * Manda el MIME, NUNCA `contentType`. Un comprobante puede llegar como
 * `type='document'` con `mime_type='image/jpeg'` —enviar una foto como archivo
 * adjunto es normal en WhatsApp— y sigue siendo una imagen perfectamente
 * previsualizable. Decidir por `contentType` la escondería detrás de un icono de
 * documento.
 */
export function isPreviewableImage(mimeType: string | null): boolean {
  return mimeType !== null && mimeType !== 'application/pdf' && mimeType in PROOF_SERVE_MIME_EXTENSIONS;
}

/** ¿Es un MIME que sabemos servir? Lista blanca cerrada, fail-closed. */
export function isServeableProofMime(mimeType: string | null | undefined): boolean {
  return typeof mimeType === 'string' && mimeType in PROOF_SERVE_MIME_EXTENSIONS;
}

/** Extensión del MIME, o `null` si no está en la lista. */
export function proofServeExtension(mimeType: string | null | undefined): string | null {
  if (typeof mimeType !== 'string') return null;
  return PROOF_SERVE_MIME_EXTENSIONS[mimeType] ?? null;
}

/**
 * Estado de visualización, con el reloj ACTUAL.
 *
 * Aquí sí corresponde `now`, y conviene no confundirlo con `receivedAt`: aquel
 * es tiempo de EVENTO y decide una asociación histórica que no debe cambiar
 * nunca; este es tiempo OPERATIVO y responde «¿puedo enseñar el archivo en este
 * momento?», que por definición depende del momento.
 */
export function proofAvailability(
  captureStatus: string,
  storageExpiresAt: string | null,
  now: number,
): ProofAvailability {
  if (captureStatus === 'capturing') return 'pending';
  if (captureStatus !== 'stored') return 'unavailable';

  // `stored` sin caducidad no debería existir —0017 obliga a que los cinco
  // campos de storage vayan juntos—, pero si ocurriera, decir «disponible» sería
  // prometer algo que no se puede comprobar.
  if (storageExpiresAt === null) return 'unavailable';

  const vence = Date.parse(storageExpiresAt);
  if (!Number.isFinite(vence)) return 'unavailable';

  return vence > now ? 'available' : 'expired';
}

/** Convierte una fila cruda en la vista. Es LA frontera: nada más la cruza. */
export function toProofView(row: RawProofRow, now: number): ProofView {
  const availability = proofAvailability(row.capture_status, row.storage_expires_at, now);
  const mime = isServeableProofMime(row.media_mime_type) ? row.media_mime_type : null;

  return {
    proofId: row.id,
    receivedAt: row.received_at,
    contentType: row.content_type as PaymentProofContentType,
    mimeType: mime,
    byteSize: row.media_byte_size,
    matchMethod: row.match_method as PaymentProofMatchMethod,
    candidateCount: row.candidate_count,
    availability,
    // La caducidad solo significa algo mientras el archivo esté: enseñarla en un
    // comprobante ya expirado sería una fecha que no responde a nada.
    expiresAt: availability === 'available' ? row.storage_expires_at : null,
    reviewStatus: row.review_status as PaymentProofReviewStatus,
    reviewedAt: row.reviewed_at,
  };
}

export function toUnassignedProofView(row: RawUnassignedProofRow, now: number): UnassignedProofView {
  return {
    ...toProofView(row, now),
    // El encargado necesita algo con lo que cotejar contra un pedido. Cuatro
    // dígitos bastan para eso y no son una exportación de la agenda.
    customerPhoneMasked: maskPhone(row.customer_phone),
  };
}

/**
 * Orden de presentación: el más reciente primero.
 *
 * La consulta ya pide `received_at desc`, así que esto es redundante — y aun
 * así se hace, porque el orden es una decisión de presentación y depender de que
 * un `ORDER BY` sobreviva a cada refactor de la consulta es depender de algo que
 * no se ve desde aquí. Copia el array: no muta la entrada.
 */
export function sortProofsByReceivedAtDesc<T extends { receivedAt: string }>(
  proofs: readonly T[],
): T[] {
  return [...proofs].sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
}

/** Texto operativo de cada estado. Sin jerga y sin detalles internos. */
export const PROOF_AVAILABILITY_MESSAGE: Readonly<Record<ProofAvailability, string>> = Object.freeze(
  {
    available: '',
    pending: 'El comprobante se está guardando.',
    // Los 30 días son la retención por defecto; el texto es el que pidió
    // operaciones y no se calcula desde la configuración a propósito: si alguien
    // cambia `PAYMENT_PROOF_RETENTION_DAYS` querrá revisar también esta frase.
    expired: 'El comprobante ya no está disponible.\nLos archivos se conservan durante 30 días.',
    unavailable: 'No se pudo guardar el comprobante.',
  },
);

/** Cómo se vinculó el comprobante con el pedido, en lenguaje de persona. */
export const PROOF_MATCH_LABEL: Readonly<Record<PaymentProofMatchMethod, string>> = Object.freeze({
  reply_to_qr: 'Vinculado por respuesta al QR',
  single_open_qr_order: 'Vinculado por pedido único abierto',
  ambiguous: 'Sin asignar',
  // 0019. Se dice que fue una persona: quien mire este pedido mañana tiene que
  // poder distinguir lo que dedujo el sistema de lo que decidió alguien.
  manual: 'Asignado manualmente',
});

/**
 * El objeto no está en R2 pero, según nuestra propia metadata, todavía no debía
 * haber caducado.
 *
 * Para quien mira es el mismo hecho —no hay archivo— pero la causa es OTRA, y
 * por eso el texto es otro: añadir «se conservan durante 30 días» sería explicar
 * la ausencia con una regla que, según nuestros datos, aún no se ha cumplido.
 * Puede ser una lifecycle rule inesperada, un borrado externo o una
 * inconsistencia del almacenamiento, y ninguna de esas cosas se aclara diciendo
 * que pasó el plazo.
 */
export const PROOF_MISSING_UNEXPECTED_MESSAGE = 'El comprobante ya no está disponible.';

/** Texto cuando el MIME guardado no es de los que sabemos servir. */
export const PROOF_UNSUPPORTED_MESSAGE = 'Este archivo no se puede mostrar.';

/** Etiqueta corta del tipo de archivo, para la bandeja. */
export function proofKindLabel(mimeType: string | null): string {
  if (mimeType === 'application/pdf') return 'PDF';
  if (isPreviewableImage(mimeType)) return 'Imagen';
  return 'Archivo';
}

/**
 * Qué dibuja el panel para un comprobante. Decisión PURA, fuera del componente,
 * para poder probarla de verdad: el entorno de test no tiene DOM.
 */
export type ProofDisplay =
  | { kind: 'image' }
  | { kind: 'pdf' }
  | { kind: 'message'; text: string };

export function proofDisplay(proof: Pick<ProofView, 'availability' | 'mimeType'>): ProofDisplay {
  if (proof.availability !== 'available') {
    return { kind: 'message', text: PROOF_AVAILABILITY_MESSAGE[proof.availability] };
  }
  // Disponible pero con un MIME que no servimos: no se ofrece enlace, porque el
  // endpoint respondería 415 y el operador se llevaría un texto de error en vez
  // de una explicación.
  if (proof.mimeType === null) return { kind: 'message', text: PROOF_UNSUPPORTED_MESSAGE };
  if (proof.mimeType === 'application/pdf') return { kind: 'pdf' };
  return { kind: 'image' };
}

/**
 * URL del archivo. Un handle en el query string y nada más: la sesión es lo que
 * autoriza, y el servidor la comprueba antes de mirar este parámetro.
 */
export function proofFileUrl(proofId: string, attempt = 0): string {
  const base = `/api/dashboard/proofs/file?id=${encodeURIComponent(proofId)}`;
  // Un `<img>` que ya falló puede quedar cacheado como roto en algunos
  // navegadores pese a `no-store`. El contador fuerza una petición nueva; el
  // endpoint ignora cualquier parámetro que no sea `id`.
  return attempt > 0 ? `${base}&r=${attempt}` : base;
}

/**
 * Qué se enseña cuando la imagen falla EN EL NAVEGADOR.
 *
 * Hace falta porque hay una carrera real: la base puede decir «disponible» al
 * abrir el pedido y el objeto desaparecer antes de que el `<img>` lo pida.
 *
 * ── Y por qué NO afirma que expiró ──────────────────────────────────────────
 *
 * Porque no lo sabemos. El evento `error` de un `<img>` no entrega el status
 * HTTP: se dispara igual con un 410, con un 503, con un corte de red, con una
 * petición cancelada al cerrar el panel o con una respuesta que el navegador no
 * sabe pintar. Afirmar «se conservan durante 30 días» ahí sería explicar con una
 * causa concreta una señal que no distingue ninguna.
 *
 * Averiguarlo tampoco sale gratis: haría falta pedir el archivo por `fetch` SOLO
 * para leer el status, y eso renuncia al renderizado nativo y al streaming. Se
 * prefiere un texto honesto y una forma de reintentar — y quien reintenta
 * abriendo el enlace recibe del servidor el motivo de verdad.
 */
export const PROOF_RUNTIME_FALLBACK_MESSAGE =
  'No se pudo cargar el comprobante.\nIntenta abrirlo nuevamente.';

/**
 * Estado de revisión. En 5D.6 es SOLO informativo: no hay botones, y confirmar o
 * rechazar sigue siendo 5D.8.
 */
export const PROOF_REVIEW_LABEL: Readonly<Record<PaymentProofReviewStatus, string>> = Object.freeze({
  pending_review: 'Pendiente de revisión',
  accepted: 'Pago confirmado',
  rejected: 'Comprobante rechazado',
});

// ── Revisión humana (5D.8) ──────────────────────────────────────────────────

export const PROOF_REVIEW_ACTION_LABEL: Readonly<Record<ReviewDecision, string>> = Object.freeze({
  accepted: 'Confirmar pago',
  rejected: 'Rechazar',
});

/**
 * La decisión NO se puede deshacer —no hay `reviewed_by` ni historial—, así que
 * las DOS piden confirmación. Rechazar tampoco es inocuo: no destruye el
 * archivo, pero sí gasta la única decisión que esa fila va a admitir nunca.
 */
export const PROOF_REVIEW_CONFIRM_PROMPT: Readonly<Record<ReviewDecision, string>> = Object.freeze({
  accepted: '¿Confirmar que revisaste el comprobante y el pago es correcto?',
  rejected: '¿Confirmar que deseas rechazar este comprobante?',
});

export const PROOF_REVIEW_CONFIRM_LABEL: Readonly<Record<ReviewDecision, string>> = Object.freeze({
  accepted: 'Sí, confirmar pago',
  rejected: 'Sí, rechazar',
});

/**
 * El pago SÍ quedó confirmado; lo que falló fue avisar al cliente. Decirlo
 * completo evita las dos lecturas equivocadas: que no se confirmó, y que el
 * cliente ya está enterado.
 */
export const PROOF_REVIEW_NOTICE_FAILED_MESSAGE =
  'Pago confirmado, pero no se pudo enviar el aviso por WhatsApp.\nAvísale tú al cliente.';

export const PROOF_REVIEW_ERROR_TEXT: Readonly<Record<string, string>> = Object.freeze({
  conflict: 'Otra persona ya revisó este comprobante. Se recargó su estado.',
  unassigned: 'Este comprobante no está asignado a ningún pedido.',
  not_found: 'Este comprobante ya no está disponible.',
  unauthorized: 'Tu sesión expiró. Vuelve a iniciar sesión.',
  invalid_decision: 'Acción no válida.',
  error: 'No se pudo registrar la revisión. Intenta de nuevo.',
});

/** ¿Se puede decidir sobre este comprobante? Solo lo pendiente y asignado. */
export function isProofReviewable(proof: Pick<ProofView, 'matchMethod' | 'reviewStatus'>): boolean {
  return proof.reviewStatus === 'pending_review' && proof.matchMethod !== 'ambiguous';
}
