import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createTelegramAlertSender,
  createTelegramMediaSender,
  TELEGRAM_CAPTION_MAX_CHARS,
  TELEGRAM_MEDIA_TIMEOUT_MS,
  type TelegramResponse,
} from './telegram';

const CFG = { botToken: 'bot-secret-123', chatId: 'chat-999', baseUrl: 'https://tg.test' };

const jsonRes = (status: number, value: unknown): TelegramResponse => ({
  status,
  json: async () => value,
});
const badJson = (status: number): TelegramResponse => ({
  status,
  json: async () => {
    throw new Error('not json');
  },
});

function sender(over: {
  fetch?: ReturnType<typeof vi.fn>;
  cfg?: Partial<typeof CFG>;
} = {}) {
  const fetchFn = over.fetch ?? vi.fn(async () => jsonRes(200, { ok: true }));
  const s = createTelegramAlertSender(
    { ...CFG, ...over.cfg },
    { fetch: fetchFn as never, setTimer: () => 0, clearTimer: () => {} },
  );
  return { s, fetchFn };
}

describe('createTelegramAlertSender — clasificación de resultados', () => {
  it('200 + ok:true → sent', async () => {
    const { s, fetchFn } = sender();
    expect(await s.send('hola')).toEqual({ kind: 'sent' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as [string, { method: string; body: string }];
    expect(url).toBe('https://tg.test/botbot-secret-123/sendMessage');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body).chat_id).toBe('chat-999');
    expect(JSON.parse(init.body).text).toBe('hola');
  });

  it('200 + ok:false → invalid (no marcar enviada)', async () => {
    const { s } = sender({ fetch: vi.fn(async () => jsonRes(200, { ok: false })) });
    expect(await s.send('x')).toEqual({ kind: 'invalid' });
  });

  it('respuesta no JSON → invalid', async () => {
    const { s } = sender({ fetch: vi.fn(async () => badJson(200)) });
    expect(await s.send('x')).toEqual({ kind: 'invalid' });
  });

  it('400 → permanent', async () => {
    const { s } = sender({ fetch: vi.fn(async () => jsonRes(400, { ok: false })) });
    expect(await s.send('x')).toEqual({ kind: 'permanent', code: 'http_400' });
  });

  it('429 → rate_limited con retry_after válido', async () => {
    const { s } = sender({
      fetch: vi.fn(async () => jsonRes(429, { ok: false, parameters: { retry_after: 30 } })),
    });
    expect(await s.send('x')).toEqual({ kind: 'rate_limited', retryAfterSeconds: 30 });
  });

  it('429 sin retry_after válido → rate_limited sin segundos', async () => {
    const { s } = sender({ fetch: vi.fn(async () => jsonRes(429, { ok: false })) });
    expect(await s.send('x')).toEqual({ kind: 'rate_limited', retryAfterSeconds: undefined });
  });

  it('500 → transient', async () => {
    const { s } = sender({ fetch: vi.fn(async () => jsonRes(500, {})) });
    expect(await s.send('x')).toEqual({ kind: 'transient', code: 'http_500' });
  });

  it('16. error de red → transient(network_error)', async () => {
    const { s } = sender({ fetch: vi.fn(async () => { throw new Error('reset'); }) });
    expect(await s.send('x')).toEqual({ kind: 'transient', code: 'network_error' });
  });

  it('15. timeout → transient(timeout)', async () => {
    const fetchFn = vi.fn(
      (_u: string, init: { signal: AbortSignal }) =>
        new Promise<TelegramResponse>((_res, rej) => {
          const a = () => { const e = new Error('abort'); e.name = 'AbortError'; rej(e); };
          if (init.signal.aborted) a(); else init.signal.addEventListener('abort', a);
        }),
    );
    const s = createTelegramAlertSender(CFG, {
      fetch: fetchFn as never,
      setTimer: (cb) => { cb(); return 0; }, // dispara timeout de inmediato
      clearTimer: () => {},
    });
    expect(await s.send('x')).toEqual({ kind: 'transient', code: 'timeout' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('30. sin credenciales → permanent(config_missing) y CERO fetch', async () => {
    const fetchFn = vi.fn();
    const s1 = createTelegramAlertSender({ botToken: '', chatId: 'c' }, { fetch: fetchFn as never });
    const s2 = createTelegramAlertSender({ botToken: 'b', chatId: '' }, { fetch: fetchFn as never });
    expect(await s1.send('x')).toEqual({ kind: 'permanent', code: 'config_missing' });
    expect(await s2.send('x')).toEqual({ kind: 'permanent', code: 'config_missing' });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('telegram/env — server-only, sin exposición en cliente', () => {
  const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

  it('31/32. telegram.ts es server-only y no usa NEXT_PUBLIC_', () => {
    const src = read('./telegram.ts');
    expect(src).toContain("import 'server-only'");
    expect(src).not.toContain('NEXT_PUBLIC');
  });

  it('las variables Telegram no son NEXT_PUBLIC_ en env.ts', () => {
    const env = read('../env/env.ts');
    expect(env).toContain('TELEGRAM_BOT_TOKEN');
    expect(env).toContain('TELEGRAM_CHAT_ID');
    expect(env).not.toMatch(/NEXT_PUBLIC_TELEGRAM/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 5D.9L.2 · ENVÍO DE ARCHIVOS
//
// El aviso de un comprobante lleva el archivo adjunto. Lo que se protege aquí:
// que los bytes viajen en el cuerpo y no como URL, que el timeout sea el corto,
// y que `AlertSender` —el de las alertas técnicas— no cambie en nada.
// ═══════════════════════════════════════════════════════════════════════════

function media(over: { fetch?: ReturnType<typeof vi.fn>; cfg?: Partial<typeof CFG> } = {}) {
  const fetchFn = over.fetch ?? vi.fn(async () => jsonRes(200, { ok: true }));
  const s = createTelegramMediaSender(
    { ...CFG, ...over.cfg },
    { fetch: fetchFn as never, setTimer: () => 0, clearTimer: () => {} },
  );
  return { s, fetchFn };
}

const ADJUNTO = {
  caption: 'un comprobante',
  bytes: new Uint8Array([1, 2, 3, 4]),
  filename: 'comprobante-abc.jpg',
  mimeType: 'image/jpeg',
};

describe('createTelegramMediaSender — multipart', () => {
  it('sendPhoto va al método correcto y manda FormData', async () => {
    const { s, fetchFn } = media();
    expect(await s.sendPhoto(ADJUNTO)).toEqual({ kind: 'sent' });

    const [url, init] = fetchFn.mock.calls[0] as [string, { method: string; body: FormData }];
    expect(url).toBe('https://tg.test/botbot-secret-123/sendPhoto');
    expect(init.method).toBe('POST');
    expect(init.body).toBeInstanceOf(FormData);
  });

  it('sendDocument usa su propio método y su propio campo', async () => {
    const { s, fetchFn } = media();
    await s.sendDocument({ ...ADJUNTO, mimeType: 'application/pdf', filename: 'x.pdf' });

    const [url, init] = fetchFn.mock.calls[0] as [string, { body: FormData }];
    expect(url).toBe('https://tg.test/botbot-secret-123/sendDocument');
    expect(init.body.get('document')).toBeInstanceOf(Blob);
    expect(init.body.get('photo')).toBeNull();
  });

  it('el archivo viaja como BYTES, nunca como URL', async () => {
    const { s, fetchFn } = media();
    await s.sendPhoto(ADJUNTO);

    const [, init] = fetchFn.mock.calls[0] as [string, { body: FormData }];
    const archivo = init.body.get('photo') as Blob;
    expect(archivo).toBeInstanceOf(Blob);
    expect(archivo.size).toBe(4);
    expect(archivo.type).toBe('image/jpeg');
    // Ni el nombre del campo ni ningún otro llevan una URL.
    for (const [, valor] of init.body.entries()) {
      if (typeof valor === 'string') expect(valor).not.toMatch(/^https?:\/\//);
    }
  });

  it('manda chat_id y caption, y omite el caption vacío', async () => {
    const { s, fetchFn } = media();
    await s.sendPhoto(ADJUNTO);
    let [, init] = fetchFn.mock.calls[0] as [string, { body: FormData }];
    expect(init.body.get('chat_id')).toBe('chat-999');
    expect(init.body.get('caption')).toBe('un comprobante');

    fetchFn.mockClear();
    await s.sendPhoto({ ...ADJUNTO, caption: '' });
    [, init] = fetchFn.mock.calls[0] as [string, { body: FormData }];
    expect(init.body.get('caption')).toBeNull();
  });

  it('NO fija Content-Type a mano: el boundary lo pone el runtime', async () => {
    const { s, fetchFn } = media();
    await s.sendPhoto(ADJUNTO);
    const [, init] = fetchFn.mock.calls[0] as [string, { headers?: unknown }];
    expect(init.headers).toBeUndefined();
  });

  it('sin credenciales NO hace fetch', async () => {
    const { s, fetchFn } = media({ cfg: { botToken: '  ' } });
    expect(await s.sendPhoto(ADJUNTO)).toEqual({ kind: 'permanent', code: 'config_missing' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('clasifica igual que el envío de texto', async () => {
    for (const [status, esperado] of [
      [400, { kind: 'permanent', code: 'http_400' }],
      [413, { kind: 'permanent', code: 'http_413' }],
      [500, { kind: 'transient', code: 'http_500' }],
    ] as const) {
      const { s } = media({ fetch: vi.fn(async () => jsonRes(status, { ok: false })) });
      expect(await s.sendPhoto(ADJUNTO), String(status)).toEqual(esperado);
    }
  });

  it('429 sigue siendo rate_limited, no un rechazo permanente', async () => {
    const { s } = media({
      fetch: vi.fn(async () => jsonRes(429, { ok: false, parameters: { retry_after: 7 } })),
    });
    expect(await s.sendPhoto(ADJUNTO)).toEqual({ kind: 'rate_limited', retryAfterSeconds: 7 });
  });

  it('un cuerpo ilegible es `invalid`, nunca `sent`', async () => {
    const { s } = media({ fetch: vi.fn(async () => badJson(200)) });
    expect(await s.sendPhoto(ADJUNTO)).toEqual({ kind: 'invalid' });
  });

  it('un corte de red es transitorio: NO sabemos si llegó', async () => {
    const { s } = media({
      fetch: vi.fn(async () => {
        throw new Error('socket hang up');
      }),
    });
    expect(await s.sendPhoto(ADJUNTO)).toEqual({ kind: 'transient', code: 'network_error' });
  });

  it('el timeout por defecto es el corto de 5 s, no el de 10 s del texto', () => {
    expect(TELEGRAM_MEDIA_TIMEOUT_MS).toBe(5_000);
    expect(TELEGRAM_CAPTION_MAX_CHARS).toBe(1024);
  });

  it('sendText del emisor de medios sigue siendo JSON', async () => {
    const { s, fetchFn } = media();
    await s.sendText('hola');
    const [url, init] = fetchFn.mock.calls[0] as [string, { body: string }];
    expect(url).toBe('https://tg.test/botbot-secret-123/sendMessage');
    expect(JSON.parse(init.body).text).toBe('hola');
  });
});

describe('createTelegramMediaSender — sin dependencias nuevas', () => {
  const fuente = readFileSync(fileURLToPath(new URL('./telegram.ts', import.meta.url)), 'utf8');

  it('usa FormData, Blob y fetch nativos', () => {
    expect(fuente).toContain('new FormData()');
    expect(fuente).toContain('new Blob(');
    expect(fuente).not.toMatch(/from '(axios|node-fetch|form-data|undici|got)'/);
  });

  it('`AlertSender` conserva su superficie: las alertas técnicas no cambian', () => {
    const alertas = createTelegramAlertSender(CFG);
    expect(typeof alertas.send).toBe('function');
    expect(Object.keys(alertas)).toEqual(['send']);
  });

  it('el token no aparece nunca en un resultado', async () => {
    const { s } = media({ fetch: vi.fn(async () => jsonRes(403, { ok: false })) });
    const r = await s.sendPhoto(ADJUNTO);
    expect(JSON.stringify(r)).not.toContain('bot-secret-123');
    expect(JSON.stringify(r)).not.toContain('chat-999');
  });
});

describe('createTelegramMediaSender — el techo por llamada (5D.9L.2)', () => {
  /** Emisor que registra con qué milisegundos se armó cada temporizador. */
  function conTechos(cfgTimeout = TELEGRAM_MEDIA_TIMEOUT_MS) {
    const techos: number[] = [];
    const fetchFn = vi.fn(async () => jsonRes(200, { ok: true }));
    const s = createTelegramMediaSender(
      { ...CFG, timeoutMs: cfgTimeout },
      {
        fetch: fetchFn as never,
        setTimer: (_cb, ms) => {
          techos.push(ms);
          return 0;
        },
        clearTimer: () => {},
      },
    );
    return { s, techos, fetchFn };
  }

  it('sin techo por llamada manda el de la configuración', async () => {
    const t = conTechos();
    await t.s.sendPhoto(ADJUNTO);
    await t.s.sendDocument(ADJUNTO);
    await t.s.sendText('hola');
    expect(t.techos).toEqual([5_000, 5_000, 5_000]);
  });

  it('un techo MENOR gana: es lo que queda de invocación', async () => {
    const t = conTechos();
    await t.s.sendPhoto(ADJUNTO, 1_200);
    await t.s.sendDocument(ADJUNTO, 800);
    await t.s.sendText('hola', 300);
    expect(t.techos).toEqual([1_200, 800, 300]);
  });

  it('un techo MAYOR no puede alargar el de la fase', async () => {
    // La dirección no es un detalle: si se pudiera subir, un cálculo optimista
    // arriba se convertiría en una petición que sobrevive a la invocación.
    const t = conTechos();
    await t.s.sendPhoto(ADJUNTO, 60_000);
    await t.s.sendText('hola', Number.MAX_SAFE_INTEGER);
    expect(t.techos).toEqual([5_000, 5_000]);
  });

  it('un techo absurdo se ignora, pero NO cancela el envío', async () => {
    // Decidir SI se envía es de quien llama; aquí solo se decide cuánto se
    // espera. Mezclarlo escondería un «no se envió» dentro del transporte.
    const t = conTechos();
    for (const absurdo of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await t.s.sendPhoto(ADJUNTO, absurdo);
    }
    expect(t.techos).toEqual([5_000, 5_000, 5_000, 5_000]);
    expect(t.fetchFn).toHaveBeenCalledTimes(4);
  });
});
