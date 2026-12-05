import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import { Secret } from '../../secret';
import { verifyMetaSignature } from './signature';

const SECRET = '0123456789abcdef0123456789abcdef';
const enc = new TextEncoder();

function firma(body: Uint8Array | string, secret = SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

const BODY = enc.encode('{"object":"whatsapp_business_account","entry":[]}');

describe('verifyMetaSignature — X-Hub-Signature-256 sobre los bytes', () => {
  it('acepta la firma correcta', () => {
    expect(verifyMetaSignature(BODY, { 'x-hub-signature-256': firma(BODY) }, new Secret(SECRET))).toEqual({ ok: true });
  });

  it('la cabecera no distingue mayúsculas, el hex tampoco', () => {
    const f = `sha256=${firma(BODY).slice('sha256='.length).toUpperCase()}`;
    expect(verifyMetaSignature(BODY, { 'X-Hub-Signature-256': f }, new Secret(SECRET)).ok).toBe(true);
  });

  it('rechaza un cuerpo alterado en UN byte', () => {
    const alterado = new Uint8Array(BODY);
    alterado[5] ^= 0x01;
    expect(verifyMetaSignature(alterado, { 'x-hub-signature-256': firma(BODY) }, new Secret(SECRET))).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });
  });

  it('rechaza el JSON re-serializado: se firma lo recibido, no su forma canónica', () => {
    const conEspacios = enc.encode('{"object": "whatsapp_business_account", "entry": []}');
    expect(
      verifyMetaSignature(conEspacios, { 'x-hub-signature-256': firma(BODY) }, new Secret(SECRET)).ok,
    ).toBe(false);
  });

  it('rechaza una firma hecha con otro secreto', () => {
    const otra = firma(BODY, 'fedcba9876543210fedcba9876543210');
    expect(verifyMetaSignature(BODY, { 'x-hub-signature-256': otra }, new Secret(SECRET)).ok).toBe(false);
  });

  it('sin cabecera o vacía → missing_signature', () => {
    for (const h of [{}, { 'x-hub-signature-256': null }, { 'x-hub-signature-256': '' }, { 'x-hub-signature-256': '  ' }]) {
      expect(verifyMetaSignature(BODY, h, new Secret(SECRET))).toEqual({ ok: false, reason: 'missing_signature' });
    }
  });

  it('formato inválido → malformed_signature, sin llegar a calcular', () => {
    const hex = firma(BODY).slice('sha256='.length);
    for (const f of [
      hex, // formato Kapso, sin prefijo
      `sha1=${hex}`,
      `sha256=${hex.slice(1)}`, // 63
      `sha256=${hex}0`, // 65
      `sha256=${'z'.repeat(64)}`,
      `sha256= ${hex}`,
    ]) {
      expect(verifyMetaSignature(BODY, { 'x-hub-signature-256': f }, new Secret(SECRET)), f).toEqual({
        ok: false,
        reason: 'malformed_signature',
      });
    }
  });

  it('una firma de la cabecera de Kapso no sirve aquí', () => {
    expect(verifyMetaSignature(BODY, { 'x-webhook-signature': firma(BODY) }, new Secret(SECRET))).toEqual({
      ok: false,
      reason: 'missing_signature',
    });
  });

  it('cuerpo vacío con firma de otro cuerpo → inválida', () => {
    expect(verifyMetaSignature(new Uint8Array(0), { 'x-hub-signature-256': firma(BODY) }, new Secret(SECRET)).ok).toBe(
      false,
    );
  });
});
