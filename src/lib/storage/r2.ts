import 'server-only';
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { R2Config } from './config';

/**
 * CLIENTE DE OBJETOS R2 — server-only, GENÉRICO (Fase 6D.2F.5D.2).
 *
 * Este módulo no sabe qué es un comprobante. Recibe bucket, key y bytes, y
 * traduce la respuesta del proveedor a un resultado CLASIFICADO. Toda la
 * política del dominio —MIME, tamaño, namespace, forma de la key— vive en
 * `./payment-proof-storage`. Esa frontera es lo que hace reutilizable esta capa
 * y lo que permitiría cambiar de proveedor tocando un solo archivo, que es justo
 * lo que promete la columna `storage_provider` de 0017.
 *
 * ── Tres verbos, y ni uno más ───────────────────────────────────────────────
 *
 * PUT, GET, HEAD. No hay DELETE: el borrado lo hace la Lifecycle Rule de R2 a
 * los 30 días, y que la función NO EXISTA es la única garantía real de que un
 * bug no puede destruir evidencia. Tampoco hay List —ninguna ruta operativa
 * recorre el bucket—, ni multipart —8 MB entran en un PUT simple—, ni URLs
 * firmadas: el navegador nunca recibe una credencial de acceso a R2.
 *
 * ── Qué se toca de la configuración del SDK, y por qué ──────────────────────
 *
 * `requestChecksumCalculation: WHEN_REQUIRED` es la línea importante. Por
 * defecto el SDK añade un checksum CRC32 a cada subida y, para cuerpos en
 * streaming, cambia la codificación a `aws-chunked`. R2 es compatible con S3
 * pero no es S3, y ese comportamiento por defecto es una fuente conocida de
 * fallos contra almacenamientos compatibles. Se desactiva, y en su lugar se
 * manda `Content-MD5`, que es el mecanismo clásico y el que R2 documenta.
 *
 * `maxAttempts: 2` acota los reintentos DEL SDK. El reintento de verdad lo
 * aporta `webhook_events` (0016) con su lease; aquí lo único que se busca es
 * absorber un corte de red puntual sin gastarse el presupuesto de tiempo de una
 * invocación serverless.
 *
 * ── Qué NUNCA sale de aquí ──────────────────────────────────────────────────
 *
 * Ni el cuerpo del error, ni la cabecera `Authorization`, ni la firma, ni el
 * access key, ni el secreto. De un fallo se conserva el NOMBRE del error de S3 y
 * el código HTTP: suficiente para diagnosticar, incapaz de filtrar nada. Una
 * firma en un log es acceso al bucket mientras no expire.
 */

/**
 * Lo único que necesitamos de un `S3Client`. En pruebas se inyecta un doble y no
 * se abre ni un socket.
 */
export type R2Sender = Pick<S3Client, 'send'>;

export type R2ErrorCode =
  /** 401/403: credenciales inválidas o sin permiso sobre el bucket. */
  | 'unauthorized'
  /** 404: el objeto no está. Con Lifecycle de 30 días es un estado ESPERADO. */
  | 'not_found'
  /** 412: iba con `If-None-Match` y el objeto ya existía. Para el PUT no es fallo. */
  | 'precondition_failed'
  /** 5xx, timeout, corte de red: reintentar puede funcionar. */
  | 'transient'
  /** 4xx sin clasificar, o respuesta sin lo que promete el contrato. */
  | 'invalid_response';

export type R2Result<T> = { ok: true; value: T } | { ok: false; error: R2ErrorCode };

/** Una escritura solo tiene dos desenlaces: se escribió, o no. */
export type R2Write = { ok: true } | { ok: false; error: R2ErrorCode };

/** Timeout de UNA petición a R2. Un comprobante de 8 MB cabe de sobra. */
export const R2_REQUEST_TIMEOUT_MS = 15_000;
/** Timeout de establecer la conexión. */
export const R2_CONNECTION_TIMEOUT_MS = 3_000;
/** Intentos del SDK. El reintento durable lo pone `webhook_events`. */
export const R2_MAX_ATTEMPTS = 2;

/** Endpoint S3 de una cuenta de R2. Se DERIVA del id; nunca viene del entorno. */
export function r2Endpoint(accountId: string): string {
  return `https://${accountId}.r2.cloudflarestorage.com`;
}

/**
 * Crea el cliente. `region: auto` y el bucket en el path son lo que pide la API
 * S3 de R2.
 */
export function createR2Client(config: R2Config): S3Client {
  return new S3Client({
    region: 'auto',
    endpoint: r2Endpoint(config.accountId),
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    maxAttempts: R2_MAX_ATTEMPTS,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    requestHandler: {
      requestTimeout: R2_REQUEST_TIMEOUT_MS,
      connectionTimeout: R2_CONNECTION_TIMEOUT_MS,
    },
  });
}

/** Código HTTP del error del SDK, si lo trae. */
function statusOf(err: unknown): number | null {
  if (typeof err !== 'object' || err === null) return null;
  const meta = (err as { $metadata?: { httpStatusCode?: unknown } }).$metadata;
  const status = meta?.httpStatusCode;
  return typeof status === 'number' ? status : null;
}

/** Nombre del error de S3 (`NoSuchKey`, `AccessDenied`…). Nunca el mensaje. */
function nameOf(err: unknown): string {
  if (typeof err !== 'object' || err === null) return '';
  const name = (err as { name?: unknown }).name;
  return typeof name === 'string' ? name : '';
}

/**
 * Traduce cualquier fallo a un código nuestro.
 *
 * Se mira el nombre ANTES que el código HTTP porque es más específico, y el
 * código después porque siempre está. Un fallo sin ninguno de los dos no llegó a
 * tener respuesta: es red o timeout, y eso es `transient`.
 *
 * El 409 se queda en `transient` a propósito: bajo escritura condicional puede
 * significar concurrencia, y el reintento encontrará el objeto y recibirá un 412
 * limpio. Interpretarlo como «ya está» sería adivinar.
 */
export function classifyR2Error(err: unknown): R2ErrorCode {
  const name = nameOf(err);
  if (name === 'NotFound' || name === 'NoSuchKey') return 'not_found';
  if (name === 'PreconditionFailed') return 'precondition_failed';
  if (
    name === 'AccessDenied' ||
    name === 'InvalidAccessKeyId' ||
    name === 'SignatureDoesNotMatch'
  ) {
    return 'unauthorized';
  }

  const status = statusOf(err);
  if (status === null) return 'transient';
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 404) return 'not_found';
  if (status === 412) return 'precondition_failed';
  if (status === 408 || status === 409 || status === 429) return 'transient';
  if (status >= 500) return 'transient';
  return 'invalid_response';
}

export interface PutObjectInput {
  bucket: string;
  key: string;
  body: Uint8Array;
  contentType: string;
  /** MD5 del cuerpo en base64. Integridad de transporte, no identidad. */
  contentMd5: string;
  /** `true` manda `If-None-Match: *`: no sobrescribe un objeto existente. */
  ifAbsent: boolean;
}

/**
 * Sube un objeto. Con `ifAbsent`, un objeto ya presente NO se sobrescribe: la
 * escritura falla con `precondition_failed`.
 *
 * ── Por qué un 412 NO se traduce a éxito AQUÍ ───────────────────────────────
 *
 * Que la key ya exista prueba que hay algo, no que sea LO NUESTRO. Un objeto
 * incorrecto puede haber llegado ahí por un bug anterior, por una prueba manual,
 * por una escritura histórica incompleta o por una operación externa sobre el
 * bucket. Decidir que «ya está» exige comparar contenido, y comparar contenido
 * exige conocer los bytes y su presupuesto — que es conocimiento del dominio, no
 * de esta capa.
 *
 * Así que este módulo se limita a informar de lo que pasó. Quien sabe qué
 * significa es `payment-proof-storage`.
 */
export async function putObject(sender: R2Sender, input: PutObjectInput): Promise<R2Write> {
  try {
    await sender.send(
      new PutObjectCommand({
        Bucket: input.bucket,
        Key: input.key,
        Body: input.body,
        ContentType: input.contentType,
        ContentLength: input.body.byteLength,
        ContentMD5: input.contentMd5,
        ...(input.ifAbsent ? { IfNoneMatch: '*' } : {}),
      }),
    );
    return { ok: true };
  } catch (err) {
    return { ok: false, error: classifyR2Error(err) };
  }
}

export interface R2ObjectStream {
  /** Cuerpo SIN materializar. Va directo a una `Response` de Next. */
  body: ReadableStream<Uint8Array>;
  contentType: string | null;
  byteSize: number | null;
}

/**
 * Descarga un objeto COMO FLUJO.
 *
 * No se convierte a `Uint8Array` aquí a propósito: el panel operativo tiene que
 * poder servir un PDF de varios MB sin que la función serverless lo cargue
 * entero en memoria y sin toparse con el tope de respuesta no-streaming de
 * Vercel. Quien necesite los bytes —el análisis— los junta él, y con un tope.
 */
export async function getObjectStream(
  sender: R2Sender,
  input: { bucket: string; key: string },
): Promise<R2Result<R2ObjectStream>> {
  let output;
  try {
    output = await sender.send(new GetObjectCommand({ Bucket: input.bucket, Key: input.key }));
  } catch (err) {
    return { ok: false, error: classifyR2Error(err) };
  }

  const body = output.Body;
  if (!body || typeof body.transformToWebStream !== 'function') {
    return { ok: false, error: 'invalid_response' };
  }

  let stream: ReadableStream<Uint8Array>;
  try {
    stream = body.transformToWebStream() as ReadableStream<Uint8Array>;
  } catch {
    return { ok: false, error: 'invalid_response' };
  }

  return {
    ok: true,
    value: {
      body: stream,
      contentType: typeof output.ContentType === 'string' ? output.ContentType : null,
      byteSize: typeof output.ContentLength === 'number' ? output.ContentLength : null,
    },
  };
}

/**
 * Metadatos sin descargar el cuerpo.
 *
 * Sirve para el smoke y para diagnóstico. NO es un paso previo obligatorio de
 * cada visualización: sería una operación extra por apertura para responder algo
 * que el GET ya responde, y entre el HEAD y el GET el objeto puede desaparecer
 * igual. El GET maneja `not_found` por su cuenta.
 */
export async function headObject(
  sender: R2Sender,
  input: { bucket: string; key: string },
): Promise<R2Result<{ contentType: string | null; byteSize: number | null }>> {
  try {
    const output = await sender.send(
      new HeadObjectCommand({ Bucket: input.bucket, Key: input.key }),
    );
    return {
      ok: true,
      value: {
        contentType: typeof output.ContentType === 'string' ? output.ContentType : null,
        byteSize: typeof output.ContentLength === 'number' ? output.ContentLength : null,
      },
    };
  } catch (err) {
    return { ok: false, error: classifyR2Error(err) };
  }
}
