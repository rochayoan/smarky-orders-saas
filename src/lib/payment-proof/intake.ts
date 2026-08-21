import type { ProvenanceMessage } from '@/lib/kapso/channel/provenance';
import { isPaymentProofMime } from '@/lib/storage/object-key';
import { resolveAssociation, type OrderCandidate } from './association';
import {
  isRetryableCaptureError,
  PaymentProofInProgressError,
  PaymentProofRetryableError,
} from './errors';
import type { ClaimedProof, PaymentProofRepository } from './repository';

/**
 * INTAKE DE COMPROBANTES (Fase 6D.2F.5D.5).
 *
 * La primera integración real: un mensaje entrante con un archivo se asocia a un
 * pedido, se reclama, se descarga y se guarda en R2. Todo lo demás —analizar,
 * mostrar, confirmar, avisar al cliente— es de fases posteriores.
 *
 * ── DOS RELOJES, Y NO SE PUEDEN MEZCLAR ─────────────────────────────────────
 *
 * Es la distinción que gobierna todo este módulo:
 *
 *   TIEMPO DE EVENTO      `receivedAt`, del proveedor. Decide la ASOCIACIÓN: la
 *                         ventana de 24 h y su tolerancia de desfase. Nunca
 *                         cambia, así que el mismo webhook procesado al
 *                         instante, a los 90 s por recovery o diez minutos
 *                         después produce el MISMO veredicto.
 *
 *   TIEMPO OPERATIVO      `clock()`, el reloj del proceso. Decide LIVENESS: si
 *                         un claim sigue vivo o quedó abandonado.
 *
 * Usar `receivedAt` para el lease sería un bug silencioso y permanente: como no
 * envejece, `capture_claimed_at + LEASE > receivedAt` seguiría siendo cierto a
 * las tres de la mañana del día siguiente, y una captura muerta no se
 * reclamaría JAMÁS. Y al revés, usar el reloj del proceso para la asociación
 * haría que una reentrega tardía asociara distinto que la primera entrega.
 *
 * ── Corre pase lo que pase con la IA ────────────────────────────────────────
 *
 * Esto es negocio, no conversación. Ni `AI_ENABLED`, ni `AI_ACCESS_MODE`, ni el
 * Conversation Guard, ni una pausa por takeover humano lo detienen: todos ésos
 * gobiernan si el AGENTE habla, y aquí no se le habla a nadie. El acuse al
 * cliente llega en 5D.8 y entonces sí habrá que decidir dónde encaja.
 */

/** Cuánto vale un claim de captura antes de considerarse abandonado. */
export const PAYMENT_PROOF_CAPTURE_LEASE_MS = 60_000;

/*
 * Está POR DEBAJO de `WEBHOOK_LEASE_SECONDS` (90 s) a propósito, y hay un test
 * que lo fija.
 *
 * Cuando el inbox durable reentrega una fila cuyo proceso murió, el claim de
 * captura ya tiene que ser reclamable. Si el lease de captura fuera el más
 * largo, la reentrega encontraría un `capturing` todavía «fresco», no haría
 * nada, y el trabajo esperaría a una reentrega posterior que quizá no llegue.
 *
 * Y está por encima de la captura más lenta realista: descarga (8 s) más PUT
 * (15 s), con los dos intentos del SDK, no pasa de ~40 s.
 */

export type IntakeOutcome =
  /** Guardado en R2 y la fila lo dice. */
  | { result: 'captured'; proofId: string; matchMethod: string }
  /** No era un archivo que podamos tratar. Ninguna fila, ninguna descarga. */
  | { result: 'skipped'; reason: 'not_media' | 'unsupported_mime' | 'no_wamid' | 'no_match' }
  /** Una reentrega de algo ya guardado. Ni se descarga ni se sube otra vez. */
  | { result: 'already_captured'; proofId: string }
  /** Falló y no se reintenta: terminal por clase de error o por presupuesto. */
  | { result: 'failed'; proofId: string; errorCode: string; terminal: boolean }
  /** El claim se perdió: otro proceso lo relevó. NO se pisa su resultado. */
  | { result: 'lost_claim'; proofId: string };

/** Lo que el intake necesita del almacenamiento. Un puerto, para poder doblarlo. */
export interface PaymentProofStoragePort {
  /** `false` = faltan variables. Se comprueba ANTES de crear ninguna fila. */
  isConfigured(): boolean;
  put(input: {
    proofId: string;
    createdAt: string;
    mimeType: string;
    bytes: Uint8Array;
  }): Promise<
    | {
        ok: true;
        key: string;
        provider: string;
        namespace: string;
        storedAt: string;
        expiresAt: string;
      }
    | { ok: false; error: string }
  >;
}

/** Lo que el intake necesita de la descarga. */
export interface PaymentProofDownloadPort {
  download(input: {
    attachment: { transient: AttachmentRefs; facts: { mimeType: string | null } };
  }): Promise<{ ok: true; bytes: Uint8Array; mimeType: string } | { ok: false; error: string }>;
}

interface AttachmentRefs {
  kapsoMediaUrl: string | null;
  link: string | null;
  metaUrl: string | null;
}

export interface PaymentProofIntakeDeps {
  repository: PaymentProofRepository;
  storage: PaymentProofStoragePort;
  download: PaymentProofDownloadPort;
  /** Reloj OPERATIVO. Solo para el lease; jamás para la asociación. */
  clock: () => Date;
}

/** Vista unificada del adjunto, venga como imagen o como documento. */
interface Candidate {
  contentType: 'image' | 'document';
  facts: {
    mediaId: string | null;
    sha256: string | null;
    mimeType: string | null;
    byteSize: number | null;
    filename: string | null;
  };
  transient: AttachmentRefs;
}

/**
 * ¿Trae este mensaje un archivo que pueda ser un comprobante?
 *
 * Mira las DOS formas en que llega, porque son la misma foto: desde la galería
 * es `type='image'`, desde el explorador de archivos es `type='document'` aunque
 * el archivo sea un JPG. El `content_type` que se persiste registra CÓMO llegó,
 * no qué es — las dos cosas son ciertas y las dos hacen falta.
 */
export function paymentProofCandidate(message: ProvenanceMessage): Candidate | null {
  // Los dos adjuntos ya vienen parseados en la vista de procedencia, y SOLO en
  // entrantes: lo que mandamos nosotros no hay que descargarlo. Volver a
  // parsearlos aquí sería una segunda fuente de verdad sobre el mismo payload.
  const imagen = message.image ?? null;
  if (imagen !== null) {
    return { contentType: 'image', facts: imagen.facts, transient: imagen.transient };
  }

  const documento = message.document ?? null;
  if (documento !== null) {
    return { contentType: 'document', facts: documento.facts, transient: documento.transient };
  }

  return null;
}

/** El instante del proveedor, o `null` si no mandó uno interpretable. */
function eventTime(message: ProvenanceMessage): Date | null {
  if (message.messageTimestamp === null) return null;
  const fecha = new Date(message.messageTimestamp);
  return Number.isNaN(fecha.getTime()) ? null : fecha;
}

/** ¿El claim sigue vivo? Se mide con el reloj OPERATIVO, nunca con el del evento. */
function claimIsFresh(claimedAt: string | null, operationalNow: Date): boolean {
  if (claimedAt === null) return false;
  const desde = new Date(claimedAt).getTime();
  if (Number.isNaN(desde)) return false;
  return desde > operationalNow.getTime() - PAYMENT_PROOF_CAPTURE_LEASE_MS;
}

/**
 * Captura el comprobante de un mensaje entrante.
 *
 * Devuelve el desenlace, salvo cuando el fallo merece otra entrega: entonces
 * LANZA `PaymentProofRetryableError`, y el inbox durable (0016) reentrega con su
 * propio presupuesto. Ver la tabla en `errors.ts`.
 */
export async function capturePaymentProof(
  message: ProvenanceMessage,
  deps: PaymentProofIntakeDeps,
): Promise<IntakeOutcome> {
  const candidato = paymentProofCandidate(message);
  if (candidato === null) return { result: 'skipped', reason: 'not_media' };

  // Lo que el mensaje DECLARA se juzga antes de tocar nada: un audio o una hoja
  // de cálculo no son comprobantes, y rechazarlos aquí no gasta ni una fila ni
  // una petición. El tipo REAL se vuelve a comprobar al descargar.
  if (!isPaymentProofMime(candidato.facts.mimeType)) {
    return { result: 'skipped', reason: 'unsupported_mime' };
  }

  // Sin WAMID no hay claim posible: `source_message_id` ES la idempotencia.
  const wamid = message.providerMessageId;
  if (wamid === null) return { result: 'skipped', reason: 'no_wamid' };

  const receivedAt = eventTime(message);
  const candidatos: readonly OrderCandidate[] = await deps.repository.findOrderCandidates({
    customerPhone: message.customerPhone,
    contextMessageId: message.contextMessageId ?? null,
    receivedAt,
  });

  const asociacion = resolveAssociation({
    customerPhone: message.customerPhone,
    contextMessageId: message.contextMessageId ?? null,
    receivedAt,
    orders: candidatos,
  });

  // Ningún pedido lo reclama. No se crea fila, no se descarga y no se sube.
  if (asociacion.match === 'no_match') return { result: 'skipped', reason: 'no_match' };

  // ── El almacenamiento se comprueba AQUÍ: ya sabemos que vamos a capturar ──
  //
  // Lo más tarde posible, y justo antes del INSERT. Las dos cosas importan.
  //
  // Tarde, porque este puerto se invoca para TODO mensaje entrante. Comprobarlo
  // antes haría que unas variables de R2 mal puestas tumbaran el webhook de un
  // simple «hola»: un cliente sin respuesta por un subsistema que su mensaje ni
  // siquiera iba a tocar. Un texto, una ubicación o una foto que da `no_match`
  // salen por arriba sin preguntarle nada al almacenamiento.
  //
  // Y antes del INSERT, porque crear la fila la condenaría: nacería y moriría
  // `failed` sin que nadie pudiera hacer nada, y el archivo se perdería al
  // caducar sus URLs. Lanzando no queda rastro que limpiar, y si las variables
  // llegan dentro del presupuesto del inbox, la reentrega lo recupera sola.
  if (!deps.storage.isConfigured()) {
    throw new PaymentProofRetryableError('not_configured');
  }


  const operationalNow = deps.clock();

  // ── EL CLAIM. El UNIQUE de `source_message_id` es quien lo concede ────────
  const insertado = await deps.repository.insertClaim({
    sourceMessageId: wamid,
    customerPhone: message.customerPhone,
    contextMessageId: message.contextMessageId ?? null,
    orderId: asociacion.orderId,
    matchMethod: asociacion.match,
    candidateCount: asociacion.candidateCount,
    contentType: candidato.contentType,
    mediaId: candidato.facts.mediaId,
    mediaSha256: candidato.facts.sha256,
    mediaMimeType: candidato.facts.mimeType,
    mediaByteSize: candidato.facts.byteSize,
    mediaFilename: candidato.facts.filename,
    // `received_at` es tiempo de EVENTO. Sin instante del proveedor se usa el
    // operativo: la columna es `not null` y esta fila solo pudo llegar aquí por
    // el nivel 1, que no mira relojes. Queda constancia de CUÁNDO se supo.
    receivedAt: receivedAt ?? operationalNow,
    claimedAt: operationalNow,
  });

  if (insertado.ok) {
    return capturar(insertado.proof, candidato, deps);
  }

  // ── Ya había fila: es una reentrega ───────────────────────────────────────
  return reclamarYCapturar(wamid, candidato, deps, operationalNow);
}

/**
 * Decide qué hacer con una fila que ya existía.
 *
 * NUNCA reclama a ciegas por `capture_status='failed'`: hacen falta las tres
 * condiciones —estado, clase de error y presupuesto— y son independientes.
 */
async function reclamarYCapturar(
  wamid: string,
  candidato: Candidate,
  deps: PaymentProofIntakeDeps,
  operationalNow: Date,
): Promise<IntakeOutcome> {
  const fila = await deps.repository.readProof(wamid);
  // La fila existía hace un instante (el UNIQUE saltó) y ya no está. Alguien la
  // borró por fuera; no es nuestro caso de uso y no se inventa nada.
  if (fila === null) return { result: 'skipped', reason: 'no_match' };

  if (fila.captureStatus === 'stored') {
    return { result: 'already_captured', proofId: fila.proofId };
  }

  const presupuesto = fila.captureAttemptCount < fila.captureMaxAttempts;

  if (fila.captureStatus === 'capturing') {
    // Alguien vivo lo está haciendo. Que su lease siga vigente se mide con el
    // reloj OPERATIVO: es una pregunta sobre procesos, no sobre mensajes.
    if (claimIsFresh(fila.captureClaimedAt, operationalNow)) {
      // Se LANZA en vez de devolver un desenlace. Si el evento se resolviera
      // aqui, un claim cuyo dueno murio quedaria `capturing` PARA SIEMPRE en
      // cuanto venciera: ya no habria ningun evento que obligue a volver.
      throw new PaymentProofInProgressError();
    }
    if (!presupuesto) {
      return {
        result: 'failed',
        proofId: fila.proofId,
        errorCode: fila.captureErrorCode ?? 'transient',
        terminal: true,
      };
    }
  } else if (fila.captureStatus === 'failed') {
    if (!isRetryableCaptureError(fila.captureErrorCode)) {
      return {
        result: 'failed',
        proofId: fila.proofId,
        errorCode: fila.captureErrorCode ?? 'unavailable',
        terminal: true,
      };
    }
    if (!presupuesto) {
      return {
        result: 'failed',
        proofId: fila.proofId,
        errorCode: fila.captureErrorCode ?? 'transient',
        terminal: true,
      };
    }
  } else {
    // Estado desconocido: no se toca, y el evento tampoco se resuelve. Fail
    // closed en las dos direcciones.
    throw new PaymentProofInProgressError();
  }

  const reclamado = await deps.repository.reclaim({
    proofId: fila.proofId,
    attempt: fila.captureAttemptCount,
    claimedAt: operationalNow,
  });
  // Otro reclamador gano la carrera. Su intento esta en marcha: no se interfiere,
  // pero tampoco se da el evento por resuelto. Mismo motivo que arriba.
  if (!reclamado) throw new PaymentProofInProgressError();

  return capturar(
    {
      proofId: fila.proofId,
      createdAt: fila.createdAt,
      attempt: fila.captureAttemptCount + 1,
      maxAttempts: fila.captureMaxAttempts,
      mediaMimeType: fila.mediaMimeType,
      mediaByteSize: fila.mediaByteSize,
    },
    candidato,
    deps,
  );
}

/** Descarga, comprueba y sube. Cierra siempre con un CAS. */
async function capturar(
  proof: ClaimedProof,
  candidato: Candidate,
  deps: PaymentProofIntakeDeps,
): Promise<IntakeOutcome> {
  const descarga = await deps.download.download({
    attachment: { transient: candidato.transient, facts: { mimeType: candidato.facts.mimeType } },
  });

  if (!descarga.ok) return cerrarConFallo(proof, descarga.error, deps);

  // ── Los bytes REALES contra los que el proveedor declaró ──────────────────
  //
  // Un desajuste es casi siempre una transferencia truncada: `arrayBuffer()`
  // sobre un cuerpo cortado resuelve corto sin lanzar. Por eso es reintentable.
  // Si el proveedor no declaró tamaño no hay nada que comparar, y siguen
  // protegiendo el tope de 8 MB y el `Content-MD5` del PUT.
  if (proof.mediaByteSize !== null && descarga.bytes.byteLength !== proof.mediaByteSize) {
    return cerrarConFallo(proof, 'size_mismatch', deps);
  }

  const subida = await deps.storage.put({
    proofId: proof.proofId,
    createdAt: proof.createdAt,
    // El tipo REAL con el que se aceptó la descarga, no el declarado: es lo que
    // determina la extensión de la key y el `Content-Type` del objeto.
    mimeType: descarga.mimeType,
    bytes: descarga.bytes,
  });

  if (!subida.ok) return cerrarConFallo(proof, subida.error, deps);

  const guardado = await deps.repository.markStored({
    proofId: proof.proofId,
    attempt: proof.attempt,
    provider: subida.provider,
    namespace: subida.namespace,
    key: subida.key,
    storedAt: subida.storedAt,
    expiresAt: subida.expiresAt,
  });

  // CAS perdido: otro escritor nos relevó y ya cerró. El objeto que subimos es
  // el mismo (la key es determinística), así que no hay nada que arreglar.
  if (!guardado) return { result: 'lost_claim', proofId: proof.proofId };

  return { result: 'captured', proofId: proof.proofId, matchMethod: 'stored' };
}

/**
 * Cierra un intento fallido y decide si el inbox debe reentregar.
 *
 * El orden importa: PRIMERO el CAS, y solo si se gana se considera lanzar. Un
 * escritor rezagado que perdió el claim no puede hacer fallar el webhook cuando
 * otro ya terminó bien — sería convertir el éxito de otro en un 500 nuestro.
 */
async function cerrarConFallo(
  proof: ClaimedProof,
  errorCode: string,
  deps: PaymentProofIntakeDeps,
): Promise<IntakeOutcome> {
  const escrito = await deps.repository.markFailed({
    proofId: proof.proofId,
    attempt: proof.attempt,
    errorCode,
  });

  if (!escrito) return { result: 'lost_claim', proofId: proof.proofId };

  const reintentable = isRetryableCaptureError(errorCode);
  const quedaPresupuesto = proof.attempt < proof.maxAttempts;

  if (reintentable && quedaPresupuesto) {
    // El inbox durable reentregará, y la próxima pasada reclamará esta fila.
    throw new PaymentProofRetryableError(errorCode);
  }

  // Terminal por clase de error, o reintentable pero sin presupuesto. En los dos
  // casos NO se lanza: el evento se ha atendido, y volver a intentarlo solo
  // gastaría entregas para llegar a la misma conclusión.
  return { result: 'failed', proofId: proof.proofId, errorCode, terminal: !reintentable };
}
