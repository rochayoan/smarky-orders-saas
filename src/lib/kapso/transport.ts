import { normalizePhone } from '@/lib/phone';
import { buildLocationRequestPayload, kapsoSendResponseSchema } from './messages';

/**
 * Transporte HTTP hacia la API de Kapso — módulo puro (sin `server-only`).
 *
 * El `fetch` es inyectable para probar sin llamadas reales. El wrapper
 * server-only que lee el env vive en `client.ts`. Nunca se registran secretos,
 * bodies sensibles ni teléfonos completos.
 */

export type SendLocationResult =
  | { ok: true; wamid: string }
  | {
      ok: false;
      error: 'invalid_phone' | 'http_error' | 'invalid_response' | 'timeout' | 'network_error';
      status?: number;
    };

export interface KapsoTransportConfig {
  apiKey: string;
  phoneNumberId: string;
  /** URL base de la API de mensajes (ver placeholder documentado en client.ts). */
  baseUrl: string;
  timeoutMs?: number;
  /** Inyectable en pruebas; por defecto el fetch global. */
  fetchImpl?: typeof fetch;
}

export function createKapsoTransport(cfg: KapsoTransportConfig) {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const timeoutMs = cfg.timeoutMs ?? 10_000;

  return {
    /**
     * Envía un `location_request_message` y devuelve el wamid de
     * `response.messages[0].id`. No lanza: devuelve errores tipados.
     */
    async sendLocationRequest(customerPhone: string): Promise<SendLocationResult> {
      const to = normalizePhone(customerPhone);
      if (!to) return { ok: false, error: 'invalid_phone' };

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await fetchImpl(`${cfg.baseUrl}/${cfg.phoneNumberId}/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': cfg.apiKey,
          },
          body: JSON.stringify(buildLocationRequestPayload(to)),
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
    },
  };
}

export type KapsoClient = ReturnType<typeof createKapsoTransport>;
