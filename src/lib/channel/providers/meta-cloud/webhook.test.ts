import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  CONN_A,
  CONN_B,
  CONN_KAPSO,
  createMemoryChannel,
  metaEnvelope,
  textMessage,
} from '../../__fixtures__/memory-channel';
import { Secret } from '../../secret';
import type { ChannelStore } from '../../store';
import { MetaCloudConfigError, type MetaCloudConfig } from './config';
import {
  MAX_WEBHOOK_BODY_BYTES,
  handleMetaWebhookPost,
  handleMetaWebhookVerification,
  type ChannelLogger,
  type MetaWebhookDeps,
} from './webhook';

const APP_SECRET = 'app-secret-0123456789abcdef0123';
const VERIFY_TOKEN = 'verify-token-0123456789-abcdef';
const URL_BASE = 'https://sandbox.example.test/api/meta/webhook';

const CONFIG: MetaCloudConfig = {
  enabled: true,
  appSecret: new Secret(APP_SECRET),
  verifyToken: new Secret(VERIFY_TOKEN),
  graphApiVersion: 'v24.0',
  graphBaseUrl: 'https://graph.facebook.com/v24.0',
};

type Linea = { level: string; message: string; fields?: Record<string, unknown> };

function logger(): ChannelLogger & { lineas: Linea[] } {
  const lineas: Linea[] = [];
  return {
    lineas,
    info: (message, fields) => lineas.push({ level: 'info', message, fields }),
    warn: (message, fields) => lineas.push({ level: 'warn', message, fields }),
    error: (message, fields) => lineas.push({ level: 'error', message, fields }),
  };
}

function montar(opts: { config?: () => MetaCloudConfig; store?: ChannelStore; conexiones?: typeof CONN_A[] } = {}) {
  const ch = createMemoryChannel(opts.conexiones ?? [CONN_A, CONN_B, CONN_KAPSO]);
  const log = logger();
  let ingestDepsLlamado = 0;
  const deps: MetaWebhookDeps = {
    loadConfig: opts.config ?? (() => CONFIG),
    ingestDeps: () => {
      ingestDepsLlamado += 1;
      return { resolveTenant: ch.resolveTenant, store: opts.store ?? ch.store };
    },
    logger: log,
  };
  return { ch, log, deps, ingestDepsLlamado: () => ingestDepsLlamado };
}

function firmar(body: string, secret = APP_SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

function post(body: string, headers: Record<string, string> = { 'x-hub-signature-256': firmar(body) }): Request {
  return new Request(URL_BASE, { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } });
}

function get(params: Record<string, string>): Request {
  return new Request(`${URL_BASE}?${new URLSearchParams(params).toString()}`);
}

const SOBRE = JSON.stringify(
  metaEnvelope({
    phoneNumberId: CONN_A.phoneNumberId,
    contacts: [{ wa_id: '5491100000001', profile: { name: 'Ana Cliente' } }],
    messages: [textMessage('wamid.1', '5491100000001', 'quiero dos empanadas')],
  }),
);

// ── GET ──────────────────────────────────────────────────────────────────────

describe('GET — handshake de suscripción', () => {
  it('devuelve el challenge con el verify token correcto', async () => {
    const { deps } = montar();
    const res = handleMetaWebhookVerification(
      get({ 'hub.mode': 'subscribe', 'hub.verify_token': VERIFY_TOKEN, 'hub.challenge': '1158201444' }),
      deps,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('1158201444');
    expect(res.headers.get('content-type')).toContain('text/plain');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it.each([
    [{ 'hub.mode': 'subscribe', 'hub.verify_token': 'otro-token-de-24-caracteres!', 'hub.challenge': '1' }],
    [{ 'hub.mode': 'subscribe', 'hub.verify_token': VERIFY_TOKEN.slice(0, -1), 'hub.challenge': '1' }],
    [{ 'hub.mode': 'unsubscribe', 'hub.verify_token': VERIFY_TOKEN, 'hub.challenge': '1' }],
    [{ 'hub.verify_token': VERIFY_TOKEN, 'hub.challenge': '1' }],
    [{ 'hub.mode': 'subscribe', 'hub.challenge': '1' }],
    // Challenge que se reflejaría como contenido activo: no se devuelve.
    [{ 'hub.mode': 'subscribe', 'hub.verify_token': VERIFY_TOKEN, 'hub.challenge': '<script>x</script>' }],
    [{ 'hub.mode': 'subscribe', 'hub.verify_token': VERIFY_TOKEN, 'hub.challenge': '' }],
  ])('403 sin eco: %o', async (params) => {
    const { deps } = montar();
    const res = handleMetaWebhookVerification(get(params), deps);
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain('script');
  });

  it('apagado → 404; mal configurado → 500 que nombra variables, nunca valores', async () => {
    const apagado = montar({ config: () => ({ enabled: false }) });
    expect(handleMetaWebhookVerification(get({}), apagado.deps).status).toBe(404);

    const roto = montar({
      config: () => {
        throw new MetaCloudConfigError(['META_APP_SECRET']);
      },
    });
    expect(handleMetaWebhookVerification(get({}), roto.deps).status).toBe(500);
    expect(roto.log.lineas[0].fields).toMatchObject({ variables: ['META_APP_SECRET'] });
  });

  it('el log nunca lleva el verify token', () => {
    const { deps, log } = montar();
    handleMetaWebhookVerification(
      get({ 'hub.mode': 'subscribe', 'hub.verify_token': VERIFY_TOKEN, 'hub.challenge': '1' }),
      deps,
    );
    handleMetaWebhookVerification(
      get({ 'hub.mode': 'subscribe', 'hub.verify_token': 'intento-de-adivinar-el-token', 'hub.challenge': '1' }),
      deps,
    );
    const todo = JSON.stringify(log.lineas);
    expect(todo).not.toContain(VERIFY_TOKEN);
    expect(todo).not.toContain('intento-de-adivinar');
  });
});

// ── POST: seguridad ──────────────────────────────────────────────────────────

describe('POST — la firma va antes que todo', () => {
  it('firma válida → 200 y el mensaje queda escrito', async () => {
    const { deps, ch } = montar();
    const res = await handleMetaWebhookPost(post(SOBRE), deps);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(ch.messages).toHaveLength(1);
    expect(ch.messages[0]).toMatchObject({ tenantId: CONN_A.tenantId, providerMessageId: 'wamid.1' });
  });

  it.each([
    ['sin cabecera', {}],
    ['firma de otro secreto', { 'x-hub-signature-256': firmar(SOBRE, 'otro-secreto-0123456789abcdef') }],
    ['formato Kapso', { 'x-hub-signature-256': firmar(SOBRE).slice(7) }],
    ['cabecera de Kapso', { 'x-webhook-signature': firmar(SOBRE).slice(7) }],
  ])('%s → 401, sin tocar resolver ni base', async (_, headers) => {
    const { deps, ch, ingestDepsLlamado } = montar();
    const res = await handleMetaWebhookPost(post(SOBRE, headers), deps);
    expect(res.status).toBe(401);
    expect(ch.messages).toEqual([]);
    expect(ingestDepsLlamado()).toBe(0);
  });

  it('cuerpo alterado tras firmar → 401', async () => {
    const { deps, ch } = montar();
    const firma = firmar(SOBRE);
    const alterado = SOBRE.replace(CONN_A.phoneNumberId, CONN_B.phoneNumberId);
    const res = await handleMetaWebhookPost(post(alterado, { 'x-hub-signature-256': firma }), deps);
    expect(res.status).toBe(401);
    expect(ch.messages).toEqual([]);
  });

  it('JSON inválido pero firmado → 400; nada se escribe', async () => {
    const { deps, ch } = montar();
    const body = '{"object":';
    const res = await handleMetaWebhookPost(post(body), deps);
    expect(res.status).toBe(400);
    expect(ch.writes()).toBe(0);
  });

  it('UTF-8 inválido → la firma va sobre los bytes y el decodificado es estricto (400)', async () => {
    const { deps } = montar();
    const bytes = new Uint8Array([0x7b, 0xff, 0x7d]); // { 0xFF }
    const firma = `sha256=${createHmac('sha256', APP_SECRET).update(bytes).digest('hex')}`;
    const res = await handleMetaWebhookPost(
      new Request(URL_BASE, { method: 'POST', body: bytes, headers: { 'x-hub-signature-256': firma } }),
      deps,
    );
    expect(res.status).toBe(400);
  });

  it('cuerpo de más de 1 MiB → 413 sin verificar ni parsear', async () => {
    const { deps, ingestDepsLlamado } = montar();
    const enorme = 'x'.repeat(MAX_WEBHOOK_BODY_BYTES + 1);
    const res = await handleMetaWebhookPost(post(enorme), deps);
    expect(res.status).toBe(413);
    expect(ingestDepsLlamado()).toBe(0);
  });

  it('content-length mentiroso no evita el tope', async () => {
    const { deps } = montar();
    const enorme = 'x'.repeat(MAX_WEBHOOK_BODY_BYTES + 10);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(enorme));
        c.close();
      },
    });
    const req = new Request(URL_BASE, {
      method: 'POST',
      body: stream,
      headers: { 'content-length': '10', 'x-hub-signature-256': firmar(enorme) },
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    expect((await handleMetaWebhookPost(req, deps)).status).toBe(413);
  });

  it('apagado → 404 sin leer el cuerpo; mal configurado → 500', async () => {
    const apagado = montar({ config: () => ({ enabled: false }) });
    const req = post(SOBRE);
    expect((await handleMetaWebhookPost(req, apagado.deps)).status).toBe(404);
    expect(req.bodyUsed).toBe(false);

    const roto = montar({
      config: () => {
        throw new MetaCloudConfigError(['META_WEBHOOK_VERIFY_TOKEN']);
      },
    });
    expect((await handleMetaWebhookPost(post(SOBRE), roto.deps)).status).toBe(500);
  });

  it('sobre firmado que no es de WhatsApp → 200 sin escribir (reenviarlo no cambia nada)', async () => {
    const { deps, ch } = montar();
    const res = await handleMetaWebhookPost(post(JSON.stringify({ object: 'page', entry: [] })), deps);
    expect(res.status).toBe(200);
    expect(ch.writes()).toBe(0);
  });
});

// ── POST: persistencia antes del ACK ─────────────────────────────────────────

function diferido<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('POST — no hay 200 antes de persistir', () => {
  it('la respuesta no sale mientras la escritura no termina', async () => {
    const ch = createMemoryChannel([CONN_A]);
    const escritura = diferido<'inserted'>();
    const store: ChannelStore = { ...ch.store, recordInbound: () => escritura.promise };
    const { deps } = montar({ store });

    let respondida = false;
    const p = handleMetaWebhookPost(post(SOBRE), deps).then((r) => {
      respondida = true;
      return r;
    });

    await esperar(20);
    expect(respondida).toBe(false);

    escritura.resolve('inserted');
    const res = await p;
    expect(respondida).toBe(true);
    expect(res.status).toBe(200);
  });

  it('si la escritura falla, 500 (Meta reintenta), nunca 200', async () => {
    const ch = createMemoryChannel([CONN_A]);
    const escritura = diferido<'inserted'>();
    const store: ChannelStore = { ...ch.store, recordInbound: () => escritura.promise };
    const { deps, log } = montar({ store });

    const p = handleMetaWebhookPost(post(SOBRE), deps);
    await esperar(5);
    escritura.reject(new Error('connection reset'));
    const res = await p;
    expect(res.status).toBe(500);
    expect(log.lineas.some((l) => l.message === 'meta_webhook.persist_failed')).toBe(true);
  });

  it('si construir el cliente de la base falla, 500', async () => {
    const { deps } = montar();
    const roto: MetaWebhookDeps = {
      ...deps,
      ingestDeps: () => {
        throw new Error('SUPABASE_URL missing');
      },
    };
    expect((await handleMetaWebhookPost(post(SOBRE), roto)).status).toBe(500);
  });

  it('500 + reenvío de Meta: el lote se completa sin duplicar nada', async () => {
    const ch = createMemoryChannel([CONN_A]);
    let fallar = true;
    const store: ChannelStore = {
      ...ch.store,
      recordInbound: async (ctx, p, e) => {
        const r = await ch.store.recordInbound(ctx, p, e);
        // Falla DESPUÉS de escribir el primero: el peor caso para duplicar.
        if (fallar && e.providerMessageId === 'wamid.1') {
          fallar = false;
          throw new Error('timeout tras commit');
        }
        return r;
      },
    };
    const { deps } = montar({ store });
    const body = JSON.stringify(
      metaEnvelope({
        phoneNumberId: CONN_A.phoneNumberId,
        messages: [textMessage('wamid.1'), textMessage('wamid.2')],
      }),
    );

    expect((await handleMetaWebhookPost(post(body), deps)).status).toBe(500);
    expect((await handleMetaWebhookPost(post(body), deps)).status).toBe(200);
    expect((await handleMetaWebhookPost(post(body), deps)).status).toBe(200);

    expect(ch.messages.map((m) => m.providerMessageId)).toEqual(['wamid.1', 'wamid.2']);
    expect(ch.conversations).toHaveLength(1);
  });

  it('eventos terminales (canal ajeno, de Kapso, desconocido) → 200 sin escribir', async () => {
    const { deps, ch } = montar();
    for (const pnid of [CONN_KAPSO.phoneNumberId, '999999999999999']) {
      const body = JSON.stringify(metaEnvelope({ phoneNumberId: pnid, messages: [textMessage(`wamid.${pnid}`)] }));
      expect((await handleMetaWebhookPost(post(body), deps)).status).toBe(200);
    }
    expect(ch.messages).toEqual([]);
  });
});

describe('POST — los logs no filtran nada', () => {
  it('ni cuerpo, ni firma, ni secreto, ni teléfonos, ni nombres', async () => {
    const { deps, log } = montar();
    const firma = firmar(SOBRE);
    await handleMetaWebhookPost(post(SOBRE), deps);
    await handleMetaWebhookPost(post(SOBRE, { 'x-hub-signature-256': `sha256=${'0'.repeat(64)}` }), deps);
    await handleMetaWebhookPost(
      post(JSON.stringify(metaEnvelope({ phoneNumberId: CONN_KAPSO.phoneNumberId, messages: [textMessage('w')] }))),
      deps,
    );

    const todo = JSON.stringify(log.lineas);
    for (const prohibido of [
      APP_SECRET,
      firma.slice(7),
      '5491100000001',
      'Ana Cliente',
      'quiero dos empanadas',
      CONN_A.phoneNumberId,
      CONN_KAPSO.phoneNumberId,
    ]) {
      expect(todo).not.toContain(prohibido);
    }
    // Pero sí lo que hace falta para operar: códigos y cuentas.
    expect(todo).toContain('meta_webhook.ingested');
    expect(todo).toContain('channel_provider_mismatch');
    expect(todo).toContain('invalid_signature');
  });
});
