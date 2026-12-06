import { describe, it, expect } from 'vitest';
import { Secret } from '../../secret';
import { MetaCloudTransportConfigError } from './transport';
import { TEMPLATE_FIELDS, createMetaTemplatesApi } from './templates-api';

const BASE = 'https://graph.facebook.com/v24.0';
const WABA = '102030405060';
const TOKEN = new Secret('EAAG-token-de-prueba-0123456789');

type Llamada = { url: string; init: RequestInit };

function fetchFalso(...respuestas: (Response | Error)[]) {
  const llamadas: Llamada[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    llamadas.push({ url: String(url), init: init ?? {} });
    const r = respuestas[Math.min(llamadas.length - 1, respuestas.length - 1)];
    if (r instanceof Error) throw r;
    return r;
  }) as typeof fetch;
  return { f, llamadas };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe('API de plantillas — petición', () => {
  it('host fijo, como el transporte', () => {
    expect(() => createMetaTemplatesApi({ graphBaseUrl: 'https://evil.test/v24.0', fetch: fetchFalso(json(200, {})).f })).toThrow(
      MetaCloudTransportConfigError,
    );
  });

  it('lista DENTRO de la WABA, con Bearer, sin redirecciones ni caché', async () => {
    const { f, llamadas } = fetchFalso(json(200, { data: [] }));
    await createMetaTemplatesApi({ graphBaseUrl: BASE, fetch: f }).listPage(WABA, TOKEN, { name: 'pedido_listo', language: 'es' });
    const u = new URL(llamadas[0].url);
    expect(`${u.origin}${u.pathname}`).toBe(`${BASE}/${WABA}/message_templates`);
    expect(u.searchParams.get('fields')).toBe(TEMPLATE_FIELDS);
    expect(u.searchParams.get('name')).toBe('pedido_listo');
    expect(u.searchParams.get('language')).toBe('es');
    expect(llamadas[0].init).toMatchObject({ method: 'GET', redirect: 'error', cache: 'no-store' });
    expect((llamadas[0].init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN.reveal()}`);
  });

  it('ids y filtros inválidos no salen a la red', async () => {
    const { f, llamadas } = fetchFalso(json(200, { data: [] }));
    const api = createMetaTemplatesApi({ graphBaseUrl: BASE, fetch: f });
    expect(await api.listPage('../me', TOKEN, {})).toMatchObject({ ok: false, code: 'invalid_waba_id' });
    expect(await api.listPage(WABA, TOKEN, { name: 'a&b' })).toMatchObject({ ok: false, code: 'invalid_template_name' });
    expect(await api.listPage(WABA, TOKEN, { after: 'a b' })).toMatchObject({ ok: false, cause: 'invalid_cursor' });
    expect(await api.create('1/2', TOKEN, {})).toMatchObject({ ok: false, code: 'invalid_waba_id' });
    expect(llamadas).toHaveLength(0);
  });
});

describe('API de plantillas — paginación', () => {
  it('usa el cursor `after`, NUNCA la URL `paging.next` del servidor', async () => {
    const { f, llamadas } = fetchFalso(
      json(200, { data: [{ id: '1' }], paging: { cursors: { after: 'QVFIUz' }, next: 'https://evil.test/robar' } }),
    );
    const r = await createMetaTemplatesApi({ graphBaseUrl: BASE, fetch: f }).listPage(WABA, TOKEN, {});
    expect(r).toEqual({ ok: true, items: [{ id: '1' }], after: 'QVFIUz' });
    expect(llamadas).toHaveLength(1);
    expect(llamadas[0].url).not.toContain('evil');
  });

  it('sin `next` no hay página siguiente aunque venga un cursor', async () => {
    const { f } = fetchFalso(json(200, { data: [], paging: { cursors: { after: 'QVFIUz' } } }));
    expect(await createMetaTemplatesApi({ graphBaseUrl: BASE, fetch: f }).listPage(WABA, TOKEN, {})).toEqual({
      ok: true,
      items: [],
      after: null,
    });
  });
});

describe('API de plantillas — desenlaces', () => {
  it('lectura: 4xx rechazo con mensaje acotado; 5xx, red o JSON roto → no disponible', async () => {
    const malo = { error: { code: 100, error_subcode: 2388023, error_user_msg: 'Nombre\nduplicado', message: 'x' } };
    const api = (r: Response | Error) => createMetaTemplatesApi({ graphBaseUrl: BASE, fetch: fetchFalso(r).f });
    expect(await api(json(400, malo)).listPage(WABA, TOKEN, {})).toEqual({
      ok: false,
      outcome: 'rejected',
      status: 400,
      code: '100',
      subcode: '2388023',
      userMessage: 'Nombre duplicado',
    });
    expect(await api(json(503, {})).listPage(WABA, TOKEN, {})).toMatchObject({ ok: false, outcome: 'unavailable', cause: 'server_error' });
    expect(await api(new TypeError('fetch failed')).listPage(WABA, TOKEN, {})).toMatchObject({ outcome: 'unavailable', cause: 'network_error' });
    expect(await api(new Response('no json', { status: 200 })).listPage(WABA, TOKEN, {})).toMatchObject({ cause: 'invalid_response' });
  });

  it('crear: POST JSON a la WABA y lectura del id y estado', async () => {
    const { f, llamadas } = fetchFalso(json(200, { id: '998877', status: 'PENDING', category: 'UTILITY' }));
    const r = await createMetaTemplatesApi({ graphBaseUrl: BASE, fetch: f }).create(WABA, TOKEN, { name: 'x' });
    expect(r).toEqual({ ok: true, id: '998877', status: 'PENDING', category: 'UTILITY' });
    expect(llamadas[0].url).toBe(`${BASE}/${WABA}/message_templates`);
    expect(llamadas[0].init).toMatchObject({ method: 'POST', body: '{"name":"x"}', redirect: 'error' });
  });

  it('crear: timeout, 5xx o 2xx ilegible → DESCONOCIDO (puede existir); 4xx → rechazo', async () => {
    const api = (r: Response | Error) => createMetaTemplatesApi({ graphBaseUrl: BASE, fetch: fetchFalso(r).f });
    const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
    expect(await api(timeout).create(WABA, TOKEN, {})).toEqual({ ok: false, outcome: 'unknown', cause: 'timeout' });
    expect(await api(json(500, {})).create(WABA, TOKEN, {})).toMatchObject({ outcome: 'unknown', cause: 'server_error' });
    expect(await api(json(200, { ok: 1 })).create(WABA, TOKEN, {})).toMatchObject({ outcome: 'unknown', cause: 'invalid_response' });
    expect(await api(json(400, { error: { code: 100 } })).create(WABA, TOKEN, {})).toMatchObject({ outcome: 'rejected', code: '100' });
  });
});
