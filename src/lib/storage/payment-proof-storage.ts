import 'server-only';
import { createHash } from 'node:crypto';
import {
  readPaymentProofStorageConfig,
  type PaymentProofStorageConfig,
} from './config';
import {
  buildPaymentProofKey,
  normalizePaymentProofMime,
  type BuildKeyError,
} from './object-key';
import {
  createR2Client,
  getObjectStream,
  headObject,
  putObject,
  type R2ErrorCode,
  type R2Sender,
} from './r2';

/**
 * ALMACENAMIENTO DE COMPROBANTES — server-only (Fase 6D.2F.5D.2).
 *
 * Aquí vive la POLÍTICA: qué MIME se aceptan, cuánto puede pesar un archivo, en
 * qué namespace entra y qué forma tiene su dirección. `./r2` no sabe nada de
 * esto; solo mueve bytes.
 *
 * Nada en este módulo conoce pedidos, teléfonos, WhatsApp ni el nombre del
 * negocio. El namespace entra por configuración, que es lo que permitirá
 * reutilizar el módulo con otro cliente sin tocar una línea.
 *
 * ── Falla cerrado y ANTES de la red ─────────────────────────────────────────
 *
 * Sin credenciales, con un MIME fuera de lista o con un archivo por encima del
 * tope, no se abre ninguna conexión: se devuelve el código y se acabó. Es el
 * mismo criterio de `alerts/telegram.ts`, y hay una prueba que comprueba que el
 * doble de red no se llamó ni una vez.
 *
 * ── Dos formas de leer, porque son dos necesidades distintas ────────────────
 *
 *   `getPaymentProofStream`  el panel operativo sirve el archivo al navegador.
 *                            No materializa nada: el flujo va tal cual a la
 *                            `Response`, así que un PDF grande no se carga en la
 *                            memoria de la función ni choca con el tope de
 *                            respuesta no-streaming de Vercel.
 *
 *   `getPaymentProofBytes`   el análisis necesita el archivo entero para
 *                            mandárselo al modelo. Junta el mismo flujo con un
 *                            PRESUPUESTO: si se pasa de 8 MB, corta y devuelve
 *                            `too_large` en vez de crecer sin límite.
 *
 * Un objeto que ya no está NO es un error del sistema: la Lifecycle Rule de R2
 * borra a los 30 días, así que `not_found` es un estado esperado y quien llame
 * tiene que saber pintarlo.
 */

/**
 * Tope por comprobante.
 *
 * Coincide con `MEDIA_MAX_BYTES` del puerto de media, pero se declara aparte a
 * propósito: aquella cifra acota lo que se le manda a mirar al modelo en un
 * turno, y esta lo que se guarda como evidencia. Que hoy sean el mismo número no
 * las convierte en la misma decisión, y acoplarlas haría que mover una moviera
 * la otra sin querer.
 *
 * No se expone por entorno, por el mismo motivo escrito en `agent/core/media.ts`:
 * una variable que nadie ha necesitado ajustar todavía es una variable que se
 * puede configurar mal en Production sin que ningún test lo note.
 */
export const PAYMENT_PROOF_MAX_BYTES = 8 * 1024 * 1024;

export type PaymentProofStorageError =
  /** Faltan credenciales o el namespace es inválido. NO se hace red. */
  | 'not_configured'
  /** MIME fuera de la lista blanca. NO se hace red. */
  | 'unsupported_mime'
  /** Por encima de `PAYMENT_PROOF_MAX_BYTES`. NO se hace red. */
  | 'too_large'
  /**
   * `proofId` o `createdAt` no permiten construir una key.
   *
   * Es el único código añadido respecto de la lista aprobada, y se gana el
   * sitio: separa «nuestro código pasó algo imposible» de «R2 dijo que no». Los
   * dos acabarían en `capture_error_code`, y son diagnósticos completamente
   * distintos — uno se arregla en el repositorio, el otro en Cloudflare.
   */
  | 'invalid_input'
  /** 401/403 de R2. */
  | 'unauthorized'
  /** El objeto no está. Esperado tras 30 días. */
  | 'not_found'
  /**
   * La key determinística YA EXISTE pero contiene OTRO contenido.
   *
   * No es un fallo de red ni de permisos: es una contradicción. Esa dirección
   * solo la puede ocupar este comprobante, así que si lo que hay dentro no
   * coincide, algo ajeno al flujo normal escribió ahí — un bug anterior, una
   * prueba manual, una escritura histórica incompleta, una operación externa
   * sobre el bucket.
   *
   * La captura NO se da por almacenada, el objeto NO se sobrescribe y el objeto
   * NO se borra. Pide diagnóstico humano, no un reintento automático.
   */
  | 'object_conflict'
  /** 5xx, timeout, red. */
  | 'transient'
  /** Respuesta que no cumple el contrato. */
  | 'invalid_response';

export type PaymentProofStorageResult<T> =
  | ({ ok: true } & T)
  | { ok: false; error: PaymentProofStorageError };

/** Puntos de inyección. En pruebas se pasan los dos y no se toca ni el entorno ni la red. */
export interface PaymentProofStorageDeps {
  config?: PaymentProofStorageConfig;
  sender?: R2Sender;
}

/**
 * Traduce un fallo del proveedor a un fallo del dominio.
 *
 * `precondition_failed` no debería llegar nunca: en el PUT se traduce a
 * `alreadyPresent`, y GET y HEAD no mandan condiciones. Si apareciera, sería que
 * el proveedor devolvió algo que su contrato no contempla — `invalid_response`,
 * que es exactamente eso. No se deja caer en el `default` de nada: un código sin
 * traducir sería un fallo que no significa nada en el sitio donde se lee.
 */
function fromR2(error: R2ErrorCode): PaymentProofStorageError {
  return error === 'precondition_failed' ? 'invalid_response' : error;
}

/** Un error de key es de configuración o de entrada, nunca de red. */
function fromKey(error: BuildKeyError): PaymentProofStorageError {
  if (error === 'unsupported_mime') return 'unsupported_mime';
  if (error === 'invalid_namespace') return 'not_configured';
  return 'invalid_input';
}

/**
 * Cliente cacheado por configuración.
 *
 * Construir un `S3Client` por llamada tiraría el pool de conexiones en cada
 * evento. La clave del caché incluye lo que define el destino —cuenta y
 * bucket— pero NO el secreto: una clave de caché acaba en memoria y en volcados,
 * y no hay ninguna razón para que un secreto viaje ahí.
 */
let cachedSender: { key: string; sender: R2Sender } | null = null;

function senderFor(config: PaymentProofStorageConfig): R2Sender {
  const key = `${config.r2.accountId}/${config.r2.bucket}/${config.r2.accessKeyId}`;
  if (cachedSender && cachedSender.key === key) return cachedSender.sender;

  const sender = createR2Client(config.r2);
  cachedSender = { key, sender };
  return sender;
}

/** Solo para pruebas: olvida el cliente cacheado. */
export function resetPaymentProofSenderCache(): void {
  cachedSender = null;
}

/** Config inyectada, o la del entorno. `null` = no configurado. */
function resolveConfig(deps?: PaymentProofStorageDeps): PaymentProofStorageConfig | null {
  return deps?.config ?? readPaymentProofStorageConfig();
}

export interface PutPaymentProofInput {
  /** `payment_proofs.id`. */
  proofId: string;
  /** `payment_proofs.created_at` — de la FILA, para que el reintento dé la misma key. */
  createdAt: string | Date;
  /** `payment_proofs.media_mime_type`. */
  mimeType: string;
  /** El archivo entero. Ya descargado y ya verificado por quien llama. */
  bytes: Uint8Array;
}

export interface PutPaymentProofSuccess {
  /** Lo que va a `payment_proofs.storage_key`. */
  key: string;
  /** Lo que va a `payment_proofs.storage_provider`. */
  provider: 'r2';
  /** Lo que va a `payment_proofs.storage_namespace`. */
  namespace: string;
  /** Lo que va a `payment_proofs.storage_stored_at`. */
  storedAt: string;
  /** Lo que va a `payment_proofs.storage_expires_at`. INFORMATIVO, no autoridad. */
  expiresAt: string;
  /** `true` = el objeto ya estaba y NO se sobrescribió. Sigue siendo éxito. */
  alreadyPresent: boolean;
}

/**
 * Guarda el archivo de un comprobante.
 *
 * Va con `If-None-Match: *`, así que un objeto ya presente no se toca. Esa es la
 * pieza que impide que un escritor rezagado —uno cuyo lease venció y al que otro
 * proceso ya relevó— sobrescriba el archivo del ganador.
 *
 * Pero un 412 NO se da por bueno sin mirar: que la key esté ocupada prueba que
 * hay algo, no que sea lo nuestro. En ese caso se descarga el objeto existente y
 * se compara tamaño y SHA-256 contra los bytes que íbamos a subir. Solo si
 * coinciden el resultado es `alreadyPresent`; si no, `object_conflict`, y la
 * captura no se da por almacenada.
 *
 * ── Dos protecciones distintas, que no hay que confundir ────────────────────
 *
 *   `Content-MD5`            integridad de ESTA transmisión: R2 rechaza un
 *                            cuerpo que llegó corrupto en vez de guardarlo.
 *
 *   412 + SHA-256 comparado  identidad del objeto QUE YA ESTABA: comprueba que
 *                            lo que bloqueó el PUT es realmente el mismo archivo.
 *
 * Aquí MD5 NO se usa como identidad ni como primitiva de seguridad: es una
 * comprobación de integridad del transporte S3, y nada más. La identidad del
 * archivo sigue siendo la key, y `media_sha256` sigue siendo un hecho del
 * proveedor que NUNCA deduplica.
 */
export async function putPaymentProof(
  input: PutPaymentProofInput,
  deps?: PaymentProofStorageDeps,
): Promise<PaymentProofStorageResult<PutPaymentProofSuccess>> {
  const config = resolveConfig(deps);
  if (!config) return { ok: false, error: 'not_configured' };

  if (input.bytes.byteLength === 0) return { ok: false, error: 'invalid_input' };
  if (input.bytes.byteLength > PAYMENT_PROOF_MAX_BYTES) return { ok: false, error: 'too_large' };

  const built = buildPaymentProofKey({
    namespace: config.namespace,
    proofId: input.proofId,
    createdAt: input.createdAt,
    mimeType: input.mimeType,
  });
  if (!built.ok) return { ok: false, error: fromKey(built.error) };

  const contentType = normalizePaymentProofMime(input.mimeType);
  if (contentType === null) return { ok: false, error: 'unsupported_mime' };

  const contentMd5 = createHash('md5').update(input.bytes).digest('base64');

  const sender = deps?.sender ?? senderFor(config);
  const written = await putObject(sender, {
    bucket: config.r2.bucket,
    key: built.key,
    body: input.bytes,
    contentType,
    contentMd5,
    ifAbsent: true,
  });

  let alreadyPresent = false;

  if (!written.ok) {
    if (written.error !== 'precondition_failed') {
      return { ok: false, error: fromR2(written.error) };
    }

    // La key ya estaba ocupada. Eso NO es todavía un éxito: hay que comprobar
    // que lo que la ocupa es exactamente lo que íbamos a subir.
    const verificado = await verifyExistingObject(built.key, input.bytes, { config, sender });
    if (!verificado.ok) return verificado;
    alreadyPresent = true;
  }

  const storedAt = new Date();
  const expiresAt = new Date(storedAt.getTime() + config.retentionDays * 86_400_000);

  return {
    ok: true,
    key: built.key,
    provider: 'r2',
    namespace: config.namespace,
    storedAt: storedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
    alreadyPresent,
  };
}

/**
 * Comprueba que el objeto que bloqueó el PUT es EL MISMO que queríamos subir.
 *
 * ── Por qué no basta el 412, y por qué no basta el ETag ─────────────────────
 *
 * El 412 dice «hay algo en esa dirección». No dice qué. Y el ETag tampoco sirve
 * como prueba de identidad: es un valor que calcula el proveedor con reglas
 * suyas, que cambian con la forma de la subida. Comparar contenido es la única
 * respuesta que no depende de cómo se subió el archivo.
 *
 * Se compara primero el TAMAÑO —una diferencia ahí ya es concluyente y sale
 * gratis, porque viene en la misma respuesta— y después el SHA-256 de los bytes.
 * No se usa comparación en tiempo constante: esto no decide ningún acceso, solo
 * si dos archivos son el mismo.
 *
 * ── Coste ──────────────────────────────────────────────────────────────────
 *
 * Una descarga de como mucho 8 MB, y solo en el camino excepcional: un reintento
 * tras un crash o una carrera entre dos capturas. En el camino normal —el PUT
 * entra— no se hace ninguna petición extra. A ese precio, la integridad gana.
 */
async function verifyExistingObject(
  key: string,
  expected: Uint8Array,
  deps: PaymentProofStorageDeps,
): Promise<{ ok: true } | { ok: false; error: PaymentProofStorageError }> {
  const existing = await getPaymentProofBytes(key, deps);

  if (!existing.ok) {
    // Desapareció entre el PUT y esta lectura: caducó, o alguien lo quitó. NO es
    // «ya está» — no hay archivo. Es transitorio a propósito: el reintento
    // encontrará el hueco y subirá, que es exactamente lo que hace falta.
    if (existing.error === 'not_found') return { ok: false, error: 'transient' };

    // Lo que hay dentro pesa más que el tope, así que no puede ser nuestro: lo
    // nuestro se rechaza antes de subir si se pasa. Es un conflicto, no un
    // problema de tamaño de la descarga.
    if (existing.error === 'too_large') return { ok: false, error: 'object_conflict' };

    return { ok: false, error: existing.error };
  }

  if (existing.byteSize !== expected.byteLength) return { ok: false, error: 'object_conflict' };

  const hashExistente = createHash('sha256').update(existing.bytes).digest('hex');
  const hashEsperado = createHash('sha256').update(expected).digest('hex');
  if (hashExistente !== hashEsperado) return { ok: false, error: 'object_conflict' };

  return { ok: true };
}

export interface PaymentProofStream {
  body: ReadableStream<Uint8Array>;
  contentType: string | null;
  byteSize: number | null;
}

/**
 * Abre el archivo como FLUJO, para servirlo sin materializarlo.
 *
 * Quien llame es responsable de consumir o cancelar el flujo: dejarlo abierto
 * mantiene viva una conexión.
 */
export async function getPaymentProofStream(
  key: string,
  deps?: PaymentProofStorageDeps,
): Promise<PaymentProofStorageResult<PaymentProofStream>> {
  const config = resolveConfig(deps);
  if (!config) return { ok: false, error: 'not_configured' };

  const sender = deps?.sender ?? senderFor(config);
  const result = await getObjectStream(sender, { bucket: config.r2.bucket, key });
  if (!result.ok) return { ok: false, error: fromR2(result.error) };

  return {
    ok: true,
    body: result.value.body,
    contentType: result.value.contentType,
    byteSize: result.value.byteSize,
  };
}

export interface PaymentProofBytes {
  bytes: Uint8Array;
  contentType: string | null;
  byteSize: number;
}

/**
 * Descarga el archivo entero, ACOTADO a `PAYMENT_PROOF_MAX_BYTES`.
 *
 * El tope se aplica MIENTRAS se lee, no solo mirando `Content-Length`: una
 * cabecera es una promesa, y el presupuesto tiene que ser real aunque la
 * promesa sea falsa. Al pasarse, se cancela el flujo — no se sigue tirando de
 * una conexión cuyo contenido ya se descartó.
 */
export async function getPaymentProofBytes(
  key: string,
  deps?: PaymentProofStorageDeps,
): Promise<PaymentProofStorageResult<PaymentProofBytes>> {
  const opened = await getPaymentProofStream(key, deps);
  if (!opened.ok) return opened;

  if (opened.byteSize !== null && opened.byteSize > PAYMENT_PROOF_MAX_BYTES) {
    await opened.body.cancel().catch(() => {});
    return { ok: false, error: 'too_large' };
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = opened.body.getReader();

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      total += value.byteLength;
      if (total > PAYMENT_PROOF_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return { ok: false, error: 'too_large' };
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    return { ok: false, error: 'transient' };
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { ok: true, bytes, contentType: opened.contentType, byteSize: total };
}

/**
 * Metadatos sin cuerpo. Para el smoke y el diagnóstico.
 *
 * NO es un paso previo obligatorio antes de cada GET: sería una operación extra
 * por apertura para responder algo que el propio GET ya responde, y entre las
 * dos llamadas el objeto puede desaparecer de todas formas.
 */
export async function headPaymentProof(
  key: string,
  deps?: PaymentProofStorageDeps,
): Promise<PaymentProofStorageResult<{ contentType: string | null; byteSize: number | null }>> {
  const config = resolveConfig(deps);
  if (!config) return { ok: false, error: 'not_configured' };

  const sender = deps?.sender ?? senderFor(config);
  const result = await headObject(sender, { bucket: config.r2.bucket, key });
  if (!result.ok) return { ok: false, error: fromR2(result.error) };

  return { ok: true, contentType: result.value.contentType, byteSize: result.value.byteSize };
}
