import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  PAYMENT_REJECTED_NOTICE_TEXT,
  sendPaymentRejectedNotice,
  type RejectedNoticeDeps,
  type RejectedNoticeMemoryPort,
  type RejectedNoticeSendPort,
} from './rejected-notice';
import { PAYMENT_ACCEPTED_NOTICE_TEXT } from './accepted-notice';

/**
 * AVISO DE PAGO RECHAZADO (5D.9K).
 *
 * Hasta aquí, rechazar un pago era una decisión silenciosa: el episodio pasaba
 * a `rejected`, la ranura del índice vivo quedaba libre y el cliente no se
 * enteraba de nada. Se quedaba esperando una confirmación que no iba a llegar,
 * con un pedido que sí seguía vivo y un comprobante que nadie le iba a aceptar.
 *
 * Este módulo cierra ese silencio. Lo que se prueba aquí es que lo cierra sin
 * poner en riesgo la decisión financiera que ya está escrita.
 */

const TELEFONO = '59170000001';

function puertos(over: Partial<RejectedNoticeDeps> = {}) {
  const enviados: Array<{ customerPhone: string; text: string }> = [];
  const recordados: unknown[] = [];

  const send: RejectedNoticeSendPort = {
    async send(input) {
      enviados.push(input);
      return { ok: true, wamid: 'wamid.OUT_1' };
    },
  };
  const memory: RejectedNoticeMemoryPort = {
    async record(input) {
      recordados.push(input);
    },
  };

  const deps: RejectedNoticeDeps = {
    send,
    memory,
    clock: () => new Date('2026-08-23T16:00:00.000Z'),
    ...over,
  };

  return { deps, enviados, recordados };
}

describe('5D.9K — el texto', () => {
  it('es exactamente el aprobado', () => {
    expect(PAYMENT_REJECTED_NOTICE_TEXT).toBe(
      'No pudimos confirmar el pago con el comprobante enviado. Por favor, verifica que ' +
        'corresponda a este pedido y envía un nuevo comprobante respondiendo al mismo QR. ' +
        'No necesitas crear otro pedido.',
    );
  });

  it('no interpola nada del pedido ni del cliente', () => {
    expect(PAYMENT_REJECTED_NOTICE_TEXT).not.toMatch(/\$\{|\{\{|%s/);
    expect(PAYMENT_REJECTED_NOTICE_TEXT).not.toMatch(/ORD-|Bs|\d|REF/);
  });

  it('no da un motivo: nadie lo escribió, así que inventarlo sería mentir', () => {
    // El panel ofrece un botón, no un formulario. Cualquier causa concreta que
    // dijéramos aquí sería una suposición nuestra presentada como un hecho.
    expect(PAYMENT_REJECTED_NOTICE_TEXT).not.toMatch(
      /monto|banco|fecha|ilegible|incorrect|no coincide/i,
    );
  });

  it('dice qué hacer y que el pedido NO se pierde', () => {
    // Las dos cosas que el cliente necesita para no crear un pedido duplicado.
    expect(PAYMENT_REJECTED_NOTICE_TEXT).toContain('respondiendo al mismo QR');
    expect(PAYMENT_REJECTED_NOTICE_TEXT).toContain('No necesitas crear otro pedido');
  });

  it('es distinto del de aceptación, y no se parece', () => {
    expect(PAYMENT_REJECTED_NOTICE_TEXT).not.toBe(PAYMENT_ACCEPTED_NOTICE_TEXT);
    // No puede afirmar el pago: es justo lo contrario de lo que ocurrió.
    expect(PAYMENT_REJECTED_NOTICE_TEXT).not.toContain('Pago confirmado');
  });
});

describe('5D.9K — el envío', () => {
  it('manda el texto exacto al teléfono que le dan', async () => {
    const { deps, enviados } = puertos();

    expect(await sendPaymentRejectedNotice(TELEFONO, deps)).toBe('sent');
    expect(enviados).toEqual([{ customerPhone: TELEFONO, text: PAYMENT_REJECTED_NOTICE_TEXT }]);
  });

  it('no consulta ninguna pausa: detrás hay una persona que lo ordenó', async () => {
    // Igual que el de aceptación. Suprimirlo por takeover humano sería
    // desobedecer a quien pulsó el botón.
    const { deps, enviados } = puertos();
    expect(Object.keys(deps)).not.toContain('pause');

    await sendPaymentRejectedNotice(TELEFONO, deps);

    expect(enviados).toHaveLength(1);
  });

  it('el módulo NO tiene forma de tocar el episodio: no recibe ese puerto', () => {
    // Estructural, no una promesa. Cuando esto corre, el rechazo YA está en la
    // base; aquí no entra ni repositorio, ni Supabase, ni la RPC de decisión.
    const src = readFileSync(
      fileURLToPath(new URL('./rejected-notice.ts', import.meta.url)),
      'utf8',
    )
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/^\s*\/\/.*$/gm, ' ');

    expect(src).not.toContain('repository');
    expect(src).not.toContain('supabase');
    expect(src).not.toContain('payment_attempts');
    expect(src).not.toContain('decide_payment_attempt');
    // Ni un solo import: el módulo es autónomo.
    expect([...src.matchAll(/^import /gm)]).toHaveLength(0);
  });

  it('un envío fallido devuelve `failed` y NO lanza', async () => {
    const { deps } = puertos({
      send: {
        async send() {
          return { ok: false, wamid: null };
        },
      },
    });

    await expect(sendPaymentRejectedNotice(TELEFONO, deps)).resolves.toBe('failed');
  });

  it('una excepción del transporte tampoco lanza', async () => {
    const { deps } = puertos({
      send: {
        async send() {
          throw new Error('Kapso 500');
        },
      },
    });

    await expect(sendPaymentRejectedNotice(TELEFONO, deps)).resolves.toBe('failed');
  });

  it('sin teléfono no hay a quién avisar', async () => {
    const { deps, enviados } = puertos();

    expect(await sendPaymentRejectedNotice('   ', deps)).toBe('failed');
    expect(enviados).toEqual([]);
  });
});

describe('5D.9K — memoria conversacional', () => {
  it('un envío exitoso se persiste con la hora del servidor', async () => {
    const { deps, recordados } = puertos();

    await sendPaymentRejectedNotice(TELEFONO, deps);

    expect(recordados).toEqual([
      {
        customerPhone: TELEFONO,
        providerMessageId: 'wamid.OUT_1',
        sentAt: '2026-08-23T16:00:00.000Z',
      },
    ]);
  });

  it('un envío FALLIDO no deja rastro en el historial', async () => {
    // Recordarlo le haría creer al agente que ya le explicamos al cliente por
    // qué debe reenviar el comprobante — y el cliente no ha leído nada.
    const { deps, recordados } = puertos({
      send: {
        async send() {
          return { ok: false, wamid: null };
        },
      },
    });

    await sendPaymentRejectedNotice(TELEFONO, deps);

    expect(recordados).toEqual([]);
  });

  it('si la memoria falla, el desenlace sigue siendo `sent`', async () => {
    const { deps } = puertos({
      memory: {
        async record() {
          throw new Error('insert falló');
        },
      },
    });

    await expect(sendPaymentRejectedNotice(TELEFONO, deps)).resolves.toBe('sent');
  });
});


/**
 * El cuerpo de UNA fábrica, acotado.
 *
 * Cortar «desde el nombre hasta el final del archivo» haría que estas
 * comprobaciones vieran también las fábricas siguientes —y una aserción
 * `not.toContain` pasaría o fallaría por código de otra función—. El corte
 * termina en la siguiente declaración de nivel superior.
 */
function fabrica(src: string, nombre: string): string {
  const i = src.indexOf(`export function ${nombre}`);
  if (i === -1) throw new Error(`no se encontró ${nombre}`);
  const j = src.indexOf('\nexport ', i + 1);
  return j === -1 ? src.slice(i) : src.slice(i, j);
}

describe('5D.9K — el actor y la etiqueta del historial', () => {
  const service = readFileSync(fileURLToPath(new URL('./service.ts', import.meta.url)), 'utf8');
  const bloque = fabrica(service, 'createPaymentProofRejectedNotice');

  it('persiste con actor=automation, nunca ai', () => {
    // No lo generó un modelo: es una constante disparada por un clic humano.
    expect(bloque).toContain("actor: 'automation'");
    expect(bloque).toContain("direction: 'outbound'");
    expect(bloque).toContain("role: 'assistant'");
    expect(bloque).toContain("contentType: 'text'");
    expect(bloque).not.toContain("actor: 'ai'");
  });

  it('tiene `action` propio, distinto del de aceptación', () => {
    // Quien lea la conversación dentro de un mes tiene que poder distinguir
    // «le confirmamos el pago» de «le pedimos que reenviara el comprobante».
    expect(bloque).toContain("metadata: { action: 'payment_proof_rejected' }");
    expect(bloque).not.toContain("action: 'payment_proof_accepted'");
  });

  it('manda el texto de rechazo, no el de aceptación', () => {
    expect(bloque).toContain('PAYMENT_REJECTED_NOTICE_TEXT');
    expect(bloque).not.toContain('PAYMENT_ACCEPTED_NOTICE_TEXT');
  });

  it('el log no filtra teléfono, WAMID ni texto', () => {
    expect(bloque).toContain("log.info('payment_proof_rejected_notice', { result: outcome })");
    expect(bloque).not.toContain('customerPhone,\n        text');
  });

  it('no consulta la pausa ni toca el pedido', () => {
    expect(bloque).not.toContain('pausePort');
    expect(bloque).not.toContain('orders');
    expect(bloque).not.toContain('order_notifications');
  });
});
