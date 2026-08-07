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
   * Dashboard operativo interno (Fase 6A). Server-only, nunca NEXT_PUBLIC_.
   * DASHBOARD_PASSWORD: contrasena compartida del panel. DASHBOARD_SESSION_SECRET:
   * secreto HMAC (>=32 chars) que firma la cookie de sesion. Si faltan, el
   * dashboard queda cerrado (fail-closed) y no autentica a nadie.
   */
  DASHBOARD_PASSWORD: optionalString,
  DASHBOARD_SESSION_SECRET: optionalString,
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
