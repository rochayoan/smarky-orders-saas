import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * PRIMITIVA DE DESCARGA — lo genérico (Fase 6D.2F.5D.3).
 *
 * `media-resolver.test.ts` ya cubre las garantías de seguridad a través de
 * `resolveImage`, y esos tests NO se han tocado: siguen pasando contra este
 * mismo código, que es la prueba de que la extracción no cambió nada.
 *
 * Aquí se prueba lo que aquella firma no permite expresar: una lista blanca de
 * MIME distinta, un tope de bytes distinto, y el camino de `octet-stream` con
 * olfateo de contenido, que no existía antes.
 */

vi.mock('@/lib/log', () => ({
  log: { info: () => {}, warn: () => {}, error: () => {} },
}));

const { downloadMedia, sniffPdf } = await import('./media-download');

const KAPSO_URL = 'https://app.kapso.ai/media/token-de-prueba';
const META_URL = 'https://lookaside.fbsbx.com/whatsapp/token';
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]); // %PDF-1.4

interface RespuestaFalsa {
  status: number;
  headers?: Record<string, string>;
  body?: Uint8Array;
}

function respuesta({ status, headers = {}, body }: RespuestaFalsa): Response {
  const mapa = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => mapa.get(name.toLowerCase()) ?? null },
    arrayBuffer: async () => (body ?? new Uint8Array([1, 2, 3])).buffer,
  } as unknown as Response;
}

function fetchGuion(...respuestas: (Response | Error)[]) {
  const llamadas: { url: string; headers: Record<string, string> }[] = [];
  let paso = 0;
  const fn = vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
    llamadas.push({ url, headers: init?.headers ?? {} });
    const siguiente = respuestas[Math.min(paso, respuestas.length - 1)];
    paso += 1;
    if (siguiente instanceof Error) throw siguiente;
    return siguiente;
  });
  vi.stubGlobal('fetch', fn as unknown as typeof fetch);
  return { fn, llamadas };
}

/** Entrada base: PDF por la URL de Kapso. */
function entrada(over: Partial<Parameters<typeof downloadMedia>[0]> = {}) {
  return {
    url: KAPSO_URL,
    source: 'transient_kapso' as const,
    apiKey: 'clave-de-kapso',
    declaredMime: 'application/pdf',
    timeoutMs: 5_000,
    isAllowedMime: (m: string) => m === 'application/pdf',
    maxBytes: 8 * 1024 * 1024,
    ...over,
  };
}

beforeEach(() => {
  vi.unstubAllGlobals();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('downloadMedia — devuelve bytes, no un data URL', () => {
  it('descarga un PDF y devuelve los bytes con su tipo', async () => {
    fetchGuion(
      respuesta({ status: 200, headers: { 'content-type': 'application/pdf' }, body: PDF_BYTES }),
    );

    const res = await downloadMedia(entrada());

    expect(res).toEqual({
      ok: true,
      bytes: PDF_BYTES,
      mimeType: 'application/pdf',
      byteSize: 8,
      source: 'transient_kapso',
    });
  });

  it('el resultado no contiene la URL de origen ni nada base64', async () => {
    fetchGuion(
      respuesta({ status: 200, headers: { 'content-type': 'application/pdf' }, body: PDF_BYTES }),
    );

    const res = await downloadMedia(entrada());

    expect(JSON.stringify(res)).not.toContain('kapso.ai');
    expect(JSON.stringify(res)).not.toContain('data:');
  });
});

describe('downloadMedia — la lista blanca la pone quien llama', () => {
  it('acepta lo que el llamante permite', async () => {
    fetchGuion(respuesta({ status: 200, headers: { 'content-type': 'image/png' } }));

    const res = await downloadMedia(
      entrada({ declaredMime: 'image/png', isAllowedMime: (m) => m === 'image/png' }),
    );

    expect(res.ok).toBe(true);
  });

  it('el tipo REAL manda sobre el declarado', async () => {
    // El payload dice PDF, el servidor sirve HTML. Gana el servidor, y se cae.
    fetchGuion(respuesta({ status: 200, headers: { 'content-type': 'text/html' } }));

    expect(await downloadMedia(entrada())).toEqual({ ok: false, error: 'unsupported_mime' });
  });

  it('sin content-type, se juzga con el declarado', async () => {
    fetchGuion(respuesta({ status: 200, body: PDF_BYTES }));

    expect((await downloadMedia(entrada())).ok).toBe(true);
  });

  it('un MIME desconocido se rechaza SIN leer el cuerpo', async () => {
    let leido = false;
    const res = {
      ok: true,
      status: 200,
      headers: { get: (n: string) => (n.toLowerCase() === 'content-type' ? 'image/svg+xml' : null) },
      arrayBuffer: async () => {
        leido = true;
        return new Uint8Array([1]).buffer;
      },
    } as unknown as Response;
    fetchGuion(res);

    expect(await downloadMedia(entrada())).toEqual({ ok: false, error: 'unsupported_mime' });
    expect(leido).toBe(false);
  });

  it('el tope de bytes lo pone quien llama, por cabecera y por bytes reales', async () => {
    fetchGuion(
      respuesta({
        status: 200,
        headers: { 'content-type': 'application/pdf', 'content-length': '99' },
      }),
    );
    expect(await downloadMedia(entrada({ maxBytes: 10 }))).toEqual({
      ok: false,
      error: 'too_large',
    });

    // Sin `content-length`, o mintiendo, corta el tamaño real.
    fetchGuion(
      respuesta({ status: 200, headers: { 'content-type': 'application/pdf' }, body: PDF_BYTES }),
    );
    expect(await downloadMedia(entrada({ maxBytes: 4 }))).toEqual({
      ok: false,
      error: 'too_large',
    });
  });

  it('un cuerpo vacío es unavailable, no un éxito de 0 bytes', async () => {
    fetchGuion(
      respuesta({
        status: 200,
        headers: { 'content-type': 'application/pdf' },
        body: new Uint8Array(0),
      }),
    );

    expect(await downloadMedia(entrada())).toEqual({ ok: false, error: 'unavailable' });
  });
});

describe('downloadMedia — application/octet-stream', () => {
  it('SIN sniffer se rechaza: fail closed por omisión', async () => {
    fetchGuion(
      respuesta({
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
        body: PDF_BYTES,
      }),
    );

    expect(await downloadMedia(entrada())).toEqual({ ok: false, error: 'unsupported_mime' });
  });

  it('CON sniffer y bytes de PDF, se acepta como PDF', async () => {
    fetchGuion(
      respuesta({
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
        body: PDF_BYTES,
      }),
    );

    const res = await downloadMedia(entrada({ sniff: sniffPdf }));

    expect(res).toMatchObject({ ok: true, mimeType: 'application/pdf' });
  });

  it('CON sniffer pero sin la firma, se rechaza', async () => {
    fetchGuion(
      respuesta({
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
        body: new TextEncoder().encode('<html>no soy un pdf</html>'),
      }),
    );

    expect(await downloadMedia(entrada({ sniff: sniffPdf }))).toEqual({
      ok: false,
      error: 'unsupported_mime',
    });
  });

  it('el olfateo NO puede saltarse la lista blanca', async () => {
    // Un sniffer que devuelve algo que el llamante no permite no abre la puerta.
    fetchGuion(
      respuesta({ status: 200, headers: { 'content-type': 'application/octet-stream' } }),
    );

    const res = await downloadMedia(
      entrada({ sniff: () => 'application/zip', isAllowedMime: (m) => m === 'application/pdf' }),
    );

    expect(res).toEqual({ ok: false, error: 'unsupported_mime' });
  });

  it('solo octet-stream se olfatea: otro MIME desconocido no', async () => {
    fetchGuion(
      respuesta({
        status: 200,
        headers: { 'content-type': 'application/x-msdownload' },
        body: PDF_BYTES,
      }),
    );

    expect(await downloadMedia(entrada({ sniff: sniffPdf }))).toEqual({
      ok: false,
      error: 'unsupported_mime',
    });
  });
});

describe('sniffPdf', () => {
  it('exige que el payload declarara PDF', () => {
    // El contenido cuadra, pero nadie dijo que fuera un PDF.
    expect(sniffPdf(PDF_BYTES, 'application/octet-stream')).toBeNull();
    expect(sniffPdf(PDF_BYTES, null)).toBeNull();
    expect(sniffPdf(PDF_BYTES, 'image/png')).toBeNull();
  });

  it('exige que el contenido empiece de verdad por %PDF-', () => {
    expect(sniffPdf(new TextEncoder().encode('PDF-1.4'), 'application/pdf')).toBeNull();
    expect(sniffPdf(new TextEncoder().encode('  %PDF-'), 'application/pdf')).toBeNull();
    expect(sniffPdf(new TextEncoder().encode('%PDF'), 'application/pdf')).toBeNull();
    expect(sniffPdf(new Uint8Array(0), 'application/pdf')).toBeNull();
  });

  it('con las dos condiciones, devuelve application/pdf', () => {
    expect(sniffPdf(PDF_BYTES, 'application/pdf')).toBe('application/pdf');
  });
});

describe('downloadMedia — la seguridad sigue en pie', () => {
  it('la puerta se cruza en CADA salto, no solo en el primero', async () => {
    fetchGuion(
      respuesta({ status: 302, headers: { location: 'https://evil.example.com/robado' } }),
    );

    expect(await downloadMedia(entrada())).toEqual({ ok: false, error: 'blocked_url' });
  });

  it('la clave de Kapso NO viaja a un dominio ajeno', async () => {
    const guion = fetchGuion(
      respuesta({ status: 302, headers: { location: META_URL } }),
      respuesta({ status: 200, headers: { 'content-type': 'application/pdf' }, body: PDF_BYTES }),
    );

    await downloadMedia(entrada());

    expect(guion.llamadas[0].headers['X-API-Key']).toBe('clave-de-kapso');
    expect(guion.llamadas[1].headers['X-API-Key']).toBeUndefined();
  });

  it('un http:// se bloquea antes de tocar la red', async () => {
    const guion = fetchGuion(respuesta({ status: 200 }));

    expect(await downloadMedia(entrada({ url: 'http://app.kapso.ai/media/x' }))).toEqual({
      ok: false,
      error: 'blocked_url',
    });
    expect(guion.fn).not.toHaveBeenCalled();
  });

  it('un timeout se distingue de un fallo de red', async () => {
    const abort = new Error('abortado');
    abort.name = 'AbortError';
    fetchGuion(abort);

    expect(await downloadMedia(entrada())).toEqual({ ok: false, error: 'timeout' });

    fetchGuion(new Error('ECONNRESET'));
    expect(await downloadMedia(entrada())).toEqual({ ok: false, error: 'unavailable' });
  });

  it('demasiados redirects acaban en unavailable', async () => {
    fetchGuion(respuesta({ status: 302, headers: { location: KAPSO_URL } }));

    expect(await downloadMedia(entrada())).toEqual({ ok: false, error: 'unavailable' });
  });

  it('un 4xx del origen no filtra el cuerpo ni la URL', async () => {
    fetchGuion(respuesta({ status: 404 }));

    expect(await downloadMedia(entrada())).toEqual({ ok: false, error: 'unavailable' });
  });
});
