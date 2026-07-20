import { normalizePhone } from '@/lib/phone';
import {
  buildLocationRequestPayload,
  buildMenuCtaPayload,
  kapsoSendResponseSchema,
} from './messages';

/**
 * Transporte HTTP hacia la API de Kapso — módulo puro (sin `server-only`).
 *
 * El `fetch` es inyectable para probar sin llamadas reales. El wrapper
 * server-only que lee el env vive en `client.ts`. Nunca se registran secretos,
 * bodies sensibles ni teléfonos completos.
 */

export type KapsoSendResult =
  | { ok: true; wamid: string }
  | {
      ok: false;
      error: 'invalid_phone' | 'http_error' | 'invalid_response' | 'timeout' | 'network_error';
      status?: number;
    };

/** Alias histórico (Fase 3.3A): el resultado es el mismo para todo envío. */
export type SendLocationResult = KapsoSendResult;

export interface KapsoTransportConfig {
  apiKey: string;
  /** phone_number_id por defecto (`KAPSO_PHONE_NUMBER_ID`). */
  phoneNumberId: string;
  /** URL base de la API de mensajes (ver placeholder documentado en client.ts). */
  baseUrl: string;
  timeoutMs?: number;
  /** Inyectable en pruebas; por defecto el fetch global. */
  fetchImpl?: typeof fetch;
}

/** Opciones comunes de envío. */
export interface SendOptions {
  /**
   * phone_number_id a usar en la ruta. Sirve para responder por el MISMO número
   * por el que llegó el evento entrante. Si se omite, se usa el del env.
   */
  phoneNumberId?: string | null;
}

export function createKapsoTransport(cfg: KapsoTransportConfig) {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const timeoutMs = cfg.timeoutMs ?? 10_000;

  /**
   * POST único hacia `{baseUrl}/{phone_number_id}/messages`.
   * No lanza: devuelve errores tipados. Todos los envíos pasan por aquí.
   */
  async function postMessage(
    payload: unknown,
    options?: SendOptions,
  ): Promise<KapsoSendResult> {
    const phoneNumberId = options?.phoneNumberId || cfg.phoneNumberId;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetchImpl(`${cfg.baseUrl}/${phoneNumberId}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': cfg.apiKey,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!res.ok) return { ok: false, error: 'http_error', status: res.status };

      let json: unknown;
      try {
        json = await res.json();
      } catch {
        return { ok: false, error: 'invalid_response' };
      }

      const parsed = kapsoSendResponseSchema.safeParse(json);
      if (!parsed.success) return { ok: false, error: 'invalid_response' };

      return { ok: true, wamid: parsed.data.messages[0].id };
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        return { ok: false, error: 'timeout' };
      }
      return { ok: false, error: 'network_error' };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    /**
     * Envía un `location_request_message` y devuelve el wamid de
     * `response.messages[0].id`. No lanza: devuelve errores tipados.
     */
    async sendLocationRequest(customerPhone: string): Promise<KapsoSendResult> {
      const to = normalizePhone(customerPhone);
      if (!to) return { ok: false, error: 'invalid_phone' };
      return postMessage(buildLocationRequestPayload(to));
    },

    /**
     * Envía el mensaje interactivo CTA URL con el botón "Ver menú" (Fase 5.2A/B).
     * `options.phoneNumberId` permite responder por el número del evento.
     * `options.menuUrl` (Fase 5.2B) permite enviar una URL con sesión.
     */
    async sendMenuCtaUrl(
      customerPhone: string,
      options?: SendOptions & { menuUrl?: string },
    ): Promise<KapsoSendResult> {
      const to = normalizePhone(customerPhone);
      if (!to) return { ok: false, error: 'invalid_phone' };
      return postMessage(buildMenuCtaPayload(to, options?.menuUrl), {
        phoneNumberId: options?.phoneNumberId,
      });
    },
  };
}

export type KapsoClient = ReturnType<typeof createKapsoTransport>;
