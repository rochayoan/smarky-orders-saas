import { describe, it, expect } from 'vitest';
import { isMenuIntent, normalizeIntentText } from './menu-intent';

describe('normalizeIntentText', () => {
  it('minimiza, quita tildes y colapsa espacios', () => {
    expect(normalizeIntentText('  Menú   ')).toBe('menu');
    expect(normalizeIntentText('QUÉ   TIENEN')).toBe('que tienen');
    expect(normalizeIntentText('Ver\tProductos')).toBe('ver productos');
  });
});

describe('isMenuIntent — activa', () => {
  const positives = [
    'menu',
    'menú',
    'MENU',
    'Menú',
    'carta',
    'pedir',
    'ordenar',
    'ver menu',
    'ver menú',
    'ver carta',
    'ver productos',
    'quiero pedir',
    'quiero pedir una doble o nada',
    'quiero hacer un pedido',
    'quiero ordenar',
    'quiero comprar',
    'quiero un pedido',
    'hacer pedido',
    'hacer un pedido',
    'que tienen',
    'qué tienen',
  ];
  for (const t of positives) {
    it(`"${t}" → true`, () => expect(isMenuIntent(t)).toBe(true));
  }
});

describe('isMenuIntent — NO activa (irrelevantes)', () => {
  const negatives = [
    'hola',
    'buenas',
    'gracias',
    'precio',
    'comentario', // contiene "menu"? no; pero prueba substring ingenuo
    'mensaje',
    'quiero saber el horario',
    '',
    '   ',
  ];
  for (const t of negatives) {
    it(`"${t}" → false`, () => expect(isMenuIntent(t)).toBe(false));
  }

  it('substring de "menu"/"pedir" no activa (comentario, pedirle prestado)', () => {
    expect(isMenuIntent('comentario')).toBe(false);
    expect(isMenuIntent('pedirle prestado')).toBe(false);
    expect(isMenuIntent('mensaje nuevo')).toBe(false);
  });

  it('entradas no-string → false', () => {
    expect(isMenuIntent(null)).toBe(false);
    expect(isMenuIntent(undefined)).toBe(false);
  });
});

describe('isMenuIntent — negaciones (evaluadas antes que la intención)', () => {
  const negations = [
    'no quiero pedir',
    'ya no quiero pedir',
    'no quiero ordenar',
    'ya no quiero ordenar',
    'no quiero comprar',
    'todavía no quiero pedir',
    'aun no quiero pedir',
    'aún no quiero pedir',
  ];
  for (const t of negations) {
    it(`"${t}" → false`, () => expect(isMenuIntent(t)).toBe(false));
  }

  it('la palabra "no" a nivel de token, no substring (numero/mano no niegan)', () => {
    // Estas no son intención de menú, pero confirman que \bno\b no matchea dentro
    // de otras palabras (no habría negación espuria si el resto fuera intención).
    expect(normalizeIntentText('numero')).toBe('numero');
    expect(isMenuIntent('quiero pedir el numero 2')).toBe(true);
  });
});
