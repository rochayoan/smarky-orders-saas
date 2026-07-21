import { describe, it, expect } from 'vitest';
import {
  buildLocationRequestPayload,
  buildTextPayload,
  LOCATION_REQUEST_BODY_TEXT,
  WEB_LOCATION_REQUEST_BODY_TEXT,
} from './messages';

describe('buildTextPayload', () => {
  it('construye un payload de texto válido para WhatsApp Cloud', () => {
    const payload = buildTextPayload('59170000001', 'Hola 👋');
    expect(payload).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '59170000001',
      type: 'text',
      text: { body: 'Hola 👋' },
    });
  });

  it('no incluye preview_url', () => {
    const payload = buildTextPayload('59170000001', 'Sin preview');
    expect('preview_url' in payload.text).toBe(false);
    expect(Object.keys(payload.text)).toEqual(['body']);
  });

  it('conserva el texto verbatim, incluidos saltos de línea', () => {
    const multiline = '📦 ¡Recibí tu pedido ORD-000001!\nResumen:\n• 2x La Fija — Bs. 80\nTotal: Bs. 80';
    const payload = buildTextPayload('59170000001', multiline);
    expect(payload.text.body).toBe(multiline);
  });

  it('rechaza texto vacío', () => {
    expect(() => buildTextPayload('59170000001', '')).toThrow();
  });

  it('rechaza texto compuesto solo por espacios', () => {
    expect(() => buildTextPayload('59170000001', '   \n\t ')).toThrow();
  });
});

describe('buildLocationRequestPayload', () => {
  it('sin bodyText usa EXACTAMENTE el copy actual del WhatsApp Flow', () => {
    const payload = buildLocationRequestPayload('59170000001');
    expect(payload).toEqual({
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
    // Blindaje del copy por defecto: no debe cambiar.
    expect(LOCATION_REQUEST_BODY_TEXT).toBe(
      'Por favor comparte tu ubicación actual para coordinar el delivery.',
    );
  });

  it('con WEB_LOCATION_REQUEST_BODY_TEXT cambia solo el texto del cuerpo', () => {
    const payload = buildLocationRequestPayload('59170000001', WEB_LOCATION_REQUEST_BODY_TEXT);
    expect(payload.interactive.body.text).toBe(WEB_LOCATION_REQUEST_BODY_TEXT);
    expect(WEB_LOCATION_REQUEST_BODY_TEXT).toBe(
      '📍 Envíame tu ubicación GPS, por favor, para calcular el costo del envío 😊',
    );
  });

  it('interactive.type y action.name permanecen intactos con y sin bodyText', () => {
    const def = buildLocationRequestPayload('59170000001');
    const web = buildLocationRequestPayload('59170000001', WEB_LOCATION_REQUEST_BODY_TEXT);
    for (const payload of [def, web]) {
      expect(payload.type).toBe('interactive');
      expect(payload.interactive.type).toBe('location_request_message');
      expect(payload.interactive.action.name).toBe('send_location');
    }
  });

  it('rechaza bodyText explícito vacío o de solo espacios', () => {
    expect(() => buildLocationRequestPayload('59170000001', '')).toThrow();
    expect(() => buildLocationRequestPayload('59170000001', '   \n\t ')).toThrow();
  });
});
