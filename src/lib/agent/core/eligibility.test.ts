import { describe, it, expect } from 'vitest';
import { evaluateAgentEligibility, type AgentEligibilityConfig } from './eligibility';

/**
 * Puerta de elegibilidad (Fase 6D.2F.3).
 *
 * El despliegue está limitado a UN teléfono. Estos tests existen para que
 * ampliarlo sea una decisión explícita y no un accidente: cualquier relajación
 * de la coincidencia exacta rompe algo aquí.
 */

const TEST_PHONE = '59162139119';

function config(over: Partial<AgentEligibilityConfig> = {}): AgentEligibilityConfig {
  return { enabled: true, testPhone: TEST_PHONE, hasApiKey: true, ...over };
}

describe('eligibility — interruptores', () => {
  it('AI_ENABLED apagado => disabled, aunque el teléfono coincida', () => {
    expect(evaluateAgentEligibility(TEST_PHONE, config({ enabled: false }))).toBe('disabled');
  });

  it('sin clave de OpenAI => not_configured, nunca se intenta llamar', () => {
    expect(evaluateAgentEligibility(TEST_PHONE, config({ hasApiKey: false }))).toBe(
      'not_configured',
    );
  });

  it('el interruptor manda sobre todo lo demás', () => {
    const apagado = config({ enabled: false, hasApiKey: false, testPhone: null });
    expect(evaluateAgentEligibility(TEST_PHONE, apagado)).toBe('disabled');
  });
});

describe('eligibility — teléfono de prueba', () => {
  it('coincidencia exacta => eligible', () => {
    expect(evaluateAgentEligibility(TEST_PHONE, config())).toBe('eligible');
  });

  it('cualquier otro teléfono => phone_not_allowed', () => {
    for (const otro of ['59170000001', '59162139118', '']) {
      expect(evaluateAgentEligibility(otro, config()), otro).toBe('phone_not_allowed');
    }
  });

  it('no hay coincidencia por prefijo ni por sufijo', () => {
    // Un `startsWith` o un `includes` dejarían pasar a clientes reales.
    for (const parecido of ['591621391', '5916213911900', '6213911', '159162139119']) {
      expect(evaluateAgentEligibility(parecido, config()), parecido).toBe('phone_not_allowed');
    }
  });

  it('sin teléfono configurado no se atiende a nadie', () => {
    expect(evaluateAgentEligibility(TEST_PHONE, config({ testPhone: null }))).toBe(
      'phone_not_allowed',
    );
    expect(evaluateAgentEligibility(TEST_PHONE, config({ testPhone: '' }))).toBe(
      'phone_not_allowed',
    );
  });
});
