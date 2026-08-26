import { describe, it, expect } from 'vitest';
import {
  DELIVERY_LOCATION_LABEL,
  deliveryLocationLines,
  formatBoliviaTime,
  googleMapsLocationLink,
  singleLine,
  whatsappChatLink,
} from './telegram-format';

/**
 * FORMATO COMPARTIDO DE AVISOS (5D.9L.2).
 *
 * Tres piezas pequeñas de las que cuelga todo aviso al mostrador. Lo que se
 * protege aquí es que ninguna pueda mentir en silencio: una hora equivocada en
 * cuatro horas, un enlace que abre el chat de otro, o un salto de línea que
 * desalinea el mensaje entero.
 */

describe('la hora de Bolivia', () => {
  it('convierte UTC a la hora local, en 24 h', () => {
    // 2026-08-23T23:19Z → 19:19 en Bolivia (UTC−4).
    expect(formatBoliviaTime(Date.UTC(2026, 7, 23, 23, 19))).toBe('19:19');
    expect(formatBoliviaTime(Date.UTC(2026, 7, 24, 1, 5))).toBe('21:05');
    expect(formatBoliviaTime(Date.UTC(2026, 7, 24, 4, 0))).toBe('00:00');
  });

  it('no usa formato de 12 h: las 15:00 no son «03»', () => {
    expect(formatBoliviaTime(Date.UTC(2026, 7, 23, 19, 0))).toBe('15:00');
  });
});

describe('la hora cuando Intl no está disponible', () => {
  /** Corre `fn` con `Intl.DateTimeFormat` reventando, y lo restaura siempre. */
  function sinIntl<T>(fn: () => T): T {
    const original = Intl.DateTimeFormat;
    // @ts-expect-error sustitución deliberada para forzar la rama de fallback
    Intl.DateTimeFormat = function () {
      throw new RangeError('Invalid time zone specified: America/La_Paz');
    };
    try {
      return fn();
    } finally {
      Intl.DateTimeFormat = original;
    }
  }

  it('el fallback da la MISMA hora que Intl, no la de UTC', () => {
    const t = Date.UTC(2026, 7, 23, 23, 19);
    expect(sinIntl(() => formatBoliviaTime(t))).toBe('19:19');
    expect(sinIntl(() => formatBoliviaTime(t))).not.toBe('23:19');
  });

  it('cruzar la medianoche UTC no adelanta el aviso un día', () => {
    expect(sinIntl(() => formatBoliviaTime(Date.UTC(2026, 7, 24, 2, 30)))).toBe('22:30');
  });

  it('la rama se activa de verdad: sin el fallback esto lanzaría', () => {
    expect(() => sinIntl(() => new Intl.DateTimeFormat('es-BO'))).toThrow(RangeError);
    expect(() => sinIntl(() => formatBoliviaTime(Date.now()))).not.toThrow();
  });

  it('un instante inválido dice que no hay hora, no inventa una', () => {
    expect(sinIntl(() => formatBoliviaTime(Number.NaN))).toBe('no disponible');
  });
});

describe('el enlace al chat', () => {
  it('construye wa.me con los dígitos que se le dan', () => {
    expect(whatsappChatLink('59171234567')).toBe('https://wa.me/59171234567');
  });

  it('sin teléfono no inventa un enlace roto', () => {
    expect(whatsappChatLink('')).toBeNull();
  });

  it('el resultado no puede llevar nada que altere la URL', () => {
    // El contrato es que llega YA normalizado; esto fija que no se le añade nada.
    const enlace = whatsappChatLink('59171234567');
    expect(enlace).toMatch(/^https:\/\/wa\.me\/\d+$/);
  });
});

describe('una sola línea', () => {
  it('los saltos de línea no desalinean el mensaje', () => {
    expect(singleLine('Juan\nGarcía')).toBe('Juan García');
    expect(singleLine('Juan\r\n\r\nGarcía')).toBe('Juan García');
    expect(singleLine('Juan\tGarcía')).toBe('Juan García');
  });

  it('colapsa espacios repetidos y recorta los extremos', () => {
    expect(singleLine('  Juan    García  ')).toBe('Juan García');
  });

  it('un valor larguísimo se acota con marca visible', () => {
    const largo = 'x'.repeat(500);
    const corto = singleLine(largo, 20);
    expect(corto).toHaveLength(20);
    expect(corto.endsWith('…')).toBe(true);
  });

  it('lo que ya cabe se deja intacto', () => {
    expect(singleLine('ORD-000039', 40)).toBe('ORD-000039');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LA UBICACIÓN DE ENTREGA
//
// Un enlace de mapa es de las pocas cosas de un aviso que puede fallar SIN
// parecer rota: una coordenada fuera de rango, o escrita en notación
// exponencial, produce una URL perfectamente válida que abre el mapa en otro
// sitio. Nadie se entera hasta que alguien conduce hasta allí. Por eso todo lo
// dudoso se omite en vez de publicarse.
// ═══════════════════════════════════════════════════════════════════════════

describe('el enlace de Google Maps', () => {
  it('usa el formato exacto acordado', () => {
    expect(googleMapsLocationLink(-17.8405, -63.1818)).toBe(
      'https://www.google.com/maps/search/?api=1&query=-17.8405,-63.1818',
    );
  });

  it('es una URL absoluta https, que es lo que hace el enlace clicable', () => {
    const url = googleMapsLocationLink(-16.5, -68.15);
    expect(url).not.toBeNull();
    expect(() => new URL(url as string)).not.toThrow();
    const u = new URL(url as string);
    expect(u.protocol).toBe('https:');
    expect(u.host).toBe('www.google.com');
    expect(u.searchParams.get('api')).toBe('1');
    expect(u.searchParams.get('query')).toBe('-16.5,-68.15');
  });

  it('acepta los LÍMITES geográficos exactos', () => {
    for (const [lat, lng] of [
      [90, 180],
      [-90, -180],
      [90, -180],
      [-90, 180],
      [0, 0],
    ] as const) {
      expect(googleMapsLocationLink(lat, lng), `${lat},${lng}`).not.toBeNull();
    }
  });

  it('rechaza lo que se sale del planeta, aunque sea por poco', () => {
    for (const [lat, lng] of [
      [90.0000001, 0],
      [-90.0000001, 0],
      [0, 180.0000001],
      [0, -180.0000001],
      [91, 0],
      [0, 181],
      [1000, 1000],
    ] as const) {
      expect(googleMapsLocationLink(lat, lng), `${lat},${lng}`).toBeNull();
    }
  });

  it('rechaza lo que no es un número finito', () => {
    for (const v of [NaN, Infinity, -Infinity]) {
      expect(googleMapsLocationLink(v, 0), `lat=${v}`).toBeNull();
      expect(googleMapsLocationLink(0, v), `lng=${v}`).toBeNull();
    }
  });

  it('rechaza lo que no es un número, incluida una coordenada en texto', () => {
    for (const v of [null, undefined, '-16.5', '', {}, [], true]) {
      expect(googleMapsLocationLink(v, -68.15), JSON.stringify(v)).toBeNull();
      expect(googleMapsLocationLink(-16.5, v), JSON.stringify(v)).toBeNull();
    }
  });

  it('basta con que FALTE una de las dos para no publicar nada', () => {
    expect(googleMapsLocationLink(-16.5, null)).toBeNull();
    expect(googleMapsLocationLink(null, -68.15)).toBeNull();
    expect(googleMapsLocationLink(null, null)).toBeNull();
  });

  it('NUNCA escribe notación exponencial: Google Maps no la interpreta', () => {
    const url = googleMapsLocationLink(0.0000001, -0.0000002) as string;
    expect(url).not.toBeNull();
    expect(url).not.toMatch(/e[+-]/i);
    expect(url).toContain('query=0.0000001,-0.0000002');
  });

  it('no deja un «-0» que se lea como error', () => {
    expect(googleMapsLocationLink(-0, -0)).toBe(
      'https://www.google.com/maps/search/?api=1&query=0,0',
    );
  });

  it('no arrastra ceros de cola ni un punto huérfano', () => {
    expect(googleMapsLocationLink(-16.5, -68)).toContain('query=-16.5,-68');
  });
});

describe('el bloque de ubicación en el aviso', () => {
  const COORDS = { latitude: -17.8405, longitude: -63.1818 };

  it('en DELIVERY son dos líneas: la etiqueta y el enlace', () => {
    const lineas = deliveryLocationLines({ deliveryType: 'delivery', ...COORDS });
    expect(lineas).toEqual([
      DELIVERY_LOCATION_LABEL,
      'https://www.google.com/maps/search/?api=1&query=-17.8405,-63.1818',
    ]);
  });

  it('la etiqueta dice «del delivery», NUNCA «ubicación actual»', () => {
    expect(DELIVERY_LOCATION_LABEL).toBe('📍 Ubicación del delivery:');
    expect(DELIVERY_LOCATION_LABEL.toLowerCase()).not.toContain('actual');
  });

  it('en RECOJO no sale nada, aunque el pedido arrastre coordenadas', () => {
    expect(deliveryLocationLines({ deliveryType: 'pickup', ...COORDS })).toEqual([]);
  });

  it('una modalidad desconocida tampoco publica ubicación', () => {
    expect(deliveryLocationLines({ deliveryType: '', ...COORDS })).toEqual([]);
    expect(deliveryLocationLines({ deliveryType: 'Delivery', ...COORDS })).toEqual([]);
  });

  it('sin coordenadas, el bloque se omite ENTERO (nunca media línea)', () => {
    expect(
      deliveryLocationLines({ deliveryType: 'delivery', latitude: null, longitude: null }),
    ).toEqual([]);
    expect(
      deliveryLocationLines({ deliveryType: 'delivery', latitude: -17.8405, longitude: null }),
    ).toEqual([]);
  });

  it('con coordenadas inválidas se omite en vez de apuntar a cualquier parte', () => {
    expect(
      deliveryLocationLines({ deliveryType: 'delivery', latitude: 91, longitude: -63.18 }),
    ).toEqual([]);
    expect(
      deliveryLocationLines({ deliveryType: 'delivery', latitude: NaN, longitude: NaN }),
    ).toEqual([]);
  });

  it('no lleva callback_data, ni botones, ni nada que firmar', () => {
    const texto = deliveryLocationLines({ deliveryType: 'delivery', ...COORDS }).join('\n');
    expect(texto).not.toContain('callback_data');
    expect(texto).not.toContain('token');
    expect(texto.toLowerCase()).not.toContain('confirmar');
    expect(texto.toLowerCase()).not.toContain('rechazar');
  });
});
