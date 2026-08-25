import { describe, it, expect, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createTelegramAlertSender,
  createTelegramCallbackSender,
  createTelegramMediaSender,
  fitCallbackAnswerText,
  TELEGRAM_CALLBACK_ANSWER_MAX_CHARS,
  TELEGRAM_CALLBACK_DATA_MAX_BYTES,
  TELEGRAM_CALLBACK_TIMEOUT_MS,
  TELEGRAM_CAPTION_MAX_CHARS,
  TELEGRAM_KEYBOARD_REMOVED,
  TELEGRAM_MEDIA_TIMEOUT_MS,
  type TelegramInlineButton,
  type TelegramInlineKeyboard,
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

// ═══════════════════════════════════════════════════════════════════════════
// 6D.3.A · TECLADOS INLINE Y EDICIÓN
//
// Esta subfase añade superficie y NO cambia ni una petición existente. La mitad
// de lo que se prueba aquí es justamente eso: que sin teclado el cuerpo sigue
// siendo el mismo byte a byte. La otra mitad es que un teclado sobrevive a la
// degradación photo → document → text, que es donde se perdería sin querer.
// ═══════════════════════════════════════════════════════════════════════════

const TECLADO: TelegramInlineKeyboard = {
  inlineKeyboard: [
    [
      { text: '✅ Confirmar pago', callbackData: 'p1.a.AAAAAAAAAAAAAAAAAAAAAA' },
      { text: '❌ Rechazar', callbackData: 'p1.r.AAAAAAAAAAAAAAAAAAAAAA' },
    ],
  ],
};

/** Lo que TIENE que llegar a Telegram: snake_case y solo dos campos por botón. */
const TECLADO_JSON = {
  inline_keyboard: [
    [
      { text: '✅ Confirmar pago', callback_data: 'p1.a.AAAAAAAAAAAAAAAAAAAAAA' },
      { text: '❌ Rechazar', callback_data: 'p1.r.AAAAAAAAAAAAAAAAAAAAAA' },
    ],
  ],
};

const teclado = (...datos: string[]): TelegramInlineKeyboard => ({
  inlineKeyboard: [datos.map((d) => ({ text: 'x', callbackData: d }))],
});

const markupDeForm = (body: FormData): unknown =>
  JSON.parse(body.get('reply_markup') as string);

const cuerpo = (init: { body: string }): Record<string, unknown> =>
  JSON.parse(init.body) as Record<string, unknown>;

describe('6D.3.A · sin replyMarkup, la petición anterior no cambia', () => {
  it('sendPhoto y sendDocument no añaden el campo', async () => {
    const { s, fetchFn } = media();
    await s.sendPhoto(ADJUNTO);
    await s.sendDocument(ADJUNTO);

    for (const llamada of fetchFn.mock.calls) {
      const [, init] = llamada as [string, { body: FormData }];
      expect(init.body.get('reply_markup')).toBeNull();
    }
  });

  it('sendText manda EXACTAMENTE el mismo cuerpo que antes', async () => {
    const { s, fetchFn } = media();
    await s.sendText('hola');

    const [url, init] = fetchFn.mock.calls[0] as [string, { body: string }];
    expect(url).toBe('https://tg.test/botbot-secret-123/sendMessage');
    // Comparación de la CADENA, no del objeto: fija también el orden de claves.
    expect(init.body).toBe(
      '{"chat_id":"chat-999","text":"hola","disable_web_page_preview":true}',
    );
  });

  it('los endpoints y el fallback no se mueven', async () => {
    const { s, fetchFn } = media();
    await s.sendPhoto(ADJUNTO);
    await s.sendDocument(ADJUNTO);
    await s.sendText('x');
    expect(fetchFn.mock.calls.map((c) => c[0])).toEqual([
      'https://tg.test/botbot-secret-123/sendPhoto',
      'https://tg.test/botbot-secret-123/sendDocument',
      'https://tg.test/botbot-secret-123/sendMessage',
    ]);
  });
});

describe('6D.3.A · con replyMarkup', () => {
  it('sendPhoto lo manda como CADENA JSON dentro del multipart', async () => {
    const { s, fetchFn } = media();
    await s.sendPhoto({ ...ADJUNTO, replyMarkup: TECLADO });

    const [, init] = fetchFn.mock.calls[0] as [string, { body: FormData }];
    const crudo = init.body.get('reply_markup');
    expect(typeof crudo).toBe('string');
    expect(markupDeForm(init.body)).toEqual(TECLADO_JSON);
  });

  it('sendDocument también', async () => {
    const { s, fetchFn } = media();
    await s.sendDocument({ ...ADJUNTO, replyMarkup: TECLADO });
    const [, init] = fetchFn.mock.calls[0] as [string, { body: FormData }];
    expect(markupDeForm(init.body)).toEqual(TECLADO_JSON);
  });

  it('sendText lo manda como OBJETO anidado, sin tocar el resto del cuerpo', async () => {
    const { s, fetchFn } = media();
    await s.sendText('hola', undefined, TECLADO);

    const [, init] = fetchFn.mock.calls[0] as [string, { body: string }];
    const b = cuerpo(init);
    expect(b.reply_markup).toEqual(TECLADO_JSON);
    expect(b.chat_id).toBe('chat-999');
    expect(b.text).toBe('hola');
    expect(b.disable_web_page_preview).toBe(true);
  });

  it('NUNCA se añade parse_mode', async () => {
    const { s, fetchFn } = media();
    await s.sendPhoto({ ...ADJUNTO, replyMarkup: TECLADO });
    await s.sendText('hola', undefined, TECLADO);

    const [, multipart] = fetchFn.mock.calls[0] as [string, { body: FormData }];
    expect(multipart.body.get('parse_mode')).toBeNull();
    const [, json] = fetchFn.mock.calls[1] as [string, { body: string }];
    expect(cuerpo(json)).not.toHaveProperty('parse_mode');
  });

  it('EL MISMO teclado sobrevive a photo → document → text', async () => {
    // Reproduce la cadena de degradación de `deliverStaffNotice` (que se cablea
    // en la subfase D): dos rechazos permanentes y un texto final. Lo que se
    // fija aquí es el requisito del transporte que la hace posible — que el
    // teclado viaje en los TRES saltos y sea el mismo en los tres.
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(jsonRes(400, { ok: false })) // photo rechazada
      .mockResolvedValueOnce(jsonRes(400, { ok: false })) // document rechazado
      .mockResolvedValueOnce(jsonRes(200, { ok: true })); // texto acepta

    const { s } = media({ fetch: fetchFn });
    const adjunto = { ...ADJUNTO, replyMarkup: TECLADO };

    expect(await s.sendPhoto(adjunto)).toEqual({ kind: 'permanent', code: 'http_400' });
    expect(await s.sendDocument(adjunto)).toEqual({ kind: 'permanent', code: 'http_400' });
    expect(await s.sendText('aviso', undefined, adjunto.replyMarkup)).toEqual({ kind: 'sent' });

    expect(fetchFn).toHaveBeenCalledTimes(3);
    const [, foto] = fetchFn.mock.calls[0] as [string, { body: FormData }];
    const [, doc] = fetchFn.mock.calls[1] as [string, { body: FormData }];
    const [, texto] = fetchFn.mock.calls[2] as [string, { body: string }];

    expect(markupDeForm(foto.body)).toEqual(TECLADO_JSON);
    expect(markupDeForm(doc.body)).toEqual(TECLADO_JSON);
    expect(cuerpo(texto).reply_markup).toEqual(TECLADO_JSON);
  });

  it('un botón con campos de más NO los cuela: solo viajan text y callback_data', async () => {
    // TypeScript solo caza los campos extra en literales; un valor que ya
    // existía entra sin queja. Por eso el serializador construye objetos
    // nuevos en vez de copiar el que le dan.
    const hostil = {
      text: 'Pulsa',
      callbackData: 'ok',
      url: 'https://evil.example',
      pay: true,
      web_app: { url: 'https://evil.example' },
      switch_inline_query: '@otro',
    } as unknown as TelegramInlineButton;

    const { s, fetchFn } = media();
    await s.sendPhoto({ ...ADJUNTO, replyMarkup: { inlineKeyboard: [[hostil]] } });

    const [, init] = fetchFn.mock.calls[0] as [string, { body: FormData }];
    expect(markupDeForm(init.body)).toEqual({
      inline_keyboard: [[{ text: 'Pulsa', callback_data: 'ok' }]],
    });
    expect(init.body.get('reply_markup') as string).not.toContain('evil.example');
  });
});

describe('6D.3.A · validación del teclado, siempre ANTES del fetch', () => {
  it('un array vacío es válido: es como se QUITA el teclado', async () => {
    const { s, fetchFn } = media();
    await s.sendPhoto({ ...ADJUNTO, replyMarkup: TELEGRAM_KEYBOARD_REMOVED });
    const [, init] = fetchFn.mock.calls[0] as [string, { body: FormData }];
    expect(markupDeForm(init.body)).toEqual({ inline_keyboard: [] });
  });

  it('una FILA vacía se rechaza: no significa nada y escondería el error', async () => {
    const { s, fetchFn } = media();
    const r = await s.sendPhoto({ ...ADJUNTO, replyMarkup: { inlineKeyboard: [[]] } });
    expect(r).toEqual({ kind: 'permanent', code: 'invalid_reply_markup' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('texto vacío o solo espacios se rechaza', async () => {
    for (const text of ['', '   ']) {
      const { s, fetchFn } = media();
      const r = await s.sendPhoto({
        ...ADJUNTO,
        replyMarkup: { inlineKeyboard: [[{ text, callbackData: 'd' }]] },
      });
      expect(r, JSON.stringify(text)).toEqual({
        kind: 'permanent',
        code: 'invalid_reply_markup',
      });
      expect(fetchFn).not.toHaveBeenCalled();
    }
  });

  it('callbackData vacío se rechaza', async () => {
    const { s, fetchFn } = media();
    const r = await s.sendText('x', undefined, teclado(''));
    expect(r).toEqual({ kind: 'permanent', code: 'invalid_reply_markup' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('64 bytes de callback_data pasan; 65 no, y sin llegar a la red', async () => {
    expect(TELEGRAM_CALLBACK_DATA_MAX_BYTES).toBe(64);

    const ok = media();
    expect(await ok.s.sendText('x', undefined, teclado('a'.repeat(64)))).toEqual({ kind: 'sent' });
    expect(ok.fetchFn).toHaveBeenCalledTimes(1);

    const no = media();
    expect(await no.s.sendText('x', undefined, teclado('a'.repeat(65)))).toEqual({
      kind: 'permanent',
      code: 'invalid_reply_markup',
    });
    expect(no.fetchFn).not.toHaveBeenCalled();
  });

  it('el tope se mide en BYTES, no en caracteres', async () => {
    // 'ñ' son dos bytes en UTF-8: 32 caben, 33 no.
    const ok = media();
    expect(await ok.s.sendText('x', undefined, teclado('ñ'.repeat(32)))).toEqual({ kind: 'sent' });

    const no = media();
    expect(await no.s.sendText('x', undefined, teclado('ñ'.repeat(33)))).toEqual({
      kind: 'permanent',
      code: 'invalid_reply_markup',
    });
    expect(no.fetchFn).not.toHaveBeenCalled();
  });

  it('un teclado inválido NO cuesta la copia de los bytes del comprobante', async () => {
    // La validación va antes del FormData a propósito: un adjunto de 8 MB no se
    // copia en memoria para descubrir después que el teclado estaba mal.
    const { s, fetchFn } = media();
    const gordo = { ...ADJUNTO, bytes: new Uint8Array(1024) };
    await s.sendPhoto({ ...gordo, replyMarkup: { inlineKeyboard: [[]] } });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('sin credenciales el resultado sigue siendo config_missing, no el del teclado', async () => {
    // El orden importa: primero el contrato que ya existía.
    const { s, fetchFn } = media({ cfg: { botToken: '' } });
    const r = await s.sendPhoto({ ...ADJUNTO, replyMarkup: { inlineKeyboard: [[]] } });
    expect(r).toEqual({ kind: 'permanent', code: 'config_missing' });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

// ── El emisor de callbacks ──────────────────────────────────────────────────

function callbacks(
  over: { fetch?: ReturnType<typeof vi.fn>; cfg?: Partial<typeof CFG> } = {},
) {
  const fetchFn = over.fetch ?? vi.fn(async () => jsonRes(200, { ok: true }));
  const s = createTelegramCallbackSender(
    { ...CFG, ...over.cfg },
    { fetch: fetchFn as never, setTimer: () => 0, clearTimer: () => {} },
  );
  return { s, fetchFn };
}

const url0 = (f: ReturnType<typeof vi.fn>): string => f.mock.calls[0][0] as string;
const body0 = (f: ReturnType<typeof vi.fn>): Record<string, unknown> =>
  JSON.parse((f.mock.calls[0][1] as { body: string }).body) as Record<string, unknown>;

describe('6D.3.A · createTelegramCallbackSender — endpoints y cuerpos', () => {
  it('editMessageCaption: endpoint y cuerpo exactos', async () => {
    const { s, fetchFn } = callbacks();
    expect(await s.editMessageCaption({ messageId: 42, caption: 'Pago confirmado' })).toEqual({
      kind: 'sent',
    });

    expect(url0(fetchFn)).toBe('https://tg.test/botbot-secret-123/editMessageCaption');
    expect(body0(fetchFn)).toEqual({
      chat_id: 'chat-999',
      message_id: 42,
      caption: 'Pago confirmado',
    });
  });

  it('editMessageText: endpoint y cuerpo exactos, con la vista previa apagada', async () => {
    const { s, fetchFn } = callbacks();
    await s.editMessageText({ messageId: 7, text: 'Pago rechazado' });

    expect(url0(fetchFn)).toBe('https://tg.test/botbot-secret-123/editMessageText');
    expect(body0(fetchFn)).toEqual({
      chat_id: 'chat-999',
      message_id: 7,
      text: 'Pago rechazado',
      link_preview_options: { is_disabled: true },
    });
  });

  it('editMessageText usa link_preview_options, NO el campo obsoleto', async () => {
    // Bot API 7.0 sustituyó `disable_web_page_preview`. Esta función es nueva:
    // no hay nada que romper, así que estrena el campo vigente en vez de
    // heredar la deuda del que ya estaba en `sendText`.
    const { s, fetchFn } = callbacks();
    await s.editMessageText({ messageId: 1, text: 'x' });

    const crudo = (fetchFn.mock.calls[0][1] as { body: string }).body;
    expect(crudo).toContain('"link_preview_options":{"is_disabled":true}');
    expect(crudo).not.toContain('disable_web_page_preview');
  });

  it('y sendText conserva SU campo preexistente, byte a byte', async () => {
    // El cambio es solo del método nuevo. El cuerpo de `sendText` es el mismo
    // que sostiene hoy los avisos en producción y no puede moverse.
    const { s, fetchFn } = media();
    await s.sendText('hola');

    const crudo = (fetchFn.mock.calls[0][1] as { body: string }).body;
    expect(crudo).toBe('{"chat_id":"chat-999","text":"hola","disable_web_page_preview":true}');
    expect(crudo).not.toContain('link_preview_options');
  });

  it('editMessageReplyMarkup: endpoint y cuerpo exactos', async () => {
    const { s, fetchFn } = callbacks();
    await s.editMessageReplyMarkup({ messageId: 9, replyMarkup: TECLADO });

    expect(url0(fetchFn)).toBe('https://tg.test/botbot-secret-123/editMessageReplyMarkup');
    expect(body0(fetchFn)).toEqual({
      chat_id: 'chat-999',
      message_id: 9,
      reply_markup: TECLADO_JSON,
    });
  });

  it('answerCallbackQuery: endpoint y cuerpo exactos', async () => {
    const { s, fetchFn } = callbacks();
    await s.answerCallbackQuery({ callbackQueryId: '1234567890', text: 'Procesando…' });

    expect(url0(fetchFn)).toBe('https://tg.test/botbot-secret-123/answerCallbackQuery');
    expect(body0(fetchFn)).toEqual({
      callback_query_id: '1234567890',
      text: 'Procesando…',
    });
  });

  it('las ediciones llevan el teclado cuando se les pasa', async () => {
    const { s, fetchFn } = callbacks();
    await s.editMessageCaption({ messageId: 1, caption: 'c', replyMarkup: TECLADO });
    expect(body0(fetchFn).reply_markup).toEqual(TECLADO_JSON);

    const t = callbacks();
    await t.s.editMessageText({ messageId: 1, text: 't', replyMarkup: TECLADO });
    expect(body0(t.fetchFn).reply_markup).toEqual(TECLADO_JSON);
  });

  it('el teclado se QUITA con inline_keyboard vacío', async () => {
    for (const llamar of [
      (s: ReturnType<typeof callbacks>['s']) =>
        s.editMessageCaption({ messageId: 1, caption: 'c', replyMarkup: TELEGRAM_KEYBOARD_REMOVED }),
      (s: ReturnType<typeof callbacks>['s']) =>
        s.editMessageText({ messageId: 1, text: 't', replyMarkup: TELEGRAM_KEYBOARD_REMOVED }),
      (s: ReturnType<typeof callbacks>['s']) =>
        s.editMessageReplyMarkup({ messageId: 1, replyMarkup: TELEGRAM_KEYBOARD_REMOVED }),
    ]) {
      const { s, fetchFn } = callbacks();
      await llamar(s);
      expect(body0(fetchFn).reply_markup).toEqual({ inline_keyboard: [] });
    }
  });

  it('sin teclado, la edición NO manda el campo', async () => {
    const { s, fetchFn } = callbacks();
    await s.editMessageCaption({ messageId: 1, caption: 'c' });
    expect(body0(fetchFn)).not.toHaveProperty('reply_markup');
  });

  it('show_alert viaja solo cuando es true', async () => {
    const si = callbacks();
    await si.s.answerCallbackQuery({ callbackQueryId: '1', text: 'No autorizado', showAlert: true });
    expect(body0(si.fetchFn).show_alert).toBe(true);

    for (const showAlert of [false, undefined]) {
      const { s, fetchFn } = callbacks();
      await s.answerCallbackQuery({ callbackQueryId: '1', text: 'ok', showAlert });
      expect(body0(fetchFn), String(showAlert)).not.toHaveProperty('show_alert');
    }
  });

  it('sin texto, answerCallbackQuery solo manda el id: para el reloj y calla', async () => {
    const { s, fetchFn } = callbacks();
    await s.answerCallbackQuery({ callbackQueryId: '99' });
    expect(body0(fetchFn)).toEqual({ callback_query_id: '99' });
  });

  it('ninguna edición añade parse_mode', async () => {
    const { s, fetchFn } = callbacks();
    await s.editMessageCaption({ messageId: 1, caption: 'c' });
    await s.editMessageText({ messageId: 1, text: 't' });
    for (const [, init] of fetchFn.mock.calls as Array<[string, { body: string }]>) {
      expect(JSON.parse(init.body)).not.toHaveProperty('parse_mode');
    }
  });
});

describe('6D.3.A · createTelegramCallbackSender — clasificación reutilizada', () => {
  const acciones = {
    editMessageCaption: (s: ReturnType<typeof callbacks>['s']) =>
      s.editMessageCaption({ messageId: 1, caption: 'c' }),
    editMessageText: (s: ReturnType<typeof callbacks>['s']) =>
      s.editMessageText({ messageId: 1, text: 't' }),
    editMessageReplyMarkup: (s: ReturnType<typeof callbacks>['s']) =>
      s.editMessageReplyMarkup({ messageId: 1, replyMarkup: TECLADO }),
    answerCallbackQuery: (s: ReturnType<typeof callbacks>['s']) =>
      s.answerCallbackQuery({ callbackQueryId: '1' }),
  } as const;

  it('200 + ok:true → sent en las cuatro', async () => {
    for (const [nombre, llamar] of Object.entries(acciones)) {
      const { s } = callbacks();
      expect(await llamar(s), nombre).toEqual({ kind: 'sent' });
    }
  });

  it('400 → permanent, 500 → transient, 429 → rate_limited', async () => {
    for (const [status, esperado] of [
      [400, { kind: 'permanent', code: 'http_400' }],
      [403, { kind: 'permanent', code: 'http_403' }],
      [500, { kind: 'transient', code: 'http_500' }],
    ] as const) {
      for (const [nombre, llamar] of Object.entries(acciones)) {
        const { s } = callbacks({ fetch: vi.fn(async () => jsonRes(status, { ok: false })) });
        expect(await llamar(s), `${nombre}/${status}`).toEqual(esperado);
      }
    }

    const { s } = callbacks({
      fetch: vi.fn(async () => jsonRes(429, { ok: false, parameters: { retry_after: 3 } })),
    });
    expect(await acciones.editMessageCaption(s)).toEqual({
      kind: 'rate_limited',
      retryAfterSeconds: 3,
    });
  });

  it('un cuerpo ilegible es invalid, y ok:false es invalid', async () => {
    const ilegible = callbacks({ fetch: vi.fn(async () => badJson(200)) });
    expect(await acciones.editMessageText(ilegible.s)).toEqual({ kind: 'invalid' });

    const negativo = callbacks({ fetch: vi.fn(async () => jsonRes(200, { ok: false })) });
    expect(await acciones.editMessageText(negativo.s)).toEqual({ kind: 'invalid' });
  });

  it('un corte de red es transient(network_error)', async () => {
    const { s } = callbacks({
      fetch: vi.fn(async () => {
        throw new Error('socket hang up');
      }),
    });
    expect(await acciones.answerCallbackQuery(s)).toEqual({
      kind: 'transient',
      code: 'network_error',
    });
  });

  it('un timeout es transient(timeout)', async () => {
    const fetchFn = vi.fn(
      (_u: string, init: { signal: AbortSignal }) =>
        new Promise<TelegramResponse>((_res, rej) => {
          const a = () => {
            const e = new Error('abort');
            e.name = 'AbortError';
            rej(e);
          };
          if (init.signal.aborted) a();
          else init.signal.addEventListener('abort', a);
        }),
    );
    const s = createTelegramCallbackSender(CFG, {
      fetch: fetchFn as never,
      setTimer: (cb) => {
        cb();
        return 0;
      },
      clearTimer: () => {},
    });
    expect(await s.editMessageCaption({ messageId: 1, caption: 'c' })).toEqual({
      kind: 'transient',
      code: 'timeout',
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('sin credenciales: config_missing y CERO fetch en las cuatro', async () => {
    for (const cfg of [{ botToken: '' }, { chatId: '  ' }]) {
      for (const [nombre, llamar] of Object.entries(acciones)) {
        const { s, fetchFn } = callbacks({ cfg });
        expect(await llamar(s), nombre).toEqual({ kind: 'permanent', code: 'config_missing' });
        expect(fetchFn, nombre).not.toHaveBeenCalled();
      }
    }
  });

  it('el techo por llamada solo puede ACORTAR', async () => {
    const techos: number[] = [];
    const s = createTelegramCallbackSender(CFG, {
      fetch: vi.fn(async () => jsonRes(200, { ok: true })) as never,
      setTimer: (_cb, ms) => {
        techos.push(ms);
        return 0;
      },
      clearTimer: () => {},
    });

    await s.answerCallbackQuery({ callbackQueryId: '1' });
    await s.answerCallbackQuery({ callbackQueryId: '1' }, 900);
    await s.answerCallbackQuery({ callbackQueryId: '1' }, 60_000);

    expect(TELEGRAM_CALLBACK_TIMEOUT_MS).toBe(5_000);
    expect(techos).toEqual([5_000, 900, 5_000]);
  });
});

describe('6D.3.A · contratos de entrada, rechazados antes del fetch', () => {
  it('un message_id que no es entero positivo se rechaza', async () => {
    for (const messageId of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      const { s, fetchFn } = callbacks();
      const r = await s.editMessageCaption({ messageId, caption: 'c' });
      expect(r, String(messageId)).toEqual({ kind: 'permanent', code: 'invalid_message_id' });
      expect(fetchFn, String(messageId)).not.toHaveBeenCalled();
    }
  });

  it('el message_id se valida en las tres ediciones', async () => {
    const a = callbacks();
    expect(await a.s.editMessageText({ messageId: 0, text: 't' })).toEqual({
      kind: 'permanent',
      code: 'invalid_message_id',
    });
    const b = callbacks();
    expect(await b.s.editMessageReplyMarkup({ messageId: -3, replyMarkup: TECLADO })).toEqual({
      kind: 'permanent',
      code: 'invalid_message_id',
    });
    expect(a.fetchFn).not.toHaveBeenCalled();
    expect(b.fetchFn).not.toHaveBeenCalled();
  });

  it('un callback_query_id VACÍO se rechaza antes del fetch', async () => {
    const { s, fetchFn } = callbacks();
    const r = await s.answerCallbackQuery({ callbackQueryId: '' });
    expect(r).toEqual({ kind: 'permanent', code: 'invalid_callback_query_id' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('lo que no sea cadena tampoco pasa', async () => {
    for (const malo of [undefined, null, 42, {}]) {
      const { s, fetchFn } = callbacks();
      const r = await s.answerCallbackQuery({
        callbackQueryId: malo as unknown as string,
      });
      expect(r, String(malo)).toEqual({
        kind: 'permanent',
        code: 'invalid_callback_query_id',
      });
      expect(fetchFn, String(malo)).not.toHaveBeenCalled();
    }
  });

  it('un id normal se acepta y viaja igual', async () => {
    const { s, fetchFn } = callbacks();
    await s.answerCallbackQuery({ callbackQueryId: '4382145677238913245' });
    expect(body0(fetchFn).callback_query_id).toBe('4382145677238913245');
  });

  it('65 caracteres se ACEPTAN: el tope de 64 era de callback_data, no de esto', async () => {
    // La Bot API documenta `CallbackQuery.id` como String sin máximo. Inventar
    // una cota sobre lo que emite Telegram solo puede convertir un formato
    // nuevo en un callback sin respuesta, con el reloj girando para siempre.
    const id = 'z'.repeat(65);
    const { s, fetchFn } = callbacks();
    expect(await s.answerCallbackQuery({ callbackQueryId: id })).toEqual({ kind: 'sent' });
    expect(body0(fetchFn).callback_query_id).toBe(id);
  });

  it('un id largo de verdad también', async () => {
    const id = 'w'.repeat(512);
    const { s, fetchFn } = callbacks();
    expect(await s.answerCallbackQuery({ callbackQueryId: id })).toEqual({ kind: 'sent' });
    expect(body0(fetchFn).callback_query_id).toBe(id);
  });

  it('con espacios se conserva EXACTAMENTE: no hay trim ni normalización', async () => {
    for (const id of ['  con bordes  ', 'con espacio en medio', '\ta\tb\t', '   ']) {
      const { s, fetchFn } = callbacks();
      expect(await s.answerCallbackQuery({ callbackQueryId: id }), id).toEqual({ kind: 'sent' });
      expect(body0(fetchFn).callback_query_id, JSON.stringify(id)).toBe(id);
    }
  });

  it('los dos contratos NO se mezclan: el id es libre, callback_data no', async () => {
    // El mismo largo, 65, en los dos campos: aceptado en uno, rechazado en el
    // otro. Es la prueba de que la confusión que encontró la auditoría no puede
    // volver sin que algo se ponga rojo.
    const id = callbacks();
    expect(await id.s.answerCallbackQuery({ callbackQueryId: 'q'.repeat(65) })).toEqual({
      kind: 'sent',
    });

    const data = callbacks();
    expect(
      await data.s.editMessageReplyMarkup({ messageId: 1, replyMarkup: teclado('q'.repeat(65)) }),
    ).toEqual({ kind: 'permanent', code: 'invalid_reply_markup' });
    expect(data.fetchFn).not.toHaveBeenCalled();
  });

  it('editMessageText con texto vacío se para aquí, no en Telegram', async () => {
    for (const text of ['', '   ']) {
      const { s, fetchFn } = callbacks();
      const r = await s.editMessageText({ messageId: 1, text });
      expect(r, JSON.stringify(text)).toEqual({ kind: 'permanent', code: 'invalid_text' });
      expect(fetchFn).not.toHaveBeenCalled();
    }
  });

  it('editMessageReplyMarkup exige el teclado: es lo único que hace', async () => {
    const { s, fetchFn } = callbacks();
    const r = await s.editMessageReplyMarkup(
      { messageId: 1 } as unknown as { messageId: number; replyMarkup: TelegramInlineKeyboard },
    );
    expect(r).toEqual({ kind: 'permanent', code: 'invalid_reply_markup' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('un teclado inválido en una edición también se rechaza antes del fetch', async () => {
    const { s, fetchFn } = callbacks();
    const r = await s.editMessageCaption({
      messageId: 1,
      caption: 'c',
      replyMarkup: teclado('x'.repeat(65)),
    });
    expect(r).toEqual({ kind: 'permanent', code: 'invalid_reply_markup' });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('6D.3.A · el texto de answerCallbackQuery se recorta, no se rechaza', () => {
  it('hasta el tope pasa intacto', () => {
    expect(TELEGRAM_CALLBACK_ANSWER_MAX_CHARS).toBe(200);
    const justo = 'a'.repeat(200);
    expect(fitCallbackAnswerText(justo)).toBe(justo);
    expect(fitCallbackAnswerText('corto')).toBe('corto');
    expect(fitCallbackAnswerText('')).toBe('');
  });

  it('pasado el tope se recorta a 200', () => {
    const largo = 'b'.repeat(500);
    expect(fitCallbackAnswerText(largo)).toHaveLength(200);
    expect(fitCallbackAnswerText(largo)).toBe('b'.repeat(200));
  });

  it('no parte un par sustituto por la mitad', () => {
    // El emoji ocupa dos unidades: cortar en 200 lo dejaría a medias y el
    // cliente pintaría un carácter de reemplazo justo al final del aviso.
    const r = fitCallbackAnswerText('c'.repeat(199) + '😀' + 'd'.repeat(50));
    expect(r).toHaveLength(199);
    expect(r).toBe('c'.repeat(199));
    expect(r).not.toContain('\ud83d');
  });

  it('un emoji que cabe entero se conserva', () => {
    const r = fitCallbackAnswerText('e'.repeat(198) + '😀' + 'f'.repeat(50));
    expect(r).toHaveLength(200);
    expect(r.endsWith('😀')).toBe(true);
  });

  it('el envío recorta de verdad: el cuerpo nunca lleva más de 200', async () => {
    const { s, fetchFn } = callbacks();
    await s.answerCallbackQuery({ callbackQueryId: '1', text: 'z'.repeat(1000) });
    expect(String(body0(fetchFn).text)).toHaveLength(200);
  });

  it('un texto que queda vacío no viaja', async () => {
    const { s, fetchFn } = callbacks();
    await s.answerCallbackQuery({ callbackQueryId: '1', text: '' });
    expect(body0(fetchFn)).toEqual({ callback_query_id: '1' });
  });
});

describe('6D.3.A · seguridad de la superficie nueva', () => {
  it('ningún resultado lleva el token, el chat_id ni el callback_data', async () => {
    const estados = [200, 400, 403, 429, 500];
    for (const status of estados) {
      const { s } = callbacks({ fetch: vi.fn(async () => jsonRes(status, { ok: false })) });
      const r = await s.editMessageCaption({ messageId: 1, caption: 'c', replyMarkup: TECLADO });
      const serializado = JSON.stringify(r);
      expect(serializado, String(status)).not.toContain('bot-secret-123');
      expect(serializado, String(status)).not.toContain('chat-999');
      expect(serializado, String(status)).not.toContain('AAAAAAAAAAAAAAAAAAAAAA');
    }
  });

  it('los rechazos locales tampoco filtran nada', async () => {
    const { s } = callbacks();
    const resultados = [
      await s.editMessageCaption({ messageId: -1, caption: 'secreto del cliente' }),
      await s.answerCallbackQuery({ callbackQueryId: '' }),
      await s.editMessageCaption({ messageId: 1, caption: 'c', replyMarkup: teclado('y'.repeat(65)) }),
    ];
    for (const r of resultados) {
      const serializado = JSON.stringify(r);
      expect(serializado).not.toContain('bot-secret-123');
      expect(serializado).not.toContain('secreto del cliente');
      expect(serializado).not.toContain('yyy');
    }
  });

  it('NO se devuelve el cuerpo de Telegram: solo el desenlace clasificado', async () => {
    const { s } = callbacks({
      fetch: vi.fn(async () =>
        jsonRes(200, {
          ok: true,
          result: { message_id: 4242, chat: { id: -1001234567890 }, text: 'privado' },
        }),
      ),
    });
    const r = await s.editMessageCaption({ messageId: 1, caption: 'c' });
    // En particular, ningún message_id: esta fase no lo persiste ni lo propaga.
    expect(r).toEqual({ kind: 'sent' });
    expect(JSON.stringify(r)).not.toContain('4242');
  });

  it('el token no se interpola en ningún mensaje: los códigos son constantes', () => {
    const fuente = readFileSync(fileURLToPath(new URL('./telegram.ts', import.meta.url)), 'utf8');
    // Ninguna plantilla mete el token en un texto que no sea la URL del endpoint.
    const plantillas = fuente.match(/`[^`]*\$\{[^`]*`/g) ?? [];
    for (const p of plantillas) {
      if (!p.includes('token')) continue;
      expect(p).toMatch(/^`\$\{baseUrl\}\/bot\$\{(creds\.token|token|p\.token)\}\//);
    }
    // Y sigue sin haber logging de ningún tipo en el transporte.
    expect(fuente).not.toMatch(/console\.|from '@\/lib\/log'/);
  });

  it('el transporte no gana dependencias ni parse_mode', () => {
    const fuente = readFileSync(fileURLToPath(new URL('./telegram.ts', import.meta.url)), 'utf8');
    expect(fuente).not.toContain('parse_mode');
    expect(fuente).not.toMatch(/from '(axios|node-fetch|form-data|undici|got)'/);
  });
});

describe('6D.3.A · quién puede usar la superficie nueva', () => {
  /**
   * DOS ALLOWLISTS EXACTAS, no un grep más flojo.
   *
   * En la subfase A esta lista estaba vacía: el transporte no tenía consumidor.
   * La C añadió el webhook. La D añade los avisos, y ese cambio es DELIBERADO:
   * la expectativa de «cero botones» ya no describe el sistema.
   *
   * Lo que la sustituye no es un grep más flojo sino uno más fino. Se miden dos
   * cosas distintas que antes se confundían en una:
   *
   *   TRANSPORTE  quién nombra el teclado al mandarlo (`replyMarkup`).
   *   FÁBRICA     quién CONSTRUYE un teclado de decisión, que es lo que de
   *               verdad hace falta vigilar: firmar un botón es afirmar que un
   *               pago se puede decidir desde ahí.
   *
   * Las dos se comprueban por IGUALDAD: si aparece un consumidor de más falla,
   * y si desaparece uno esperado también — así ninguna lista se queda con
   * permisos que ya nadie necesita.
   */
  const CONSUMIDORES_TRANSPORTE = [
    'app/api/telegram/webhook/route.test.ts',
    'app/api/telegram/webhook/route.ts',
    'lib/payment-proof/staff-notice.test.ts',
    'lib/payment-proof/staff-notice.ts',
    'lib/telegram/decision-flow.test.ts',
    'lib/telegram/decision-flow.ts',
  ];

  const CONSTRUCTORES_DE_TECLADO = [
    'app/api/telegram/webhook/route.ts',
    'lib/payment-proof/service.ts',
    'lib/telegram/decision-flow.test.ts',
    'lib/telegram/decision-flow.ts',
  ];

  /** Recorre `src/` y devuelve los paths cuyo contenido casa con el patrón. */
  function archivosQueCasan(patron: RegExp): string[] {
    const raiz = fileURLToPath(new URL('../..', import.meta.url));
    const pendientes = [raiz];
    const usos: string[] = [];

    while (pendientes.length > 0) {
      const dir = pendientes.pop() as string;
      for (const entrada of readdirSync(dir, { withFileTypes: true })) {
        const ruta = join(dir, entrada.name);
        if (entrada.isDirectory()) {
          pendientes.push(ruta);
          continue;
        }
        if (!/\.tsx?$/.test(entrada.name)) continue;
        // El módulo que DEFINE la superficie y su propio test no se cuentan.
        if (ruta.endsWith(join('alerts', 'telegram.ts'))) continue;
        if (ruta.endsWith(join('alerts', 'telegram.test.ts'))) continue;

        if (patron.test(readFileSync(ruta, 'utf8'))) {
          usos.push(ruta.slice(raiz.length).replace(/\\/g, '/'));
        }
      }
    }

    return usos.sort();
  }

  it('solo la allowlist manda teclados por el transporte', () => {
    expect(
      archivosQueCasan(/createTelegramCallbackSender|replyMarkup|TELEGRAM_KEYBOARD_REMOVED/),
    ).toEqual([...CONSUMIDORES_TRANSPORTE].sort());
  });

  it('solo la allowlist CONSTRUYE teclados de decisión', () => {
    expect(archivosQueCasan(/initialKeyboard|confirmKeyboard/)).toEqual(
      [...CONSTRUCTORES_DE_TECLADO].sort(),
    );
  });

  it('los avisos llevan botones, y cada archivo hace SOLO su parte (6D.3.D)', () => {
    // Sustituye a la expectativa de «cero botones», que D vuelve obsoleta. No
    // se afloja: se cambia por una afirmación positiva y acotada sobre CÓMO se
    // reparte el trabajo, que es lo que impide que vuelva a haber dos verdades
    // sobre lo que significa un botón.
    const leer = (rel: string) =>
      readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/^\s*\/\/.*$/gm, ' ');

    const aviso = leer('../payment-proof/staff-notice.ts');
    // Lo PROPAGA…
    expect(aviso).toContain('replyMarkup');
    // …y no firma nada: sigue siendo puro y sin secretos.
    expect(aviso).not.toContain('buildCallbackToken');
    expect(aviso).not.toContain('initialKeyboard');
    expect(aviso).not.toContain('createHmac');
    expect(aviso).not.toContain('CALLBACK_SECRET');

    const cableado = leer('../payment-proof/service.ts');
    // Lo CONSTRUYE, con la fábrica compartida…
    expect(cableado).toContain('initialKeyboard');
    expect(cableado).toContain('readCallbackConfig');
    // …y no con un segundo firmador propio.
    expect(cableado).not.toContain('buildCallbackToken');
    expect(cableado).not.toContain('createHmac');
  });
});
