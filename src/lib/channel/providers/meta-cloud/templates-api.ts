/**
 * PLANTILLAS en la Graph API — `/{waba_id}/message_templates`.
 *
 * Segundo (y último) archivo del módulo de canal que hace red, con las mismas
 * reglas que `transport.ts`: `fetch` INYECTADO, host fijo, `redirect: 'error'`,
 * sin caché y con timeout.
 *
 * ── Siempre a través de la WABA ─────────────────────────────────────────────
 *
 * El token del System User puede ver VARIAS WABA (las de todos los negocios
 * que administra la app). Por eso aquí no existe «leer la plantilla N»
 * (`GET /{template_id}`): devolvería plantillas de otro negocio a quien tenga
 * un id. Toda lectura es una búsqueda DENTRO de la WABA de la conexión, y la
 * paginación se construye con el cursor `after`, nunca siguiendo la URL
 * `paging.next` que devuelve el servidor.
 *
 * ── Crear no se reintenta ───────────────────────────────────────────────────
 *
 * Un timeout al crear es `unknown`: la plantilla puede existir. Repetir con el
 * mismo nombre e idioma es inocuo (Meta rechaza el duplicado), pero lo decide
 * la persona después de ver la lista, no este archivo.
 */

import type { Secret } from '../../secret';
import { TEMPLATE_LANGUAGE_PATTERN, TEMPLATE_NAME_PATTERN } from '../../outbound-message';
import { isGraphBaseUrl, MetaCloudTransportConfigError } from './transport';

export const DEFAULT_TEMPLATES_TIMEOUT_MS = 10_000;
export const TEMPLATE_PAGE_LIMIT = 100;
export const TEMPLATE_FIELDS =
  'id,name,language,status,category,parameter_format,components,rejected_reason,quality_score';

const META_ID = /^[0-9]{5,32}$/;
const CURSOR = /^[A-Za-z0-9_=-]{1,512}$/;
const MAX_USER_MESSAGE = 300;

export interface MetaTemplatesApiOptions {
  readonly graphBaseUrl: string;
  readonly fetch: typeof fetch;
  readonly timeoutMs?: number;
}

export type MetaApiError = {
  readonly status: number;
  readonly code: string | null;
  readonly subcode: string | null;
  /** Mensaje de Meta para la persona, acotado. Se muestra; no se registra. */
  readonly userMessage: string | null;
};

export type TemplatesPage =
  | { readonly ok: true; readonly items: readonly unknown[]; readonly after: string | null }
  | ({ readonly ok: false; readonly outcome: 'rejected' } & MetaApiError)
  | { readonly ok: false; readonly outcome: 'unavailable'; readonly cause: string; readonly status?: number };

export type TemplateCreated =
  | { readonly ok: true; readonly id: string; readonly status: string; readonly category: string | null }
  | ({ readonly ok: false; readonly outcome: 'rejected' } & MetaApiError)
  | { readonly ok: false; readonly outcome: 'unknown'; readonly cause: string; readonly status?: number };

export interface MetaTemplatesApi {
  listPage(
    wabaId: string,
    credential: Secret,
    query: { readonly name?: string; readonly language?: string; readonly after?: string | null },
  ): Promise<TemplatesPage>;
  create(wabaId: string, credential: Secret, payload: Readonly<Record<string, unknown>>): Promise<TemplateCreated>;
}

type Obj = Record<string, unknown>;
const esObjeto = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function leerJson(t: string): unknown {
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

const codigo = (v: unknown): string | null =>
  typeof v === 'number' && Number.isInteger(v)
    ? String(v)
    : typeof v === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(v)
      ? v
      : null;

function errorDeMeta(status: number, json: unknown): MetaApiError {
  const e = esObjeto(json) && esObjeto(json.error) ? json.error : {};
  const bruto = typeof e.error_user_msg === 'string' && e.error_user_msg.trim() !== '' ? e.error_user_msg : e.message;
  const userMessage =
    typeof bruto === 'string' && bruto.trim() !== ''
      ? bruto.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, MAX_USER_MESSAGE)
      : null;
  return { status, code: codigo(e.code), subcode: codigo(e.error_subcode), userMessage };
}

function causa(error: unknown): string {
  const n = error instanceof Error ? error.name : '';
  return n === 'TimeoutError' || n === 'AbortError' ? 'timeout' : 'network_error';
}

export function createMetaTemplatesApi(options: MetaTemplatesApiOptions): MetaTemplatesApi {
  if (!isGraphBaseUrl(options.graphBaseUrl)) throw new MetaCloudTransportConfigError();
  const { graphBaseUrl, fetch: hacerFetch } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TEMPLATES_TIMEOUT_MS;

  const peticion = (url: string, credential: Secret, init: { method: 'GET' | 'POST'; body?: string }) =>
    hacerFetch(url, {
      method: init.method,
      headers: {
        authorization: `Bearer ${credential.reveal()}`,
        ...(init.body ? { 'content-type': 'application/json' } : {}),
      },
      ...(init.body ? { body: init.body } : {}),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
      cache: 'no-store',
    });

  return {
    async listPage(wabaId, credential, query) {
      if (!META_ID.test(wabaId)) return { ok: false, outcome: 'rejected', status: 0, code: 'invalid_waba_id', subcode: null, userMessage: null };
      const params = new URLSearchParams({ fields: TEMPLATE_FIELDS, limit: String(TEMPLATE_PAGE_LIMIT) });
      if (query.name !== undefined) {
        if (!TEMPLATE_NAME_PATTERN.test(query.name)) return { ok: false, outcome: 'rejected', status: 0, code: 'invalid_template_name', subcode: null, userMessage: null };
        params.set('name', query.name);
      }
      if (query.language !== undefined) {
        if (!TEMPLATE_LANGUAGE_PATTERN.test(query.language)) return { ok: false, outcome: 'rejected', status: 0, code: 'invalid_template_language', subcode: null, userMessage: null };
        params.set('language', query.language);
      }
      if (query.after) {
        if (!CURSOR.test(query.after)) return { ok: false, outcome: 'unavailable', cause: 'invalid_cursor' };
        params.set('after', query.after);
      }

      let res: Response;
      let cuerpo: string;
      try {
        res = await peticion(`${graphBaseUrl}/${wabaId}/message_templates?${params.toString()}`, credential, { method: 'GET' });
        cuerpo = await res.text();
      } catch (error) {
        return { ok: false, outcome: 'unavailable', cause: causa(error) };
      }
      const json = leerJson(cuerpo);
      if (res.status >= 200 && res.status < 300) {
        if (!esObjeto(json) || !Array.isArray(json.data)) return { ok: false, outcome: 'unavailable', cause: 'invalid_response', status: res.status };
        const paging = esObjeto(json.paging) ? json.paging : {};
        const cursors = esObjeto(paging.cursors) ? paging.cursors : {};
        // Solo hay página siguiente si Meta lo indica con `next`; el cursor se
        // usa, la URL no.
        const after = typeof paging.next === 'string' && typeof cursors.after === 'string' && CURSOR.test(cursors.after) ? cursors.after : null;
        return { ok: true, items: json.data, after };
      }
      if (res.status >= 400 && res.status < 500) return { ok: false, outcome: 'rejected', ...errorDeMeta(res.status, json) };
      return { ok: false, outcome: 'unavailable', cause: 'server_error', status: res.status };
    },

    async create(wabaId, credential, payload) {
      if (!META_ID.test(wabaId)) return { ok: false, outcome: 'rejected', status: 0, code: 'invalid_waba_id', subcode: null, userMessage: null };
      let res: Response;
      try {
        res = await peticion(`${graphBaseUrl}/${wabaId}/message_templates`, credential, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      } catch (error) {
        return { ok: false, outcome: 'unknown', cause: causa(error) };
      }
      let cuerpo: string;
      try {
        cuerpo = await res.text();
      } catch {
        return { ok: false, outcome: 'unknown', cause: 'invalid_response', status: res.status };
      }
      const json = leerJson(cuerpo);
      if (res.status >= 200 && res.status < 300) {
        const id = esObjeto(json) && typeof json.id === 'string' && /^[0-9]{1,32}$/.test(json.id) ? json.id : null;
        if (!id) return { ok: false, outcome: 'unknown', cause: 'invalid_response', status: res.status };
        const status = esObjeto(json) && typeof json.status === 'string' && /^[A-Z_]{1,40}$/.test(json.status) ? json.status : 'PENDING';
        const category = esObjeto(json) && typeof json.category === 'string' && /^[A-Z_]{1,40}$/.test(json.category) ? json.category : null;
        return { ok: true, id, status, category };
      }
      if (res.status >= 400 && res.status < 500) return { ok: false, outcome: 'rejected', ...errorDeMeta(res.status, json) };
      return { ok: false, outcome: 'unknown', cause: res.status >= 500 ? 'server_error' : 'invalid_response', status: res.status };
    },
  };
}
