/**
 * ERRORES DE CAPTURA — módulo PURO (Fase 6D.2F.5D.5).
 *
 * Decide qué fallos merecen otro intento y cuáles solo merecen que alguien los
 * mire. Esa distinción gobierna dos cosas a la vez: si el intake propaga al
 * inbox durable —y por tanto si `webhook_events` reentrega— y si una reentrega
 * posterior puede reclamar una fila ya marcada `failed`.
 *
 * ── Por qué es una función y no un truco con el contador ────────────────────
 *
 * Se podría hacer terminal un error escribiendo `capture_attempt_count =
 * capture_max_attempts`. Sería mentir: el contador dice cuántos intentos
 * OCURRIERON, y falsearlo convierte la columna que sirve de token de fencing en
 * una que además codifica una decisión de política. Quien lea `attempt_count=3`
 * tiene derecho a concluir que hubo tres intentos.
 *
 * Así que el reclamo consulta TRES cosas independientes —estado, presupuesto y
 * clase de error— en vez de esconder una dentro de otra.
 */

/**
 * Códigos que puede acabar teniendo `payment_proofs.capture_error_code`.
 *
 * Salen de dos sitios que ya existen: los errores de `downloadMedia`
 * (`MediaResolveError`) y los de `payment-proof-storage`
 * (`PaymentProofStorageError`), más `size_mismatch`, que nace aquí porque
 * compara una cosa de cada lado.
 *
 * Se declaran como una lista propia y no se importan de allí a propósito: esto
 * es lo que se PERSISTE, y la constraint `payment_proofs_capture_error_format`
 * de 0017 exige un código corto y saneado. Que las tres listas coincidan hoy no
 * las convierte en la misma decisión.
 */
export const CAPTURE_ERROR_CODES = [
  // ── Terminales ────────────────────────────────────────────────────────────
  'unsupported_mime',
  'too_large',
  'invalid_input',
  'object_conflict',
  'blocked_url',
  'unauthorized',
  // ── Reintentables ─────────────────────────────────────────────────────────
  'transient',
  'timeout',
  'unavailable',
  'invalid_response',
  'size_mismatch',
  'not_found',
] as const;

export type CaptureErrorCode = (typeof CAPTURE_ERROR_CODES)[number];

/**
 * Los que NO mejoran repitiendo con los mismos datos.
 *
 *   unsupported_mime  el MIME lo dicen el payload y el servidor de origen;
 *                     bajarlo otra vez baja lo mismo.
 *   too_large         el archivo es el archivo.
 *   invalid_input     UUID o fecha imposibles: es un bug NUESTRO, y el
 *                     reintento vuelve a ejecutar el bug.
 *   object_conflict   la key ya tiene otro contenido. El reintento la vuelve a
 *                     descargar y a chocar igual. Pide diagnóstico humano, y
 *                     además ya trae la comparación hecha.
 *   blocked_url       el host no está en la allowlist. No cambia sin un deploy.
 *   unauthorized      credenciales o permisos de R2.
 *
 * `unauthorized` merece su explicación, porque es el único discutible: con tres
 * intentos consumidos en los primeros minutos, nadie llega a tiempo de arreglar
 * un token y aprovechar el reintento. Y como una credencial mala falla para
 * TODOS los comprobantes a la vez, reintentar triplicaría la carga contra un
 * sistema que ya está roto. Un `failed` + `unauthorized` es una señal limpia.
 *
 * Recuperar esas filas después de arreglar el entorno necesita un re-drive
 * operativo, no un bucle de reintentos. Queda para 5D.9.
 */
const TERMINAL_CAPTURE_ERRORS: ReadonlySet<string> = new Set<CaptureErrorCode>([
  'unsupported_mime',
  'too_large',
  'invalid_input',
  'object_conflict',
  'blocked_url',
  'unauthorized',
]);

/**
 * ¿Otro intento con los mismos datos podría acabar distinto?
 *
 * FAIL CLOSED ante lo desconocido: un código que no reconocemos NO se reintenta.
 * Reintentar a ciegas algo cuya causa ignoramos es la forma de convertir un
 * fallo en un bucle, y el precio de equivocarse en esta dirección es que una
 * fila espera a una persona — no que se gaste presupuesto para siempre.
 */
export function isRetryableCaptureError(code: string | null | undefined): boolean {
  if (typeof code !== 'string' || code === '') return false;
  if (TERMINAL_CAPTURE_ERRORS.has(code)) return false;
  return (CAPTURE_ERROR_CODES as readonly string[]).includes(code);
}

/**
 * Error que SÍ debe llegar al inbox durable y provocar una reentrega.
 *
 * ── El `message` acaba en la base ───────────────────────────────────────────
 *
 * `processClaimedEvent` guarda `error.message` en `webhook_events` como razón
 * del fallo. Por eso el mensaje es EXCLUSIVAMENTE el código: ni teléfono, ni
 * WAMID, ni URL, ni respuesta del proveedor, ni secreto. Lo que se lanza aquí
 * se persiste, y lo que se persiste se lee después.
 */
export class PaymentProofRetryableError extends Error {
  readonly code: string;

  constructor(code: string) {
    // Prefijo estable para poder reconocerlo en `webhook_events.last_error`
    // sin tener que adivinar de qué subsistema vino.
    super(`payment_proof_capture:${code}`);
    this.name = 'PaymentProofRetryableError';
    this.code = code;
  }
}

/**
 * Otro proceso tiene el claim y su lease sigue vivo.
 *
 * NO es un fallo de la captura: el intento anterior no ha terminado, y este
 * simplemente todavía no tiene derecho a robarle el claim. Por eso NO toca la
 * fila — ni el contador, ni el estado, ni el código de error.
 *
 * ── Pero TIENE que lanzar ────────────────────────────────────────
 *
 * Si devolviera un desenlace normal, `runBusiness` terminaría bien y el inbox
 * marcaría el evento `processed`. Y ahí se pierde la recuperación:
 *
 *     t=0    fila reclamada, `capturing`
 *     t=10   el proceso muere ANTES de cerrar con un CAS
 *     t=20   llega una reentrega → el claim solo tiene 20 s → "fresco"
 *            → no-op → evento `processed`
 *     t=60   el claim vence… y ya no queda ningún evento que obligue a volver
 *
 * Resultado: `capture_status='capturing'` PARA SIEMPRE, con el archivo perdido
 * cuando caduquen sus URLs. Lanzando, el evento vuelve a `received` con su
 * próximo intento agendado, y un intento posterior encontrará el claim vencido y
 * lo reclamará.
 */
export class PaymentProofInProgressError extends Error {
  readonly code = 'in_progress';

  constructor() {
    super('payment_proof_capture:in_progress');
    this.name = 'PaymentProofInProgressError';
  }
}
