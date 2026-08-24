import { describe, it, expect } from 'vitest';
import {
  canRetryWithoutReconciliation,
  classifyHttpStatus,
  classifySendFailure,
  requiresManualReview,
  CHECKOUT_ROUTE_MAX_DURATION_SECONDS,
  fitsInInvocationBudget,
  MAX_NETWORK_SENDS_PER_DELIVERY_DISPATCH,
  MAX_NETWORK_SENDS_PER_WORKER_RUN,
  NOTIFICATION_SEND_TIMEOUT_MS,
  CONFIRMATION_SEND_COST_MS,
  INVOCATION_SAFETY_MARGIN_MS,
  RESERVED_NON_NETWORK_MS,
  TELEGRAM_NOTICE_TIMEOUT_MS,
  invocationHeadroomMs,
  worstCaseInvocationMs,
} from './retry-policy';

describe('classifySendFailure — resultados desconocidos', () => {
  it('timeout, network_error e invalid_response requieren reconciliación', () => {
    expect(classifySendFailure('timeout')).toBe('pending_reconciliation');
    expect(classifySendFailure('network_error')).toBe('pending_reconciliation');
    expect(classifySendFailure('invalid_response')).toBe('pending_reconciliation');
  });

});

describe('classifySendFailure — fallback seguro', () => {
  it('un código desconocido exige revisión manual, nunca reintento automático', () => {
    expect(classifySendFailure('algo_nuevo')).toBe('manual_review');
    expect(classifySendFailure('kapso_explotó')).toBe('manual_review');
  });

  it('entrada incompleta o no textual -> manual_review', () => {
    expect(classifySendFailure('')).toBe('manual_review');
    expect(classifySendFailure('   ')).toBe('manual_review');
    expect(classifySendFailure(undefined as unknown as string)).toBe('manual_review');
    expect(classifySendFailure(null as unknown as string)).toBe('manual_review');
    expect(classifySendFailure({} as unknown as string)).toBe('manual_review');
  });

  it('ningún desconocido autoriza reintento automático', () => {
    for (const code of ['algo_nuevo', '', undefined as unknown as string]) {
      expect(canRetryWithoutReconciliation(classifySendFailure(code))).toBe(false);
      expect(requiresManualReview(classifySendFailure(code))).toBe(true);
    }
  });
});

describe('classifySendFailure — permanentes', () => {
  it('errores de datos o de nuestro código no se reintentan', () => {
    expect(classifySendFailure('invalid_phone')).toBe('permanent');
    expect(classifySendFailure('invalid_text')).toBe('permanent');
    expect(classifySendFailure('invalid_body_text')).toBe('permanent');
  });
});

describe('classifySendFailure — reintentables', () => {
  it('persistence_error es reintentable: no llegó a Kapso', () => {
    expect(classifySendFailure('persistence_error')).toBe('retryable');
  });
});

describe('classifySendFailure — http_error por status', () => {
  it('5xx es reintentable', () => {
    for (const status of [500, 502, 503, 504]) {
      expect(classifySendFailure('http_error', status)).toBe('retryable');
    }
  });

  it('409 requiere reconciliación', () => {
    expect(classifySendFailure('http_error', 409)).toBe('pending_reconciliation');
  });

  it('429 es reintentable tras reconciliar o esperar', () => {
    expect(classifySendFailure('http_error', 429)).toBe(
      'retryable_after_reconciliation_or_backoff',
    );
  });

  it('4xx distinto de 409/429 es permanente', () => {
    for (const status of [400, 401, 403, 404, 422]) {
      expect(classifySendFailure('http_error', status)).toBe('permanent');
    }
  });

  it('status ausente o inválido -> manual_review', () => {
    expect(classifySendFailure('http_error')).toBe('manual_review');
    expect(classifySendFailure('http_error', null)).toBe('manual_review');
    expect(classifyHttpStatus(Number.NaN)).toBe('manual_review');
    expect(classifyHttpStatus(1.5)).toBe('manual_review');
    expect(classifyHttpStatus(Infinity)).toBe('manual_review');
    expect(classifyHttpStatus('500' as unknown as number)).toBe('manual_review');
  });

  it('status fuera de 4xx/5xx es incoherente -> manual_review', () => {
    expect(classifyHttpStatus(200)).toBe('manual_review');
    expect(classifyHttpStatus(302)).toBe('manual_review');
    expect(classifyHttpStatus(600)).toBe('manual_review');
  });
});

describe('canRetryWithoutReconciliation', () => {
  it('solo la clase retryable permite reenviar sin comprobar antes', () => {
    expect(canRetryWithoutReconciliation('retryable')).toBe(true);
    expect(canRetryWithoutReconciliation('pending_reconciliation')).toBe(false);
    expect(canRetryWithoutReconciliation('retryable_after_reconciliation_or_backoff')).toBe(false);
    expect(canRetryWithoutReconciliation('permanent')).toBe(false);
    expect(canRetryWithoutReconciliation('manual_review')).toBe(false);
  });

  it('ningún fallo ambiguo permite reenvío directo', () => {
    for (const code of ['timeout', 'network_error', 'invalid_response']) {
      expect(canRetryWithoutReconciliation(classifySendFailure(code))).toBe(false);
    }
  });
});

describe('presupuesto de tiempo por invocación', () => {
  it('declara los valores acordados', () => {
    expect(CHECKOUT_ROUTE_MAX_DURATION_SECONDS).toBe(60);
    expect(NOTIFICATION_SEND_TIMEOUT_MS).toBe(20_000);
    expect(MAX_NETWORK_SENDS_PER_DELIVERY_DISPATCH).toBe(2);
    expect(MAX_NETWORK_SENDS_PER_WORKER_RUN).toBe(1);
  });

  it('un delivery con dos envíos de 20 s cabe en la invocación', () => {
    expect(
      fitsInInvocationBudget(
        MAX_NETWORK_SENDS_PER_DELIVERY_DISPATCH,
        NOTIFICATION_SEND_TIMEOUT_MS,
      ),
    ).toBe(true);
  });

  it('dos envíos de 30 s NO caben: por eso no se sube a 30_000', () => {
    expect(fitsInInvocationBudget(2, 30_000)).toBe(false);
  });

  it('el worker se limita a un envío de red por ejecución', () => {
    expect(fitsInInvocationBudget(MAX_NETWORK_SENDS_PER_WORKER_RUN, 20_000)).toBe(true);
    // Tres envíos de 20 s desbordan el presupuesto.
    expect(fitsInInvocationBudget(3, 20_000)).toBe(false);
  });

  it('reserva margen para Supabase dentro de la misma invocación', () => {
    // Sin reserva cabrían 3 × 20 s = 60 s exactos; con reserva, no.
    expect(fitsInInvocationBudget(3, 20_000, 60, 0)).toBe(true);
    expect(fitsInInvocationBudget(3, 20_000, 60, 10_000)).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 5D.9L.1 · EL PRESUPUESTO CON EL AVISO DE TELEGRAM DENTRO
//
// El aviso de 5D.9L corre DENTRO de la invocación que acaba de enviar el QR.
// Con el default de 10 s del transporte, el peor caso del worker se iba a ~65 s
// contra un maxDuration de 60. Estas pruebas fijan los números para que el
// próximo que mueva un timeout vea aquí la consecuencia.
// ═══════════════════════════════════════════════════════════════════════════

describe('5D.9L.1 — presupuesto con Telegram', () => {
  const MAX_DURATION_MS = CHECKOUT_ROUTE_MAX_DURATION_SECONDS * 1000;
  /** El worker se autoimpone este deadline dentro de la invocación (service.ts). */
  const WORKER_DEADLINE_MS = 55_000;

  it('el aviso tiene un timeout propio y explícito de 3 s', () => {
    expect(TELEGRAM_NOTICE_TIMEOUT_MS).toBe(3_000);
  });

  it('una confirmación cuesta el POST MÁS el aviso, no solo el POST', () => {
    expect(CONFIRMATION_SEND_COST_MS).toBe(NOTIFICATION_SEND_TIMEOUT_MS + TELEGRAM_NOTICE_TIMEOUT_MS);
    expect(CONFIRMATION_SEND_COST_MS).toBe(23_000);
  });

  it('los timeouts de Kapso y la reserva no se tocaron', () => {
    expect(NOTIFICATION_SEND_TIMEOUT_MS).toBe(20_000);
    expect(RESERVED_NON_NETWORK_MS).toBe(10_000);
  });

  it('PEOR CASO worker: el envío arranca lo más tarde posible y aún cabe', () => {
    // El gate autoriza el envío mientras remaining() >= CONFIRMATION_SEND_COST_MS,
    // así que el último instante en que puede arrancar es:
    const arranqueMasTardio = WORKER_DEADLINE_MS - CONFIRMATION_SEND_COST_MS; // 32 s
    expect(arranqueMasTardio).toBe(32_000);

    // Y termina POST + aviso después:
    const fin = arranqueMasTardio + NOTIFICATION_SEND_TIMEOUT_MS + TELEGRAM_NOTICE_TIMEOUT_MS;
    expect(fin).toBe(55_000);

    expect(invocationHeadroomMs(fin)).toBe(5_000);
    expect(invocationHeadroomMs(fin)).toBeGreaterThanOrEqual(INVOCATION_SAFETY_MARGIN_MS);
  });

  it('REGRESIÓN: con el default de 10 s del transporte, ese peor caso se pasaba', () => {
    const costeViejo = NOTIFICATION_SEND_TIMEOUT_MS + 10_000; // lo que había antes de 5D.9L.1
    const fin = (WORKER_DEADLINE_MS - costeViejo) + costeViejo + 10_000;
    expect(fin).toBeGreaterThan(MAX_DURATION_MS);
  });

  it('PEOR CASO delivery legacy: dos POST y UN aviso caben con holgura', () => {
    // confirmation (20 s) + aviso (3 s) + location_request (20 s) + reserva (10 s)
    const peor = worstCaseInvocationMs(
      MAX_NETWORK_SENDS_PER_DELIVERY_DISPATCH,
      NOTIFICATION_SEND_TIMEOUT_MS,
      TELEGRAM_NOTICE_TIMEOUT_MS,
    );
    expect(peor).toBe(53_000);
    expect(invocationHeadroomMs(peor)).toBe(7_000);
    expect(invocationHeadroomMs(peor)).toBeGreaterThanOrEqual(INVOCATION_SAFETY_MARGIN_MS);

    expect(
      fitsInInvocationBudget(
        MAX_NETWORK_SENDS_PER_DELIVERY_DISPATCH,
        NOTIFICATION_SEND_TIMEOUT_MS,
        CHECKOUT_ROUTE_MAX_DURATION_SECONDS,
        RESERVED_NON_NETWORK_MS,
        TELEGRAM_NOTICE_TIMEOUT_MS,
      ),
    ).toBe(true);
  });

  it('el aviso NO escala con los envíos: dos POST, un solo aviso', () => {
    // Si el aviso se sumara por envío, el mismo dispatch daría 56 s y solo 4 de
    // margen. El modelo lo cuenta aparte precisamente por eso.
    expect(worstCaseInvocationMs(2, 20_000, TELEGRAM_NOTICE_TIMEOUT_MS)).toBe(53_000);
    expect(worstCaseInvocationMs(2, 20_000, TELEGRAM_NOTICE_TIMEOUT_MS * 2)).toBe(56_000);
  });

  it('con el aviso de 10 s, el dispatch legacy quedaba SIN margen alguno', () => {
    // Cabía —justo—, y ese era el problema: 60 s exactos contra un maxDuration
    // de 60 s. `fitsInInvocationBudget` decía que sí; no quedaba ni un segundo
    // para que la función cerrara.
    const conAvisoLargo = worstCaseInvocationMs(2, NOTIFICATION_SEND_TIMEOUT_MS, 10_000);
    expect(conAvisoLargo).toBe(MAX_DURATION_MS);
    expect(invocationHeadroomMs(conAvisoLargo)).toBe(0);
    expect(invocationHeadroomMs(conAvisoLargo)).toBeLessThan(INVOCATION_SAFETY_MARGIN_MS);

    // Con 3 s hay 7 s de holgura: es la diferencia que introduce 5D.9L.1.
    const conAvisoCorto = worstCaseInvocationMs(2, NOTIFICATION_SEND_TIMEOUT_MS, TELEGRAM_NOTICE_TIMEOUT_MS);
    expect(invocationHeadroomMs(conAvisoCorto)).toBe(7_000);
  });

  it('sin aviso, el presupuesto es exactamente el de antes de 5D.9L', () => {
    expect(worstCaseInvocationMs(2, NOTIFICATION_SEND_TIMEOUT_MS)).toBe(50_000);
    expect(fitsInInvocationBudget(2, NOTIFICATION_SEND_TIMEOUT_MS)).toBe(true);
  });
});
