import 'server-only';
import { z } from 'zod';

/**
 * Variables de entorno server-only (ver `.env.example` y IDEA.md §13).
 *
 * IMPORTANTE: la validación es **lazy**. No se ejecuta al importar este módulo
 * ni durante `next build`; solo corre cuando algo llama a `getServerEnv()`
 * (en la práctica, la primera vez que se usa el cliente de Supabase). Así el
 * build de la Fase 1 no falla por faltar credenciales reales.
 */
// Opcional que trata la cadena vacía como "no definida": una variable presente
// pero vacía (placeholder) equivale a ausente y no debe fallar la validación de
// otras fases. Evita que un secreto opcional vacío bloquee endpoints que no lo usan.
const optionalString = z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.string().min(1).optional(),
);
const optionalUrl = z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.string().url().optional(),
);

const serverEnvSchema = z.object({
  // Requeridas para usar el cliente de Supabase (Fase 1+).
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),

  // Requeridas en fases posteriores (webhook / Kapso / correlación).
  // Opcionales por ahora para no bloquear otras fases.
  VERCEL_INTERNAL_TOKEN: optionalString,
  KAPSO_API_KEY: optionalString,
  KAPSO_WEBHOOK_SECRET: optionalString,
  KAPSO_PHONE_NUMBER_ID: optionalString,
  /** Override opcional de la URL base de la API de Kapso (ver client.ts). */
  KAPSO_API_BASE_URL: optionalUrl,

  /**
   * WhatsApp Cloud API DIRECTA (Meta). Solo existen en el deployment del
   * SANDBOX de Meta; en Production NO se definen, y sin ellas el módulo queda
   * apagado (ver `src/lib/channel/providers/meta-cloud/config.ts`).
   *
   *   META_CLOUD_ENABLED          interruptor; solo la cadena exacta `true` enciende
   *   META_APP_SECRET             firma `X-Hub-Signature-256` de los webhooks
   *   META_WEBHOOK_VERIFY_TOKEN   handshake GET del webhook (`hub.verify_token`)
   *   META_GRAPH_API_VERSION      versión de la Graph API (`v24.0`); el HOST no es
   *                               configurable, es una constante del adaptador
   *   META_SYSTEM_USER_TOKEN      token de envío. NO lo lee la configuración: lo
   *                               resuelve la conexión vía `credential_ref`
   *                               (`env:META_SYSTEM_USER_TOKEN`), con lista blanca
   */
  META_CLOUD_ENABLED: optionalString,
  META_APP_SECRET: optionalString,
  META_WEBHOOK_VERIFY_TOKEN: optionalString,
  META_GRAPH_API_VERSION: optionalString,
  META_SYSTEM_USER_TOKEN: optionalString,
  /**
   * Consola de conversaciones (F5, `/conversaciones`). Secreto HMAC (>=32
   * chars) de la cookie de sesión de la consola, que lleva usuario y tenant.
   * Distinto de DASHBOARD_SESSION_SECRET a propósito: una cookie del panel no
   * sirve en la consola ni al revés. Sin él, o sin META_CLOUD_ENABLED=true, la
   * consola no existe (404).
   */
  CHANNEL_CONSOLE_SESSION_SECRET: optionalString,

  APP_BASE_URL: optionalUrl,
  /** Secreto para generar tokens de sesión de menú (HMAC-SHA256). Fase 5.2B. */
  MENU_SESSION_SECRET: optionalString,
  /**
   * Alertas Telegram para incidencias de notificaciones (Fase 5.2D.5E.2).
   * SOLO server-side; nunca NEXT_PUBLIC_. Opcionales: si faltan, el worker no
   * envía alertas (sin fetch) y el resto del tick sigue igual.
   */
  TELEGRAM_BOT_TOKEN: optionalString,
  TELEGRAM_CHAT_ID: optionalString,
  /**
   * Decidir comprobantes desde el grupo (Fase 6D.3.C). Las dos OPCIONALES: si
   * falta cualquiera, `readCallbackConfig` devuelve `null`, la ruta del webhook
   * responde 401 a todo y el sistema se comporta como antes de la fase.
   *
   * TELEGRAM_WEBHOOK_SECRET  · el `secret_token` que Telegram devuelve en cada
   *   update. Telegram solo admite `A-Z a-z 0-9 _ -` y 1–256 caracteres.
   * TELEGRAM_CALLBACK_SECRET · clave HMAC de los botones. INDEPENDIENTE del bot
   *   token y del secreto del webhook; el mínimo de 32 caracteres es política
   *   nuestra, no un límite de Telegram —él no conoce este valor—.
   *
   * NO hay variable de usuarios autorizados (6D.3.E). La sustituye la membresía
   * ACTUAL del supergrupo, consultada a Telegram en cada pulsación: quien sale
   * del grupo pierde el acceso solo, sin que nadie edite nada.
   */
  TELEGRAM_WEBHOOK_SECRET: optionalString,
  TELEGRAM_CALLBACK_SECRET: optionalString,
  /**
   * Dashboard operativo interno (Fase 6A). Server-only, nunca NEXT_PUBLIC_.
   * DASHBOARD_PASSWORD: contrasena compartida del panel. DASHBOARD_SESSION_SECRET:
   * secreto HMAC (>=32 chars) que firma la cookie de sesion. Si faltan, el
   * dashboard queda cerrado (fail-closed) y no autentica a nadie.
   */
  DASHBOARD_PASSWORD: optionalString,
  DASHBOARD_SESSION_SECRET: optionalString,
  /**
   * Agent Core (Fase 6D.2F.3). Todas opcionales: si falta cualquiera, el agente
   * no llama a OpenAI y el sistema se comporta exactamente como antes.
   *
   * AI_ENABLED es el interruptor general; solo la cadena 'true' lo enciende
   * (cualquier otro valor, incluido vacío, deja el agente apagado).
   *
   * AI_TEST_PHONES limita el despliegue a una LISTA de teléfonos separados por
   * coma, por coincidencia exacta de dígitos. AI_TEST_PHONE es la forma
   * anterior —un solo número— y se conserva como respaldo: si AI_TEST_PHONES no
   * está definida (o está vacía, que aquí es lo mismo), se usa aquella. Ninguna
   * de las dos habilita a nadie por omisión.
   */
  AI_ENABLED: optionalString,
  /**
   * AI_ACCESS_MODE decide A QUIÉN atiende el agente: 'all' abre la demo a
   * cualquier teléfono; cualquier otro valor —ausente, vacío o inválido— deja
   * el modo 'allowlist'. Solo la cadena exacta 'all' abre nada, para que
   * ninguna variable perdida ni ningún typo lo hagan por su cuenta.
   */
  AI_ACCESS_MODE: optionalString,
  AI_TEST_PHONES: optionalString,
  AI_TEST_PHONE: optionalString,
  /**
   * Minutos que dura la pausa por takeover humano (Fase 6D.2F.5C.1).
   *
   * Se declara como cadena, igual que el resto: el esquema valida FORMA, y el
   * significado lo interpreta quien lo usa. Aquí lo hace
   * `humanTakeoverPauseMinutes()`, que ante cualquier valor imposible cae al
   * default en vez de tumbar el webhook — un número mal escrito no puede dejar
   * al negocio sin recibir mensajes.
   */
  HUMAN_TAKEOVER_PAUSE_MINUTES: optionalString,
  /**
   * Conversation Guard (Fase 6D.2F.6): 'off' | 'observe' | 'enforce'.
   *
   * Solo la cadena exacta 'enforce' habilita efectos reales —contención y pausa
   * automática—; ausente, vacía, con un typo o con cualquier otro valor queda
   * en 'observe', que mide y registra sin actuar. La dirección del fail-safe es
   * la contraria a AI_ACCESS_MODE porque lo peligroso también es lo contrario:
   * allí era abrir a todos, aquí es pausar a un cliente real que no hizo nada.
   */
  AI_GUARD_MODE: optionalString,
  /**
   * Minutos que dura la pausa automática del Guard. Mismo criterio que
   * HUMAN_TAKEOVER_PAUSE_MINUTES: cadena, interpretada por `guardPauseMinutes()`,
   * que ante cualquier valor imposible cae al default (30) sin lanzar.
   */
  AI_GUARD_PAUSE_MINUTES: optionalString,
  /**
   * Minutos que dura la pausa cuando el Guard escala a una PERSONA —agresión
   * sostenida, o el menú mandado tres veces sin que el pedido avance—.
   *
   * Default 720 (doce horas) y no 30: ahí no se está conteniendo un bucle, se
   * está reconociendo que el agente no puede resolver esa conversación, y
   * volver a media hora reabre el problema. Mismo criterio de lectura que las
   * otras dos: cualquier valor imposible cae al default sin lanzar.
   */
  AI_GUARD_HANDOFF_PAUSE_MINUTES: optionalString,
  /**
   * ACK durable del webhook (Fase 6D.2F.5C.1). Solo la cadena 'true' lo
   * enciende; ausente o cualquier otro valor deja el procesamiento EN LÍNEA,
   * que es el comportamiento anterior a 5C.1.
   *
   * El default apagado es deliberado: el modo nuevo se activa cuando se decide,
   * no por el hecho de desplegar. El negocio es el mismo en los dos modos — lo
   * único que cambia es si se procesa antes o después de responder.
   */
  WEBHOOK_ASYNC_ACK: optionalString,
  /**
   * Almacenamiento de comprobantes de pago en Cloudflare R2 (Fase 6D.2F.5D.2).
   *
   * Todas opcionales: si falta cualquiera, `readPaymentProofStorageConfig()`
   * devuelve `null` y la captura falla cerrado con `not_configured`. Nada más
   * del sistema cambia — igual que Telegram o Mapbox.
   *
   * Server-only, jamás `NEXT_PUBLIC_`. El secreto no se imprime, no se guarda en
   * la base de datos y no se devuelve desde ningún endpoint.
   *
   * NO existe `R2_ENDPOINT`, por la misma razón que no existe `OPENAI_BASE_URL`:
   * el endpoint se deriva de `R2_ACCOUNT_ID` y es constante en el módulo. Una
   * variable de más ahí permitiría que un valor mal puesto enviara una petición
   * firmada —y con ella el acceso al bucket— a un host arbitrario.
   */
  R2_ACCOUNT_ID: optionalString,
  R2_ACCESS_KEY_ID: optionalString,
  R2_SECRET_ACCESS_KEY: optionalString,
  R2_BUCKET: optionalString,
  /**
   * Prefijo de esta instalación dentro del bucket. Es lo que permite reutilizar
   * el módulo con otro cliente sin escribir el nombre de ningún negocio en el
   * código. Debe cumplir `^[a-z0-9][a-z0-9-]{0,62}$`, igual que la constraint
   * `payment_proofs_storage_namespace_format` de 0017.
   */
  PAYMENT_PROOF_STORAGE_NAMESPACE: optionalString,
  /**
   * Días de retención. Solo alimenta `storage_expires_at`, que es METADATO
   * INFORMATIVO: quien borra de verdad es la Lifecycle Rule de R2. Cadena, como
   * el resto de números, interpretada por `paymentProofRetentionDays()`, que
   * ante cualquier valor imposible cae a 30 sin lanzar.
   */
  PAYMENT_PROOF_RETENTION_DAYS: optionalString,
  OPENAI_API_KEY: optionalString,
  OPENAI_MODEL: optionalString,
  // Sin OPENAI_BASE_URL a propósito: el host de OpenAI es una constante del
  // adaptador. Hacerlo configurable permitiría que una variable mal puesta
  // enviara el Bearer de la clave a un host arbitrario, y no hay ningún
  // requisito de proxy que lo justifique. En pruebas se inyecta `fetch`.
});

export type ServerEnv = z.infer<typeof serverEnvSchema>;

let cached: ServerEnv | null = null;

/**
 * Valida y devuelve las variables de entorno server-only.
 * Cachea el resultado tras la primera validación exitosa.
 */
export function getServerEnv(): ServerEnv {
  if (cached) return cached;

  const parsed = serverEnvSchema.safeParse(process.env);
  if (!parsed.success) {
    // No exponer valores; solo los nombres de las variables inválidas.
    const missing = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(
      `Variables de entorno inválidas o faltantes: ${missing}. ` +
        'Revisa .env.example y configura tu entorno.',
    );
  }

  cached = parsed.data;
  return cached;
}
