import { describe, it, expect } from 'vitest';
import {
  DEFAULT_GUARD_HANDOFF_PAUSE_MINUTES,
  DEFAULT_GUARD_PAUSE_MINUTES,
  guardHandoffPauseMinutes,
  GUARD_PAUSE_REASON_PREFIX,
  guardPauseMinutes,
  parseGuardMode,
} from './config';

describe('parseGuardMode — solo `enforce` habilita efectos', () => {
  it('la cadena exacta `enforce` es lo ÚNICO que actúa', () => {
    expect(parseGuardMode('enforce')).toBe('enforce');
  });

  it('la cadena exacta `off` es lo único que apaga', () => {
    expect(parseGuardMode('off')).toBe('off');
  });

  it('ausente, vacío, typo o basura → observe', () => {
    // Ninguno de estos puede pausar a un cliente real.
    const observan = [
      undefined,
      null,
      '',
      '   ',
      'ENFORCE',
      'Enforce',
      ' enforce',
      'enforce ',
      'enfroce',
      'true',
      '1',
      'on',
      'OFF',
      'observe',
      'yes',
    ];
    for (const raw of observan) {
      expect(parseGuardMode(raw), String(raw)).toBe('observe');
    }
  });

  it('la asimetría con parseAccessMode es deliberada', () => {
    // Allí lo peligroso era ABRIR a todos, así que el default cerraba. Aquí lo
    // peligroso es EFECTUAR, así que el default mide sin actuar. En los dos
    // casos hace falta una cadena exacta para llegar al lado caro.
    expect(parseGuardMode(undefined)).toBe('observe');
    expect(parseGuardMode('enforce')).toBe('enforce');
  });
});

describe('guardPauseMinutes', () => {
  it('un entero dentro de rango se respeta', () => {
    expect(guardPauseMinutes('45')).toBe(45);
    expect(guardPauseMinutes(' 60 ')).toBe(60);
    expect(guardPauseMinutes('1')).toBe(1);
    expect(guardPauseMinutes('1440')).toBe(1440);
  });

  it('cualquier valor imposible cae al default y NO lanza', () => {
    const raros = [undefined, null, '', 'treinta', '30m', '1e3', '-5', '0', '1441', '12.5'];
    for (const raw of raros) {
      expect(guardPauseMinutes(raw), String(raw)).toBe(DEFAULT_GUARD_PAUSE_MINUTES);
    }
  });

  it('el default coincide con el del takeover humano', () => {
    // Mientras coincidan, un takeover humano sobre una pausa del Guard nunca
    // puede acortar la protección: el mensaje humano es posterior al inicio de
    // la pausa, así que su vencimiento cae más tarde.
    expect(DEFAULT_GUARD_PAUSE_MINUTES).toBe(30);
  });
});

describe('GUARD_PAUSE_REASON_PREFIX', () => {
  it('los motivos del Guard encajan en el CHECK de 0014', () => {
    const formato = /^[A-Za-z0-9._:-]{1,64}$/;
    for (const regla of [
      'guard.turn_flood',
      'guard.repeat_loop',
      'guard.turn_rate',
      'guard.customer_repeat',
      'guard.self_repeat',
    ]) {
      expect(regla.startsWith(GUARD_PAUSE_REASON_PREFIX), regla).toBe(true);
      expect(formato.test(regla), regla).toBe(true);
    }
  });
});

describe('guardHandoffPauseMinutes (Fase 6D.2F.7)', () => {
  it('sin variable, doce horas', () => {
    expect(guardHandoffPauseMinutes(undefined)).toBe(DEFAULT_GUARD_HANDOFF_PAUSE_MINUTES);
    expect(DEFAULT_GUARD_HANDOFF_PAUSE_MINUTES).toBe(720);
  });

  it('un entero válido se respeta', () => {
    expect(guardHandoffPauseMinutes('240')).toBe(240);
  });

  it('cualquier basura cae al default sin lanzar', () => {
    expect(guardHandoffPauseMinutes('')).toBe(DEFAULT_GUARD_HANDOFF_PAUSE_MINUTES);
    expect(guardHandoffPauseMinutes('12h')).toBe(DEFAULT_GUARD_HANDOFF_PAUSE_MINUTES);
    expect(guardHandoffPauseMinutes('0')).toBe(DEFAULT_GUARD_HANDOFF_PAUSE_MINUTES);
    expect(guardHandoffPauseMinutes('99999')).toBe(DEFAULT_GUARD_HANDOFF_PAUSE_MINUTES);
  });

  it('es MÁS larga que la pausa de bucle: son cosas distintas', () => {
    expect(DEFAULT_GUARD_HANDOFF_PAUSE_MINUTES).toBeGreaterThan(DEFAULT_GUARD_PAUSE_MINUTES);
  });
});
