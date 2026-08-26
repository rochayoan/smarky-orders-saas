import { describe, it, expect } from 'vitest';
import {
  canQuoteManually,
  parseManualAmount,
  MANUAL_QUOTE_MAX_BS,
  MANUAL_QUOTE_MIN_DISTANCE_METERS,
  type ManualQuoteTarget,
} from './manual-quote';

function target(overrides: Partial<ManualQuoteTarget> = {}): ManualQuoteTarget {
  return {
    deliveryType: 'delivery',
    deliveryPricing: 'dynamic',
    deliveryQuoteStatus: 'pending_manual',
    deliveryDistanceMeters: 17_000,
    status: 'awaiting_location',
    ...overrides,
  };
}

describe('parseManualAmount — importes válidos', () => {
  it('acepta enteros y dos decimales', () => {
    for (const [raw, esperado] of [
      ['1', 1],
      ['10', 10],
      ['55.5', 55.5],
      ['55.50', 55.5],
      ['0.01', 0.01],
      ['499.99', 499.99],
      ['500', 500],
      ['500.00', 500],
    ] as const) {
      const r = parseManualAmount(raw);
      expect(r.ok, raw).toBe(true);
      if (r.ok) expect(r.amount, raw).toBe(esperado);
    }
  });

  it('acepta también un number ya tipado', () => {
    const r = parseManualAmount(42.5);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.amount).toBe(42.5);
  });

  it('el techo son exactamente Bs 500', () => {
    expect(MANUAL_QUOTE_MAX_BS).toBe(500);
    expect(parseManualAmount('500').ok).toBe(true);
    expect(parseManualAmount('500.01').ok).toBe(false);
  });
});

describe('parseManualAmount — rechaza sin redondear', () => {
  it('rechaza 12.005 en vez de convertirlo en 12.01', () => {
    // La columna es numeric(10,2): aceptarlo lo redondearía EN SILENCIO.
    expect(parseManualAmount('12.005').ok).toBe(false);
    expect(parseManualAmount(12.005).ok).toBe(false);
  });

  it('rechaza cualquier tercer decimal', () => {
    for (const raw of ['0.001', '1.234', '99.999', '500.001']) {
      expect(parseManualAmount(raw).ok, raw).toBe(false);
    }
  });

  it('rechaza NaN', () => {
    expect(parseManualAmount(Number.NaN).ok).toBe(false);
    expect(parseManualAmount('NaN').ok).toBe(false);
  });

  it('rechaza Infinity y -Infinity', () => {
    expect(parseManualAmount(Number.POSITIVE_INFINITY).ok).toBe(false);
    expect(parseManualAmount(Number.NEGATIVE_INFINITY).ok).toBe(false);
    expect(parseManualAmount('Infinity').ok).toBe(false);
    expect(parseManualAmount('-Infinity').ok).toBe(false);
  });

  it('rechaza notación exponencial', () => {
    for (const raw of ['1e3', '1E3', '5e-2', '1e+2']) {
      expect(parseManualAmount(raw).ok, raw).toBe(false);
    }
  });

  it('rechaza separadores de miles', () => {
    for (const raw of ['1,000', '1.000,50', "1'000", '1 000']) {
      expect(parseManualAmount(raw).ok, raw).toBe(false);
    }
  });

  it('rechaza cero y negativos', () => {
    for (const raw of ['0', '0.00', '-1', '-0.01', '-500']) {
      expect(parseManualAmount(raw).ok, raw).toBe(false);
    }
    expect(parseManualAmount(0).ok).toBe(false);
    expect(parseManualAmount(-5).ok).toBe(false);
  });

  it('rechaza por encima del techo', () => {
    for (const raw of ['501', '999', '1000']) {
      expect(parseManualAmount(raw).ok, raw).toBe(false);
    }
  });

  it('el monto es OBLIGATORIO: vacío o ausente se rechaza', () => {
    for (const raw of ['', null, undefined]) {
      expect(parseManualAmount(raw).ok, String(raw)).toBe(false);
    }
  });

  it('rechaza espacios en vez de recortarlos', () => {
    // Recortar ya es interpretar lo que quiso escribir alguien.
    for (const raw of [' 12', '12 ', ' 12 ', '\t12']) {
      expect(parseManualAmount(raw).ok, JSON.stringify(raw)).toBe(false);
    }
  });

  it('rechaza tipos que no son string ni number', () => {
    for (const raw of [{}, [], true, Symbol('x')] as unknown[]) {
      expect(parseManualAmount(raw).ok).toBe(false);
    }
  });

  it('rechaza texto y formatos con moneda', () => {
    for (const raw of ['Bs 50', '50Bs', 'cincuenta', '5o', '+50', '.5', '5.']) {
      expect(parseManualAmount(raw).ok, raw).toBe(false);
    }
  });

  it('nunca lanza', () => {
    const entradas: unknown[] = ['', null, undefined, {}, Number.NaN, Infinity, '1e3'];
    for (const raw of entradas) {
      expect(() => parseManualAmount(raw)).not.toThrow();
    }
  });
});

describe('canQuoteManually — cuándo se muestra el control', () => {
  it('se muestra en el caso legítimo', () => {
    expect(canQuoteManually(target())).toBe(true);
  });

  it('el umbral son 16000 m EXCLUSIVOS', () => {
    expect(MANUAL_QUOTE_MIN_DISTANCE_METERS).toBe(16_000);
    expect(canQuoteManually(target({ deliveryDistanceMeters: 16_000 }))).toBe(false);
    expect(canQuoteManually(target({ deliveryDistanceMeters: 16_001 }))).toBe(true);
  });

  it('NO se muestra en Recojo', () => {
    expect(canQuoteManually(target({ deliveryType: 'pickup' }))).toBe(false);
  });

  it('NO se muestra con tarifa automática (≤ 16 km)', () => {
    for (const d of [0, 5_000, 15_999, 16_000]) {
      expect(canQuoteManually(target({ deliveryDistanceMeters: d })), `${d}`).toBe(false);
    }
  });

  it('NO se muestra si el pedido ya fue cotizado', () => {
    expect(
      canQuoteManually(target({ deliveryQuoteStatus: 'quoted', status: 'confirmed' })),
    ).toBe(false);
  });

  it('NO se muestra en pedidos cancelados ni en otros estados', () => {
    for (const s of ['cancelled', 'confirmed', 'preparing', 'delivered'] as const) {
      expect(canQuoteManually(target({ status: s })), s).toBe(false);
    }
  });

  it('NO se muestra en históricos incompatibles', () => {
    expect(canQuoteManually(target({ deliveryPricing: null }))).toBe(false);
    expect(canQuoteManually(target({ deliveryQuoteStatus: 'out_of_coverage' }))).toBe(false);
    expect(canQuoteManually(target({ deliveryQuoteStatus: null }))).toBe(false);
    expect(canQuoteManually(target({ deliveryQuoteStatus: 'failed' }))).toBe(false);
    expect(canQuoteManually(target({ deliveryQuoteStatus: 'pending' }))).toBe(false);
  });

  it('NO se muestra sin distancia fiable', () => {
    expect(canQuoteManually(target({ deliveryDistanceMeters: null }))).toBe(false);
    expect(canQuoteManually(target({ deliveryDistanceMeters: Number.NaN }))).toBe(false);
    expect(
      canQuoteManually(target({ deliveryDistanceMeters: Number.POSITIVE_INFINITY })),
    ).toBe(false);
  });

  it('las cinco condiciones son necesarias: quitar cualquiera lo oculta', () => {
    const rompedores: Array<Partial<ManualQuoteTarget>> = [
      { deliveryType: 'pickup' },
      { deliveryPricing: null },
      { deliveryQuoteStatus: 'quoted' },
      { status: 'cancelled' },
      { deliveryDistanceMeters: 1_000 },
    ];
    for (const r of rompedores) {
      expect(canQuoteManually(target(r)), JSON.stringify(r)).toBe(false);
    }
  });
});
