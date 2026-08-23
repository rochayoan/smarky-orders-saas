import { describe, it, expect } from 'vitest';
import {
  PAYMENT_ACCEPTED_NOTICE_TEXT,
  sendPaymentAcceptedNotice,
  type AcceptedNoticeDeps,
  type AcceptedNoticeMemoryPort,
  type AcceptedNoticeSendPort,
} from './accepted-notice';

const TELEFONO = '59170000001';

function puertos(over: Partial<AcceptedNoticeDeps> = {}) {
  const enviados: Array<{ customerPhone: string; text: string }> = [];
  const recordados: unknown[] = [];

  const send: AcceptedNoticeSendPort = {
    async send(input) {
      enviados.push(input);
      return { ok: true, wamid: 'wamid.OUT_1' };
    },
  };
  const memory: AcceptedNoticeMemoryPort = {
    async record(input) {
      recordados.push(input);
    },
  };

  const deps: AcceptedNoticeDeps = {
    send,
    memory,
    clock: () => new Date('2026-08-22T16:00:00.000Z'),
    ...over,
  };

  return { deps, enviados, recordados };
}

describe('5D.9H — el texto', () => {
  it('K. es exactamente el acordado', () => {
    expect(PAYMENT_ACCEPTED_NOTICE_TEXT).toBe(
      'Pago confirmado ✅. Tu pedido está siendo preparado.',
    );
  });

  it('no interpola nada del pedido ni del cliente', () => {
    expect(PAYMENT_ACCEPTED_NOTICE_TEXT).not.toMatch(/\$\{|\{\{|%s/);
    // Ni nombre, ni monto, ni número de pedido, ni banco, ni referencia.
    expect(PAYMENT_ACCEPTED_NOTICE_TEXT).not.toMatch(/ORD-|Bs|\d|REF/);
  });

  it('este mensaje SÍ afirma el pago, y puede: lo confirmó una persona', () => {
    // Es la diferencia con el acuse de recepción de 5D.8, que no podía decirlo
    // porque en aquel momento nadie había mirado nada.
    expect(PAYMENT_ACCEPTED_NOTICE_TEXT).toContain('Pago confirmado');
  });
});

describe('5D.9H — el envío', () => {
  it('manda el texto exacto al teléfono que le dan', async () => {
    const { deps, enviados } = puertos();

    expect(await sendPaymentAcceptedNotice(TELEFONO, deps)).toBe('sent');
    expect(enviados).toEqual([
      { customerPhone: TELEFONO, text: PAYMENT_ACCEPTED_NOTICE_TEXT },
    ]);
  });

  it('no consulta ninguna pausa: detrás hay una persona que lo ordenó', async () => {
    // A diferencia del acuse de recepción, este mensaje NO se suprime por
    // takeover humano. La pausa impide que el agente hable solo; esto no es el
    // agente hablando solo.
    const { deps, enviados } = puertos();
    expect(Object.keys(deps)).not.toContain('pause');

    await sendPaymentAcceptedNotice(TELEFONO, deps);

    expect(enviados).toHaveLength(1);
  });

  it('un envío fallido devuelve `failed` y NO lanza', async () => {
    const { deps } = puertos({
      send: { async send() { return { ok: false, wamid: null }; } },
    });

    await expect(sendPaymentAcceptedNotice(TELEFONO, deps)).resolves.toBe('failed');
  });

  it('una excepción del transporte tampoco lanza', async () => {
    const { deps } = puertos({
      send: { async send() { throw new Error('Kapso 500'); } },
    });

    await expect(sendPaymentAcceptedNotice(TELEFONO, deps)).resolves.toBe('failed');
  });

  it('sin teléfono no hay a quién avisar', async () => {
    const { deps, enviados } = puertos();

    expect(await sendPaymentAcceptedNotice('   ', deps)).toBe('failed');
    expect(enviados).toEqual([]);
  });
});

describe('5D.9H — memoria conversacional', () => {
  it('H. un envío exitoso se persiste con la hora del servidor', async () => {
    const { deps, recordados } = puertos();

    await sendPaymentAcceptedNotice(TELEFONO, deps);

    expect(recordados).toEqual([
      {
        customerPhone: TELEFONO,
        providerMessageId: 'wamid.OUT_1',
        sentAt: '2026-08-22T16:00:00.000Z',
      },
    ]);
  });

  it('I. un envío FALLIDO no deja rastro en el historial', async () => {
    // Recordar un mensaje que el cliente nunca recibió le daría al agente una
    // conversación que no ocurrió.
    const { deps, recordados } = puertos({
      send: { async send() { return { ok: false, wamid: null }; } },
    });

    await sendPaymentAcceptedNotice(TELEFONO, deps);

    expect(recordados).toEqual([]);
  });

  it('si la memoria falla, el desenlace sigue siendo `sent`', async () => {
    const { deps } = puertos({
      memory: { async record() { throw new Error('insert falló'); } },
    });

    await expect(sendPaymentAcceptedNotice(TELEFONO, deps)).resolves.toBe('sent');
  });
});

describe('5D.9H — el actor', () => {
  it('el cableado persiste con actor=automation, nunca ai', async () => {
    // No lo generó un modelo: es una constante disparada por un clic humano.
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const service = readFileSync(fileURLToPath(new URL('./service.ts', import.meta.url)), 'utf8');
    // Acotado a ESTA fábrica: desde 5D.9K hay otra justo debajo, y un corte
    // hasta el final del archivo haría que estas aserciones miraran su código.
    const i = service.indexOf('export function createPaymentProofAcceptedNotice');
    const bloque = service.slice(i, service.indexOf('\nexport ', i + 1));

    expect(bloque).toContain("actor: 'automation'");
    expect(bloque).toContain("metadata: { action: 'payment_proof_accepted' }");
    expect(bloque).toContain("direction: 'outbound'");
    expect(bloque).toContain("role: 'assistant'");
    expect(bloque).toContain("contentType: 'text'");
    expect(bloque).not.toContain("actor: 'ai'");
  });
});
