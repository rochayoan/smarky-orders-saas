/**
 * Mitad EMISORA del proveedor `meta_cloud` — Graph API `/{phone_number_id}/messages`.
 *
 * Es el ÚNICO archivo del módulo de canal que hace red, y la hace con un
 * `fetch` INYECTADO (`isolation.test.ts` lo exige). Reglas:
 *
 *   · host fijo: `graphBaseUrl` tiene que ser `https://graph.facebook.com/vNN.N`;
 *     cualquier otro valor se rechaza al construir el adaptador, así un dato
 *     mal configurado no puede mandar el Bearer a otro sitio;
 *   · `redirect: 'error'`: el token no sigue redirecciones;
 *   · el número de envío sale del `TenantContext` (de la conexión en la base),
 *     nunca de un valor por defecto;
 *   · sin reintentos: la Graph API no tiene clave de idempotencia y un
 *     reintento tras un timeout puede duplicar el mensaje en el teléfono del
 *     cliente. Lo que no se sabe se devuelve como `unknown`.
 */

import type { OutboundMessage, SendResult, SendTarget, WhatsAppOutboundProvider } from '../../provider';
import { GRAPH_API_VERSION_PATTERN, META_GRAPH_HOST } from './config';

export const DEFAULT_SEND_TIMEOUT_MS = 10_000;
const MAX_ERROR_TITLE = 512;
const META_ID = /^[0-9]{5,32}$/;
const WAMID = /^[\x21-\x7E]{1,512}$/;

export interface MetaCloudOutboundOptions {
  /** `https://graph.facebook.com/v24.0`, de `readMetaCloudConfig`. */
  readonly graphBaseUrl: string;
  readonly fetch: typeof fetch;
  readonly timeoutMs?: number;
}

export class MetaCloudTransportConfigError extends Error {
  constructor() {
    super('meta_cloud: graphBaseUrl fuera del host de la Graph API');
    this.name = 'MetaCloudTransportConfigError';
  }
}

/** ¿Es exactamente `https://graph.facebook.com/<versión válida>`? */
export function isGraphBaseUrl(url: string): boolean {
  const prefijo = `${META_GRAPH_HOST}/`;
  return url.startsWith(prefijo) && GRAPH_API_VERSION_PATTERN.test(url.slice(prefijo.length));
}

/** Cuerpo JSON de la Graph API para un mensaje. Puro. */
export function buildMetaMessageBody(message: OutboundMessage): Record<string, unknown> {
  const base = { messaging_product: 'whatsapp', recipient_type: 'individual', to: message.to };
  if (message.kind === 'text') {
    return { ...base, type: 'text', text: { preview_url: false, body: message.body } };
  }
  return {
    ...base,
    type: 'template',
    template: {
      name: message.name,
      language: { code: message.language },
      ...(message.components && message.components.length > 0 ? { components: message.components } : {}),
    },
  };
}

type Obj = Record<string, unknown>;
const esObjeto = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function leerJson(texto: string): unknown {
  try {
    return JSON.parse(texto);
  } catch {
    return null;
  }
}

function errorDeMeta(json: unknown): { code: string | null; title: string | null } {
  const error = esObjeto(json) && esObjeto(json.error) ? json.error : null;
  if (!error) return { code: null, title: null };
  const code =
    typeof error.code === 'number' && Number.isInteger(error.code)
      ? String(error.code)
      : typeof error.code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(error.code)
        ? error.code
        : null;
  const title = typeof error.message === 'string' && error.message.trim() !== '' ? error.message.trim().slice(0, MAX_ERROR_TITLE) : null;
  return { code, title };
}

export function createMetaCloudOutbound(options: MetaCloudOutboundOptions): WhatsAppOutboundProvider {
  if (!isGraphBaseUrl(options.graphBaseUrl)) throw new MetaCloudTransportConfigError();
  const { graphBaseUrl, fetch: hacerFetch } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;

  return {
    id: 'meta_cloud',

    async send(target: SendTarget, message: OutboundMessage): Promise<SendResult> {
      const phoneNumberId = target.context.phoneNumberId;
      if (!META_ID.test(phoneNumberId)) {
        // No se intenta: no salió. Definitivo.
        return { ok: false, outcome: 'rejected', status: 0, providerErrorCode: 'invalid_phone_number_id', providerErrorTitle: null };
      }

      let res: Response;
      try {
        res = await hacerFetch(`${graphBaseUrl}/${phoneNumberId}/messages`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${target.credential.reveal()}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(buildMetaMessageBody(message)),
          signal: AbortSignal.timeout(timeoutMs),
          redirect: 'error',
          cache: 'no-store',
        });
      } catch (error) {
        const nombre = error instanceof Error ? error.name : '';
        return {
          ok: false,
          outcome: 'unknown',
          cause: nombre === 'TimeoutError' || nombre === 'AbortError' ? 'timeout' : 'network_error',
        };
      }

      let texto = '';
      try {
        texto = await res.text();
      } catch {
        // El cuerpo se cortó: si era 2xx, puede haber salido.
        return res.ok
          ? { ok: false, outcome: 'unknown', cause: 'invalid_response', status: res.status }
          : { ok: false, outcome: 'unknown', cause: 'server_error', status: res.status };
      }
      const json = leerJson(texto);

      if (res.status >= 200 && res.status < 300) {
        const mensajes = esObjeto(json) && Array.isArray(json.messages) ? json.messages : [];
        const id = esObjeto(mensajes[0]) ? mensajes[0].id : null;
        if (typeof id === 'string' && WAMID.test(id)) {
          return { ok: true, providerMessageId: id };
        }
        return { ok: false, outcome: 'unknown', cause: 'invalid_response', status: res.status };
      }

      if (res.status >= 400 && res.status < 500) {
        const { code, title } = errorDeMeta(json);
        return { ok: false, outcome: 'rejected', status: res.status, providerErrorCode: code, providerErrorTitle: title };
      }

      if (res.status >= 500) {
        return { ok: false, outcome: 'unknown', cause: 'server_error', status: res.status };
      }

      return { ok: false, outcome: 'unknown', cause: 'invalid_response', status: res.status };
    },
  };
}
