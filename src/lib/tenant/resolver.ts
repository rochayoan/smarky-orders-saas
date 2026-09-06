/**
 * RESOLVER CANÓNICO DE TENANT — `phone_number_id` → `TenantContext`.
 *
 * Fase 2C.1. Módulo PURO: recibe un repositorio inyectado y no conoce Supabase,
 * ni el entorno, ni la red. Todo lo que decide, lo decide con lo que le dan.
 *
 * ── La única pregunta que responde ──────────────────────────────────────────
 *
 *     ¿de qué negocio es este canal?
 *
 * Y solo admite una forma de preguntarla: el `phone_number_id` del evento. No
 * hay parámetro de tenant por defecto, ni de tenant legacy, ni de slug, ni de
 * teléfono del cliente. Esa ausencia es el diseño: no se puede usar mal una API
 * que no ofrece la manera de hacerlo.
 *
 * ── Por qué NO se resuelve por `customer_phone` ─────────────────────────────
 *
 * Porque el mismo cliente puede escribir a dos restaurantes. Su número dice
 * QUIÉN escribe, no A QUIÉN. El canal —el número del negocio— es lo único que
 * identifica al destinatario, y por eso es lo único que se consulta.
 *
 * ── Por qué lanza en vez de devolver `null` ─────────────────────────────────
 *
 * Un `null` obliga a cada caller a acordarse de mirarlo, y el día que uno se
 * olvide escribirá una fila sin dueño en silencio. Un throw corta el camino
 * entero. Además `processClaimedEvent` ya guarda `error.message` en
 * `webhook_events.error_message`: el diagnóstico queda escrito solo.
 *
 * Mismo patrón que `payment-proof/errors.ts`: código estable con prefijo, y una
 * función que separa lo que merece otro intento de lo que solo merece que
 * alguien lo mire.
 */

import { buildTenantContext, type TenantContext } from './context';

/**
 * Los seis desenlaces distinguibles de una resolución.
 *
 * Se declaran como lista propia —y no derivados de otro módulo— porque son lo
 * que un futuro worker CLASIFICARÁ para decidir reintento o terminal. Que dos
 * listas coincidan hoy no las convierte en la misma decisión.
 */
export const TENANT_RESOLUTION_ERROR_CODES = [
  // ── Terminales: repetir con los mismos datos da el mismo resultado ────────
  'invalid_phone_number_id',
  'unknown_channel',
  'connection_not_connected',
  'tenant_not_active',
  'integrity_error',
  // ── Reintentable: el dato es bueno, la infraestructura no respondió ───────
  'resolver_unavailable',
] as const;

export type TenantResolutionErrorCode = (typeof TENANT_RESOLUTION_ERROR_CODES)[number];

/**
 * Los que NO mejoran repitiendo.
 *
 *   invalid_phone_number_id   el sobre no traía canal; reintentar relee el
 *                             mismo sobre y vuelve a no traerlo.
 *   unknown_channel           no hay conexión dada de alta para ese número.
 *                             Es configuración pendiente, no un hipo de red.
 *   connection_not_connected  la conexión existe pero está `pending`,
 *                             `disconnected` o `failed`. Alguien tiene que
 *                             cambiarla de estado; el tiempo solo no la arregla.
 *   tenant_not_active         el negocio está suspendido. Reintentar sería
 *                             procesar tráfico de quien no debe recibirlo.
 *   integrity_error           dos conexiones para el mismo número. Escoger una
 *                             al azar puede escribir el pedido en el
 *                             restaurante equivocado: requiere una persona.
 *
 * `unknown_channel` y `connection_not_connected` son terminales PERO
 * recuperables: el evento queda durable en `webhook_events`, y `reopenForRetry`
 * lo devuelve a la cola en cuanto se dé de alta o se conecte la conexión.
 * Terminal significa «no lo reintentes solo», no «piérdelo».
 */
const CODIGOS_TERMINALES: ReadonlySet<string> = new Set<TenantResolutionErrorCode>([
  'invalid_phone_number_id',
  'unknown_channel',
  'connection_not_connected',
  'tenant_not_active',
  'integrity_error',
]);

/** ¿Merece otro intento automático? */
export function isRetryableTenantResolution(code: TenantResolutionErrorCode): boolean {
  return !CODIGOS_TERMINALES.has(code);
}

/**
 * No se pudo resolver el tenant, y repetir no va a ayudar.
 *
 * El `message` es EXCLUSIVAMENTE el código con su prefijo: acaba persistido en
 * `webhook_events.error_message`, así que no lleva el `phone_number_id`, ni el
 * teléfono del cliente, ni nada del payload. El valor consultado queda en
 * `phoneNumberId` para quien tenga el objeto en la mano y lo necesite para
 * diagnosticar; nunca se serializa por defecto.
 */
export class TenantResolutionError extends Error {
  readonly code: TenantResolutionErrorCode;
  readonly retryable = false;
  /** Valor consultado. NO va en `message` a propósito. */
  readonly phoneNumberId: string | null;

  constructor(code: TenantResolutionErrorCode, phoneNumberId: string | null = null) {
    super(`tenant_resolution:${code}`);
    this.name = 'TenantResolutionError';
    this.code = code;
    this.phoneNumberId = phoneNumberId;
  }
}

/**
 * La consulta no llegó a responder: red, timeout, 5xx de Supabase.
 *
 * Es la diferencia que un worker necesita para no marcar terminal un evento
 * perfectamente válido por un corte de treinta segundos.
 */
export class TenantResolverUnavailableError extends Error {
  readonly code: TenantResolutionErrorCode = 'resolver_unavailable';
  readonly retryable = true;

  constructor(detalle?: string) {
    // El detalle es un código corto del proveedor, nunca su mensaje completo:
    // ese texto puede traer fragmentos de la consulta.
    super(`tenant_resolution:resolver_unavailable${detalle ? `:${detalle}` : ''}`);
    this.name = 'TenantResolverUnavailableError';
  }
}

/**
 * Una conexión con el estado de su tenant, tal como la ve el repositorio.
 *
 * Los dos `status` llegan CRUDOS, sin interpretar. Quien decide qué estado vale
 * es este módulo, no la consulta: así la regla vive en un solo sitio y se puede
 * probar sin base de datos.
 */
export type TenantConnectionRecord = {
  readonly connectionId: string;
  readonly tenantId: string;
  readonly locationId: string | null;
  readonly connectionStatus: string;
  readonly tenantStatus: string;
};

export interface TenantResolverRepository {
  /**
   * Conexiones cuyo `phone_number_id` coincide EXACTAMENTE.
   *
   * Devuelve un array —no una fila— a propósito: la cardinalidad la comprueba
   * el resolver. Una API que devolviera «la fila» tendría que elegir en
   * silencio cuando hubiera dos, y elegir en silencio es justo lo que no
   * queremos.
   *
   * Debe leer AL MENOS DOS filas para que `> 1` sea detectable.
   *
   * Lanza `TenantResolverUnavailableError` si la consulta no llega a responder.
   */
  findByPhoneNumberId(phoneNumberId: string): Promise<TenantConnectionRecord[]>;
}

export interface ResolveTenantDeps {
  readonly repository: TenantResolverRepository;
}

/** Único estado de conexión que puede atender tráfico. */
export const CONNECTION_STATUS_OK = 'connected';
/** Único estado de tenant que puede atender tráfico. */
export const TENANT_STATUS_OK = 'active';

/**
 * `phone_number_id` utilizable, o `null`.
 *
 * Se RECORTA. El valor es una clave de igualdad exacta contra la base: un
 * espacio de sobra en el sobre produciría `unknown_channel` para un canal que
 * sí conocemos, y ese fallo es indistinguible de una conexión no dada de alta.
 * Recortar es lo único que se hace.
 *
 * NO se normaliza de ninguna otra forma. En concreto, no se convierte a número:
 * `phone_number_id` es un IDENTIFICADOR del proveedor, no una cantidad. Pasarlo
 * por `Number()` perdería ceros a la izquierda y, con quince o más dígitos,
 * precisión — dos maneras distintas de resolver el tenant equivocado.
 */
function normalizarPhoneNumberId(valor: string | null | undefined): string | null {
  if (typeof valor !== 'string') return null;
  const limpio = valor.trim();
  return limpio === '' ? null : limpio;
}

/**
 * Resuelve el negocio dueño de un canal de WhatsApp.
 *
 * Acepta `null`/`undefined` en la entrada a propósito: los tres extractores del
 * repo (`provenance`, `nfm`, `outbound-event`) devuelven `string | null`, y
 * obligar a cada caller a comprobarlo antes multiplicaría por tres el sitio
 * donde alguien puede decidir «bueno, si no hay, uso el del entorno». Aquí la
 * ausencia tiene UNA respuesta y es fallar.
 *
 * @throws {TenantResolutionError}            terminal
 * @throws {TenantResolverUnavailableError}   reintentable
 */
export async function resolveTenantByPhoneNumberId(
  phoneNumberId: string | null | undefined,
  deps: ResolveTenantDeps,
): Promise<TenantContext> {
  const canal = normalizarPhoneNumberId(phoneNumberId);
  // Sin canal NO se consulta la base. Una consulta con la cadena vacía podría
  // llegar a acertar el día que alguien inserte una conexión mal cargada.
  if (canal === null) {
    throw new TenantResolutionError('invalid_phone_number_id', null);
  }

  const filas = await deps.repository.findByPhoneNumberId(canal);

  // ── Cardinalidad, antes que cualquier otra validación ─────────────────────
  //
  // `uq_whatsapp_connections_phone_number_id` hace que `> 1` sea imposible
  // mientras el índice exista y sea válido. Se comprueba igual: un índice se
  // puede dejar caer, y el precio de esta comprobación es leer una fila más.
  if (filas.length === 0) {
    throw new TenantResolutionError('unknown_channel', canal);
  }
  if (filas.length > 1) {
    throw new TenantResolutionError('integrity_error', canal);
  }

  const fila = filas[0];

  // ── Estado de la conexión ─────────────────────────────────────────────────
  // Se distingue de `unknown_channel` a propósito: «no existe» y «existe pero
  // está desconectada» se arreglan de formas distintas, y un solo código
  // obligaría a mirar la base para saber cuál de las dos es.
  if (fila.connectionStatus !== CONNECTION_STATUS_OK) {
    throw new TenantResolutionError('connection_not_connected', canal);
  }

  // ── Estado del tenant ─────────────────────────────────────────────────────
  // Independiente del anterior y obligatorio: una suspensión debe cortar el
  // procesamiento AUNQUE la conexión siga marcada `connected`. Nadie va a
  // acordarse de desconectar los canales uno a uno al suspender un negocio.
  if (fila.tenantStatus !== TENANT_STATUS_OK) {
    throw new TenantResolutionError('tenant_not_active', canal);
  }

  // El contexto lleva el canal NORMALIZADO, no el crudo: es el que se usará
  // para responder, y debe ser el mismo con el que se acertó en la base.
  return buildTenantContext({
    tenantId: fila.tenantId,
    phoneNumberId: canal,
    locationId: fila.locationId,
    connectionId: fila.connectionId,
  });
}
