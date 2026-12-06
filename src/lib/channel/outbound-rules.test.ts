import { describe, it, expect } from 'vitest';
import { validateOutboundMessage, MAX_TEXT_BODY_LENGTH } from './outbound-message';
import { CUSTOMER_SERVICE_WINDOW_MS, isCustomerServiceWindowOpen, requiresOpenWindow } from './window';

describe('ventana de 24 h', () => {
  const ahora = new Date('2026-12-05T12:00:00Z');

  it('abierta si el último entrante es posterior a ahora − 24 h', () => {
    expect(isCustomerServiceWindowOpen(new Date(ahora.getTime() - 60_000), ahora)).toBe(true);
    expect(isCustomerServiceWindowOpen(new Date(ahora.getTime() - CUSTOMER_SERVICE_WINDOW_MS + 1), ahora)).toBe(true);
  });

  it('cerrada justo en el límite (igual que `>` en SQL), después, o sin entrantes', () => {
    expect(isCustomerServiceWindowOpen(new Date(ahora.getTime() - CUSTOMER_SERVICE_WINDOW_MS), ahora)).toBe(false);
    expect(isCustomerServiceWindowOpen(new Date(ahora.getTime() - CUSTOMER_SERVICE_WINDOW_MS - 1), ahora)).toBe(false);
    expect(isCustomerServiceWindowOpen(null, ahora)).toBe(false);
  });

  it('las plantillas no la necesitan; el texto sí', () => {
    expect(requiresOpenWindow('template')).toBe(false);
    expect(requiresOpenWindow('text')).toBe(true);
  });
});

describe('validateOutboundMessage', () => {
  const to = '5491100000001';

  it('acepta texto y plantilla bien formados', () => {
    expect(validateOutboundMessage({ kind: 'text', to, body: 'hola' })).toEqual({ ok: true });
    expect(
      validateOutboundMessage({
        kind: 'template',
        to,
        name: 'pedido_listo',
        language: 'es_AR',
        components: [{ type: 'body', parameters: [{ type: 'text', text: '123' }] }],
      }),
    ).toEqual({ ok: true });
  });

  it.each([
    [{ kind: 'text', to: '+5491100000001', body: 'x' }, 'invalid_recipient'],
    [{ kind: 'text', to: '123', body: 'x' }, 'invalid_recipient'],
    [{ kind: 'text', to, body: '   ' }, 'empty_body'],
    [{ kind: 'text', to, body: 'x'.repeat(MAX_TEXT_BODY_LENGTH + 1) }, 'body_too_long'],
    [{ kind: 'template', to, name: 'Pedido-Listo', language: 'es' }, 'invalid_template_name'],
    [{ kind: 'template', to, name: 'ok', language: 'español' }, 'invalid_template_language'],
    [{ kind: 'template', to, name: 'ok', language: 'es', components: ['x'] }, 'invalid_template_components'],
    [
      { kind: 'template', to, name: 'ok', language: 'es', components: [{ t: 'x'.repeat(17_000) }] },
      'template_components_too_large',
    ],
    [{ kind: 'image', to }, 'unsupported_kind'],
  ])('%o → %s', (m, reason) => {
    expect(validateOutboundMessage(m as never)).toEqual({ ok: false, reason });
  });
});

describe('validateOutboundMessage — preview de plantilla (F6)', () => {
  const base = { kind: 'template' as const, to: '5491100000001', name: 'pedido_listo', language: 'es' };
  it('opcional; si viene, no vacío y dentro del límite', () => {
    expect(validateOutboundMessage(base)).toEqual({ ok: true });
    expect(validateOutboundMessage({ ...base, preview: 'Hola.' })).toEqual({ ok: true });
    expect(validateOutboundMessage({ ...base, preview: '  ' })).toEqual({ ok: false, reason: 'invalid_template_preview' });
    expect(validateOutboundMessage({ ...base, preview: 'x'.repeat(4097) })).toEqual({ ok: false, reason: 'invalid_template_preview' });
  });
});
