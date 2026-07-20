import { describe, it, expect } from 'vitest';
import { createKapsoTransport } from './transport';
import {
  LOCATION_REQUEST_BODY_TEXT,
  MENU_CTA_BODY_TEXT,
  MENU_CTA_BUTTON_TEXT,
  MENU_URL,
} from './messages';

// URL base oficial confirmada por la documentación de Kapso (client.ts la usa
// como default; aquí se inyecta explícitamente para no depender del env).
const OFFICIAL_BASE_URL = 'https://api.kapso.ai/meta/whatsapp/v24.0';

const CONFIG = {
  apiKey: 'test-api-key',
  phoneNumberId: 'pnid-1',
  baseUrl: OFFICIAL_BASE_URL,
};

interface Captured {
  url: string;
  method?: string;
  headers: Record<string, string>;
  body: unknown;
}

/** fetch falso que captura el request y devuelve la respuesta indicada. */
function fakeFetch(status: number, jsonBody: unknown, captured?: Captured[]) {
  return (async (url: RequestInfo | URL, init?: RequestInit) => {
    captured?.push({
      url: String(url),
      method: init?.method,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => jsonBody,
    } as Response;
  }) as typeof fetch;
}

describe('createKapsoTransport.sendLocationRequest', () => {
  it('envía el payload EXACTO de location_request_message y devuelve el wamid', async () => {
    const captured: Captured[] = [];
    const client = createKapsoTransport({
      ...CONFIG,
      fetchImpl: fakeFetch(200, { messages: [{ id: 'wamid.LOC_1' }] }, captured),
    });

    const res = await client.sendLocationRequest('59170000001');
    expect(res).toEqual({ ok: true, wamid: 'wamid.LOC_1' });

    expect(captured).toHaveLength(1);
    // URL final EXACTA: base oficial + phone_number_id insertado en la ruta.
    expect(captured[0].url).toBe(
      'https://api.kapso.ai/meta/whatsapp/v24.0/pnid-1/messages',
    );
    expect(captured[0].method).toBe('POST');
    expect(captured[0].headers['x-api-key']).toBe('test-api-key');
    expect(captured[0].headers['content-type']).toBe('application/json');
    // Payload exacto confirmado por Kapso Support.
    expect(captured[0].body).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '59170000001',
      type: 'interactive',
      interactive: {
        type: 'location_request_message',
        body: { text: LOCATION_REQUEST_BODY_TEXT },
        action: { name: 'send_location' },
      },
    });
  });

  it('normaliza el teléfono (+, espacios, guiones) antes de enviar', async () => {
    const captured: Captured[] = [];
    const client = createKapsoTransport({
      ...CONFIG,
      fetchImpl: fakeFetch(200, { messages: [{ id: 'wamid.LOC_2' }] }, captured),
    });
    const res = await client.sendLocationRequest('+591 7000-0001');
    expect(res.ok).toBe(true);
    expect((captured[0].body as { to: string }).to).toBe('59170000001');
  });

  it('rechaza teléfono vacío o sin dígitos sin llamar a fetch', async () => {
    const captured: Captured[] = [];
    const client = createKapsoTransport({
      ...CONFIG,
      fetchImpl: fakeFetch(200, { messages: [{ id: 'x' }] }, captured),
    });
    expect(await client.sendLocationRequest('')).toEqual({ ok: false, error: 'invalid_phone' });
    expect(await client.sendLocationRequest('+++ --')).toEqual({ ok: false, error: 'invalid_phone' });
    expect(captured).toHaveLength(0);
  });

  it('HTTP no exitoso -> http_error con status', async () => {
    const client = createKapsoTransport({
      ...CONFIG,
      fetchImpl: fakeFetch(503, { error: 'unavailable' }),
    });
    const res = await client.sendLocationRequest('59170000001');
    expect(res).toEqual({ ok: false, error: 'http_error', status: 503 });
  });

  it('respuesta sin messages[0].id -> invalid_response (no inventa wamid)', async () => {
    const client = createKapsoTransport({
      ...CONFIG,
      fetchImpl: fakeFetch(200, { messages: [] }),
    });
    const res = await client.sendLocationRequest('59170000001');
    expect(res).toEqual({ ok: false, error: 'invalid_response' });

    const client2 = createKapsoTransport({
      ...CONFIG,
      fetchImpl: fakeFetch(200, { messages: [{ id: '' }] }),
    });
    expect(await client2.sendLocationRequest('59170000001')).toEqual({
      ok: false,
      error: 'invalid_response',
    });
  });

  it('timeout -> { ok: false, error: timeout }', async () => {
    const hangingFetch = ((url: RequestInfo | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      })) as typeof fetch;

    const client = createKapsoTransport({ ...CONFIG, timeoutMs: 10, fetchImpl: hangingFetch });
    const res = await client.sendLocationRequest('59170000001');
    expect(res).toEqual({ ok: false, error: 'timeout' });
  });

  it('error de red -> network_error', async () => {
    const failingFetch = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const client = createKapsoTransport({ ...CONFIG, fetchImpl: failingFetch });
    const res = await client.sendLocationRequest('59170000001');
    expect(res).toEqual({ ok: false, error: 'network_error' });
  });
});

describe('createKapsoTransport.sendMenuCtaUrl (Fase 5.2A)', () => {
  it('envía el CTA URL con el botón "Ver menú" y la URL de la tienda', async () => {
    const captured: Captured[] = [];
    const client = createKapsoTransport({
      ...CONFIG,
      fetchImpl: fakeFetch(200, { messages: [{ id: 'wamid.CTA_1' }] }, captured),
    });

    const res = await client.sendMenuCtaUrl('59170000001');
    expect(res).toEqual({ ok: true, wamid: 'wamid.CTA_1' });

    expect(captured).toHaveLength(1);
    expect(captured[0].method).toBe('POST');
    expect(captured[0].headers['x-api-key']).toBe('test-api-key');
    expect(captured[0].body).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '59170000001',
      type: 'interactive',
      interactive: {
        type: 'cta_url',
        body: { text: MENU_CTA_BODY_TEXT },
        action: {
          name: 'cta_url',
          parameters: { display_text: MENU_CTA_BUTTON_TEXT, url: MENU_URL },
        },
      },
    });
  });

  it('los textos son EXACTAMENTE los pedidos', () => {
    expect(MENU_CTA_BODY_TEXT).toBe('🍔 Mira nuestro menú, elige tus productos y arma tu pedido.');
    expect(MENU_CTA_BUTTON_TEXT).toBe('Ver menú');
    expect(MENU_URL).toBe('https://la-fija-orders.vercel.app/menu');
  });

  it('usa el phone_number_id indicado en la ruta (no el del entorno)', async () => {
    const captured: Captured[] = [];
    const client = createKapsoTransport({
      ...CONFIG,
      fetchImpl: fakeFetch(200, { messages: [{ id: 'wamid.CTA_2' }] }, captured),
    });

    await client.sendMenuCtaUrl('59170000001', { phoneNumberId: 'pnid-evento' });
    expect(captured[0].url).toBe(
      'https://api.kapso.ai/meta/whatsapp/v24.0/pnid-evento/messages',
    );
  });

  it('sin phone_number_id explícito usa el del entorno', async () => {
    const captured: Captured[] = [];
    const client = createKapsoTransport({
      ...CONFIG,
      fetchImpl: fakeFetch(200, { messages: [{ id: 'wamid.CTA_3' }] }, captured),
    });

    await client.sendMenuCtaUrl('59170000001', { phoneNumberId: null });
    expect(captured[0].url).toBe('https://api.kapso.ai/meta/whatsapp/v24.0/pnid-1/messages');
  });

  it('normaliza el teléfono destinatario', async () => {
    const captured: Captured[] = [];
    const client = createKapsoTransport({
      ...CONFIG,
      fetchImpl: fakeFetch(200, { messages: [{ id: 'wamid.CTA_4' }] }, captured),
    });

    await client.sendMenuCtaUrl('+591 7000-0001');
    expect((captured[0].body as { to: string }).to).toBe('59170000001');
  });

  it('propaga los errores tipados igual que el envío de ubicación', async () => {
    const captured: Captured[] = [];
    const noPhone = createKapsoTransport({
      ...CONFIG,
      fetchImpl: fakeFetch(200, { messages: [{ id: 'x' }] }, captured),
    });
    expect(await noPhone.sendMenuCtaUrl('')).toEqual({ ok: false, error: 'invalid_phone' });
    expect(captured).toHaveLength(0);

    const httpError = createKapsoTransport({ ...CONFIG, fetchImpl: fakeFetch(500, {}) });
    expect(await httpError.sendMenuCtaUrl('59170000001')).toEqual({
      ok: false,
      error: 'http_error',
      status: 500,
    });

    const badShape = createKapsoTransport({ ...CONFIG, fetchImpl: fakeFetch(200, { messages: [] }) });
    expect(await badShape.sendMenuCtaUrl('59170000001')).toEqual({
      ok: false,
      error: 'invalid_response',
    });
  });
});
