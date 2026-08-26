import { describe, it, expect } from 'vitest';
import {
  feeForMeters,
  DELIVERY_BAND_METERS,
  DELIVERY_MAX_AUTOMATIC_METERS,
  DELIVERY_TARIFF_BS,
} from './fee';

/** Extrae el monto o falla el test si el resultado no fue `ok`. */
function amount(meters: number): number {
  const r = feeForMeters(meters);
  if (!r.ok) throw new Error(`se esperaba tarifa para ${meters} m, se obtuvo ${r.reason}`);
  return r.amount;
}

/** Extrae la razón o falla si SÍ hubo tarifa. */
function reason(meters: number): string {
  const r = feeForMeters(meters);
  if (r.ok) throw new Error(`se esperaba rechazo para ${meters} m, se obtuvo Bs ${r.amount}`);
  return r.reason;
}

/**
 * LA TARIFA APROBADA, transcrita a mano desde la tabla del negocio.
 *
 * Deliberadamente NO se deriva de `DELIVERY_TARIFF_BS`: si el test leyera la
 * misma constante que prueba, se validaría contra sí mismo y un cambio de
 * importe pasaría en verde. Esta lista es la segunda copia, y la que manda.
 */
const TARIFA_APROBADA: ReadonlyArray<readonly [banda: number, hasta: number, bs: number]> = [
  [1, 1000, 10],
  [2, 2000, 12],
  [3, 3000, 14],
  [4, 4000, 16],
  [5, 5000, 18],
  [6, 6000, 20],
  [7, 7000, 23],
  [8, 8000, 26],
  [9, 9000, 28],
  [10, 10000, 30],
  [11, 11000, 33],
  [12, 12000, 36],
  [13, 13000, 39],
  [14, 14000, 42],
  [15, 15000, 45],
  [16, 16000, 48],
];

describe('tarifa v2 — la tabla de 16 bandas', () => {
  it('tiene exactamente 16 bandas de 1000 m', () => {
    expect(DELIVERY_TARIFF_BS).toHaveLength(16);
    expect(DELIVERY_BAND_METERS).toBe(1000);
  });

  it('el techo automático se deriva de la tabla y son 16000 m', () => {
    expect(DELIVERY_MAX_AUTOMATIC_METERS).toBe(16000);
    expect(DELIVERY_MAX_AUTOMATIC_METERS).toBe(DELIVERY_TARIFF_BS.length * DELIVERY_BAND_METERS);
  });

  it('coincide importe a importe con la tabla aprobada', () => {
    for (const [banda, , bs] of TARIFA_APROBADA) {
      expect(DELIVERY_TARIFF_BS[banda - 1], `banda ${banda}`).toBe(bs);
    }
  });

  it('los saltos son irregulares: no hay fórmula lineal que los genere', () => {
    const saltos = DELIVERY_TARIFF_BS.slice(1).map((bs, i) => bs - DELIVERY_TARIFF_BS[i]);
    expect(saltos).toEqual([2, 2, 2, 2, 2, 3, 3, 2, 2, 3, 3, 3, 3, 3, 3]);
    expect(new Set(saltos).size).toBeGreaterThan(1);
  });
});

describe('tarifa v2 — ambos lados de cada frontera', () => {
  it('el último metro de cada banda cobra esa banda', () => {
    for (const [banda, hasta, bs] of TARIFA_APROBADA) {
      expect(amount(hasta), `banda ${banda}, ${hasta} m`).toBe(bs);
    }
  });

  it('el primer metro de cada banda ya cobra la siguiente', () => {
    for (let i = 0; i < TARIFA_APROBADA.length - 1; i += 1) {
      const [, hasta] = TARIFA_APROBADA[i];
      const [bandaSig, , bsSig] = TARIFA_APROBADA[i + 1];
      expect(amount(hasta + 1), `banda ${bandaSig}, ${hasta + 1} m`).toBe(bsSig);
    }
  });

  it('cruzar una frontera SIEMPRE sube el precio, nunca lo baja', () => {
    for (let i = 0; i < TARIFA_APROBADA.length - 1; i += 1) {
      const [, hasta] = TARIFA_APROBADA[i];
      expect(amount(hasta + 1)).toBeGreaterThan(amount(hasta));
    }
  });

  it('la tarifa es monótona no decreciente en todo el rango cotizable', () => {
    let previo = amount(0);
    for (let m = 1; m <= DELIVERY_MAX_AUTOMATIC_METERS; m += 1) {
      const actual = amount(m);
      expect(actual, `${m} m`).toBeGreaterThanOrEqual(previo);
      previo = actual;
    }
  });
});

describe('tarifa v2 — los bordes que fija el negocio', () => {
  it('0 y 1000 caen en la primera banda: Bs 10', () => {
    expect(amount(0)).toBe(10);
    expect(amount(1)).toBe(10);
    expect(amount(999)).toBe(10);
    expect(amount(1000)).toBe(10);
  });

  it('1001 ya es la segunda banda: Bs 12', () => {
    expect(amount(1001)).toBe(12);
  });

  it('15999 y 16000 son la última banda: Bs 48', () => {
    expect(amount(15999)).toBe(48);
    expect(amount(16000)).toBe(48);
  });

  it('16001 sale de la tarifa automática y pide cotización manual', () => {
    expect(reason(16001)).toBe('manual_quote');
  });

  it('cualquier distancia por encima del techo pide cotización manual', () => {
    for (const m of [16001, 17000, 18000, 18001, 19000, 25000, 1_000_000]) {
      expect(reason(m), `${m} m`).toBe('manual_quote');
    }
  });

  it('NUNCA devuelve out_of_coverage: ese desenlace ya no existe en v2', () => {
    for (const m of [0, 1000, 16000, 16001, 18001, 19000, 100000]) {
      const r = feeForMeters(m);
      if (!r.ok) expect(r.reason, `${m} m`).not.toBe('out_of_coverage');
    }
  });
});

describe('tarifa v2 — entradas inválidas se rechazan, no se redondean', () => {
  it('rechaza distancias negativas', () => {
    for (const m of [-1, -1000, -0.5, Number.MIN_SAFE_INTEGER]) {
      expect(reason(m), `${m}`).toBe('invalid_distance');
    }
  });

  it('rechaza no enteros en vez de redondearlos', () => {
    for (const m of [0.5, 1000.4, 1000.5, 1000.6, 15999.9, 16000.1]) {
      expect(reason(m), `${m}`).toBe('invalid_distance');
    }
  });

  it('un no entero cerca de una frontera NO hereda la banda vecina', () => {
    // 1000.4 redondearía a 1000 (Bs 10) y 1000.6 a 1001 (Bs 12). Ninguno de los
    // dos ocurre: sin distancia fiable no se cobra nada.
    expect(feeForMeters(1000.4).ok).toBe(false);
    expect(feeForMeters(1000.6).ok).toBe(false);
  });

  it('rechaza NaN e infinitos', () => {
    for (const m of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(reason(m), `${m}`).toBe('invalid_distance');
    }
  });

  it('rechaza valores que no son number', () => {
    const noNumeros: unknown[] = ['1000', null, undefined, {}, [], true];
    for (const v of noNumeros) {
      expect(reason(v as number), `${String(v)}`).toBe('invalid_distance');
    }
  });

  it('nunca lanza, sea cual sea la entrada', () => {
    const entradas: unknown[] = [Number.NaN, -1, 0.5, '5', null, undefined, Infinity, {}];
    for (const v of entradas) {
      expect(() => feeForMeters(v as number)).not.toThrow();
    }
  });
});

describe('tarifa v2 — la banda devuelta es coherente con el importe', () => {
  it('informa la banda 1..16 y su importe correspondiente', () => {
    for (const [banda, hasta, bs] of TARIFA_APROBADA) {
      const r = feeForMeters(hasta);
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.band, `${hasta} m`).toBe(banda);
        expect(r.amount, `${hasta} m`).toBe(bs);
      }
    }
  });

  it('el 0 cae en la banda 1, no en una banda 0', () => {
    const r = feeForMeters(0);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.band).toBe(1);
  });
});
