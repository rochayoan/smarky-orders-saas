import 'server-only';
import { z } from 'zod';

/**
 * Configuración server-only del almacenamiento de comprobantes (Fase 6D.2F.5D.2).
 *
 * Cubre SOLO lo que depende del entorno: credenciales de Cloudflare R2, el
 * bucket, el namespace de esta instalación y los días de retención. La política
 * del dominio —qué MIME se aceptan, cuánto puede pesar un archivo, cómo se
 * construye la key— NO vive aquí: está en `./object-key` y en
 * `./payment-proof-storage`.
 *
 * ── Por qué NO existe `R2_ENDPOINT` ─────────────────────────────────────────
 *
 * Por la misma razón por la que `env.ts` no admite `OPENAI_BASE_URL`: el
 * endpoint se DERIVA de `R2_ACCOUNT_ID` y es constante en el módulo. Hacerlo
 * configurable permitiría que una variable mal puesta enviara una petición
 * firmada —y con ella el acceso al bucket— a un host arbitrario. Para las
 * pruebas se inyecta el cliente, que es como se prueba todo lo demás aquí.
 *
 * Como el id de cuenta ACABA DENTRO DE UN HOSTNAME, se valida su forma antes de
 * usarlo. Sin esa comprobación, una variable con `algo/otra-cosa@evil.com`
 * podría redirigir la petición.
 *
 * ── Por qué no lanza ────────────────────────────────────────────────────────
 *
 * `getDeliveryConfig()` lanza cuando falta Mapbox; aquí NO. La captura de un
 * comprobante devuelve un resultado clasificado, y `not_configured` es uno de
 * ellos: el worker tiene que poder registrarlo en `capture_error_code` como
 * cualquier otro fallo, no morir con una excepción a mitad de un evento.
 */

/** Retención por defecto, en días. Debe coincidir con la Lifecycle Rule de R2. */
export const DEFAULT_PAYMENT_PROOF_RETENTION_DAYS = 30;
/** Un día: por debajo, el archivo se borraría antes de que nadie lo revise. */
export const MIN_PAYMENT_PROOF_RETENTION_DAYS = 1;
/** Un año. Más allá no es retención temporal, es archivo permanente. */
export const MAX_PAYMENT_PROOF_RETENTION_DAYS = 365;

/**
 * Forma del namespace, IDÉNTICA a la constraint
 * `payment_proofs_storage_namespace_format` de la migración 0017.
 *
 * Se valida aquí para que un namespace inválido se detecte ANTES de subir nada,
 * y no después, cuando el archivo ya está en R2 y el INSERT lo rechaza dejando
 * un objeto huérfano.
 */
export const STORAGE_NAMESPACE_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * Id de cuenta de Cloudflare: 32 hexadecimales en minúscula.
 *
 * No es una suposición: el host de R2 al que redirige Kapso, observado en
 * tráfico real y fijado en `media-url-policy.ts`, tiene exactamente esa forma.
 */
export const R2_ACCOUNT_ID_PATTERN = /^[0-9a-f]{32}$/;

/**
 * Nombre de bucket admitido por la API S3 de R2: de 3 a 63 caracteres, en
 * minúscula, sin empezar ni terminar en guion.
 */
export const R2_BUCKET_PATTERN = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

/** Credenciales y destino. `r2.ts` no conoce nada más que esto. */
export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

/** Config resuelta del almacenamiento de comprobantes. */
export interface PaymentProofStorageConfig {
  r2: R2Config;
  /** Prefijo de esta instalación. NUNCA se escribe el nombre del negocio en código. */
  namespace: string;
  /** Solo alimenta `storage_expires_at`. NO borra nada: eso lo hace R2. */
  retentionDays: number;
}

export type ParseStorageConfigResult =
  | { ok: true; config: PaymentProofStorageConfig }
  | { ok: false; missing: string[] };

/** Trata la cadena vacía como ausente (placeholder = no definido). */
const emptyAsUndefined = (v: unknown) => (v === '' ? undefined : v);

const configSchema = z.object({
  R2_ACCOUNT_ID: z.preprocess(emptyAsUndefined, z.string().regex(R2_ACCOUNT_ID_PATTERN)),
  R2_ACCESS_KEY_ID: z.preprocess(emptyAsUndefined, z.string().min(1)),
  R2_SECRET_ACCESS_KEY: z.preprocess(emptyAsUndefined, z.string().min(1)),
  R2_BUCKET: z.preprocess(emptyAsUndefined, z.string().regex(R2_BUCKET_PATTERN)),
  PAYMENT_PROOF_STORAGE_NAMESPACE: z.preprocess(
    emptyAsUndefined,
    z.string().regex(STORAGE_NAMESPACE_PATTERN),
  ),
});

/**
 * Interpreta `PAYMENT_PROOF_RETENTION_DAYS`.
 *
 * Mismo criterio exacto que `guardPauseMinutes`: cualquier valor que no sea un
 * entero dentro del rango cae al default y NO lanza. Fuera de rango cae al
 * default en vez de recortarse — honrar a medias un `9999` que casi seguro es un
 * error de tecleo, y en silencio, es peor que ignorarlo.
 *
 * Que este número esté mal NO borra ni conserva ningún archivo: solo escribe una
 * fecha informativa en `storage_expires_at`. Quien borra es la Lifecycle Rule.
 */
export function paymentProofRetentionDays(raw: string | null | undefined): number {
  if (typeof raw !== 'string') return DEFAULT_PAYMENT_PROOF_RETENTION_DAYS;

  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) return DEFAULT_PAYMENT_PROOF_RETENTION_DAYS;

  const days = Number(trimmed);
  if (
    !Number.isSafeInteger(days) ||
    days < MIN_PAYMENT_PROOF_RETENTION_DAYS ||
    days > MAX_PAYMENT_PROOF_RETENTION_DAYS
  ) {
    return DEFAULT_PAYMENT_PROOF_RETENTION_DAYS;
  }
  return days;
}

/**
 * Valida un objeto de entorno arbitrario (puro, sin `process.env` ni caché).
 *
 * Devuelve la configuración lista o la lista de variables faltantes/inválidas:
 * solo NOMBRES, nunca valores. Un secreto no puede aparecer en un error.
 */
export function parsePaymentProofStorageConfig(
  env: Record<string, string | undefined>,
): ParseStorageConfigResult {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    const missing = Array.from(new Set(parsed.error.issues.map((i) => i.path.join('.'))));
    return { ok: false, missing };
  }

  return {
    ok: true,
    config: {
      r2: {
        accountId: parsed.data.R2_ACCOUNT_ID,
        accessKeyId: parsed.data.R2_ACCESS_KEY_ID,
        secretAccessKey: parsed.data.R2_SECRET_ACCESS_KEY,
        bucket: parsed.data.R2_BUCKET,
      },
      namespace: parsed.data.PAYMENT_PROOF_STORAGE_NAMESPACE,
      retentionDays: paymentProofRetentionDays(env.PAYMENT_PROOF_RETENTION_DAYS),
    },
  };
}

let cached: PaymentProofStorageConfig | null = null;

/**
 * Config leída de `process.env`, o `null` si falta algo. NO lanza.
 *
 * Solo se cachea el resultado BUENO. Un fallo se vuelve a evaluar en la llamada
 * siguiente: cachear un `null` dejaría el almacenamiento apagado durante toda la
 * vida del proceso aunque el entorno ya estuviera bien.
 */
export function readPaymentProofStorageConfig(): PaymentProofStorageConfig | null {
  if (cached) return cached;

  const result = parsePaymentProofStorageConfig(process.env);
  if (!result.ok) return null;

  cached = result.config;
  return cached;
}

/** Solo para pruebas: olvida la config cacheada. */
export function resetPaymentProofStorageConfigCache(): void {
  cached = null;
}
