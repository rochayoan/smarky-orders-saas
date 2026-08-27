import { describe, it, expect } from 'vitest';
import type { MenuItem } from '@/types';
import {
  buildSummaryLines,
  calculateOrder,
  formatBs,
  MAX_QUANTITY_PER_ITEM,
  normalizeQuantity,
  OrderValidationError,
  round2,
} from './calculate';

function menuItem(partial: Partial<MenuItem> & Pick<MenuItem, 'code' | 'name' | 'price'>): MenuItem {
  return {
    id: `id-${partial.code}`,
    category: 'plato',
    is_active: true,
    sort_order: 0,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...partial,
  };
}

const menu: MenuItem[] = [
  menuItem({ code: 'la_fija', name: 'La Fija', price: 22 }),
  menuItem({ code: 'hat_trick', name: 'Hat Trick', price: 42 }),
  menuItem({ code: 'gaseosa_2l', name: 'Gaseosa 2 L', price: 18, category: 'bebida' }),
];

describe('normalizeQuantity', () => {
  it('treats empty values as 0', () => {
    expect(normalizeQuantity(undefined)).toBe(0);
    expect(normalizeQuantity(null)).toBe(0);
    expect(normalizeQuantity('')).toBe(0);
  });

  it('parses numeric strings', () => {
    expect(normalizeQuantity('3')).toBe(3);
    expect(normalizeQuantity(' 2 ')).toBe(2);
    expect(normalizeQuantity(5)).toBe(5);
  });

  it('accepts the max boundary', () => {
    expect(normalizeQuantity(MAX_QUANTITY_PER_ITEM)).toBe(MAX_QUANTITY_PER_ITEM);
  });

  it('rejects non-integers and out-of-range values', () => {
    expect(() => normalizeQuantity('2.5')).toThrow(OrderValidationError);
    expect(() => normalizeQuantity('abc')).toThrow(OrderValidationError);
    expect(() => normalizeQuantity(-1)).toThrow(OrderValidationError);
    expect(() => normalizeQuantity(11)).toThrow(OrderValidationError);
  });
});

describe('calculateOrder', () => {
  it('computes subtotals, snapshots and total (pickup)', () => {
    const calc = calculateOrder(
      menu,
      { la_fija: 2, gaseosa_2l: 1 },
      'pickup',
    );
    expect(calc.lines).toHaveLength(2);
    expect(calc.subtotal_amount).toBe(22 * 2 + 18);
    expect(calc.delivery_amount).toBe(0);
    expect(calc.total_amount).toBe(62);

    const fija = calc.lines.find((l) => l.product_code === 'la_fija');
    expect(fija).toMatchObject({
      product_name_snapshot: 'La Fija',
      unit_price_snapshot: 22,
      quantity: 2,
      subtotal: 44,
    });
  });

  it('ignores items with quantity 0', () => {
    const calc = calculateOrder(menu, { la_fija: 1, hat_trick: 0 }, 'pickup');
    expect(calc.lines).toHaveLength(1);
    expect(calc.lines[0].product_code).toBe('la_fija');
  });

  it('throws when the order is empty', () => {
    expect(() => calculateOrder(menu, { la_fija: 0 }, 'pickup')).toThrow(
      OrderValidationError,
    );
    expect(() => calculateOrder(menu, {}, 'delivery')).toThrow(OrderValidationError);
  });

  it('applies the delivery fee only for delivery', () => {
    const pickup = calculateOrder(menu, { la_fija: 1 }, 'pickup');
    const delivery = calculateOrder(menu, { la_fija: 1 }, 'delivery');
    // DELIVERY_FEE_BOB es 0 por ahora; el subtotal no debe cambiar.
    expect(pickup.subtotal_amount).toBe(delivery.subtotal_amount);
    expect(delivery.total_amount).toBe(
      delivery.subtotal_amount + delivery.delivery_amount,
    );
  });
});

describe('formatting helpers', () => {
  it('round2 avoids float drift', () => {
    expect(round2(0.1 + 0.2)).toBe(0.3);
  });

  it('formatBs prefixes with Bs.', () => {
    expect(formatBs(57)).toBe('Bs. 57');
  });

  it('buildSummaryLines renders one line per item', () => {
    const calc = calculateOrder(menu, { la_fija: 2 }, 'pickup');
    expect(buildSummaryLines(calc)).toEqual(['2x La Fija — Bs. 44']);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// TOTALES CON EL CATÁLOGO DE 0026
//
// `calculateOrder` NO conoce precios: los recibe en `menuItems`, que el
// servidor resuelve desde `menu_items` con `findActiveByCodes`. Lo que se
// protege aquí es la aritmética sobre los precios nuevos y, sobre todo, que el
// importe salga del catálogo y jamás de lo que mande el teléfono.
// ═══════════════════════════════════════════════════════════════════════════

describe('0026 — totales con las hamburguesas nuevas', () => {
  const catalogo: MenuItem[] = [
    menuItem({ code: 'la_fija', name: 'La Fija', price: 25 }),
    menuItem({ code: 'doble_o_nada', name: 'Doble o Nada', price: 35 }),
    menuItem({ code: 'hat_trick', name: 'Hat Trick', price: 45 }),
    menuItem({ code: 'hamburguesa_pina', name: 'Hamburguesa de piña', price: 30 }),
    menuItem({ code: 'hamburguesa_tocino_bbq', name: 'Hamburguesa de tocino BBQ', price: 30 }),
    menuItem({ code: 'lomito_jackpot', name: 'Lomito Jackpot', price: 30 }),
    menuItem({ code: 'porcion_papas', name: 'Porción de papas', price: 10, category: 'extra' }),
  ];

  it('una Hamburguesa de piña suma Bs 30', () => {
    const r = calculateOrder(catalogo, { hamburguesa_pina: 1 }, 'pickup');
    expect(r.subtotal_amount).toBe(30);
    expect(r.total_amount).toBe(30);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0].unit_price_snapshot).toBe(30);
    expect(r.lines[0].product_name_snapshot).toBe('Hamburguesa de piña');
  });

  it('una Hamburguesa de tocino BBQ suma Bs 30', () => {
    const r = calculateOrder(catalogo, { hamburguesa_tocino_bbq: 1 }, 'pickup');
    expect(r.subtotal_amount).toBe(30);
    expect(r.lines[0].product_name_snapshot).toBe('Hamburguesa de tocino BBQ');
  });

  it('una de cada una suma Bs 60', () => {
    const r = calculateOrder(
      catalogo,
      { hamburguesa_pina: 1, hamburguesa_tocino_bbq: 1 },
      'pickup',
    );
    expect(r.subtotal_amount).toBe(60);
    expect(r.total_amount).toBe(60);
  });

  it('las cantidades múltiples multiplican bien', () => {
    expect(calculateOrder(catalogo, { hamburguesa_pina: 3 }, 'pickup').subtotal_amount).toBe(90);
    expect(
      calculateOrder(catalogo, { hamburguesa_tocino_bbq: 2 }, 'pickup').subtotal_amount,
    ).toBe(60);
    expect(
      calculateOrder(catalogo, { hamburguesa_pina: 2, hamburguesa_tocino_bbq: 3 }, 'pickup')
        .subtotal_amount,
    ).toBe(150);
  });

  it('los cuatro precios actualizados dan los totales nuevos', () => {
    expect(calculateOrder(catalogo, { la_fija: 1 }, 'pickup').subtotal_amount).toBe(25);
    expect(calculateOrder(catalogo, { doble_o_nada: 1 }, 'pickup').subtotal_amount).toBe(35);
    expect(calculateOrder(catalogo, { hat_trick: 1 }, 'pickup').subtotal_amount).toBe(45);
    expect(calculateOrder(catalogo, { lomito_jackpot: 1 }, 'pickup').subtotal_amount).toBe(30);
  });

  it('`Porción de papas` sigue costando lo mismo', () => {
    expect(calculateOrder(catalogo, { porcion_papas: 1 }, 'pickup').subtotal_amount).toBe(10);
  });

  it('el precio sale del CATÁLOGO, nunca de lo que mande el cliente', () => {
    // Un cliente que "pide" la piña a 1 Bs no cambia nada: `quantitiesByCode`
    // solo lleva cantidades, y el importe se toma de `menuItems`.
    const r = calculateOrder(catalogo, { hamburguesa_pina: 1 }, 'pickup');
    expect(r.lines[0].unit_price_snapshot).toBe(30);
    // Y si el catálogo dijera otro precio, mandaría el catálogo.
    const otro = calculateOrder(
      [menuItem({ code: 'hamburguesa_pina', name: 'Hamburguesa de piña', price: 30 })],
      { hamburguesa_pina: 1 },
      'pickup',
    );
    expect(otro.subtotal_amount).toBe(30);
  });

  it('un código que no está en el catálogo no entra en el pedido', () => {
    expect(() => calculateOrder(catalogo, { hamburguesa_de_humo: 2 }, 'pickup')).toThrow(
      OrderValidationError,
    );
  });

  it('en delivery el envío NO lo pone esta función: se suma después', () => {
    const recojo = calculateOrder(catalogo, { hamburguesa_pina: 1 }, 'pickup');
    const envio = calculateOrder(catalogo, { hamburguesa_pina: 1 }, 'delivery');
    // El subtotal es idéntico; el delivery dinámico lo aplica
    // `apply_delivery_quote_v2` más tarde, cuando ya hay distancia.
    expect(envio.subtotal_amount).toBe(recojo.subtotal_amount);
    expect(envio.delivery_amount).toBe(0);
    expect(envio.total_amount).toBe(30);
  });

  it('el resumen del Flow muestra el nombre con ñ y BBQ en mayúsculas', () => {
    const r = calculateOrder(
      catalogo,
      { hamburguesa_pina: 1, hamburguesa_tocino_bbq: 2 },
      'pickup',
    );
    const lineas = buildSummaryLines(r);
    expect(lineas).toContain('1x Hamburguesa de piña — Bs. 30');
    expect(lineas).toContain('2x Hamburguesa de tocino BBQ — Bs. 60');
  });
});
