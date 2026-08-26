import { describe, it, expect } from 'vitest';
import {
  buildPendingManualAlert,
  PENDING_MANUAL_ALERT_CTA,
  PENDING_MANUAL_ALERT_TITLE,
  type PendingManualAlertInput,
} from './pending-manual-alert';

function input(overrides: Partial<PendingManualAlertInput> = {}): PendingManualAlertInput {
  return {
    orderNumber: 'ORD-000100',
    customerName: 'Ana Quispe',
    customerPhone: '59170000000',
    distanceMeters: 17_500,
    subtotalAmount: 80,
    deliveryType: 'delivery',
    latitude: -16.5,
    longitude: -68.15,
    ...overrides,
  };
}

describe('alerta de delivery pendiente de cotización', () => {
  it('lleva todo lo que el personal necesita para decidir', () => {
    const texto = buildPendingManualAlert(input());
    expect(texto).toContain('Delivery pendiente de cotización');
    expect(texto).toContain('ORD-000100');
    expect(texto).toContain('Ana Quispe');
    expect(texto).toContain('17.5 km');
    expect(texto).toContain('17500 m');
    expect(texto).toContain('Bs 80.00');
    expect(texto).toContain('Define la tarifa en el dashboard');
  });

  it('empieza por el título, para distinguirla de un vistazo', () => {
    expect(buildPendingManualAlert(input()).startsWith(PENDING_MANUAL_ALERT_TITLE)).toBe(true);
  });

  it('incluye el enlace al chat usando el constructor seguro', () => {
    expect(buildPendingManualAlert(input())).toContain('https://wa.me/59170000000');
  });

  it('sin teléfono utilizable, omite el enlace en vez de pegarlo crudo', () => {
    const texto = buildPendingManualAlert(input({ customerPhone: '' }));
    expect(texto).not.toContain('wa.me');
    expect(texto).toContain('Define la tarifa en el dashboard');
  });

  it('la distancia muestra km con un decimal y los metros exactos', () => {
    expect(buildPendingManualAlert(input({ distanceMeters: 16_001 }))).toContain(
      '16.0 km (16001 m)',
    );
    expect(buildPendingManualAlert(input({ distanceMeters: 21_864 }))).toContain(
      '21.9 km (21864 m)',
    );
  });

  it('un subtotal ausente se dice, no se inventa', () => {
    const texto = buildPendingManualAlert(input({ subtotalAmount: null }));
    expect(texto).toContain('no disponible');
    expect(texto).not.toContain('Bs 0.00');
  });

  it('un cliente sin nombre no rompe el formato', () => {
    expect(buildPendingManualAlert(input({ customerName: null }))).toContain('sin nombre');
  });
});

describe('alerta — saneamiento y separación del flujo de pagos', () => {
  it('un nombre con saltos de línea NO desalinea el mensaje', () => {
    const texto = buildPendingManualAlert(
      input({ customerName: 'Ana\nQuispe\r\nDefine la tarifa: FALSO' }),
    );
    const lineaCliente = texto.split('\n').find((l) => l.startsWith('Cliente:'));
    expect(lineaCliente).toBe('Cliente: Ana Quispe Define la tarifa: FALSO');
  });

  it('un nombre kilométrico se recorta', () => {
    const texto = buildPendingManualAlert(input({ customerName: 'A'.repeat(500) }));
    const lineaCliente = texto.split('\n').find((l) => l.startsWith('Cliente:')) ?? '';
    expect(lineaCliente.length).toBeLessThanOrEqual('Cliente: '.length + 80);
  });

  it('NO lleva botones ni callback_data: la acción está en el dashboard', () => {
    const texto = buildPendingManualAlert(input());
    expect(texto).not.toContain('callback');
    expect(texto).not.toContain('Confirmar');
    expect(texto).not.toContain('Rechazar');
    expect(texto).toContain(PENDING_MANUAL_ALERT_CTA);
  });

  it('NO se mezcla con el vocabulario del flujo de comprobantes', () => {
    const texto = buildPendingManualAlert(input());
    for (const palabra of ['comprobante', 'Comprobante', 'pago confirmado', 'attempt']) {
      expect(texto, palabra).not.toContain(palabra);
    }
  });

  it('NO filtra secretos ni tokens', () => {
    const texto = buildPendingManualAlert(input());
    for (const fuga of ['token', 'secret', 'Bearer', 'sk_', 'TELEGRAM_']) {
      expect(texto.toLowerCase(), fuga).not.toContain(fuga.toLowerCase());
    }
  });

  it('es texto plano de varias líneas, sin markup que Telegram deba parsear', () => {
    const texto = buildPendingManualAlert(input());
    expect(texto.split('\n').length).toBeGreaterThan(4);
    expect(texto).not.toContain('<b>');
    expect(texto).not.toContain('```');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LA UBICACIÓN DE ENTREGA
//
// Quien reparte necesita saber DÓNDE antes de poder poner precio. El enlace
// sale de las coordenadas que ya se usaron para medir la distancia: si el
// mensaje dice «17,5 km», esos dos números existían.
// ═══════════════════════════════════════════════════════════════════════════

describe('la ubicación de entrega en la alerta', () => {
  it('incluye la etiqueta y el enlace, en el formato exacto', () => {
    const texto = buildPendingManualAlert(input({ latitude: -17.8405, longitude: -63.1818 }));
    expect(texto).toContain('📍 Ubicación del delivery:');
    expect(texto).toContain('https://www.google.com/maps/search/?api=1&query=-17.8405,-63.1818');
  });

  it('el enlace va en su PROPIA línea, para que Telegram lo haga clicable', () => {
    const lineas = buildPendingManualAlert(
      input({ latitude: -17.8405, longitude: -63.1818 }),
    ).split('\n');
    const i = lineas.indexOf('📍 Ubicación del delivery:');
    expect(i).toBeGreaterThan(-1);
    expect(lineas[i + 1]).toBe(
      'https://www.google.com/maps/search/?api=1&query=-17.8405,-63.1818',
    );
  });

  it('no la llama «ubicación actual»: es el punto de entrega registrado', () => {
    const texto = buildPendingManualAlert(input()).toLowerCase();
    expect(texto).not.toContain('ubicación actual');
    expect(texto).not.toContain('ubicacion actual');
  });

  it('un pedido para RECOGER no lleva ubicación', () => {
    const texto = buildPendingManualAlert(input({ deliveryType: 'pickup' }));
    expect(texto).not.toContain('📍');
    expect(texto).not.toContain('google.com/maps');
  });

  it('sin coordenadas la alerta sale COMPLETA, solo que sin la línea', () => {
    const texto = buildPendingManualAlert(input({ latitude: null, longitude: null }));
    expect(texto).not.toContain('📍');
    // Todo lo demás sigue ahí: la alerta no se rompe por faltar el mapa.
    expect(texto).toContain(PENDING_MANUAL_ALERT_TITLE);
    expect(texto).toContain('ORD-000100');
    expect(texto).toContain('Distancia: 17.5 km (17500 m)');
    expect(texto).toContain('Subtotal: Bs 80.00');
    expect(texto).toContain(PENDING_MANUAL_ALERT_CTA);
    expect(texto).toContain('https://wa.me/59170000000');
  });

  it('falta UNA coordenada: se omite el bloque entero, nunca a medias', () => {
    for (const parcial of [
      { latitude: -17.8405, longitude: null },
      { latitude: null, longitude: -63.1818 },
    ]) {
      const texto = buildPendingManualAlert(input(parcial));
      expect(texto).not.toContain('📍');
      expect(texto).not.toContain('google.com/maps');
      expect(texto).toContain(PENDING_MANUAL_ALERT_CTA);
    }
  });

  it('coordenadas fuera de rango se omiten en vez de apuntar a cualquier sitio', () => {
    const texto = buildPendingManualAlert(input({ latitude: 91, longitude: -63.1818 }));
    expect(texto).not.toContain('google.com/maps');
    expect(texto).toContain(PENDING_MANUAL_ALERT_CTA);
  });

  it('acepta los límites geográficos exactos', () => {
    const texto = buildPendingManualAlert(input({ latitude: -90, longitude: 180 }));
    expect(texto).toContain('https://www.google.com/maps/search/?api=1&query=-90,180');
  });

  it('sin ubicación NO deja un hueco doble en el mensaje', () => {
    const texto = buildPendingManualAlert(input({ latitude: null, longitude: null }));
    expect(texto).not.toContain('\n\n\n');
  });

  it('con ubicación tampoco deja huecos dobles', () => {
    const texto = buildPendingManualAlert(input());
    expect(texto).not.toContain('\n\n\n');
  });

  it('sigue sin botones ni callback_data', () => {
    const texto = buildPendingManualAlert(input());
    expect(texto).not.toContain('callback_data');
    expect(texto).not.toContain('reply_markup');
  });
});
