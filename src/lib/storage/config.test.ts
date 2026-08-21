import { describe, it, expect } from 'vitest';
import {
  DEFAULT_PAYMENT_PROOF_RETENTION_DAYS,
  parsePaymentProofStorageConfig,
  paymentProofRetentionDays,
  R2_ACCOUNT_ID_PATTERN,
  STORAGE_NAMESPACE_PATTERN,
} from './config';

/** Un id de cuenta con la forma real: 32 hexadecimales. */
const CUENTA = 'd77f1e59818b5ed2ec009d1a9116b255';

function entorno(extra: Record<string, string | undefined> = {}) {
  return {
    R2_ACCOUNT_ID: CUENTA,
    R2_ACCESS_KEY_ID: 'clave-de-acceso',
    R2_SECRET_ACCESS_KEY: 'secreto',
    R2_BUCKET: 'payment-proofs',
    PAYMENT_PROOF_STORAGE_NAMESPACE: 'la-fija',
    PAYMENT_PROOF_RETENTION_DAYS: '30',
    ...extra,
  };
}

describe('parsePaymentProofStorageConfig', () => {
  it('resuelve una configuración completa', () => {
    const resultado = parsePaymentProofStorageConfig(entorno());

    expect(resultado.ok).toBe(true);
    if (!resultado.ok) return;
    expect(resultado.config.r2.accountId).toBe(CUENTA);
    expect(resultado.config.r2.bucket).toBe('payment-proofs');
    expect(resultado.config.namespace).toBe('la-fija');
    expect(resultado.config.retentionDays).toBe(30);
  });

  it('sin ninguna variable, informa de las cinco obligatorias', () => {
    const resultado = parsePaymentProofStorageConfig({});

    expect(resultado.ok).toBe(false);
    if (resultado.ok) return;
    expect(resultado.missing).toEqual(
      expect.arrayContaining([
        'R2_ACCOUNT_ID',
        'R2_ACCESS_KEY_ID',
        'R2_SECRET_ACCESS_KEY',
        'R2_BUCKET',
        'PAYMENT_PROOF_STORAGE_NAMESPACE',
      ]),
    );
    // La retención NO es obligatoria: tiene default.
    expect(resultado.missing).not.toContain('PAYMENT_PROOF_RETENTION_DAYS');
  });

  it('el error lleva NOMBRES, nunca valores: un secreto no puede filtrarse por ahí', () => {
    const resultado = parsePaymentProofStorageConfig(
      entorno({ R2_ACCOUNT_ID: 'no-es-un-id' }),
    );

    expect(resultado.ok).toBe(false);
    if (resultado.ok) return;
    const texto = JSON.stringify(resultado);
    expect(texto).toContain('R2_ACCOUNT_ID');
    expect(texto).not.toContain('secreto');
    expect(texto).not.toContain('clave-de-acceso');
    expect(texto).not.toContain('no-es-un-id');
  });

  it('la cadena vacía cuenta como ausente', () => {
    const resultado = parsePaymentProofStorageConfig(entorno({ R2_BUCKET: '' }));

    expect(resultado.ok).toBe(false);
    if (resultado.ok) return;
    expect(resultado.missing).toContain('R2_BUCKET');
  });

  describe('id de cuenta: acaba dentro de un hostname, así que se valida la forma', () => {
    const invalidos = [
      'evil.com',
      `${CUENTA}.evil.com`,
      `${CUENTA}/otra-cosa`,
      'D77F1E59818B5ED2EC009D1A9116B255', // mayúsculas
      'd77f1e59818b5ed2ec009d1a9116b25', // 31
      `${CUENTA}0`, // 33
    ];

    for (const valor of invalidos) {
      it(`rechaza ${JSON.stringify(valor)}`, () => {
        expect(R2_ACCOUNT_ID_PATTERN.test(valor)).toBe(false);
        const resultado = parsePaymentProofStorageConfig(entorno({ R2_ACCOUNT_ID: valor }));
        expect(resultado.ok).toBe(false);
        if (resultado.ok) return;
        expect(resultado.missing).toContain('R2_ACCOUNT_ID');
      });
    }
  });

  describe('namespace: misma forma que la constraint de 0017', () => {
    it('acepta los que la base de datos acepta', () => {
      for (const valor of ['la-fija', 'a', 'cliente2', 'a'.repeat(63)]) {
        expect(STORAGE_NAMESPACE_PATTERN.test(valor)).toBe(true);
        expect(parsePaymentProofStorageConfig(
          entorno({ PAYMENT_PROOF_STORAGE_NAMESPACE: valor }),
        ).ok).toBe(true);
      }
    });

    it('rechaza los que la base de datos rechazaría, ANTES de subir nada', () => {
      for (const valor of ['La-Fija', 'la_fija', '-la-fija', 'la fija', 'la/fija', 'a'.repeat(64)]) {
        expect(STORAGE_NAMESPACE_PATTERN.test(valor)).toBe(false);
        const resultado = parsePaymentProofStorageConfig(
          entorno({ PAYMENT_PROOF_STORAGE_NAMESPACE: valor }),
        );
        expect(resultado.ok).toBe(false);
        if (resultado.ok) continue;
        expect(resultado.missing).toContain('PAYMENT_PROOF_STORAGE_NAMESPACE');
      }
    });
  });

  it('rechaza un bucket con forma imposible', () => {
    for (const valor of ['Payment-Proofs', 'pp', 'payment_proofs', 'a'.repeat(64)]) {
      const resultado = parsePaymentProofStorageConfig(entorno({ R2_BUCKET: valor }));
      expect(resultado.ok, valor).toBe(false);
    }
  });
});

describe('paymentProofRetentionDays', () => {
  it('lee un entero dentro del rango', () => {
    expect(paymentProofRetentionDays('30')).toBe(30);
    expect(paymentProofRetentionDays(' 45 ')).toBe(45);
    expect(paymentProofRetentionDays('1')).toBe(1);
    expect(paymentProofRetentionDays('365')).toBe(365);
  });

  it('cae al default ante cualquier valor imposible, y NO lanza', () => {
    for (const valor of [undefined, null, '', '  ', 'treinta', '30d', '-1', '1.5', '0', '366', '99999']) {
      expect(paymentProofRetentionDays(valor)).toBe(DEFAULT_PAYMENT_PROOF_RETENTION_DAYS);
    }
  });

  it('fuera de rango cae al default en vez de recortarse', () => {
    // Honrar a medias un 9999 que casi seguro es un error de tecleo, y en
    // silencio, es peor que ignorarlo.
    expect(paymentProofRetentionDays('9999')).toBe(30);
  });

  it('una retención mal escrita no impide configurar el almacenamiento', () => {
    const resultado = parsePaymentProofStorageConfig(
      entorno({ PAYMENT_PROOF_RETENTION_DAYS: 'muchos' }),
    );

    expect(resultado.ok).toBe(true);
    if (!resultado.ok) return;
    expect(resultado.config.retentionDays).toBe(30);
  });
});
