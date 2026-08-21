import { describe, it, expect } from 'vitest';
import {
  CAPTURE_ERROR_CODES,
  isRetryableCaptureError,
  PaymentProofRetryableError,
} from './errors';

const TERMINALES = [
  'unsupported_mime',
  'too_large',
  'invalid_input',
  'object_conflict',
  'blocked_url',
  'unauthorized',
];

const REINTENTABLES = [
  'transient',
  'timeout',
  'unavailable',
  'invalid_response',
  'size_mismatch',
  'not_found',
];

describe('isRetryableCaptureError', () => {
  for (const code of TERMINALES) {
    it(`${code} es TERMINAL`, () => {
      expect(isRetryableCaptureError(code)).toBe(false);
    });
  }

  for (const code of REINTENTABLES) {
    it(`${code} es REINTENTABLE`, () => {
      expect(isRetryableCaptureError(code)).toBe(true);
    });
  }

  it('la matriz cubre TODOS los códigos declarados', () => {
    // Si alguien añade un código nuevo y no lo clasifica, este test lo caza.
    expect([...TERMINALES, ...REINTENTABLES].sort()).toEqual([...CAPTURE_ERROR_CODES].sort());
  });

  it('FAIL CLOSED ante lo desconocido: no se reintenta', () => {
    // Reintentar a ciegas algo cuya causa ignoramos es cómo se convierte un
    // fallo en un bucle.
    expect(isRetryableCaptureError('algo_que_nadie_declaro')).toBe(false);
    expect(isRetryableCaptureError('')).toBe(false);
    expect(isRetryableCaptureError(null)).toBe(false);
    expect(isRetryableCaptureError(undefined)).toBe(false);
  });

  it('unauthorized es terminal a propósito', () => {
    // Tres intentos en los primeros minutos no le dan tiempo a nadie a arreglar
    // un token, y una credencial mala falla para TODOS los comprobantes a la vez.
    // Recuperar esas filas necesita un re-drive operativo (5D.9).
    expect(isRetryableCaptureError('unauthorized')).toBe(false);
  });
});

describe('PaymentProofRetryableError', () => {
  it('el mensaje es SOLO el código, con prefijo reconocible', () => {
    // Acaba en `webhook_events.last_error`: lo que se lanza aquí se persiste.
    const error = new PaymentProofRetryableError('transient');

    expect(error.message).toBe('payment_proof_capture:transient');
    expect(error.code).toBe('transient');
  });

  it('no puede arrastrar nada que identifique a nadie', () => {
    const error = new PaymentProofRetryableError('timeout');
    const serializado = `${error.name} ${error.message}`;

    expect(serializado).not.toMatch(/\d{8,}/); // teléfonos, WAMID numéricos
    expect(serializado).not.toContain('http');
    expect(serializado).not.toContain('wamid');
  });
});
