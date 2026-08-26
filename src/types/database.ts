/**
 * Tipos del modelo de datos de La Fija Orders.
 *
 * Reflejan el esquema definido en `supabase/migrations/0001_init.sql`.
 * Se mantienen a mano en la Fase 1; en fases posteriores pueden
 * regenerarse con `supabase gen types typescript`.
 */

// ── Uniones controladas (deben coincidir con los CHECK del SQL) ──

export const MENU_CATEGORIES = ['plato', 'bebida', 'extra'] as const;
export type MenuCategory = (typeof MENU_CATEGORIES)[number];

export const DELIVERY_TYPES = ['delivery', 'pickup'] as const;
export type DeliveryType = (typeof DELIVERY_TYPES)[number];

/**
 * Método de pago manual (Fase 6D.1). En base es nullable SIN default: los
 * pedidos históricos y los del WhatsApp Flow quedan `NULL` ("pago no
 * registrado"). Solo los pedidos creados desde /menu guardan 'cash' | 'qr'.
 *
 * ESTE ES EL TIPO DE **LECTURA**, y por eso sigue incluyendo 'cash' aunque
 * desde 5D.9N ningún pedido nuevo pueda nacer así. Los pedidos de efectivo ya
 * creados no desaparecen: el panel los muestra, el comprobante los asocia y las
 * notificaciones los despachan igual que antes. Estrecharlo a `['qr']` rompería
 * justamente esa lectura histórica. Para CREAR, ver `NEW_ORDER_PAYMENT_METHODS`.
 */
export const PAYMENT_METHODS = ['cash', 'qr'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/**
 * Métodos admitidos al CREAR un pedido (Fase 5D.9N). Solo QR.
 *
 * Es un tipo distinto y más estrecho a propósito: `PaymentMethod` describe lo
 * que puede haber ESCRITO en la tabla —incluidos los 'cash' históricos— y este
 * describe lo que se puede escribir A PARTIR DE AHORA. Confundirlos es lo que
 * llevaría a estrechar el de lectura y perder los pedidos viejos.
 *
 * `NewOrderPaymentMethod` es asignable a `PaymentMethod`, así que todo lo que ya
 * leía pedidos sigue compilando sin tocarse.
 *
 * La autoridad final NO es este tipo: es la base (0024 — `create_order_web_v3`
 * rechaza cualquier valor distinto de 'qr', y el trigger `trg_orders_require_qr`
 * lo impide para cualquier INSERT). Esto solo evita el viaje de red.
 */
export const NEW_ORDER_PAYMENT_METHODS = ['qr'] as const;
export type NewOrderPaymentMethod = (typeof NEW_ORDER_PAYMENT_METHODS)[number];

/**
 * Modo de tarificación del envío (Fase 6D.2B). En base es nullable SIN default y
 * lo DERIVA el servidor (`create_order_web_v3`), nunca el cliente:
 *   - `'dynamic'` → pedido delivery que se cotiza con Mapbox + tarifario;
 *   - `null`      → pickup, históricos, WhatsApp Flow y pedidos de `create_order_web_v2`
 *                   (legacy: comportamiento actual sin cotización dinámica).
 */
export const DELIVERY_PRICINGS = ['dynamic'] as const;
export type DeliveryPricing = (typeof DELIVERY_PRICINGS)[number];

/**
 * Estado de la cotización de envío dinámico (Subfase C). Nullable SIN default:
 *   - `'pending'`         → delivery dinámico esperando ubicación/cotización;
 *   - `'quoted'`          → cotización aplicada (distancia + costo escritos);
 *   - `'failed'`          → fallo técnico del proveedor de rutas (reintentable);
 *   - `'pending_manual'`  → distancia > 16 km: SÍ se reparte, el precio lo pone
 *                           una persona desde el dashboard. El pedido sigue
 *                           vivo y el QR NO se envía hasta aplicar la tarifa;
 *   - `'out_of_coverage'` → HISTÓRICO. Lo escribían las RPC v1 por distancia
 *                           (> 18 km). El flujo v2 ya no lo produce y la RPC v2
 *                           lo rechaza; se conserva por los pedidos que ya lo
 *                           llevan y porque sigue en el CHECK de la tabla;
 *   - `null`              → no aplica (pickup / legacy / Flow).
 */
export const DELIVERY_QUOTE_STATUSES = [
  'pending',
  'quoted',
  'failed',
  'pending_manual',
  'out_of_coverage',
] as const;
export type DeliveryQuoteStatus = (typeof DELIVERY_QUOTE_STATUSES)[number];

export const ORDER_STATUSES = [
  'draft',
  'awaiting_location',
  'confirmed',
  'preparing',
  'ready',
  'on_the_way',
  'delivered',
  'cancelled',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const WEBHOOK_EVENT_STATUSES = ['received', 'processed', 'failed'] as const;
export type WebhookEventStatus = (typeof WEBHOOK_EVENT_STATUSES)[number];

// ── Agent Foundation (0014) ──
// Dominios del Agent Core conversacional. Deben coincidir exactamente con los
// CHECK de `supabase/migrations/0014_agent_foundation.sql`.

/** `active` = el agente puede responder; `paused` = control humano/externo. */
export const AGENT_CONVERSATION_STATES = ['active', 'paused'] as const;
export type AgentConversationState = (typeof AGENT_CONVERSATION_STATES)[number];

export const AGENT_MESSAGE_DIRECTIONS = ['inbound', 'outbound'] as const;
export type AgentMessageDirection = (typeof AGENT_MESSAGE_DIRECTIONS)[number];

export const AGENT_MESSAGE_ROLES = ['user', 'assistant'] as const;
export type AgentMessageRole = (typeof AGENT_MESSAGE_ROLES)[number];

/**
 * Quién produjo el mensaje. `automation` son los salientes DETERMINÍSTICOS del
 * backend (order_received, confirmation, location_request, QR, CTA del menú por
 * isMenuIntent/TESTMENU9842); se separa de `ai` para que no contaminen
 * `first_ai_message_at` ni las métricas del Agent Core.
 *
 * Solo cuatro combinaciones direction/role/actor son válidas (de 16 posibles):
 *   customer   → inbound  / user
 *   ai         → outbound / assistant
 *   human      → outbound / assistant
 *   automation → outbound / assistant
 */
export const AGENT_MESSAGE_ACTORS = ['customer', 'ai', 'human', 'automation'] as const;
export type AgentMessageActor = (typeof AGENT_MESSAGE_ACTORS)[number];

/** `text` exige `content`; el resto puede tenerlo en `null` (nunca vacío). */
export const AGENT_MESSAGE_CONTENT_TYPES = [
  'text',
  'image',
  'audio',
  'video',
  'document',
  'sticker',
  'location',
  'interactive',
  'unknown',
] as const;
export type AgentMessageContentType = (typeof AGENT_MESSAGE_CONTENT_TYPES)[number];

/**
 * Estado de una ejecución del agente.
 *   - `processing`     → reclamado, antes de OpenAI o durante;
 *   - `sending`        → superó la barrera #2, envío en vuelo;
 *   - `completed`      → respondió;
 *   - `skipped_paused` → la conversación estaba pausada (ver barrera);
 *   - `failed`         → fallo determinado, no salió nada;
 *   - `send_unknown`   → envío ambiguo: pudo salir. NUNCA se reenvía a ciegas.
 */
export const AGENT_RUN_STATUSES = [
  'processing',
  'sending',
  'completed',
  'skipped_paused',
  'failed',
  'send_unknown',
] as const;
export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number];

/** Barrera de pausa que detuvo el run. Solo se puebla en `skipped_paused`. */
export const AGENT_RUN_BARRIERS = ['pre_openai', 'pre_send'] as const;
export type AgentRunBarrier = (typeof AGENT_RUN_BARRIERS)[number];

export const AGENT_CONTROL_ACTIONS = ['pause', 'resume'] as const;
export type AgentControlAction = (typeof AGENT_CONTROL_ACTIONS)[number];

/** Origen de un cambio de control. Mismo dominio que `pause_source`. */
export const AGENT_CONTROL_SOURCES = [
  'business_app',
  'dashboard',
  'api',
  'system',
] as const;
export type AgentControlSource = (typeof AGENT_CONTROL_SOURCES)[number];

// ── Comprobantes de pago (0017) ──
// Dominios del módulo Payment Proof. Deben coincidir EXACTAMENTE con los CHECK
// de `supabase/migrations/0017_payment_proofs.sql`.

/**
 * Cómo se decidió la asociación del comprobante con un pedido.
 *
 *   `reply_to_qr`           el cliente respondió CITANDO el mensaje del QR:
 *                           `message.context.id` coincide con
 *                           `order_notifications.external_message_id`. Vínculo
 *                           exacto, observado en Production el 19-08-2026.
 *   `single_open_qr_order`  sin vínculo exacto, pero había exactamente UN
 *                           pedido QR abierto para ese teléfono.
 *   `ambiguous`             había dos o más. NO se elige ninguno y `order_id`
 *                           queda `null`: adjudicar al azar sería peor que no
 *                           adjudicar.
 *   `manual`                una persona del panel adjudicó un `ambiguous` a uno
 *                           de sus candidatos (0019). Valor propio y no reuso
 *                           de `single_open_qr_order`: aquel significa «el
 *                           sistema lo dedujo», y confundirlos borraría para
 *                           siempre la diferencia con «alguien lo decidió».
 */
export const PAYMENT_PROOF_MATCH_METHODS = [
  'reply_to_qr',
  'single_open_qr_order',
  // ── Añadidos en 5D.9J (0021) ──
  //
  //   `current_qr_order`  había DOS O MÁS QR abiertos dentro de la ventana
  //                       automática y se eligió aquel cuya confirmación se
  //                       envió más recientemente. Valor propio y no reuso de
  //                       `single_open_qr_order`, que afirma «no había
  //                       alternativa»: aquí sí la había y el sistema eligió.
  //   `attached`          no eligió nada: el pedido ya tenía un episodio de
  //                       pago ABIERTO y este archivo se unió a él. Lo escribe
  //                       la RPC bajo lock, nunca el resolver puro.
  //   `duplicate`         no eligió nada: es byte a byte otro archivo que ya
  //                       recibimos del mismo teléfono, y hereda su episodio.
  //   `unresolved`        no se pudo determinar ningún pedido. El motivo vive
  //                       en `routing_exception`.
  'current_qr_order',
  'attached',
  'duplicate',
  'ambiguous',
  'manual',
  'unresolved',
] as const;
export type PaymentProofMatchMethod = (typeof PAYMENT_PROOF_MATCH_METHODS)[number];

/**
 * POR QUÉ un comprobante NO tiene episodio de pago (0020).
 *
 * Ojo con la pregunta exacta: NO es «no sabemos de quién es». Es «no abre ni se
 * une a ningún intento». A menudo solo se da lo segundo — el cliente puede
 * haber señalado su pedido con toda claridad y aun así no haber nada que abrir.
 *
 * El dominio no es una lista de casos: es LA LISTA DE FILTROS que descartan un
 * pedido en `esCandidatoAutomatico`, más una contradicción. Por eso ninguno es
 * un cajón de sastre y cada uno responde a un predicado comprobable.
 */
export const PAYMENT_PROOF_ROUTING_EXCEPTIONS = [
  /** El sha dice un pedido y la respuesta explícita dice otro. */
  'signal_conflict',
  /** Había QR, pero fuera de la ventana automática (dentro de la de descubrimiento). */
  'expired_target',
  /** El pedido ya tiene un pago que aceptó una persona. Cerrado. */
  'payment_already_accepted',
  /** El pedido está cancelado o entregado: ya no espera pago. */
  'closed_order',
] as const;
export type PaymentProofRoutingException =
  (typeof PAYMENT_PROOF_ROUTING_EXCEPTIONS)[number];

/** Clase de archivo recibida. Es nuestra clasificación, no el MIME. */
export const PAYMENT_PROOF_CONTENT_TYPES = ['image', 'document'] as const;
export type PaymentProofContentType = (typeof PAYMENT_PROOF_CONTENT_TYPES)[number];

/**
 * Estado de la CAPTURA del archivo (Kapso → R2), separado del análisis.
 *
 * Existe porque el claim ocurre ANTES del efecto: la fila se inserta primero
 * —`source_message_id` UNIQUE es el claim— y solo después se descarga y se
 * sube. Sin este campo, «existe la fila» y «el archivo está a salvo» serían
 * indistinguibles, y una reentrega del mismo WAMID daría por hecho un archivo
 * que se perdió en un crash.
 *
 *   `capturing`  hay claim, NO hay archivo todavía.
 *   `stored`     el objeto está en R2 y los campos `storage_*` lo dicen.
 *   `failed`     no se pudo; `capture_error_code` dice por qué.
 *
 * El reintento NO tiene calendario propio: lo aporta `webhook_events` (0016),
 * que ya reclama con lease y cuenta intentos. Ver [[0017_payment_proofs.sql]].
 */
export const PAYMENT_PROOF_CAPTURE_STATUSES = ['capturing', 'stored', 'failed'] as const;
export type PaymentProofCaptureStatus = (typeof PAYMENT_PROOF_CAPTURE_STATUSES)[number];

/**
 * Dónde viven los bytes. Los binarios NO se guardan en Postgres.
 *
 * El campo existe con nombre neutral —y no `r2_key`— para que cambiar de
 * proveedor no obligue a reinterpretar una columna bautizada como el proveedor
 * de hoy.
 */
export const PAYMENT_PROOF_STORAGE_PROVIDERS = ['r2'] as const;
export type PaymentProofStorageProvider = (typeof PAYMENT_PROOF_STORAGE_PROVIDERS)[number];

/**
 * Ciclo del análisis automático.
 *
 * `blocked` es el estado INICIAL, no `pending`: cuando la fila se crea todavía
 * no hay bytes, y decir `pending` sería prometer un trabajo imposible. Solo se
 * sale de ahí cuando `capture_status` llega a `stored`, y eso lo garantiza una
 * constraint — el worker no puede descubrir una fila sin archivo ni aunque su
 * consulta esté mal escrita.
 *
 * `failed` puede ser reintentable o terminal, y quien lo decide NO es este
 * estado sino `analysis_next_attempt_at`:
 *
 *   `failed` + cita  → reintentable; el archivo ya está en R2, así que reintentar
 *                      no cuesta otra descarga al proveedor.
 *   `failed` sin cita → TERMINAL. Agotados los intentos, nadie lo reclama solo.
 *
 * Sin esa distinción, un comprobante que falle siempre volvería a analizarse en
 * cada tick del cron y gastaría una llamada a OpenAI cada minuto.
 */
export const PAYMENT_PROOF_ANALYSIS_STATUSES = [
  'blocked',
  'pending',
  'processing',
  'completed',
  'failed',
] as const;
export type PaymentProofAnalysisStatus = (typeof PAYMENT_PROOF_ANALYSIS_STATUSES)[number];

/**
 * Veredicto del modelo sobre QUÉ es el archivo. Es asistencia, nunca autoridad.
 *
 * `not_payment_proof` NO borra ni oculta nada: si el archivo llegó dentro de un
 * contexto QR válido, se conserva y lo juzga una persona. Un modelo no destruye
 * evidencia.
 */
export const PAYMENT_PROOF_CLASSIFICATIONS = [
  'payment_proof',
  'uncertain',
  'not_payment_proof',
] as const;
export type PaymentProofClassification = (typeof PAYMENT_PROOF_CLASSIFICATIONS)[number];

/**
 * La autoridad sobre el pago. Solo la escribe el dashboard.
 *
 * ⚠ Desde 5D.9J la autoridad ACTIVA vive en `payment_attempts.review_status`.
 * La columna homónima de `payment_proofs` queda como histórico congelado: no se
 * reescribe, no se lee para decidir y **no genera tareas nuevas**. El dominio
 * es el mismo porque el backfill copió los valores tal cual.
 */
export const PAYMENT_PROOF_REVIEW_STATUSES = [
  'pending_review',
  'accepted',
  'rejected',
] as const;
export type PaymentProofReviewStatus = (typeof PAYMENT_PROOF_REVIEW_STATUSES)[number];

// ── Intentos de pago (0020) ──

/**
 * Si el episodio nació DENTRO DE PLAZO.
 *
 * Se calcula con dos datos y nada más:
 *
 *     received_at − confirmation.sent_at > QR_AUTO_MATCH_WINDOW_MS  →  'late'
 *
 * En particular NO depende de que el pedido tenga intentos rechazados
 * anteriores: un `rejected` responde «¿puede volver a intentarlo?» —sí— pero no
 * responde «¿sigue dentro de plazo?». Rechazar un comprobante no reenvía el QR
 * ni reinicia su reloj.
 *
 * NO es `match_method`: aquel dice CÓMO se supo de qué pedido es, esto dice SI
 * llegó a tiempo. Un comprobante puede tener identidad perfecta y llegar tarde.
 */
export const PAYMENT_ATTEMPT_OPENED_AS = ['normal', 'late'] as const;
export type PaymentAttemptOpenedAs = (typeof PAYMENT_ATTEMPT_OPENED_AS)[number];

// ── Filas ──

export interface MenuItem {
  id: string;
  code: string;
  name: string;
  category: MenuCategory;
  price: number;
  is_active: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface Order {
  id: string;
  order_number: string;
  customer_phone: string;
  customer_name: string | null;
  delivery_type: DeliveryType;
  notes: string | null;
  status: OrderStatus;
  subtotal_amount: number;
  delivery_amount: number;
  total_amount: number;
  currency: string;
  flow_token: string | null;
  source_message_id: string | null;
  location_request_message_id: string | null;
  raw_flow_response: unknown | null;
  delivery_latitude: number | null;
  delivery_longitude: number | null;
  delivery_address: string | null;
  delivery_location_name: string | null;
  /** Sesión de menú que originó el pedido (checkout web). `null` en pedidos de WhatsApp Flow. */
  menu_session_id: string | null;
  /** Huella SHA-256 del carrito; distingue reintento de reutilización del enlace. */
  checkout_fingerprint: string | null;
  /** Modo de tarificación del envío (6D.2B). `'dynamic'` o `null` (legacy). */
  delivery_pricing: DeliveryPricing | null;
  /** Estado de la cotización de envío dinámico (6D.2B). `null` en legacy/pickup. */
  delivery_quote_status: DeliveryQuoteStatus | null;
  /** Distancia real de ruta usada para cotizar (m, auditoría). `null` hasta cotizar. */
  delivery_distance_meters: number | null;
  created_at: string;
  updated_at: string;
  confirmed_at: string | null;
}

export interface OrderItem {
  id: string;
  order_id: string;
  menu_item_id: string | null;
  product_code: string;
  product_name_snapshot: string;
  unit_price_snapshot: number;
  quantity: number;
  subtotal: number;
  created_at: string;
}

export interface WebhookEvent {
  id: string;
  event_id: string | null;
  message_id: string | null;
  event_name: string | null;
  payload: unknown | null;
  status: WebhookEventStatus;
  error_message: string | null;
  processed_at: string | null;
  created_at: string;
}

export interface MenuSession {
  id: string;
  source_message_id: string;
  token_hash: string;
  customer_phone: string;
  phone_number_id: string;
  created_at: string;
  expires_at: string;
}

// ── Filas del Agent Foundation (0014) ──

/**
 * Estado ACTUAL de la conversación (el historial de pausas vive en
 * `agent_control_events`). `customer_phone` es la identidad durable.
 */
export interface AgentConversation {
  id: string;
  /** Solo dígitos, normalizado con `normalizePhone`. UNIQUE. */
  customer_phone: string;
  /** Referencia técnica cambiante del proveedor; nunca identidad. */
  last_provider_conversation_id: string | null;
  /** Número del negocio por el que responder. Nullable: no bloquea persistir. */
  provider_phone_number_id: string | null;
  state: AgentConversationState;
  paused_at: string | null;
  /** `null` con `state='paused'` = pausa indefinida (takeover humano). */
  pause_expires_at: string | null;
  pause_reason: string | null;
  pause_source: AgentControlSource | null;
  /** Último resume. Solo poblado mientras `state='active'`. */
  resumed_at: string | null;
  first_customer_message_at: string | null;
  first_ai_message_at: string | null;
  /** DERIVADA por trigger: máximo exacto de los cuatro `last_*`. No escribir. */
  last_message_at: string | null;
  last_customer_message_at: string | null;
  last_ai_message_at: string | null;
  last_human_message_at: string | null;
  last_automation_message_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Mensaje REAL del canal. Nunca marcadores internos. */
export interface AgentMessage {
  id: string;
  agent_conversation_id: string;
  /** WAMID. `null` mientras un envío de IA siga ambiguo (`send_unknown`). */
  provider_message_id: string | null;
  provider_conversation_id: string | null;
  direction: AgentMessageDirection;
  role: AgentMessageRole;
  actor: AgentMessageActor;
  /** Obligatorio si `content_type='text'`; `null` permitido en el resto. */
  content: string | null;
  content_type: AgentMessageContentType;
  /** Objeto JSON o `null`. Sin secretos, tokens ni URLs tokenizadas. */
  metadata: Record<string, unknown> | null;
  message_timestamp: string;
  created_at: string;
}

/** Ejecución del agente para UN mensaje entrante (`source_message_id` UNIQUE). */
export interface AgentRun {
  id: string;
  agent_conversation_id: string;
  /** WAMID entrante. UNIQUE: idempotencia semántica de la reacción de la IA. */
  source_message_id: string;
  source_agent_message_id: string | null;
  /** `null` en un `completed` puede significar mensaje purgado por retención. */
  response_message_id: string | null;
  status: AgentRunStatus;
  attempt_count: number;
  model: string | null;
  tool_rounds: number;
  skipped_at_barrier: AgentRunBarrier | null;
  started_at: string;
  completed_at: string | null;
  error_code: string | null;
  created_at: string;
  updated_at: string;
}

/** Auditoría append-only de pausa/reanudación. */
export interface AgentControlEvent {
  id: string;
  agent_conversation_id: string;
  action: AgentControlAction;
  source: AgentControlSource;
  reason: string | null;
  provider_message_id: string | null;
  /** Solo válido con `action='pause'`. */
  expires_at: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
}

// ── Fila de intentos de pago (0020) ──

/**
 * UN episodio de pago: llegó dinero (o eso dice el cliente), alguien lo mira
 * UNA vez y decide UNA vez.
 *
 *     orders            qué pidió el cliente
 *       ↓ 1:N
 *     payment_attempts  UN episodio de pago · UNA decisión humana
 *       ↓ 1:N
 *     payment_proofs    UN archivo recibido · evidencia, nunca se borra
 *
 * Existe porque la revisión NO es una propiedad del archivo. Cuando un cliente
 * manda tres archivos del mismo pago —una foto, un PDF, una captura— antes
 * había tres tareas y nada impedía aceptar una y rechazar otra.
 *
 * Un pedido puede tener VARIOS intentos a lo largo del tiempo: rechazado,
 * rechazado, aceptado. Pero como mucho UNO **vivo** —abierto o aceptado— y eso
 * lo garantiza `uq_payment_attempts_live`, no el código.
 */
export interface PaymentAttempt {
  id: string;
  order_id: string;
  /**
   * Dígitos normalizados. Se DUPLICA respecto a `orders` a propósito: es el
   * teléfono desde el que llegó el pago, y podría dejar de coincidir con el del
   * pedido si algún día se editara. Son dos hechos distintos.
   */
  customer_phone: string;
  /** TIEMPO DE EVENTO del primer archivo del episodio. Nunca `now()`. */
  opened_at: string;
  opened_as: PaymentAttemptOpenedAs;
  /** LA AUTORIDAD HUMANA, y desde 5D.9J la única activa. Nunca la IA. */
  review_status: PaymentProofReviewStatus;
  reviewed_at: string | null;
  created_at: string;
  updated_at: string;
}

// ── Fila de comprobantes de pago (0017) ──

/**
 * Un comprobante de pago recibido por WhatsApp.
 *
 * La tabla es la fuente ESTRUCTURADA de verdad: qué llegó, de quién, a qué
 * pedido corresponde y qué se pudo leer. Los BYTES no están aquí — viven en
 * Cloudflare R2 privado y esta fila solo guarda su clave.
 *
 * La fila sobrevive a su archivo: R2 borra el objeto a los 30 días por
 * Lifecycle, y todo lo demás —análisis, monto detectado, banco, referencia,
 * asociación y la decisión humana— se conserva indefinidamente.
 */
export interface PaymentProof {
  id: string;
  /** Dígitos normalizados, mismo formato que `agent_conversations`. */
  customer_phone: string;
  /** WAMID del entrante que trajo el archivo. UNIQUE: la idempotencia entera. */
  source_message_id: string;

  /** `null` cuando no se pudo adjudicar con certeza (`match_method='ambiguous'`). */
  order_id: string | null;
  match_method: PaymentProofMatchMethod;
  /** Cuántos pedidos QR abiertos había al decidir. Hace comprobable el veredicto. */
  candidate_count: number;
  /** WAMID del mensaje del QR que el cliente citó, si lo citó. */
  context_message_id: string | null;

  content_type: PaymentProofContentType;
  media_id: string | null;
  /** Para RECONOCER que dos filas traen el mismo archivo. NUNCA para deduplicar. */
  media_sha256: string | null;
  media_mime_type: string | null;
  /** Base para medir consumo de almacenamiento. Sobrevive a la expiración del objeto. */
  media_byte_size: number | null;
  media_filename: string | null;

  capture_status: PaymentProofCaptureStatus;
  capture_error_code: string | null;
  /** Nace en 1: la fila la crea quien va a hacer el trabajo. */
  capture_attempt_count: number;
  capture_max_attempts: number;
  /**
   * Desde cuándo se intenta. Distingue «alguien vivo lo está haciendo» de
   * «murió a medias» cuando dos entregas distintas traen el mismo WAMID.
   * `null` en cualquier estado que no sea `capturing`.
   */
  capture_claimed_at: string | null;

  /** Los cuatro `storage_*` existen si y solo si `capture_status='stored'`. */
  storage_provider: PaymentProofStorageProvider | null;
  /** Namespace realmente usado. No es un tenant_id: es el prefijo de la clave. */
  storage_namespace: string | null;
  /**
   * Solo la object key. Nunca una URL, un host, un token ni una firma.
   *
   * DETERMINÍSTICA: `<namespace>/<yyyy>/<mm>/<id>.<ext>`, derivada solo de datos
   * durables de esta fila —namespace, el año y mes de `created_at`, el `id` y la
   * extensión del MIME—, nunca de `now()` ni de un UUID nuevo por intento. Por
   * eso un reintento tras un crash sube encima del mismo objeto en vez de dejar
   * un huérfano, y por eso ningún proof puede pisar el archivo de otro.
   */
  storage_key: string | null;
  storage_stored_at: string | null;
  /** INFORMATIVA. Quien borra es la Lifecycle Rule de R2, no esta columna. */
  storage_expires_at: string | null;

  analysis_status: PaymentProofAnalysisStatus;
  analysis_classification: PaymentProofClassification | null;
  /** 0.00 a 1.00. */
  analysis_confidence: number | null;
  analysis_error_code: string | null;
  analysis_claim_token: string | null;
  analysis_claimed_at: string | null;
  /** Se incrementa AL RECLAMAR, no al fallar: un proceso muerto a mitad ya cuenta. */
  analysis_attempt_count: number;
  /** Tope de intentos, en la fila para poder ajustarlo caso a caso. */
  analysis_max_attempts: number;
  /**
   * Cuándo vuelve a estar disponible para el worker.
   *
   * Solo tiene sentido con `analysis_status='failed'`, y **su ausencia allí es
   * la marca de fallo TERMINAL**: sin cita no se vuelve a reclamar solo. Es lo
   * que impide que un comprobante que falla siempre gaste una llamada a OpenAI
   * en cada tick del cron, para siempre.
   */
  analysis_next_attempt_at: string | null;
  analysis_completed_at: string | null;

  // ── Episodio de pago (0020) ──

  /**
   * A qué EPISODIO pertenece este archivo. `null` = a ninguno.
   *
   * Las tareas del mostrador se leen de `payment_attempts`, así que un
   * comprobante sin episodio no genera tarea. Después de 0023 eso solo puede
   * ocurrir con `routing_exception` puesto o sin pedido: un archivo adjudicado
   * jamás queda mudo.
   */
  attempt_id: string | null;
  /**
   * Este archivo es BYTE A BYTE otro que ya recibimos del mismo teléfono.
   *
   * NO es una clave de deduplicación destructiva: la fila duplicada existe, se
   * conserva y guarda su propio WAMID. Lo único que cambia es que no abre una
   * segunda tarea ni consume otro pedido.
   */
  duplicate_of_id: string | null;
  /** Por qué no hay episodio. Ver `PAYMENT_PROOF_ROUTING_EXCEPTIONS`. */
  routing_exception: PaymentProofRoutingException | null;

  detected_amount: number | null;
  /**
   * El monto TAL COMO SE VE, sin normalizar.
   *
   * En Bolivia se escribe «Bs 1.234,50» —punto de miles, coma decimal—, y un
   * modelo con convención anglosajona puede devolver 1.234. Con el crudo
   * delante, quien revisa ve al instante qué pasó.
   */
  detected_amount_raw: string | null;
  detected_currency: string | null;
  detected_bank: string | null;
  detected_destination_account: string | null;
  detected_reference: string | null;
  /** Texto, no fecha: lo impreso puede ser ambiguo y convertirlo sería decidir. */
  detected_payment_date: string | null;
  detected_payer_name: string | null;
  /**
   * Lo calcula EXCLUSIVAMENTE el backend contra `orders.total_amount`.
   * El modelo nunca lo reporta: la aritmética que toca dinero no se delega.
   * `null` = no se pudo comparar.
   */
  amount_matches_order: boolean | null;

  review_status: PaymentProofReviewStatus;
  reviewed_at: string | null;
  review_notes: string | null;

  /** Instante del proveedor: cuándo lo mandó el cliente, no cuándo se procesó. */
  received_at: string;
  created_at: string;
  updated_at: string;
}
