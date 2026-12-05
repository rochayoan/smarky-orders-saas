import { describe, it, expect } from 'vitest';
import {
  CONN_A,
  CONN_B,
  CONN_KAPSO,
  TENANT_A,
  TENANT_B,
  createMemoryChannel,
  metaEnvelope,
} from './__fixtures__/memory-channel';
import { ingestChannelEvents } from './ingest';
import type { ChannelLogger } from './logger';
import type { OutboundMessage, SendResult, SendTarget, WhatsAppOutboundProvider } from './provider';
import { parseMetaWebhook } from './providers/meta-cloud/parse';
import { sendChannelMessage, type SendDeps, type SendMessageRequest } from './send';
import { ChannelStoreError } from './store';

const TOKEN = 'EAAG-token-de-prueba-0123456789';
const CLIENTE = '5491100000001';
const AHORA = new Date('2026-12-05T12:00:00Z');
const HACE = (min: number) => new Date(AHORA.getTime() - min * 60_000);

let secuencia = 0;
const uuid = () => `9${String(++secuencia).padStart(7, '0')}-0000-4000-8000-000000000000`;

type Envio = { target: SendTarget; message: OutboundMessage };

function proveedor(respuestas: SendResult[] | ((n: number) => Promise<SendResult>)) {
  const envios: Envio[] = [];
  const p: WhatsAppOutboundProvider = {
    id: 'meta_cloud',
    async send(target, message) {
      envios.push({ target, message });
      if (typeof respuestas === 'function') return respuestas(envios.length);
      return respuestas[Math.min(envios.length - 1, respuestas.length - 1)];
    },
  };
  return { p, envios };
}

function logger() {
  const lineas: { level: string; message: string; fields?: Record<string, unknown> }[] = [];
  const l: ChannelLogger = {
    info: (message, fields) => lineas.push({ level: 'info', message, fields }),
    warn: (message, fields) => lineas.push({ level: 'warn', message, fields }),
    error: (message, fields) => lineas.push({ level: 'error', message, fields }),
  };
  return { l, lineas };
}

function montar(opts: { respuestas?: SendResult[] | ((n: number) => Promise<SendResult>); token?: string | undefined } = {}) {
  const ch = createMemoryChannel([CONN_A, CONN_B, CONN_KAPSO], { now: () => AHORA });
  const prov = proveedor(opts.respuestas ?? [{ ok: true, providerMessageId: 'wamid.OUT1' }]);
  const log = logger();
  const deps: SendDeps = {
    provider: prov.p,
    store: ch.outbound,
    credentials: { META_SYSTEM_USER_TOKEN: 'token' in opts ? opts.token : TOKEN },
    logger: log.l,
    sleep: async () => undefined,
  };
  return { ch, prov, log, deps };
}

const texto = (over: Partial<SendMessageRequest> = {}): SendMessageRequest => ({
  tenantId: TENANT_A,
  connectionId: CONN_A.id,
  clientRequestId: uuid(),
  message: { kind: 'text', to: CLIENTE, body: 'Tu pedido está listo' },
  ...over,
});

const plantilla = (over: Partial<SendMessageRequest> = {}): SendMessageRequest =>
  texto({ message: { kind: 'template', to: CLIENTE, name: 'pedido_listo', language: 'es' }, ...over });

describe('envío — ventana de 24 h', () => {
  it('texto dentro de la ventana: sale y queda `sent` con WAMID', async () => {
    const { ch, prov, deps } = montar();
    ch.seedInboundAt(CONN_A.id, CLIENTE, HACE(60));
    const r = await sendChannelMessage(texto(), deps);
    expect(r).toMatchObject({ ok: true, providerMessageId: 'wamid.OUT1', status: 'sent', reused: false });
    expect(prov.envios).toHaveLength(1);
    expect(ch.messages.filter((m) => m.direction === 'outbound')).toEqual([
      expect.objectContaining({ status: 'sent', providerMessageId: 'wamid.OUT1', tenantId: TENANT_A }),
    ]);
  });

  it('texto fuera de la ventana (o sin entrantes): ni se registra ni sale', async () => {
    for (const ultimo of [HACE(24 * 60), HACE(25 * 60), null]) {
      const { ch, prov, deps } = montar();
      if (ultimo) ch.seedInboundAt(CONN_A.id, CLIENTE, ultimo);
      expect(await sendChannelMessage(texto(), deps)).toEqual({ ok: false, error: 'window_closed' });
      expect(prov.envios).toEqual([]);
      expect(ch.messages).toEqual([]);
    }
  });

  it('plantilla fuera de la ventana: sí sale', async () => {
    const { prov, deps } = montar();
    expect(await sendChannelMessage(plantilla(), deps)).toMatchObject({ ok: true });
    expect(prov.envios[0].message).toMatchObject({ kind: 'template', name: 'pedido_listo' });
  });
});

describe('envío — a lo sumo una vez', () => {
  it('la misma clave dos veces: un solo envío, la segunda devuelve el registrado', async () => {
    const { prov, deps } = montar();
    const req = plantilla();
    const a = await sendChannelMessage(req, deps);
    const b = await sendChannelMessage(req, deps);
    expect(prov.envios).toHaveLength(1);
    expect(b).toMatchObject({ ok: true, reused: true, providerMessageId: 'wamid.OUT1' });
    expect(a.ok && b.ok && a.messageId === b.messageId).toBe(true);
  });

  it('timeout del proveedor → delivery_unknown, queda pending, y repetir la clave NO reenvía', async () => {
    const { ch, prov, deps } = montar({ respuestas: [{ ok: false, outcome: 'unknown', cause: 'timeout' }] });
    const req = plantilla();
    const r = await sendChannelMessage(req, deps);
    expect(r).toMatchObject({ ok: false, error: 'delivery_unknown' });
    expect(ch.messages[0]).toMatchObject({ status: 'pending', providerMessageId: null });
    expect(await sendChannelMessage(req, deps)).toMatchObject({ ok: false, error: 'in_progress' });
    expect(prov.envios).toHaveLength(1);
  });

  it('rechazo definitivo → failed con el código; repetir la clave no reenvía', async () => {
    const { ch, prov, deps } = montar({
      respuestas: [{ ok: false, outcome: 'rejected', status: 400, providerErrorCode: '131030', providerErrorTitle: 'x' }],
    });
    const req = plantilla();
    expect(await sendChannelMessage(req, deps)).toMatchObject({ ok: false, error: 'provider_rejected', providerErrorCode: '131030' });
    expect(ch.messages[0]).toMatchObject({ status: 'failed', errorCode: '131030' });
    expect(await sendChannelMessage(req, deps)).toMatchObject({ ok: false, error: 'previously_failed' });
    expect(prov.envios).toHaveLength(1);
  });

  it('un adaptador que lanza cuenta como «no se sabe», no como fallo definitivo', async () => {
    const { ch, deps } = montar({
      respuestas: async () => {
        throw new Error('boom');
      },
    });
    expect(await sendChannelMessage(plantilla(), deps)).toMatchObject({ error: 'delivery_unknown' });
    expect(ch.messages[0].status).toBe('pending');
  });

  it('registrar el WAMID se reintenta (es idempotente); si nunca entra → record_failed con el WAMID', async () => {
    const { ch, deps, log } = montar();
    let fallos = 0;
    const flojo = {
      ...ch.outbound,
      markSent: async (...a: Parameters<typeof ch.outbound.markSent>) => {
        if (fallos++ < 2) throw new ChannelStoreError('rpc_transport', true);
        return ch.outbound.markSent(...a);
      },
    };
    expect(await sendChannelMessage(plantilla(), { ...deps, store: flojo })).toMatchObject({ ok: true, status: 'sent' });

    const muerto = {
      ...ch.outbound,
      markSent: async () => {
        throw new ChannelStoreError('rpc_transport', true);
      },
    };
    const r = await sendChannelMessage(plantilla(), { ...deps, store: muerto });
    expect(r).toMatchObject({ ok: false, error: 'record_failed', providerMessageId: 'wamid.OUT1' });
    expect(log.lineas.find((l) => l.message === 'channel_send.record_failed')?.fields).toMatchObject({
      provider_message_id: 'wamid.OUT1',
    });
  });
});

describe('envío — estados que llegan ANTES que el WAMID', () => {
  it('sent/delivered/read del webhook antes de registrar el WAMID: se aplican al registrarlo', async () => {
    const { ch, deps } = montar({
      respuestas: async () => {
        // Meta acepta y, ANTES de que volvamos, el webhook ya entregó estados.
        const r = parseMetaWebhook(
          metaEnvelope({
            phoneNumberId: CONN_A.phoneNumberId,
            statuses: [
              { id: 'wamid.RACE', status: 'sent', timestamp: '1764936000' },
              { id: 'wamid.RACE', status: 'read', timestamp: '1764936002' },
              { id: 'wamid.RACE', status: 'delivered', timestamp: '1764936001' },
            ],
          }),
        );
        if (!r.ok) throw new Error(r.reason);
        const ingest = await ingestChannelEvents(r.events, {
          provider: 'meta_cloud',
          resolveTenant: ch.resolveTenant,
          store: ch.store,
        });
        expect(ingest).toMatchObject({ buffered: 3, unknown_message: 0 });
        return { ok: true, providerMessageId: 'wamid.RACE' };
      },
    });

    const r = await sendChannelMessage(plantilla(), deps);
    expect(r).toMatchObject({ ok: true, status: 'read' });
    expect(ch.messages[0]).toMatchObject({ providerMessageId: 'wamid.RACE', status: 'read' });
    expect(ch.pendingStatuses.every((p) => p.consumed)).toBe(true);
  });

  it('un failed temprano deja el saliente en failed con su código', async () => {
    const { ch, deps } = montar({
      respuestas: async () => {
        const r = parseMetaWebhook(
          metaEnvelope({
            phoneNumberId: CONN_A.phoneNumberId,
            statuses: [
              { id: 'wamid.F', status: 'failed', timestamp: '1764936000', errors: [{ code: 131047, title: 'Re-engagement' }] },
            ],
          }),
        );
        if (!r.ok) throw new Error(r.reason);
        await ingestChannelEvents(r.events, { provider: 'meta_cloud', resolveTenant: ch.resolveTenant, store: ch.store });
        return { ok: true, providerMessageId: 'wamid.F' };
      },
    });
    expect(await sendChannelMessage(plantilla(), deps)).toMatchObject({ ok: true, status: 'failed' });
    expect(ch.messages[0]).toMatchObject({ status: 'failed', errorCode: '131047' });
  });

  it('estados tempranos de OTRO canal con el mismo WAMID no se aplican', async () => {
    const { ch, deps } = montar({
      respuestas: async () => {
        const r = parseMetaWebhook(
          metaEnvelope({
            phoneNumberId: CONN_B.phoneNumberId,
            statuses: [{ id: 'wamid.X', status: 'read', timestamp: '1764936000' }],
          }),
        );
        if (!r.ok) throw new Error(r.reason);
        await ingestChannelEvents(r.events, { provider: 'meta_cloud', resolveTenant: ch.resolveTenant, store: ch.store });
        return { ok: true, providerMessageId: 'wamid.X' };
      },
    });
    expect(await sendChannelMessage(plantilla(), deps)).toMatchObject({ ok: true, status: 'sent' });
    expect(ch.pendingStatuses[0]).toMatchObject({ connectionId: CONN_B.id, consumed: false });
  });
});

describe('envío — aislamiento por tenant y proveedor', () => {
  it('tenant A con la conexión de B → connection_unavailable, nada sale', async () => {
    const { ch, prov, deps } = montar();
    const r = await sendChannelMessage(plantilla({ tenantId: TENANT_A, connectionId: CONN_B.id }), deps);
    expect(r).toEqual({ ok: false, error: 'connection_unavailable', reason: 'channel_connection_not_found' });
    expect(prov.envios).toEqual([]);
    expect(ch.messages).toEqual([]);
  });

  it('el adaptador de Meta sobre una conexión de Kapso → provider_mismatch, nada sale', async () => {
    const { prov, deps } = montar();
    const r = await sendChannelMessage(plantilla({ tenantId: TENANT_B, connectionId: CONN_KAPSO.id }), deps);
    expect(r).toEqual({ ok: false, error: 'connection_unavailable', reason: 'channel_provider_mismatch' });
    expect(prov.envios).toEqual([]);
  });

  it('el número de envío es el de la CONEXIÓN, no uno del llamador ni del entorno', async () => {
    const { prov, deps } = montar();
    await sendChannelMessage(plantilla({ tenantId: TENANT_B, connectionId: CONN_B.id }), deps);
    expect(prov.envios[0].target.context).toMatchObject({
      tenantId: TENANT_B,
      connectionId: CONN_B.id,
      phoneNumberId: CONN_B.phoneNumberId,
    });
  });

  it('la ventana es por canal: el cliente escribió a A, no abre la de B', async () => {
    const { ch, prov, deps } = montar();
    ch.seedInboundAt(CONN_A.id, CLIENTE, HACE(5));
    expect(await sendChannelMessage(texto({ tenantId: TENANT_B, connectionId: CONN_B.id }), deps)).toEqual({
      ok: false,
      error: 'window_closed',
    });
    expect(prov.envios).toEqual([]);
  });
});

describe('envío — credenciales', () => {
  it('sin token configurado: no sale, el pending se cierra como failed', async () => {
    const { ch, prov, deps } = montar({ token: undefined });
    const r = await sendChannelMessage(plantilla(), deps);
    expect(r).toMatchObject({ ok: false, error: 'credential_unavailable', reason: 'not_configured' });
    expect(prov.envios).toEqual([]);
    expect(ch.messages[0]).toMatchObject({ status: 'failed', errorCode: 'credential_unavailable' });
  });

  it('una conexión que referencia un secreto fuera de la lista blanca no lo obtiene', async () => {
    const ch = createMemoryChannel([{ ...CONN_A, credentialRef: 'env:KAPSO_WEBHOOK_SECRET' }], { now: () => AHORA });
    const { p, envios } = proveedor([{ ok: true, providerMessageId: 'w' }]);
    const r = await sendChannelMessage(plantilla(), {
      provider: p,
      store: ch.outbound,
      credentials: { META_SYSTEM_USER_TOKEN: TOKEN },
      logger: logger().l,
    });
    expect(r).toMatchObject({ error: 'credential_unavailable', reason: 'not_allowlisted' });
    expect(envios).toEqual([]);
  });

  it('el proveedor recibe el token envuelto; los logs nunca lo llevan, ni el texto ni el teléfono', async () => {
    const { ch, prov, deps, log } = montar({
      respuestas: [{ ok: false, outcome: 'rejected', status: 400, providerErrorCode: '100', providerErrorTitle: 'bad' }],
    });
    ch.seedInboundAt(CONN_A.id, CLIENTE, HACE(1));
    await sendChannelMessage(texto(), deps);
    expect(prov.envios[0].target.credential.reveal()).toBe(TOKEN);
    expect(String(prov.envios[0].target.credential)).toBe('[redacted]');
    const todo = JSON.stringify(log.lineas);
    for (const prohibido of [TOKEN, CLIENTE, 'Tu pedido está listo']) expect(todo).not.toContain(prohibido);
  });
});

describe('envío — validación antes de todo', () => {
  it.each([
    [{ clientRequestId: 'no-uuid' }, 'invalid_client_request_id'],
    [{ tenantId: 'x' }, 'invalid_ids'],
    [{ message: { kind: 'text', to: '+54 9 11', body: 'x' } }, 'invalid_recipient'],
  ])('%o → invalid_request sin tocar la base', async (over, reason) => {
    const { ch, prov, deps } = montar();
    expect(await sendChannelMessage(texto(over as Partial<SendMessageRequest>), deps)).toEqual({
      ok: false,
      error: 'invalid_request',
      reason,
    });
    expect(ch.writes()).toBe(0);
    expect(prov.envios).toEqual([]);
  });

  it('base caída al registrar → store_unavailable, nada sale', async () => {
    const { ch, prov, deps } = montar();
    const caido = {
      ...ch.outbound,
      beginOutbound: async () => {
        throw new ChannelStoreError('rpc_transport', true);
      },
    };
    expect(await sendChannelMessage(plantilla(), { ...deps, store: caido })).toEqual({ ok: false, error: 'store_unavailable' });
    expect(prov.envios).toEqual([]);
  });
});
