import { describe, it, expect } from 'vitest';
import { formatMoney, currencySymbol, formatCustomerName } from './format';

describe('format — moneda Bs (solo presentación)', () => {
  it('9. muestra BOB como "Bs" y no como "BOB"', () => {
    const a = formatMoney(86, 'BOB');
    expect(a.startsWith('Bs ')).toBe(true);
    expect(a).not.toContain('BOB');
    expect(a).toMatch(/86[.,]00/);
    expect(formatMoney(179, 'BOB')).toMatch(/^Bs 179[.,]00$/);
  });

  it('currencySymbol mapea BOB→Bs y deja otras monedas intactas', () => {
    expect(currencySymbol('BOB')).toBe('Bs');
    expect(currencySymbol('USD')).toBe('USD');
  });

  it('valores no finitos caen a 0 sin romper', () => {
    expect(formatMoney(NaN, 'BOB')).toMatch(/^Bs 0[.,]00$/);
  });
});

describe('format — normalización visual de nombres', () => {
  it('10. un nombre en MAYÚSCULAS se muestra capitalizado', () => {
    expect(formatCustomerName('JUAN PEREZ')).toBe('Juan Perez');
    expect(formatCustomerName('MARIA')).toBe('Maria');
  });

  it('no altera nombres que ya vienen en formato normal', () => {
    expect(formatCustomerName('Juan Pérez')).toBe('Juan Pérez');
    expect(formatCustomerName('juan')).toBe('juan');
    expect(formatCustomerName('McDonald')).toBe('McDonald');
  });

  it('maneja nulos, vacíos y espacios', () => {
    expect(formatCustomerName(null)).toBeNull();
    expect(formatCustomerName('   ')).toBeNull();
    expect(formatCustomerName('  Ana  ')).toBe('Ana');
  });
});
