import { STORAGE_NAMESPACE_PATTERN } from './config';

/**
 * OBJECT KEY DE UN COMPROBANTE — módulo PURO (Fase 6D.2F.5D.2).
 *
 * No lee el entorno, no toca la red y no conoce el SDK. Solo traduce datos
 * durables de una fila de `payment_proofs` a la dirección de su archivo.
 *
 * ── Por qué es determinística ───────────────────────────────────────────────
 *
 *   <namespace>/<yyyy>/<mm>/<proof_id>.<ext>
 *
 * Todo sale de la FILA: el namespace de configuración, el año y el mes de
 * `created_at`, el `id` y la extensión del MIME. Nunca `now()`, nunca un UUID
 * nuevo por intento.
 *
 * Eso es lo que hace idempotente el reintento tras un crash: si el proceso murió
 * después de subir el objeto pero antes de marcar la fila, el reintento calcula
 * EXACTAMENTE la misma key y no deja un huérfano. Y como el `id` va en la key,
 * ningún comprobante puede escribir sobre el archivo de otro.
 *
 * ── Por qué el mes se calcula en UTC ────────────────────────────────────────
 *
 * Bolivia es UTC-4: un comprobante recibido el 31 de agosto a las 21:00 locales
 * es el 1 de septiembre en UTC. Da igual cuál se elija mientras sea SIEMPRE el
 * mismo, y UTC es el único que un reintento reproduce con seguridad, porque no
 * depende de la zona horaria del proceso — que en serverless no controlamos.
 *
 * Si se tomara la fecha del reintento en vez de la de `created_at`, un reintento
 * que cruza el cambio de mes escribiría en `2026/09` mientras la fila apunta a
 * `2026/08`: el objeto quedaría huérfano y el pedido sin comprobante.
 */

/**
 * MIME aceptados y su extensión. Lista blanca cerrada y 1:1.
 *
 * Las cuatro imágenes son las mismas de `SUPPORTED_IMAGE_MIME_TYPES`. NO se
 * importan de allí: aquella lista existe para decidir qué puede MIRAR el modelo,
 * y esta para decidir qué se GUARDA como evidencia. Que hoy coincidan no las
 * convierte en la misma decisión — si mañana se añadiera un formato para Vision,
 * no debería entrar aquí en silencio. Un test comprueba que no se separen sin
 * que nadie se entere.
 *
 * `application/pdf` está porque los comprobantes bancarios de Bolivia llegan en
 * PDF, observado en 5D.0.
 *
 * NO existe `image/jpg`: no es un MIME real. Si llega, falla ruidosamente como
 * `unsupported_mime` y se ve en el log, en vez de colarse por una lista laxa.
 */
export const PAYMENT_PROOF_MIME_EXTENSIONS: Readonly<Record<string, string>> = Object.freeze({
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'application/pdf': 'pdf',
});

/** Los MIME admitidos, en orden estable. */
export const PAYMENT_PROOF_MIME_TYPES: readonly string[] = Object.freeze(
  Object.keys(PAYMENT_PROOF_MIME_EXTENSIONS),
);

/**
 * Forma de la key, IDÉNTICA a `payment_proofs_storage_key_format` de 0017.
 * Se comprueba aquí para que una key imposible no llegue nunca a R2.
 */
export const STORAGE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;

/** UUID v4 canónico: es lo que genera `gen_random_uuid()` en la columna `id`. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type BuildKeyError =
  /** El MIME no está en la lista blanca. */
  | 'unsupported_mime'
  /** El namespace no cumple la forma que exige la base de datos. */
  | 'invalid_namespace'
  /** `proofId` no es un UUID, o `createdAt` no es una fecha legible. */
  | 'invalid_input';

export type BuildKeyResult =
  | { ok: true; key: string; extension: string }
  | { ok: false; error: BuildKeyError };

/** Normaliza un MIME: el proveedor puede añadir parámetros (`image/jpeg; charset=binary`). */
export function normalizePaymentProofMime(mimeType: string | null | undefined): string | null {
  if (typeof mimeType !== 'string') return null;
  const base = mimeType.split(';')[0].trim().toLowerCase();
  return base === '' ? null : base;
}

/** ¿Es un MIME que aceptamos guardar como comprobante? */
export function isPaymentProofMime(mimeType: string | null | undefined): boolean {
  const base = normalizePaymentProofMime(mimeType);
  return base !== null && base in PAYMENT_PROOF_MIME_EXTENSIONS;
}

/** Extensión del MIME, o `null` si no está en la lista blanca. */
export function paymentProofExtension(mimeType: string | null | undefined): string | null {
  const base = normalizePaymentProofMime(mimeType);
  if (base === null) return null;
  return PAYMENT_PROOF_MIME_EXTENSIONS[base] ?? null;
}

export interface BuildKeyInput {
  /** `payment_proofs.storage_namespace` — de configuración, nunca escrito en código. */
  namespace: string;
  /** `payment_proofs.id`. */
  proofId: string;
  /** `payment_proofs.created_at` — de la FILA, no de este momento. */
  createdAt: string | Date;
  /** `payment_proofs.media_mime_type`. */
  mimeType: string;
}

/**
 * Construye la key. Falla en vez de improvisar: cualquier entrada que no permita
 * una key válida devuelve un error clasificado y nadie sube nada.
 */
export function buildPaymentProofKey(input: BuildKeyInput): BuildKeyResult {
  if (!STORAGE_NAMESPACE_PATTERN.test(input.namespace)) {
    return { ok: false, error: 'invalid_namespace' };
  }

  const extension = paymentProofExtension(input.mimeType);
  if (extension === null) return { ok: false, error: 'unsupported_mime' };

  if (!UUID_PATTERN.test(input.proofId)) return { ok: false, error: 'invalid_input' };

  const createdAt =
    input.createdAt instanceof Date ? input.createdAt : new Date(input.createdAt);
  if (Number.isNaN(createdAt.getTime())) return { ok: false, error: 'invalid_input' };

  const year = String(createdAt.getUTCFullYear()).padStart(4, '0');
  const month = String(createdAt.getUTCMonth() + 1).padStart(2, '0');

  const key = `${input.namespace}/${year}/${month}/${input.proofId.toLowerCase()}.${extension}`;

  // Cinturón y tirantes: la key ya no puede fallar por construcción, pero si
  // alguna vez lo hiciera, es preferible no subir nada a subir a una dirección
  // que la base de datos va a rechazar después.
  if (!STORAGE_KEY_PATTERN.test(key)) return { ok: false, error: 'invalid_input' };

  return { ok: true, key, extension };
}
