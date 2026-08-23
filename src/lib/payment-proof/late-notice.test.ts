import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  PAYMENT_PROOF_LATE_NOTICE_TEXT,
  paymentProofReply,
  sendPaymentProofLateNotice,
  type LateNoticeDeps,
} from './late-notice';
import { PAYMENT_PROOF_ACK_TEXT } from './ack';
import { LATE_NOTICE_SUPPRESSION_MS, type IntakeOutcome } from './intake';
import type { ProvenanceMessage } from '@/lib/kapso/channel/provenance';

/**
 * AVISO DE PAGO FUERA DE PLAZO (5D.9J).
 *
 * Dos cosas se prueban aquí, y la primera es la que pidió producto: que el
 * cliente reciba UN SOLO mensaje coherente. Nunca «vamos a preparar tu pedido»
 * seguido de «el plazo ya terminó».
 */

const TELEFONO = '59170000001';

function mensaje(over: Partial<ProvenanceMessage> = {}): ProvenanceMessage {
  return {
    customerPhone: TELEFONO,
    providerMessageId: 'wamid.LATE1',
    providerPhoneNumberId: 'pn-1',
    providerConversationId: null,
    contextMessageId: null,
    contentType: 'image',
    text: null,
    receivedAt: new Date('2026-08-23T18:00:00.000Z'),
    attachments: [],
    ...over,
  } as ProvenanceMessage;
}

function puertos(
  opciones: {
    pausada?: boolean | 'ilegible';
    envio?: 'ok' | 'fallo' | 'lanza';
    memoria?: 'ok' | 'lanza' | 'ausente';
  } = {},
) {
  const enviados: Array<{ customerPhone: string; text: string }> = [];
  const recordados: string[] = [];

  const deps: LateNoticeDeps = {
    pause:
      opciones.pausada === undefined
        ? null
        : {
            async isPaused() {
              if (opciones.pausada === 'ilegible') throw new Error('supabase caído');
              return opciones.pausada === true;
            },
          },
    send: {
      async send({ customerPhone, text }) {
        if (opciones.envio === 'lanza') throw new Error('kapso caído');
        enviados.push({ customerPhone, text });
        return opciones.envio === 'fallo'
          ? { ok: false, wamid: null }
          : { ok: true, wamid: 'wamid.OUT' };
      },
    },
    ...(opciones.memoria === 'ausente'
      ? {}
      : {
          memory: {
            async record({ customerPhone }) {
              if (opciones.memoria === 'lanza') throw new Error('memoria caída');
              recordados.push(customerPhone);
            },
          },
        }),
    clock: () => new Date('2026-08-23T18:00:01.000Z'),
  };

  return { deps, enviados, recordados };
}

/** Un desenlace de captura, con los dos campos que deciden la respuesta. */
function captura(over: Partial<Extract<IntakeOutcome, { result: 'captured' }>> = {}) {
  return {
    result: 'captured' as const,
    proofId: 'p-1',
    matchMethod: 'reply_to_qr',
    attemptId: null,
    routingException: null,
    notifyLate: false,
    notifyLateAttempt: false,
    ...over,
  };
}

// ── §4 · UN SOLO RESULTADO COHERENTE ───────────────────────────────────────

describe('5D.9J — qué se le contesta al cliente: una decisión, no dos', () => {
  it('una captura normal recibe el acuse de 5D.8, sin cambios', () => {
    expect(paymentProofReply(captura())).toBe('ack');
  });

  it('un pago tardío que TOCA avisar recibe el aviso, NO el acuse', () => {
    expect(
      paymentProofReply(captura({ routingException: 'expired_target', notifyLate: true })),
    ).toBe('expired_target_notice');
  });

  it('un pago tardío SUPRIMIDO no recibe nada: ni aviso ni acuse', () => {
    // Es la regla que pidió producto. Mandar el acuse normal aquí sería peor que
    // callar: le prometería al cliente lo contrario de lo que acaba de leer.
    expect(
      paymentProofReply(captura({ routingException: 'expired_target', notifyLate: false })),
    ).toBe('silent');
  });

  it('las otras tres excepciones SÍ reciben el acuse normal', () => {
    // No son de plazo, y en todas ellas «alguien lo va a verificar» es
    // exactamente lo que va a pasar.
    for (const motivo of ['signal_conflict', 'payment_already_accepted', 'closed_order'] as const) {
      expect(paymentProofReply(captura({ routingException: motivo })), motivo).toBe('ack');
    }
  });

  it('sin captura no hay mensaje: 5D.8 intacto', () => {
    const mudos: IntakeOutcome[] = [
      { result: 'skipped', reason: 'no_match' },
      { result: 'already_captured', proofId: 'p-1' },
      { result: 'failed', proofId: 'p-1', errorCode: 'download_failed', terminal: true },
      { result: 'lost_claim', proofId: 'p-1' },
    ];

    for (const m of mudos) expect(paymentProofReply(m), m.result).toBe('silent');
  });

  it('el texto tardío SUSTITUYE al acuse: no lo repite ni lo contradice', () => {
    // Empieza por «Recibimos tu comprobante» precisamente para poder
    // sustituirlo: dice todo lo que decía el acuse y además la verdad del plazo.
    expect(PAYMENT_PROOF_LATE_NOTICE_TEXT.startsWith('Recibimos tu comprobante')).toBe(true);
    expect(PAYMENT_PROOF_LATE_NOTICE_TEXT).not.toBe(PAYMENT_PROOF_ACK_TEXT);
    // Y NO promete que el pedido vaya a prepararse, que es lo que dice el acuse.
    expect(PAYMENT_PROOF_LATE_NOTICE_TEXT).not.toContain('preparar tu pedido.');
  });

  it('el texto es EXACTAMENTE el aprobado, palabra por palabra', () => {
    expect(PAYMENT_PROOF_LATE_NOTICE_TEXT).toBe(
      'Recibimos tu comprobante, pero el tiempo para completar este pedido ya terminó. ' +
        'En un momento verificaremos el caso. Si aún no realizaste el pago, vuelve a generar ' +
        'tu pedido para continuar.',
    );
  });

  it('sin interpolación: ni pedido, ni monto, ni plazo en horas', () => {
    expect(PAYMENT_PROOF_LATE_NOTICE_TEXT).not.toMatch(/\$\{|ORD-|Bs|\d+\s*h/);
  });
});

// ── §4 · ANTI-SPAM ─────────────────────────────────────────────────────────

describe('5D.9J — anti-spam: quién decide que toca avisar', () => {
  it('la decisión la toma la RPC bajo el lock, no este módulo', () => {
    // Es lo que impide que dos archivos tardíos simultáneos avisen los dos: en
    // TypeScript ambos leerían «no hay ninguno antes» y ambos dirían que sí.
    const rpc = readFileSync(
      fileURLToPath(new URL('../../../supabase/migrations/0022_payment_attempt_rpcs.sql', import.meta.url)),
      'utf8',
    );
    const claim = rpc.slice(rpc.indexOf('create function public.route_and_claim_payment_proof'));

    const lock = claim.indexOf('pg_advisory_xact_lock');
    const decision = claim.indexOf('v_notify_late := not exists');

    expect(lock).toBeGreaterThan(-1);
    expect(decision).toBeGreaterThan(lock);
    expect(claim.slice(decision, decision + 400)).toContain("routing_exception  = 'expired_target'");
  });

  it('la ventana de supresión es media hora y viaja a la RPC en segundos', () => {
    expect(LATE_NOTICE_SUPPRESSION_MS).toBe(30 * 60 * 1000);

    const repo = readFileSync(
      fileURLToPath(new URL('./repository.ts', import.meta.url)),
      'utf8',
    );
    expect(repo).toContain('p_late_notice_window_seconds');
  });

  it('SEGUNDO archivo tardío dentro de la supresión → ningún mensaje', () => {
    // La RPC devuelve `notifyLate: false` y la política manda callar. No se
    // sustituye por el acuse normal.
    expect(
      paymentProofReply(captura({ routingException: 'expired_target', notifyLate: false })),
    ).toBe('silent');
  });

  it('MISMO WAMID reentregado → ningún mensaje extra', () => {
    // `already_captured` no produce mensaje de ninguna clase: ahí vive toda la
    // idempotencia, sin columna ni tabla nueva.
    expect(paymentProofReply({ result: 'already_captured' })).toBe('silent');
  });

  it('DUPLICADO por sha → el acuse normal, jamás un segundo aviso tardío', () => {
    // Un duplicado hereda episodio y no lleva excepción, así que `notifyLate` es
    // falso por construcción: no puede disparar un aviso de plazo.
    expect(paymentProofReply(captura({ matchMethod: 'duplicate', attemptId: 'a-1' }))).toBe('ack');
  });
});

// ── ENVÍO ──────────────────────────────────────────────────────────────────

describe('5D.9J — el envío del aviso', () => {
  it('manda el texto aprobado al teléfono del mensaje', async () => {
    const { deps, enviados, recordados } = puertos();

    expect(await sendPaymentProofLateNotice(mensaje(), deps, 'expired_target')).toBe('sent');
    expect(enviados).toEqual([
      { customerPhone: TELEFONO, text: PAYMENT_PROOF_LATE_NOTICE_TEXT },
    ]);
    expect(recordados).toEqual([TELEFONO]);
  });

  it('respeta el takeover humano, igual que el acuse', async () => {
    // Lo dispara un mensaje del cliente y lo redacta el sistema por su cuenta.
    // Si hay una persona atendiendo esa conversación, callamos.
    const { deps, enviados } = puertos({ pausada: true });

    expect(await sendPaymentProofLateNotice(mensaje(), deps, 'expired_target')).toBe('skipped_paused');
    expect(enviados).toEqual([]);
  });

  it('si no se puede leer la pausa, NO se envía: fail-closed', async () => {
    const { deps, enviados } = puertos({ pausada: 'ilegible' });

    expect(await sendPaymentProofLateNotice(mensaje(), deps, 'expired_target')).toBe('skipped_pause_unreadable');
    expect(enviados).toEqual([]);
  });

  it('sin Agent Core cableado se envía: callar por una pieza opcional sería callar siempre', async () => {
    const { deps, enviados } = puertos();

    expect(deps.pause).toBeNull();
    expect(await sendPaymentProofLateNotice(mensaje(), deps, 'expired_target')).toBe('sent');
    expect(enviados).toHaveLength(1);
  });

  it('sin teléfono no hay a quién avisar', async () => {
    const { deps, enviados } = puertos();

    expect(await sendPaymentProofLateNotice(mensaje({ customerPhone: '' }), deps, 'expired_target')).toBe(
      'skipped_no_phone',
    );
    expect(enviados).toEqual([]);
  });
});

/**
 * ── §4 · UN ENVÍO FALLIDO NO REVIERTE NADA ─────────────────────────────────
 *
 * Cuando esto se ejecuta, el archivo YA está en R2 y la fila YA lleva su
 * `routing_exception`. Que WhatsApp esté caído deja al cliente sin enterarse; no
 * borra evidencia, no revierte routing y no cierra ningún intento.
 */
describe('5D.9J — el fallo de envío y la evidencia', () => {
  it('un envío rechazado devuelve `send_failed` y no lanza', async () => {
    const { deps } = puertos({ envio: 'fallo' });

    expect(await sendPaymentProofLateNotice(mensaje(), deps, 'expired_target')).toBe('send_failed');
  });

  it('una excepción del transporte tampoco lanza', async () => {
    const { deps } = puertos({ envio: 'lanza' });

    expect(await sendPaymentProofLateNotice(mensaje(), deps, 'expired_target')).toBe('send_failed');
  });

  it('el módulo NO tiene forma de tocar la evidencia: no recibe ese puerto', () => {
    // La garantía es estructural, no una promesa: aquí no entran ni repositorio,
    // ni storage, ni nada que pueda escribir en `payment_proofs`.
    //
    // Se mira el CÓDIGO sin comentarios: la documentación de este módulo explica
    // justamente por qué un envío fallido no revierte `routing_exception`, y
    // buscar la palabra en el fuente crudo encontraría la explicación y daría por
    // presente lo que se quiere probar ausente.
    const src = readFileSync(fileURLToPath(new URL('./late-notice.ts', import.meta.url)), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/^\s*\/\/.*$/gm, ' ');

    expect(src).not.toContain('repository');
    expect(src).not.toContain('payment_proofs');
    expect(src).not.toContain('supabase');
    expect(src).not.toContain('routing_exception');
    // Ni un solo import de runtime: el módulo solo importa un TIPO.
    expect([...src.matchAll(/^import /gm)]).toHaveLength(1);
    expect(src).toMatch(/^import type /m);
  });

  it('el webhook envuelve el envío en try/catch: un mensaje no reintenta el evento', async () => {
    const kapso = readFileSync(
      fileURLToPath(new URL('../webhook/kapso.ts', import.meta.url)),
      'utf8',
    );
    const bloque = kapso.slice(kapso.indexOf('const respuesta = paymentProofReply(captura)'));
    const hasta = bloque.slice(0, bloque.indexOf('const ctx = extractMessageContext'));

    expect(hasta).toContain('sendLateNotice(message, kind)');
    // Dos `try` y dos `catch`: uno por cada rama de mensaje.
    expect([...hasta.matchAll(/try \{/g)]).toHaveLength(2);
    expect([...hasta.matchAll(/\} catch \{/g)]).toHaveLength(2);
  });

  it('un fallo de memoria no convierte un mensaje entregado en un fallo', async () => {
    const { deps, enviados } = puertos({ memoria: 'lanza' });

    expect(await sendPaymentProofLateNotice(mensaje(), deps, 'expired_target')).toBe('sent');
    expect(enviados).toHaveLength(1);
  });

  it('solo se recuerda lo que el cliente REALMENTE recibió', async () => {
    const { deps, recordados } = puertos({ envio: 'fallo' });

    await sendPaymentProofLateNotice(mensaje(), deps, 'expired_target');

    expect(recordados).toEqual([]);
  });
});

describe('5D.9J — el aviso queda en el historial con su propia etiqueta', () => {
  it('`actor=automation` y un `action` distinto del acuse', () => {
    // Quien lea el historial dentro de un mes tiene que poder distinguir un
    // acuse normal de un aviso de plazo vencido.
    const service = readFileSync(
      fileURLToPath(new URL('./service.ts', import.meta.url)),
      'utf8',
    );
    const bloque = service.slice(service.indexOf('function lateNoticeMemoryPort'));

    expect(bloque).toContain("actor: 'automation'");
    expect(bloque).toContain('NOTICE_ACTION[kind]');
    expect(bloque).toContain('PAYMENT_PROOF_NOTICE_TEXT[kind]');
  });

  it('el log del servicio no filtra teléfono, WAMID ni texto', () => {
    const service = readFileSync(
      fileURLToPath(new URL('./service.ts', import.meta.url)),
      'utf8',
    );
    const bloque = service.slice(service.indexOf('export function createPaymentProofLateNotice'));

    expect(bloque).toContain(
      "log.info('payment_proof_late_notice', { result: outcome, kind })",
    );
    expect(bloque).not.toContain('customerPhone,');
  });
});
