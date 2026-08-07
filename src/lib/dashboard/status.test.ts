import { describe, it, expect } from 'vitest';
import {
  allowedNextStatuses,
  isValidTransition,
  isTerminalStatus,
  actionsFor,
  actionRequiresConfirmation,
  primaryActionFor,
} from './status';

describe('status — máquina de estados operativa', () => {
  it('9. transición válida: confirmed → preparing', () => {
    expect(isValidTransition('confirmed', 'preparing', 'pickup')).toBe(true);
    expect(isValidTransition('preparing', 'ready', 'delivery')).toBe(true);
  });

  it('10. transición inválida rechazada (salto / retroceso)', () => {
    expect(isValidTransition('confirmed', 'delivered', 'pickup')).toBe(false);
    expect(isValidTransition('ready', 'preparing', 'pickup')).toBe(false);
    expect(isValidTransition('confirmed', 'ready', 'pickup')).toBe(false);
  });

  it('ready depende del tipo de entrega', () => {
    expect(allowedNextStatuses('ready', 'delivery')).toContain('on_the_way');
    expect(allowedNextStatuses('ready', 'delivery')).not.toContain('delivered');
    expect(allowedNextStatuses('ready', 'pickup')).toContain('delivered');
    expect(allowedNextStatuses('ready', 'pickup')).not.toContain('on_the_way');
  });

  it('un pedido terminal no se degrada ni admite transición', () => {
    expect(isTerminalStatus('delivered')).toBe(true);
    expect(isTerminalStatus('cancelled')).toBe(true);
    expect(allowedNextStatuses('delivered', 'pickup')).toEqual([]);
    expect(allowedNextStatuses('cancelled', 'delivery')).toEqual([]);
    expect(isValidTransition('delivered', 'preparing', 'pickup')).toBe(false);
  });

  it('cancelar está disponible en estados no terminales y siempre pide confirmación', () => {
    for (const s of ['confirmed', 'preparing', 'ready', 'on_the_way'] as const) {
      expect(allowedNextStatuses(s, 'delivery')).toContain('cancelled');
    }
    expect(actionRequiresConfirmation('cancelled')).toBe(true);
    expect(actionRequiresConfirmation('preparing')).toBe(false);
  });

  it('12. la acción de cancelar se marca como destructiva (requiere confirmación)', () => {
    const actions = actionsFor('preparing', 'pickup');
    const cancel = actions.find((a) => a.to === 'cancelled');
    expect(cancel?.destructive).toBe(true);
    const advance = actions.find((a) => a.to === 'ready');
    expect(advance?.destructive).toBe(false);
  });
});

describe('status — acción PRIMARIA contextual (tarjeta)', () => {
  it('respeta EXACTAMENTE las transiciones existentes (nunca cancelar)', () => {
    expect(primaryActionFor('confirmed', 'pickup')).toEqual({ to: 'preparing', label: 'Iniciar preparación' });
    expect(primaryActionFor('preparing', 'delivery')).toEqual({ to: 'ready', label: 'Marcar listo' });
    expect(primaryActionFor('ready', 'delivery')).toEqual({ to: 'on_the_way', label: 'En camino' });
    expect(primaryActionFor('ready', 'pickup')).toEqual({ to: 'delivered', label: 'Entregado' });
    expect(primaryActionFor('on_the_way', 'delivery')).toEqual({ to: 'delivered', label: 'Entregado' });
  });

  it('la acción primaria SIEMPRE es una transición válida', () => {
    for (const s of ['confirmed', 'preparing', 'ready', 'on_the_way'] as const) {
      for (const dt of ['delivery', 'pickup'] as const) {
        const p = primaryActionFor(s, dt);
        if (p) {
          expect(p.to).not.toBe('cancelled');
          expect(isValidTransition(s, p.to, dt)).toBe(true);
        }
      }
    }
  });

  it('no hay acción primaria en estados terminales o solo-cancelar', () => {
    expect(primaryActionFor('delivered', 'pickup')).toBeNull();
    expect(primaryActionFor('cancelled', 'delivery')).toBeNull();
    expect(primaryActionFor('awaiting_location', 'delivery')).toBeNull(); // solo cancelar
    expect(primaryActionFor('draft', 'pickup')).toBeNull();
  });
});
