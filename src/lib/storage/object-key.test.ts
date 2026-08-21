import { describe, it, expect } from 'vitest';
import { SUPPORTED_IMAGE_MIME_TYPES } from '@/lib/kapso/channel/image';
import {
  buildPaymentProofKey,
  isPaymentProofMime,
  PAYMENT_PROOF_MIME_EXTENSIONS,
  paymentProofExtension,
  STORAGE_KEY_PATTERN,
} from './object-key';

const PROOF = '8f3c2b1e-4d5a-4c7b-9e2f-1a3b5c7d9e4a';

function key(extra: Partial<Parameters<typeof buildPaymentProofKey>[0]> = {}) {
  return buildPaymentProofKey({
    namespace: 'la-fija',
    proofId: PROOF,
    createdAt: '2026-08-19T14:30:00.000Z',
    mimeType: 'application/pdf',
    ...extra,
  });
}

describe('buildPaymentProofKey', () => {
  it('construye la key con la forma acordada', () => {
    const resultado = key();

    expect(resultado.ok).toBe(true);
    if (!resultado.ok) return;
    expect(resultado.key).toBe(`la-fija/2026/08/${PROOF}.pdf`);
    expect(resultado.extension).toBe('pdf');
  });

  it('es DETERMINÍSTICA: la misma fila da la misma key siempre', () => {
    const a = key();
    const b = key();

    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.key).toBe(b.key);
  });

  it('el id va en la key, así que un comprobante no puede pisar el archivo de otro', () => {
    const otro = key({ proofId: '11111111-2222-4333-8444-555555555555' });

    expect(otro.ok).toBe(true);
    if (!otro.ok) return;
    expect(otro.key).not.toBe((key() as { key: string }).key);
  });

  describe('el mes sale de created_at en UTC', () => {
    it('una fecha de fin de mes en hora boliviana cae en el mes UTC', () => {
      // 31-08 a las 21:00 en Bolivia (UTC-4) es el 01-09 en UTC.
      const resultado = key({ createdAt: '2026-08-31T21:00:00.000-04:00' });

      expect(resultado.ok).toBe(true);
      if (!resultado.ok) return;
      expect(resultado.key).toBe(`la-fija/2026/09/${PROOF}.pdf`);
    });

    it('el mes se rellena a dos dígitos', () => {
      const resultado = key({ createdAt: '2026-01-05T00:00:00.000Z' });

      expect(resultado.ok).toBe(true);
      if (!resultado.ok) return;
      expect(resultado.key).toContain('/2026/01/');
    });

    it('acepta un Date igual que una cadena', () => {
      const desdeDate = key({ createdAt: new Date('2026-08-19T14:30:00.000Z') });
      const desdeTexto = key({ createdAt: '2026-08-19T14:30:00.000Z' });

      expect(desdeDate.ok && desdeTexto.ok).toBe(true);
      if (!desdeDate.ok || !desdeTexto.ok) return;
      expect(desdeDate.key).toBe(desdeTexto.key);
    });

    it('una fecha ilegible no produce key', () => {
      for (const valor of ['', 'ayer', '2026-13-45T00:00:00Z']) {
        expect(key({ createdAt: valor })).toEqual({ ok: false, error: 'invalid_input' });
      }
    });
  });

  describe('MIME', () => {
    it('mapea cada MIME admitido a su extensión', () => {
      expect(paymentProofExtension('image/jpeg')).toBe('jpg');
      expect(paymentProofExtension('image/png')).toBe('png');
      expect(paymentProofExtension('image/webp')).toBe('webp');
      expect(paymentProofExtension('image/gif')).toBe('gif');
      expect(paymentProofExtension('application/pdf')).toBe('pdf');
    });

    it('tolera parámetros y mayúsculas, que es como los manda el proveedor', () => {
      expect(paymentProofExtension('image/JPEG; charset=binary')).toBe('jpg');
      expect(isPaymentProofMime('Application/PDF')).toBe(true);
    });

    it('NO acepta image/jpg como alias silencioso: no es un MIME real', () => {
      expect(isPaymentProofMime('image/jpg')).toBe(false);
      expect(key({ mimeType: 'image/jpg' })).toEqual({ ok: false, error: 'unsupported_mime' });
    });

    it('rechaza lo que no es un comprobante', () => {
      for (const mime of ['image/svg+xml', 'text/html', 'application/zip', 'video/mp4', '', 'pdf']) {
        expect(isPaymentProofMime(mime), mime).toBe(false);
      }
    });

    it('cada imagen que el modelo puede mirar tiene extensión aquí', () => {
      // Las dos listas son decisiones SEPARADAS —una es qué se mira, otra qué se
      // guarda— pero hoy coinciden. Si alguien añade un formato para Vision, este
      // test lo obliga a decidir aquí también en vez de que se separen a
      // escondidas.
      for (const mime of SUPPORTED_IMAGE_MIME_TYPES) {
        expect(PAYMENT_PROOF_MIME_EXTENSIONS[mime], mime).toBeTruthy();
      }
    });
  });

  describe('entradas imposibles', () => {
    it('un namespace inválido no produce key', () => {
      for (const ns of ['La-Fija', 'la_fija', '', 'la/fija', '../otro']) {
        expect(key({ namespace: ns }), ns).toEqual({ ok: false, error: 'invalid_namespace' });
      }
    });

    it('un proofId que no es UUID no produce key', () => {
      for (const id of ['', 'no-es-uuid', '../../etc/passwd', `${PROOF}/x`]) {
        expect(key({ proofId: id }), id).toEqual({ ok: false, error: 'invalid_input' });
      }
    });
  });

  describe('la key cumple lo que exige la base de datos', () => {
    const casos = [
      { mimeType: 'image/jpeg' },
      { mimeType: 'image/png' },
      { mimeType: 'image/webp' },
      { mimeType: 'image/gif' },
      { mimeType: 'application/pdf' },
      { namespace: 'a' },
      { namespace: 'a'.repeat(63) },
    ];

    for (const caso of casos) {
      it(`${JSON.stringify(caso)} pasa las constraints de 0017`, () => {
        const resultado = key(caso);
        expect(resultado.ok).toBe(true);
        if (!resultado.ok) return;

        // payment_proofs_storage_key_format
        expect(STORAGE_KEY_PATTERN.test(resultado.key)).toBe(true);
        expect(resultado.key.length).toBeLessThanOrEqual(255);
        // payment_proofs_storage_key_is_not_a_url
        expect(resultado.key).not.toContain('://');
        // payment_proofs_storage_key_no_traversal
        expect(resultado.key).not.toContain('..');
        // payment_proofs_storage_key_under_namespace
        expect(resultado.key.startsWith(`${caso.namespace ?? 'la-fija'}/`)).toBe(true);
        // payment_proofs_storage_key_belongs_to_proof
        expect(resultado.key).toContain(`/${PROOF}.`);
      });
    }
  });
});
