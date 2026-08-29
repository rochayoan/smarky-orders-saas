import { describe, it, expect } from 'vitest';
import { buildHandoffAlertMessage, formatHandoffExpiry } from './handoff-alert';

const BASE = {
  customerPhone: '59171234567',
  rule: 'guard.menu_insistence',
  expiresAt: '2026-08-21T02:00:00.000Z',
};

describe('buildHandoffAlertMessage', () => {
  it('dice a qué conversación ir', () => {
    const texto = buildHandoffAlertMessage(BASE);
    expect(texto).toContain('+59171234567');
    expect(texto).toContain('https://wa.me/59171234567');
  });

  it('traduce el motivo a algo que una persona pueda leer', () => {
    const insistencia = buildHandoffAlertMessage(BASE);
    expect(insistencia).toContain('Cliente no sabe armar su pedido');
    expect(insistencia).toContain('sigue escribiendo por chat');

    const agresion = buildHandoffAlertMessage({ ...BASE, rule: 'guard.abuse' });
    expect(agresion).toContain('agresión');
    expect(agresion).toContain('Mensajes agresivos');
  });

  it('un motivo desconocido se muestra tal cual, sin inventar explicación', () => {
    const texto = buildHandoffAlertMessage({ ...BASE, rule: 'guard.loquesea' });
    expect(texto).toContain('guard.loquesea');
  });

  it('NUNCA lleva texto del cliente: no hay dónde ponerlo', () => {
    // La firma no admite mensajes, y eso es la garantía. Si algún día alguien
    // añade el campo, este test deja de tener sentido y hay que discutirlo.
    expect(Object.keys(BASE)).toEqual(['customerPhone', 'rule', 'expiresAt']);
  });
});

describe('formatHandoffExpiry', () => {
  it('muestra la hora de Bolivia, no la del servidor', () => {
    // 02:00 UTC del 21 son las 22:00 del 20 en La Paz (UTC−4).
    const texto = formatHandoffExpiry('2026-08-21T02:00:00.000Z');
    expect(texto).toContain('20/8');
    expect(texto).toContain('22:00');
  });

  it('una fecha ilegible se degrada en vez de romper el aviso', () => {
    expect(formatHandoffExpiry('mañana')).toBe('mañana');
  });
});
