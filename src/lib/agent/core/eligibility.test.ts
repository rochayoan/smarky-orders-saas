import { describe, it, expect } from 'vitest';
import {
  evaluateAgentEligibility,
  parseTestPhones,
  type AgentEligibilityConfig,
} from './eligibility';

/**
 * Puerta de elegibilidad (Fase 6D.2F.3).
 *
 * El despliegue está limitado a una lista CERRADA de teléfonos. Estos tests
 * existen para que ampliarla sea una decisión explícita y no un accidente:
 * cualquier relajación de la coincidencia exacta rompe algo aquí.
 */

const TEST_PHONE = '59162139119';
/** Segundo teléfono de prueba (17-08-2026). */
const SEGUNDO_PHONE = '59172654203';

function config(over: Partial<AgentEligibilityConfig> = {}): AgentEligibilityConfig {
  return { enabled: true, testPhones: [TEST_PHONE], hasApiKey: true, ...over };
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
    const apagado = config({ enabled: false, hasApiKey: false, testPhones: [] });
    expect(evaluateAgentEligibility(TEST_PHONE, apagado)).toBe('disabled');
  });
});

describe('eligibility — teléfonos de prueba', () => {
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

  it('sin teléfonos configurados no se atiende a nadie', () => {
    expect(evaluateAgentEligibility(TEST_PHONE, config({ testPhones: [] }))).toBe(
      'phone_not_allowed',
    );
  });

  // ── Allowlist de dos números (17-08-2026) ────────────────────────────────

  it('el PRIMER teléfono de la lista es elegible', () => {
    const dos = config({ testPhones: [TEST_PHONE, SEGUNDO_PHONE] });
    expect(evaluateAgentEligibility(TEST_PHONE, dos)).toBe('eligible');
  });

  it('el SEGUNDO teléfono de la lista es elegible', () => {
    const dos = config({ testPhones: [TEST_PHONE, SEGUNDO_PHONE] });
    expect(evaluateAgentEligibility(SEGUNDO_PHONE, dos)).toBe('eligible');
  });

  it('un tercer teléfono sigue rechazado aunque la lista tenga dos', () => {
    // Lo que la lista NO hace: abrirse. Sigue siendo un conjunto cerrado.
    const dos = config({ testPhones: [TEST_PHONE, SEGUNDO_PHONE] });
    expect(evaluateAgentEligibility('59170000001', dos)).toBe('phone_not_allowed');
  });
});

// ── Lectura de la allowlist desde el entorno ────────────────────────────────

describe('parseTestPhones — la forma CSV del entorno', () => {
  it('dos números separados por coma', () => {
    expect(parseTestPhones('59162139119,59172654203')).toEqual([TEST_PHONE, SEGUNDO_PHONE]);
  });

  it('los espacios alrededor de cada número no cuentan', () => {
    expect(parseTestPhones('  59162139119 ,  59172654203  ')).toEqual([
      TEST_PHONE,
      SEGUNDO_PHONE,
    ]);
  });

  it('las entradas vacías se ignoran: comas sueltas, finales o dobles', () => {
    expect(parseTestPhones('59162139119,,59172654203,')).toEqual([TEST_PHONE, SEGUNDO_PHONE]);
    expect(parseTestPhones(' , , ')).toEqual([]);
    expect(parseTestPhones(',')).toEqual([]);
  });

  it('normaliza al MISMO formato con el que llega el teléfono del cliente', () => {
    // Tal como se pega desde WhatsApp: con +, espacios y guiones.
    const permitidos = parseTestPhones('+591 62139119, +591 726-54203');

    expect(permitidos).toEqual([TEST_PHONE, SEGUNDO_PHONE]);
    // Y por tanto compara de verdad contra el entrante ya normalizado.
    const cfg = config({ testPhones: permitidos });
    expect(evaluateAgentEligibility(SEGUNDO_PHONE, cfg)).toBe('eligible');
  });

  it('lo que no deja dígitos se descarta, sin colarse como cadena vacía', () => {
    // Si `'abc'` sobreviviera como `''`, empataría con un teléfono ilegible.
    const permitidos = parseTestPhones('abc, 59162139119');

    expect(permitidos).toEqual([TEST_PHONE]);
    expect(evaluateAgentEligibility('', config({ testPhones: permitidos }))).toBe(
      'phone_not_allowed',
    );
  });

  it('no repite un número que venga dos veces', () => {
    expect(parseTestPhones('59162139119, +591 62139119')).toEqual([TEST_PHONE]);
  });

  it('un solo número sigue funcionando: es la forma de AI_TEST_PHONE', () => {
    // El respaldo de compatibilidad. `service.ts` pasa `AI_TEST_PHONE` por aquí
    // cuando `AI_TEST_PHONES` no está definida.
    expect(parseTestPhones('59162139119')).toEqual([TEST_PHONE]);
  });

  it('sin variables no se habilita a NADIE', () => {
    for (const vacio of [undefined, null, '']) {
      expect(parseTestPhones(vacio), String(vacio)).toEqual([]);
    }
    // Y la lista vacía significa nadie, jamás todos.
    expect(evaluateAgentEligibility(TEST_PHONE, config({ testPhones: parseTestPhones(null) }))).toBe(
      'phone_not_allowed',
    );
  });
});
