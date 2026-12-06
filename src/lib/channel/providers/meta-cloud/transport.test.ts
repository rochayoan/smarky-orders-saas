import { describe, it, expect } from 'vitest';
import { buildTenantContext } from '@/lib/tenant/context';
import { CONN_A, TENANT_A } from '../../__fixtures__/memory-channel';
import { Secret } from '../../secret';
import {
  MetaCloudTransportConfigError,
  buildMetaMessageBody,
  createMetaCloudOutbound,
  isGraphBaseUrl,
} from './transport';

const TOKEN = 'EAAG-token-de-prueba-0123456789';
const BASE = 'https://graph.facebook.com/v24.0';

const target = (phoneNumberId = CONN_A.phoneNumberId) => ({
  context: buildTenantContext({ tenantId: TENANT_A, phoneNumberId, locationId: null, connectionId: CONN_A.id }),
  credential: new Secret(TOKEN),
});

type Llamada = { url: string; init: RequestInit };

function fetchFalso(respuesta: Response | Error | (() => Promise<Response>)) {
  const llamadas: Llamada[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    llamadas.push({ url: String(url), init: init ?? {} });
    if (respuesta instanceof Error) throw respuesta;
    if (typeof respuesta === 'function') return respuesta();
    return respuesta;
  }) as typeof fetch;
  return { f, llamadas };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const TEXTO = { kind: 'text' as const, to: '5491100000001', body: 'hola' };

describe('transporte Meta — host y forma de la petición', () => {
  it('solo acepta https://graph.facebook.com/vNN.N', () => {
    expect(isGraphBaseUrl(BASE)).toBe(true);
    for (const malo of [
      'https://graph.facebook.com.evil.test/v24.0',
      'http://graph.facebook.com/v24.0',
      'https://graph.facebook.com/v24.0/',
      'https://graph.facebook.com/v24.0/../x',
      'https://evil.test/v24.0',
      'https://graph.facebook.com',
    ]) {
      expect(isGraphBaseUrl(malo), malo).toBe(false);
      expect(() => createMetaCloudOutbound({ graphBaseUrl: malo, fetch: fetchFalso(json(200, {})).f })).toThrow(
        MetaCloudTransportConfigError,
      );
    }
  });

  it('POST a /{phone_number_id}/messages del CONTEXTO, Bearer, sin redirecciones ni caché', async () => {
    const { f, llamadas } = fetchFalso(json(200, { messages: [{ id: 'wamid.OUT1' }] }));
    const r = await createMetaCloudOutbound({ graphBaseUrl: BASE, fetch: f }).send(target(), TEXTO);
    expect(r).toEqual({ ok: true, providerMessageId: 'wamid.OUT1' });
    expect(llamadas).toHaveLength(1);
    const { url, init } = llamadas[0];
    expect(url).toBe(`${BASE}/${CONN_A.phoneNumberId}/messages`);
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
    expect(init.redirect).toBe('error');
    expect(init.cache).toBe('no-store');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(init.body))).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '5491100000001',
      type: 'text',
      text: { preview_url: false, body: 'hola' },
    });
  });

  it('plantilla: nombre, idioma y componentes', () => {
    expect(
      buildMetaMessageBody({
        kind: 'template',
        to: '5491100000001',
        name: 'pedido_listo',
        language: 'es',
        components: [{ type: 'body', parameters: [{ type: 'text', text: '42' }] }],
      }),
    ).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '5491100000001',
      type: 'template',
      template: {
        name: 'pedido_listo',
        language: { code: 'es' },
        components: [{ type: 'body', parameters: [{ type: 'text', text: '42' }] }],
      },
    });
  });

  it('un phone_number_id que no es de Meta no llega a la red', async () => {
    const { f, llamadas } = fetchFalso(json(200, {}));
    const r = await createMetaCloudOutbound({ graphBaseUrl: BASE, fetch: f }).send(target('../../me'), TEXTO);
    expect(r).toMatchObject({ ok: false, outcome: 'rejected', status: 0 });
    expect(llamadas).toEqual([]);
  });
});

describe('transporte Meta — ¿salió o no?', () => {
  it('4xx → rejected (definitivo) con código y título acotado', async () => {
    const { f } = fetchFalso(
      json(400, { error: { message: `(#131030) Recipient not in allowed list ${'x'.repeat(900)}`, code: 131030 } }),
    );
    const r = await createMetaCloudOutbound({ graphBaseUrl: BASE, fetch: f }).send(target(), TEXTO);
    expect(r).toMatchObject({ ok: false, outcome: 'rejected', status: 400, providerErrorCode: '131030' });
    if (!r.ok && r.outcome === 'rejected') expect(r.providerErrorTitle?.length).toBeLessThanOrEqual(512);
  });

  it('429 → rejected: Meta no lo procesó', async () => {
    const { f } = fetchFalso(json(429, { error: { code: 130429, message: 'Rate limit hit' } }));
    expect(await createMetaCloudOutbound({ graphBaseUrl: BASE, fetch: f }).send(target(), TEXTO)).toMatchObject({
      outcome: 'rejected',
      status: 429,
    });
  });

  it.each([
    ['5xx', json(503, { error: { code: 2 } }), 'server_error'],
    ['2xx sin WAMID', json(200, { messages: [] }), 'invalid_response'],
    ['2xx no JSON', new Response('<html>', { status: 200 }), 'invalid_response'],
  ])('%s → unknown (%s): puede haber salido', async (_, res, cause) => {
    const { f } = fetchFalso(res);
    expect(await createMetaCloudOutbound({ graphBaseUrl: BASE, fetch: f }).send(target(), TEXTO)).toMatchObject({
      ok: false,
      outcome: 'unknown',
      cause,
    });
  });

  it('timeout y red → unknown, y NUNCA un segundo intento', async () => {
    const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
    for (const [err, cause] of [
      [timeout, 'timeout'],
      [new TypeError('fetch failed'), 'network_error'],
    ] as const) {
      const { f, llamadas } = fetchFalso(err);
      expect(await createMetaCloudOutbound({ graphBaseUrl: BASE, fetch: f }).send(target(), TEXTO)).toEqual({
        ok: false,
        outcome: 'unknown',
        cause,
      });
      expect(llamadas).toHaveLength(1);
    }
  });

  it('el timeout corta de verdad una respuesta que no llega', async () => {
    const f = ((_: unknown, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const r = await createMetaCloudOutbound({ graphBaseUrl: BASE, fetch: f, timeoutMs: 20 }).send(target(), TEXTO);
    expect(r).toEqual({ ok: false, outcome: 'unknown', cause: 'timeout' });
  });

  it('el resultado no contiene el token', async () => {
    const { f } = fetchFalso(json(401, { error: { code: 190, message: 'Invalid OAuth access token' } }));
    const r = await createMetaCloudOutbound({ graphBaseUrl: BASE, fetch: f }).send(target(), TEXTO);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });
});

describe('transporte Meta — plantillas con texto final (F6)', () => {
  it('el `preview` NUNCA se envía a Meta: el mensaje lo arma la plantilla aprobada', () => {
    const cuerpo = buildMetaMessageBody({
      kind: 'template',
      to: '5491100000001',
      name: 'pedido_listo',
      language: 'es',
      components: [{ type: 'body', parameters: [{ type: 'text', text: 'Ana' }] }],
      preview: 'Hola Ana — texto inventado',
    });
    expect(JSON.stringify(cuerpo)).not.toContain('texto inventado');
    expect(cuerpo.template).toEqual({
      name: 'pedido_listo',
      language: { code: 'es' },
      components: [{ type: 'body', parameters: [{ type: 'text', text: 'Ana' }] }],
    });
  });
});
