import { describe, it, expect } from 'vitest';
import type { GuardMetrics } from './metrics';
import { decideGuard, GUARD_THRESHOLDS } from './policy';

/** Una conversación tranquila: un turno, nada repetido. */
const CALMA: GuardMetrics = {
  turns5m: 1,
  turns30m: 1,
  customerRepeatRun: 1,
  aiRepeatRun: 0,
  alternationPairs: 1,
  lastAiNormalized: null,
  historySize: 4,
  saturated: false,
};

function con(parcial: Partial<GuardMetrics>): GuardMetrics {
  return { ...CALMA, ...parcial };
}

describe('decideGuard — NORMAL', () => {
  it('una conversación normal nunca se pausa ni se contiene', () => {
    expect(decideGuard(CALMA)).toEqual({ level: 'normal', rule: null });
  });

  it('un pedido con ida y vuelta sigue siendo normal', () => {
    // Ocho turnos en cinco minutos, alternando, sin repetir nada: es un cliente
    // decidiendo qué pedir.
    const m = con({ turns5m: 8, turns30m: 12, alternationPairs: 8, customerRepeatRun: 1 });
    expect(decideGuard(m).level).toBe('normal');
  });

  it('dos mensajes iguales del cliente no activan nada', () => {
    expect(decideGuard(con({ customerRepeatRun: 2 })).level).toBe('normal');
  });

  it('justo por debajo de cada umbral: nada', () => {
    expect(decideGuard(con({ turns30m: GUARD_THRESHOLDS.turnFlood30m - 1 })).level).toBe('normal');
    expect(decideGuard(con({ turns5m: GUARD_THRESHOLDS.turnRate5m - 1 })).level).toBe('normal');
    expect(
      decideGuard(con({ customerRepeatRun: GUARD_THRESHOLDS.customerRepeat - 1 })).level,
    ).toBe('normal');
    expect(decideGuard(con({ aiRepeatRun: GUARD_THRESHOLDS.aiRepeat - 1 })).level).toBe('normal');
  });
});

describe('decideGuard — CONTAINMENT', () => {
  it('ritmo alto contiene, no pausa', () => {
    expect(decideGuard(con({ turns5m: 10, turns30m: 12 }))).toEqual({
      level: 'containment',
      rule: 'guard.turn_rate',
    });
  });

  it('tres mensajes idénticos del cliente contienen', () => {
    expect(decideGuard(con({ customerRepeatRun: 3 }))).toEqual({
      level: 'containment',
      rule: 'guard.customer_repeat',
    });
  });

  it('repetirnos NOSOTROS también contiene', () => {
    expect(decideGuard(con({ aiRepeatRun: 2 }))).toEqual({
      level: 'containment',
      rule: 'guard.self_repeat',
    });
  });
});

describe('decideGuard — AUTO_PAUSE', () => {
  it('volumen sostenido: turn_flood', () => {
    expect(decideGuard(con({ turns30m: 40, turns5m: 6 }))).toEqual({
      level: 'auto_pause',
      rule: 'guard.turn_flood',
    });
  });

  it('repeat_loop exige repetición Y actividad: una sola no basta', () => {
    // Cinco idénticos pero sin actividad sostenida → solo contención.
    expect(decideGuard(con({ customerRepeatRun: 5, turns5m: 2 })).level).toBe('containment');
    // Actividad sin repetición → nada.
    expect(decideGuard(con({ customerRepeatRun: 1, turns5m: 4 })).level).toBe('normal');
    // Las dos juntas → pausa.
    expect(decideGuard(con({ customerRepeatRun: 5, turns5m: 4 }))).toEqual({
      level: 'auto_pause',
      rule: 'guard.repeat_loop',
    });
  });

  it('bot_loop exige alternancia Y repetición', () => {
    // Doce mensajes alternando pero todos distintos: es una conversación real.
    expect(decideGuard(con({ alternationPairs: 6, customerRepeatRun: 1 })).level).toBe('normal');
    // Alternancia + el cliente repitiéndose.
    expect(decideGuard(con({ alternationPairs: 6, customerRepeatRun: 3 }))).toEqual({
      level: 'auto_pause',
      rule: 'guard.bot_loop',
    });
    // Alternancia + nosotros repitiéndonos.
    expect(decideGuard(con({ alternationPairs: 8, aiRepeatRun: 2 }))).toEqual({
      level: 'auto_pause',
      rule: 'guard.bot_loop',
    });
  });

  it('la contención llega ANTES que la pausa cuando corresponde', () => {
    // El mismo bucle, un turno antes: repetición sin alternancia todavía.
    expect(decideGuard(con({ customerRepeatRun: 3, alternationPairs: 3 })).level).toBe(
      'containment',
    );
    // Y un turno después, ya con la alternancia acumulada.
    expect(decideGuard(con({ customerRepeatRun: 3, alternationPairs: 6 })).level).toBe(
      'auto_pause',
    );
  });

  it('lo más grave manda: el orden de evaluación no es negociable', () => {
    const todo = con({
      turns30m: 40,
      turns5m: 10,
      customerRepeatRun: 5,
      aiRepeatRun: 2,
      alternationPairs: 6,
    });
    expect(decideGuard(todo).rule).toBe('guard.turn_flood');
  });
});

describe('decideGuard — umbrales inyectables', () => {
  it('los tests pueden bajar el listón sin fabricar cuarenta runs', () => {
    const bajos = { ...GUARD_THRESHOLDS, turnFlood30m: 3 };
    expect(decideGuard(con({ turns30m: 3 }), bajos).rule).toBe('guard.turn_flood');
    // Y con los de producción, esos mismos números no son nada.
    expect(decideGuard(con({ turns30m: 3 })).level).toBe('normal');
  });
});
