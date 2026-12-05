import { describe, it, expect } from 'vitest';
import { metaEnvelope, textMessage } from '../../__fixtures__/memory-channel';
import type { ChannelEvent, WebhookParseResult } from '../../provider';
import { parseMetaWebhook } from './parse';

const PNID = '100000000000001';

function ok(r: WebhookParseResult) {
  if (!r.ok) throw new Error(`esperaba ok, llegó ${r.reason}`);
  return r;
}

describe('parseMetaWebhook — sobre', () => {
  it('rechaza lo que no es un sobre de WhatsApp', () => {
    expect(parseMetaWebhook(null)).toEqual({ ok: false, reason: 'not_an_object' });
    expect(parseMetaWebhook([])).toEqual({ ok: false, reason: 'not_an_object' });
    expect(parseMetaWebhook({ object: 'page', entry: [] })).toEqual({ ok: false, reason: 'unsupported_object' });
    expect(parseMetaWebhook({ object: 'whatsapp_business_account' })).toEqual({
      ok: false,
      reason: 'malformed_envelope',
    });
  });

  it('campos no suscritos se ignoran sin contarse como rechazo', () => {
    const r = ok(
      parseMetaWebhook({
        object: 'whatsapp_business_account',
        entry: [{ id: '900000000000009', changes: [{ field: 'account_update', value: { event: 'X' } }] }],
      }),
    );
    expect(r.events).toEqual([]);
    expect(r.rejected).toEqual([]);
  });
});

describe('parseMetaWebhook — mensajes entrantes', () => {
  it('normaliza un texto con el nombre de perfil del contacto', () => {
    const r = ok(
      parseMetaWebhook(
        metaEnvelope({
          phoneNumberId: PNID,
          contacts: [{ wa_id: '5491100000001', profile: { name: 'Ana' } }],
          messages: [textMessage('wamid.AAA', '5491100000001', '  hola  ', '1764900000')],
        }),
      ),
    );
    expect(r.rejected).toEqual([]);
    expect(r.events).toHaveLength(1);
    const e = r.events[0] as Extract<ChannelEvent, { kind: 'message' }>;
    expect(e).toMatchObject({
      kind: 'message',
      phoneNumberId: PNID,
      providerMessageId: 'wamid.AAA',
      contactWaId: '5491100000001',
      contactName: 'Ana',
      messageType: 'text',
      body: 'hola',
    });
    expect(e.timestamp.toISOString()).toBe(new Date(1764900000 * 1000).toISOString());
  });

  it('extrae el texto legible de cada tipo y normaliza lo desconocido', () => {
    const msgs = [
      { from: '5491100000001', id: 'w1', timestamp: '1764900000', type: 'image', image: { caption: 'foto' } },
      { from: '5491100000001', id: 'w2', timestamp: '1764900000', type: 'button', button: { text: 'Sí' } },
      {
        from: '5491100000001',
        id: 'w3',
        timestamp: '1764900000',
        type: 'interactive',
        interactive: { type: 'list_reply', list_reply: { id: 'x', title: 'Opción' } },
      },
      { from: '5491100000001', id: 'w4', timestamp: '1764900000', type: 'reaction', reaction: { emoji: '👍' } },
      { from: '5491100000001', id: 'w5', timestamp: '1764900000', type: 'order', order: {} },
      { from: '5491100000001', id: 'w6', timestamp: '1764900000', type: 'audio', audio: { id: 'm' } },
    ];
    const r = ok(parseMetaWebhook(metaEnvelope({ phoneNumberId: PNID, messages: msgs })));
    const pares = r.events.map((e) => (e.kind === 'message' ? [e.messageType, e.body] : null));
    expect(pares).toEqual([
      ['image', 'foto'],
      ['button', 'Sí'],
      ['interactive', 'Opción'],
      ['reaction', '👍'],
      ['unsupported', null],
      ['audio', null],
    ]);
  });

  it('un elemento malo se descarta SOLO: los demás del lote siguen', () => {
    const r = ok(
      parseMetaWebhook(
        metaEnvelope({
          phoneNumberId: PNID,
          messages: [
            textMessage('wamid.OK1'),
            { ...textMessage('x'), id: '' },
            { ...textMessage('wamid.X2'), id: 'con espacio' },
            { ...textMessage('wamid.X3'), from: '+54 9 11' },
            { ...textMessage('wamid.X4'), from: '123' },
            { ...textMessage('wamid.X5'), timestamp: 'ayer' },
            { ...textMessage('wamid.X6'), timestamp: '0' },
            'no-objeto',
            textMessage('wamid.OK2'),
          ],
        }),
      ),
    );
    expect(r.events.map((e) => (e.kind === 'message' ? e.providerMessageId : ''))).toEqual(['wamid.OK1', 'wamid.OK2']);
    expect(r.rejected.map((x) => x.reason)).toEqual([
      'message_invalid_id',
      'message_invalid_id',
      'message_invalid_from',
      'message_invalid_from',
      'message_invalid_timestamp',
      'message_invalid_timestamp',
      'message_not_object',
    ]);
  });

  it('sin phone_number_id válido, todo el cambio se rechaza: sin canal no hay dueño', () => {
    for (const pnid of ['', 'abc', '12', ' ']) {
      const r = ok(
        parseMetaWebhook(
          metaEnvelope({
            phoneNumberId: pnid,
            messages: [textMessage('wamid.A')],
            statuses: [{ id: 'wamid.S', status: 'sent', timestamp: '1764900000' }],
          }),
        ),
      );
      expect(r.events, pnid).toEqual([]);
      expect(r.rejected.map((x) => x.reason)).toEqual(['missing_phone_number_id', 'missing_phone_number_id']);
    }
  });

  it('los motivos de rechazo no llevan datos del payload', () => {
    const r = ok(
      parseMetaWebhook(
        metaEnvelope({ phoneNumberId: PNID, messages: [{ ...textMessage('wamid.X'), from: '+5491100000001' }] }),
      ),
    );
    expect(JSON.stringify(r.rejected)).not.toContain('5491100000001');
  });
});

describe('parseMetaWebhook — estados de salientes', () => {
  it('normaliza sent/delivered/read y el error de failed', () => {
    const r = ok(
      parseMetaWebhook(
        metaEnvelope({
          phoneNumberId: PNID,
          statuses: [
            { id: 'wamid.S1', status: 'delivered', timestamp: '1764900001', recipient_id: '5491100000001' },
            {
              id: 'wamid.S2',
              status: 'failed',
              timestamp: 1764900002,
              errors: [{ code: 131047, title: 'Re-engagement message' }],
            },
            { id: 'wamid.S3', status: 'failed', timestamp: '1764900003' },
          ],
        }),
      ),
    );
    expect(r.events).toEqual([
      expect.objectContaining({ kind: 'status', providerMessageId: 'wamid.S1', status: 'delivered', error: null }),
      expect.objectContaining({
        kind: 'status',
        providerMessageId: 'wamid.S2',
        status: 'failed',
        error: { code: '131047', title: 'Re-engagement message' },
      }),
      expect.objectContaining({ status: 'failed', error: { code: 'unknown', title: null } }),
    ]);
  });

  it('un estado que no conocemos se rechaza (no se inventa una transición)', () => {
    const r = ok(
      parseMetaWebhook(
        metaEnvelope({
          phoneNumberId: PNID,
          statuses: [
            { id: 'wamid.S', status: 'deleted', timestamp: '1764900000' },
            { id: 'wamid.S', status: 'received', timestamp: '1764900000' },
            { id: 'wamid.S', status: 'pending', timestamp: '1764900000' },
          ],
        }),
      ),
    );
    expect(r.events).toEqual([]);
    expect(r.rejected.map((x) => x.reason)).toEqual(['status_unsupported', 'status_unsupported', 'status_unsupported']);
  });
});

describe('parseMetaWebhook — estados de plantillas', () => {
  it('atribuye la plantilla a la WABA de la entrada', () => {
    const r = ok(
      parseMetaWebhook({
        object: 'whatsapp_business_account',
        entry: [
          {
            id: '900000000000009',
            changes: [
              {
                field: 'message_template_status_update',
                value: {
                  event: 'APPROVED',
                  message_template_id: 1,
                  message_template_name: 'pedido_listo',
                  message_template_language: 'es',
                  reason: 'NONE',
                },
              },
            ],
          },
        ],
      }),
    );
    expect(r.events).toEqual([
      {
        kind: 'template_status',
        wabaId: '900000000000009',
        templateName: 'pedido_listo',
        language: 'es',
        status: 'APPROVED',
        reason: 'NONE',
      },
    ]);
  });
});
