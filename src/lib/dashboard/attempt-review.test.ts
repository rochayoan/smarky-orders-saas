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
  /** Quién recibió el aviso de ACEPTACIÓN. */
  const avisos: string[] = [];
  /**
   * Quién recibió el de RECHAZO (5D.9K). Registros SEPARADOS a propósito: un
   * test que solo mirara «se avisó a alguien» no vería que salió el mensaje
   * contrario, que es el peor fallo posible de esta pieza.
   */
  const rechazos: string[] = [];

  const aviso = (registro: string[]) => async (phone: string) => {
    registro.push(phone);
    // Los puertos reales NUNCA lanzan; si uno lo hiciera, el fallo NO puede
    // deshacer una decisión ya escrita, y este doble lo comprueba.
    if (notify === 'throw') throw new Error('kapso caído');
    return notify as 'sent' | 'failed';
  };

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
          notifyAccepted: aviso(avisos),
          notifyRejected: aviso(rechazos),
        }),
  };

  return { deps, llamadas, avisos, rechazos };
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

  it('C. rechazar avisa por SU puerto, nunca por el de aceptación (5D.9K)', async () => {
    // Hasta 5D.9K rechazar era silencioso y este test afirmaba `avisos == []`.
    // El cliente se quedaba esperando una confirmación que no iba a llegar, con
    // un pedido vivo y un comprobante que nadie le iba a aceptar.
    //
    // Lo que NO cambió: el aviso sale solo si ESTE CAS ganó.
    const { deps, avisos, rechazos } = puertos(
      { outcome: 'won', customerPhone: TELEFONO, reviewedAt: AHORA },
      'sent',
    );

    const r = await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'rejected' }, deps);

    expect(rechazos).toEqual([TELEFONO]);
    // Y el de aceptación NO se disparó: son excluyentes por construcción.
    expect(avisos).toEqual([]);
    expect(r).toMatchObject({ ok: true, reviewStatus: 'rejected', notification: 'sent' });
  });

  it('C.2 · exactamente UNA vez: una decisión, un mensaje', async () => {
    const { deps, rechazos } = puertos(
      { outcome: 'won', customerPhone: TELEFONO, reviewedAt: AHORA },
      'sent',
    );

    await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'rejected' }, deps);

    expect(rechazos).toHaveLength(1);
  });

  it('C.3 · un `repeated` rechazado NO reenvía nada', async () => {
    // Doble clic en «Rechazar». El estado final vuelve a ser `rejected`, pero
    // este CAS no ganó: la señal para avisar es HABER GANADO, no el estado.
    const { deps, avisos, rechazos } = puertos(
      { outcome: 'repeated', reviewStatus: 'rejected', reviewedAt: ANTES },
      'sent',
    );

    const r = await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'rejected' }, deps);

    expect(rechazos).toEqual([]);
    expect(avisos).toEqual([]);
    expect(r).toMatchObject({ ok: true, repeated: true });
    expect(r).not.toHaveProperty('notification');
  });

  it('C.4 · conflict, not_found y already_settled no mandan nada', async () => {
    const fallos: AttemptDecideResult[] = [
      { outcome: 'conflict', reviewStatus: 'accepted' },
      { outcome: 'not_found' },
      { outcome: 'already_settled' },
    ];

    for (const rpc of fallos) {
      const { deps, avisos, rechazos } = puertos(rpc, 'sent');

      const r = await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'rejected' }, deps);

      expect(rechazos, rpc.outcome).toEqual([]);
      expect(avisos, rpc.outcome).toEqual([]);
      expect(r.ok, rpc.outcome).toBe(false);
    }
  });

  it('C.5 · si WhatsApp falla, el intento SIGUE rechazado', async () => {
    // La decisión financiera y el mensaje son dos hechos distintos. Un envío
    // caído no puede hacer que un rechazo parezca no haber ocurrido.
    const { deps, rechazos } = puertos(
      { outcome: 'won', customerPhone: TELEFONO, reviewedAt: AHORA },
      'failed',
    );

    const r = await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'rejected' }, deps);

    expect(rechazos).toEqual([TELEFONO]);
    expect(r).toEqual({
      ok: true,
      reviewStatus: 'rejected',
      reviewedAt: AHORA,
      repeated: false,
      notification: 'failed',
    });
  });

  it('C.6 · si el puerto LANZA, tampoco se revierte: se degrada a `failed`', async () => {
    // Los puertos reales devuelven `failed` en vez de lanzar. Si uno lanzara
    // —un `await` mal puesto dentro de la fábrica—, la excepción subiría hasta
    // la server action, que la traduciría a «no se pudo registrar la decisión».
    // Sería mentir: la decisión YA está escrita.
    const { deps } = puertos(
      { outcome: 'won', customerPhone: TELEFONO, reviewedAt: AHORA },
      'throw',
    );

    const r = await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'rejected' }, deps);

    expect(r).toMatchObject({ ok: true, reviewStatus: 'rejected', notification: 'failed' });
  });

  it('C.7 · sin `notifyRejected` cableado, rechazar sigue funcionando', async () => {
    // Es el comportamiento anterior a 5D.9K: el puerto es opcional.
    const { deps } = puertos({ outcome: 'won', customerPhone: TELEFONO, reviewedAt: AHORA });

    const r = await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'rejected' }, deps);

    expect(r).toMatchObject({ ok: true, reviewStatus: 'rejected', notification: undefined });
  });

  it('D. en un conflicto solo avisa quien ganó el CAS', async () => {
    const { deps, avisos, rechazos } = puertos(
      { outcome: 'conflict', reviewStatus: 'rejected' },
      'sent',
    );

    await reviewPaymentAttempt({ attemptId: ATTEMPT, decision: 'accepted' }, deps);

    expect(avisos).toEqual([]);
    // Ni el otro: perder el CAS no manda ningún mensaje, de ningún tipo.
    expect(rechazos).toEqual([]);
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
