import { describe, it, expect } from 'vitest';
import { formatBoliviaTime, singleLine, whatsappChatLink } from './telegram-format';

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
