import { describe, it, expect } from 'vitest';
import type { GuardMetrics } from './metrics';
import { decideGuard, isHandoffRule, GUARD_THRESHOLDS } from './policy';

/** Una conversación tranquila: un turno, nada repetido. */
const CALMA: GuardMetrics = {
  turns5m: 1,
  turns30m: 1,
  customerRepeatRun: 1,
  aiRepeatRun: 0,
  lastAiNormalized: null,
  menuSends: 0,
  customerMessagesAfterLastMenu: 0,
  abusiveMessages: 0,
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
    // Ocho turnos en cinco minutos sin repetir nada: un cliente decidiendo.
    const m = con({ turns5m: 8, turns30m: 12, customerRepeatRun: 1 });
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

  it('la contención llega ANTES que la pausa: cRep 3 y 4 solo contienen', () => {
    expect(decideGuard(con({ customerRepeatRun: 3, turns5m: 4 })).level).toBe('containment');
    expect(decideGuard(con({ customerRepeatRun: 4, turns5m: 4 })).level).toBe('containment');
    // La quinta repetición es la que cruza.
    expect(decideGuard(con({ customerRepeatRun: 5, turns5m: 4 })).level).toBe('auto_pause');
  });

  it('lo más grave manda: el orden de evaluación no es negociable', () => {
    const todo = con({
      turns30m: 40,
      turns5m: 10,
      customerRepeatRun: 5,
      aiRepeatRun: 2,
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

// ── REGRESIONES DEL FALSO POSITIVO REAL DE `guard.bot_loop` ─────────────────
//
// El 19-08-2026 Production pausó media hora a un cliente real en la TERCERA
// repetición. La regla eliminada miraba la alternancia final customer↔ai, que
// es alta en toda conversación sana; para cualquier conversación de más de seis
// turnos se degradaba a `customer_repeat_run >= 3`, o sea al umbral de
// CONTENCIÓN, y el diseño de tres niveles se colapsaba a dos.
//
// Estos casos fijan que eso no puede volver, se añada la señal que se añada.
describe('decideGuard — el falso positivo de bot_loop no puede volver', () => {
  it('A · conversación larga y sana, cRep=3, turns_5m=1 → CONTENCIÓN', () => {
    // Los números EXACTOS del run 3ae95ca4 en Production. Una conversación
    // lenta —un turno en cinco minutos— en la que el cliente preguntó lo mismo
    // tres veces y recibió tres respuestas DISTINTAS (ai_repeat_run = 1).
    const real = con({
      turns5m: 1,
      turns30m: 4,
      customerRepeatRun: 3,
      aiRepeatRun: 1,
      historySize: 24,
    });
    expect(decideGuard(real)).toEqual({
      level: 'containment',
      rule: 'guard.customer_repeat',
    });
  });

  it('B · conversación larga, aiRepeat=2 y ritmo bajo → CONTENCIÓN', () => {
    // Nos repetimos porque a "¿hacen delivery?" solo cabe una respuesta. Eso
    // arma el anti-eco; no silencia a nadie media hora.
    const m = con({ turns5m: 2, turns30m: 8, aiRepeatRun: 2, historySize: 24 });
    expect(decideGuard(m)).toEqual({ level: 'containment', rule: 'guard.self_repeat' });
  });

  it('C · cRep=4 CON ritmo todavía no pausa', () => {
    expect(decideGuard(con({ customerRepeatRun: 4, turns5m: 6, turns30m: 9 }))).toEqual({
      level: 'containment',
      rule: 'guard.customer_repeat',
    });
  });

  it('D · cRep=5 con ritmo SÍ pausa, y por repeat_loop', () => {
    expect(decideGuard(con({ customerRepeatRun: 5, turns5m: 4, turns30m: 9 }))).toEqual({
      level: 'auto_pause',
      rule: 'guard.repeat_loop',
    });
  });

  it('E · turns_30m = 40 pausa por volumen, sin mirar el contenido', () => {
    expect(decideGuard(con({ turns30m: 40, turns5m: 6, customerRepeatRun: 1 }))).toEqual({
      level: 'auto_pause',
      rule: 'guard.turn_flood',
    });
  });

  it('F · conversación larga SIN repetición es NORMAL, por larga que sea', () => {
    // Es el corazón del fallo: la longitud de una conversación sana no puede
    // ser, ella sola, una señal de nada.
    for (const historySize of [12, 20, 24]) {
      const m = con({ turns5m: 3, turns30m: 20, customerRepeatRun: 1, historySize });
      expect(decideGuard(m), `history=${historySize}`).toEqual({ level: 'normal', rule: null });
    }
  });

  it('ninguna combinación sin repetición ni volumen alcanza auto_pause', () => {
    // Barrido: mientras cRep < 5 y turns_30m < 40, es imposible llegar a pausa.
    for (let cRep = 1; cRep <= 4; cRep += 1) {
      for (const turns5m of [1, 4, 9, 20]) {
        for (const aiRepeatRun of [0, 1, 2, 3]) {
          const m = con({ customerRepeatRun: cRep, turns5m, turns30m: 39, aiRepeatRun });
          expect(decideGuard(m).level, `cRep=${cRep} 5m=${turns5m} ai=${aiRepeatRun}`).not.toBe(
            'auto_pause',
          );
        }
      }
    }
  });

  it('`guard.bot_loop` ya no existe como regla', () => {
    // Barrido amplio: ninguna combinación puede devolver esa regla.
    const reglas = new Set<string | null>();
    for (const turns30m of [1, 20, 39, 40, 60]) {
      for (const turns5m of [1, 4, 9, 10, 20]) {
        for (let cRep = 0; cRep <= 6; cRep += 1) {
          for (let aiRep = 0; aiRep <= 3; aiRep += 1) {
            reglas.add(
              decideGuard(
                con({ turns30m, turns5m, customerRepeatRun: cRep, aiRepeatRun: aiRep }),
              ).rule,
            );
          }
        }
      }
    }
    expect(reglas.has('guard.bot_loop' as never)).toBe(false);
    expect([...reglas].filter((r) => r !== null).sort()).toEqual([
      'guard.customer_repeat',
      'guard.repeat_loop',
      'guard.self_repeat',
      'guard.turn_flood',
      'guard.turn_rate',
    ]);
  });
});

// ── HANDOFF (Fase 6D.2F.7) ──────────────────────────────────────────────────

describe('decideGuard — guard.abuse', () => {
  it('un solo mensaje con una palabra soez NO pausa: puede ser énfasis', () => {
    expect(decideGuard(con({ abusiveMessages: 1 })).level).toBe('normal');
  });

  it('dos mensajes agresivos escalan a una persona', () => {
    expect(decideGuard(con({ abusiveMessages: 2 }))).toEqual({
      level: 'auto_pause',
      rule: 'guard.abuse',
    });
  });

  it('gana sobre las reglas de bucle aunque las dos apliquen', () => {
    // Un troll repite el mismo insulto: `repeat_loop` también se cumpliría,
    // pero el motivo que se escribe tiene que ser el que explica qué pasó.
    const m = con({ abusiveMessages: 4, customerRepeatRun: 6, turns5m: 5 });
    expect(decideGuard(m).rule).toBe('guard.abuse');
  });
});

describe('decideGuard — guard.menu_insistence', () => {
  it('tres menús y el cliente sigue escribiendo: escala a una persona', () => {
    expect(decideGuard(con({ menuSends: 3, customerMessagesAfterLastMenu: 2 }))).toEqual({
      level: 'auto_pause',
      rule: 'guard.menu_insistence',
    });
  });

  it('dos menús no bastan, por mucho que escriba', () => {
    expect(decideGuard(con({ menuSends: 2, customerMessagesAfterLastMenu: 6 })).level).toBe(
      'normal',
    );
  });

  it('EL FLUJO DEL 28-08-2026: tres botones y el cliente entendió', () => {
    // Tres menús en dos minutos —el botón se reenvía a propósito cuando
    // preguntan dónde se pide— y después UN mensaje: una disculpa. Ese cliente
    // no puede quedarse sin agente.
    expect(decideGuard(con({ menuSends: 3, customerMessagesAfterLastMenu: 1 })).level).toBe(
      'normal',
    );
  });

  it('tres menús y ni un mensaje después: está usando el botón', () => {
    expect(decideGuard(con({ menuSends: 3, customerMessagesAfterLastMenu: 0 })).level).toBe(
      'normal',
    );
  });

  it('cede ante la agresión: el motivo más grave manda', () => {
    const m = con({ menuSends: 5, customerMessagesAfterLastMenu: 4, abusiveMessages: 2 });
    expect(decideGuard(m).rule).toBe('guard.abuse');
  });
});

describe('isHandoffRule', () => {
  it('solo las dos reglas de handoff', () => {
    expect(isHandoffRule('guard.abuse')).toBe(true);
    expect(isHandoffRule('guard.menu_insistence')).toBe(true);
  });

  it('las de bucle NO son handoff: ahí el agente vuelve solo', () => {
    expect(isHandoffRule('guard.turn_flood')).toBe(false);
    expect(isHandoffRule('guard.repeat_loop')).toBe(false);
    expect(isHandoffRule('guard.turn_rate')).toBe(false);
    expect(isHandoffRule('guard.customer_repeat')).toBe(false);
    expect(isHandoffRule('guard.self_repeat')).toBe(false);
    expect(isHandoffRule(null)).toBe(false);
  });
});
