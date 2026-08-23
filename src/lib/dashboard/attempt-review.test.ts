import { describe, it, expect } from 'vitest';
import {
  ATTEMPT_DECISIONS,
  ATTEMPT_ID_PATTERN,
  ATTEMPT_REVIEW_ERROR_TEXT,
  isAttemptDecision,
  reviewPaymentAttempt,
  type AttemptDecideResult,
  type AttemptReviewDeps,
} from './attempt-review';

/**
 * DECISIÓN HUMANA SOBRE UN INTENTO DE PAGO (5D.9J) — reglas puras.
 *
 * Sucede a `proof-review.test.ts`, que probaba el CAS sobre ARCHIVOS. Casi todo
 * lo de allí sigue siendo cierto y se vuelve a probar aquí sobre la unidad
 * nueva: la decisión se toma una vez, los efectos cuelgan de GANAR el CAS, una
 * repetición no vuelve a avisar, y un WhatsApp caído no revierte nada.
 *
 * Lo que NO se repite es lo que dejó de tener sentido: ya no existe
 * `unassigned`, porque un intento no puede existir sin pedido — `payment_
 * attempts.order_id` es NOT NULL. Aquella comprobación protegía de aceptar un
 * comprobante que no señalaba ningún pedido; ahora eso es imposible por
 * esquema, no por código.
 */

const ATTEMPT = '11111111-2222-4333-8444-555555555555';
const TELEFONO = '59170000001';
const AHORA = '2026-08-23T18:00:00.000Z';
const ANTES = '2026-08-23T17:00:00.000Z';

function puertos(rpc: AttemptDecideResult, notify?: 'sent' | 'failed' | 'throw') {
  const llamadas: Array<{ attemptId: string; decision: string; reviewedAt: string }> = [];
  const avisos: string[] = [];

  const deps: AttemptReviewDeps = {
    port: {
      async decide(input) {
        llamadas.push(input);
        return rpc;
      },
    },
    clock: () => new Date(AHORA),
    ...(notify === undefined
      ? {}
      : {
          async notifyAccepted(phone: string) {
            avisos.push(phone);
            // El puerto real NUNCA lanza; si lanzara, el fallo NO puede deshacer
            // un pago ya aceptado, y este doble lo comprueba.
            if (notify === 'throw') throw new Error('kapso caído');
            return notify;
          },
        }),
  };

  return { deps, llamadas, avisos };
}

describe('5D.9J — el dominio de la decisión', () => {
  it('solo existen dos decisiones, y `pending_review` no es una de ellas', () => {
    expect([...ATTEMPT_DECISIONS]).toEqual(['accepted', 'rejected']);
    expect(isAttemptDecision('pending_review')).toBe(false);
  });

  it('rechaza cualquier otra cosa que llegue del navegador', () => {
    for (const malo of ['', 'ACCEPTED', 'ok', null, 1, {}, undefined]) {
      expect(isAttemptDecision(malo), String(malo)).toBe(false);
    }
  });

  it('el attemptId es un handle con forma fija: sin inyección ni rutas', () => {
    expect(ATTEMPT_ID_PATTERN.test(ATTEMPT)).toBe(true);
    for (const malo of ['', 'x', `${ATTEMPT}' or '1'='1`, '../../secreto', `${ATTEMPT} `]) {
      expect(ATTEMPT_ID_PATTERN.test(malo), malo).toBe(false);
    }
  });
});

describe('5D.9J — la decisión se toma una vez', () => {
  it('pendiente → aceptado', async () => {
    const { deps, llamadas } = puertos({
      outcome: 'won',
      customerPhone: TELEFONO,
      reviewedAt: AHORA,
    });

    const r = await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'accepted' }, deps);

    expect(r).toEqual({
      ok: true,
      reviewStatus: 'accepted',
      reviewedAt: AHORA,
      repeated: false,
      notification: undefined,
    });
    expect(llamadas).toEqual([{ attemptId: ATTEMPT, decision: 'accepted', reviewedAt: AHORA }]);
  });

  it('pendiente → rechazado', async () => {
    const { deps } = puertos({ outcome: 'won', customerPhone: TELEFONO, reviewedAt: AHORA });

    const r = await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'rejected' }, deps);

    expect(r).toMatchObject({ ok: true, reviewStatus: 'rejected', repeated: false });
  });

  it('la fecha la pone el SERVIDOR, no quien llama', async () => {
    // El navegador no propone la hora de una decisión de dinero.
    const { deps, llamadas } = puertos({
      outcome: 'won',
      customerPhone: TELEFONO,
      reviewedAt: AHORA,
    });

    await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'accepted' }, deps);

    expect(llamadas[0].reviewedAt).toBe(AHORA);
  });

  it('una sola llamada a la RPC: no se lee antes para «validar»', async () => {
    // Leer antes abriría una ventana entre la comprobación y la escritura en la
    // que la otra persona decide — exactamente la carrera que el CAS cierra.
    const { deps, llamadas } = puertos({ outcome: 'conflict', reviewStatus: 'accepted' });

    await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'rejected' }, deps);

    expect(llamadas).toHaveLength(1);
  });
});

describe('5D.9J — repetir la misma decisión es idempotente, no un error', () => {
  it('un doble clic devuelve ok con `repeated`', async () => {
    const { deps } = puertos({ outcome: 'repeated', reviewStatus: 'accepted', reviewedAt: ANTES });

    const r = await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'accepted' }, deps);

    expect(r).toEqual({ ok: true, reviewStatus: 'accepted', reviewedAt: ANTES, repeated: true });
  });

  it('la respuesta repetida lleva la fecha REAL de la decisión, no la de ahora', async () => {
    const { deps } = puertos({ outcome: 'repeated', reviewStatus: 'accepted', reviewedAt: ANTES });

    const r = await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'accepted' }, deps);

    expect(r).toMatchObject({ reviewedAt: ANTES });
    expect(r).not.toMatchObject({ reviewedAt: AHORA });
  });
});

describe('5D.9J — dos personas, un intento', () => {
  it('quien pierde recibe conflict con el estado que quedó de verdad', async () => {
    const { deps } = puertos({ outcome: 'conflict', reviewStatus: 'accepted' });

    const r = await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'rejected' }, deps);

    expect(r).toEqual({ ok: false, reason: 'conflict', current: 'accepted' });
  });

  it('un intento inexistente es `not_found`, no un conflicto', async () => {
    const { deps } = puertos({ outcome: 'not_found' });

    const r = await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'accepted' }, deps);

    expect(r).toEqual({ ok: false, reason: 'not_found', current: null });
  });

  it('un 23505 del índice vivo sale TIPADO, nunca como 500 genérico', async () => {
    // Hoy es imposible —`pending_review → accepted` mantiene la fila dentro del
    // predicado con la misma clave— y se modela igualmente: un invariante que
    // hoy se demuestra imposible no debe convertirse mañana en un error opaco
    // si alguien cambia el índice.
    const { deps } = puertos({ outcome: 'already_settled' });

    const r = await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'accepted' }, deps);

    expect(r).toEqual({ ok: false, reason: 'already_settled', current: null });
  });
});

describe('5D.9J — el aviso al cliente sale con el CAS ganador, y solo entonces', () => {
  it('A. pendiente → aceptado avisa exactamente una vez', async () => {
    const { deps, avisos } = puertos(
      { outcome: 'won', customerPhone: TELEFONO, reviewedAt: AHORA },
      'sent',
    );

    const r = await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'accepted' }, deps);

    expect(avisos).toEqual([TELEFONO]);
    expect(r).toMatchObject({ ok: true, notification: 'sent' });
  });

  it('B. repetir `accepted` NO manda un segundo WhatsApp', async () => {
    // La señal es HABER GANADO, no que el estado final sea `accepted`. Es lo
    // que impide que un doble clic mande dos mensajes.
    const { deps, avisos } = puertos(
      { outcome: 'repeated', reviewStatus: 'accepted', reviewedAt: ANTES },
      'sent',
    );

    const r = await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'accepted' }, deps);

    expect(avisos).toEqual([]);
    expect(r).toMatchObject({ ok: true, repeated: true });
    expect(r).not.toHaveProperty('notification', 'sent');
  });

  it('C. rechazar no avisa a nadie', async () => {
    // El mensaje automático de rechazo es 9J.4. Dejarlo fuera no afecta a la
    // integridad: el estado cambia y la ranura del índice vivo se libera.
    const { deps, avisos } = puertos(
      { outcome: 'won', customerPhone: TELEFONO, reviewedAt: AHORA },
      'sent',
    );

    await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'rejected' }, deps);

    expect(avisos).toEqual([]);
  });

  it('D. en un conflicto solo avisa quien ganó el CAS', async () => {
    const { deps, avisos } = puertos({ outcome: 'conflict', reviewStatus: 'rejected' }, 'sent');

    await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'accepted' }, deps);

    expect(avisos).toEqual([]);
  });

  it('G. si WhatsApp falla, el pago SIGUE aceptado', async () => {
    // El desenlace va SEPARADO de `ok` a propósito: la decisión financiera y el
    // mensaje son dos hechos distintos, y un envío caído no puede hacer que un
    // pago confirmado parezca no confirmado.
    const { deps, avisos } = puertos(
      { outcome: 'won', customerPhone: TELEFONO, reviewedAt: AHORA },
      'failed',
    );

    const r = await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'accepted' }, deps);

    expect(avisos).toEqual([TELEFONO]);
    expect(r).toEqual({
      ok: true,
      reviewStatus: 'accepted',
      reviewedAt: AHORA,
      repeated: false,
      notification: 'failed',
    });
  });

  it('el teléfono sale de la fila que el CAS ganó, no de quien llama', async () => {
    // Leerlo aparte abriría una ventana en la que el destinatario podría no ser
    // el de la decisión que se acaba de tomar.
    const { deps, avisos } = puertos(
      { outcome: 'won', customerPhone: '59188888888', reviewedAt: AHORA },
      'sent',
    );

    await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'accepted' }, deps);

    expect(avisos).toEqual(['59188888888']);
  });

  it('sin notificador cableado la decisión funciona igual', async () => {
    const { deps } = puertos({ outcome: 'won', customerPhone: TELEFONO, reviewedAt: AHORA });

    const r = await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'accepted' }, deps);

    expect(r).toMatchObject({ ok: true, reviewStatus: 'accepted' });
  });
});

describe('5D.9J — lo que NO sale hacia el navegador', () => {
  it('el desenlace nunca lleva el teléfono', async () => {
    // Es una función y no un dato de salida a propósito: así el teléfono no
    // puede acabar en el navegador por un descuido de serialización.
    const { deps } = puertos(
      { outcome: 'won', customerPhone: TELEFONO, reviewedAt: AHORA },
      'sent',
    );

    const r = await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'accepted' }, deps);

    expect(JSON.stringify(r)).not.toContain(TELEFONO);
    expect(JSON.stringify(r)).not.toContain('customerPhone');
  });

  it('ningún mensaje de error filtra SQL, tabla ni columna', () => {
    for (const [clave, texto] of Object.entries(ATTEMPT_REVIEW_ERROR_TEXT)) {
      expect(texto, clave).not.toMatch(
        /payment_attempts|payment_proofs|review_status|select|rpc|23505/i,
      );
      expect(texto.length, clave).toBeGreaterThan(0);
    }
  });
});
