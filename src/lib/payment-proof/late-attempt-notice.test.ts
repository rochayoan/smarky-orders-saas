import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  QR_AUTO_MATCH_WINDOW_MS,
  resolveAssociation,
  type AssociationInput,
  type OrderCandidate,
} from './association';
import {
  PAYMENT_PROOF_LATE_ATTEMPT_NOTICE_TEXT,
  PAYMENT_PROOF_LATE_NOTICE_TEXT,
  PAYMENT_PROOF_NOTICE_TEXT,
  paymentProofReply,
  sendPaymentProofLateNotice,
  type LateNoticeDeps,
  type PaymentProofNoticeKind,
} from './late-notice';

/**
 * EL PAGO TARDÍO CON EPISODIO (5D.9J.1).
 *
 * ── El bug que este archivo existe para que no vuelva ───────────────────────
 *
 * La regla congelada dice que una respuesta EXACTA al QR pasadas las 4 h abre
 * `payment_attempt` con `opened_as='late'` y avisa al cliente. La primera mitad
 * funcionaba; la segunda no existía.
 *
 * El motivo era que las dos mitades viajaban por columnas distintas y nadie las
 * había cruzado nunca:
 *
 *     opened_as = 'late'          lo decide `aperturaDe`, en TypeScript
 *     notify_late                 lo decide un `if` de la RPC sobre
 *                                 `routing_exception = 'expired_target'`
 *
 * Y la rama de respuesta exacta NUNCA produce `expired_target` —sus tres únicas
 * salidas son `payment_already_accepted`, `closed_order` y `null`—, así que el
 * `if` no se activaba jamás y el cliente recibía el acuse normal: «enseguida
 * verificamos el pago para comenzar a preparar tu pedido», sobre un pedido cuyo
 * plazo había vencido.
 *
 * Ningún test lo veía porque los 26 casos del aviso tardío entraban todos por
 * `expired_target`, y ninguno mencionaba `opened_as`. El hueco no estaba en el
 * código: estaba entre dos archivos que nadie leía a la vez.
 *
 * ── Por qué NO se arregló reutilizando el texto ────────────────────────────
 *
 * Son dos dominios, no dos variantes:
 *
 *     expired_target   NO hay episodio · el pedido ya no se puede completar
 *                      → «vuelve a generar tu pedido»
 *
 *     late attempt     SÍ hay episodio · el pago está en revisión
 *                      → «no necesitas volver a generar el pedido por ahora»
 *
 * Mandar el primero en la situación del segundo le diría a alguien cuyo pago ya
 * está en la cola que rehaga el pedido — y si lo hace, acabamos con dos pedidos
 * y un solo pago.
 */

const TELEFONO = '59171234567';
const AHORA = new Date('2026-08-21T18:00:00.000Z');
const WAMID_QR = 'wamid.QR_DEL_PEDIDO_A';
const HORA = 60 * 60 * 1000;

function pedido(over: Partial<OrderCandidate> = {}): OrderCandidate {
  return {
    orderId: 'order-a',
    customerPhone: TELEFONO,
    paymentMethod: 'qr',
    status: 'confirmed',
    confirmationExternalMessageId: WAMID_QR,
    confirmationSentAt: new Date(AHORA.getTime() - HORA),
    hasAcceptedProof: false,
    ...over,
  };
}

function entrada(over: Partial<AssociationInput> = {}): AssociationInput {
  return {
    customerPhone: TELEFONO,
    contextMessageId: null,
    receivedAt: AHORA,
    orders: [pedido()],
    ...over,
  };
}

/** Un pedido cuyo QR se envió hace `horas`. */
const pedidoDeHace = (horas: number, over: Partial<OrderCandidate> = {}) =>
  pedido({ confirmationSentAt: new Date(AHORA.getTime() - horas * HORA), ...over });

/**
 * MODELO de lo que hace la RPC con el episodio, para poder encadenar la
 * decisión completa en un test puro.
 *
 * No sustituye a la RPC: es el mismo contrato escrito dos veces, y por eso la
 * última sección de este archivo comprueba contra el SQL que sigue diciendo lo
 * mismo. La prueba de verdad —bajo lock, con transacciones concurrentes— vive
 * en `evals/payment-attempts-concurrency.eval.ts`.
 */
function rpc(input: {
  openedAs: 'normal' | 'late' | null;
  /** ¿Había ya un episodio vivo en el pedido? */
  episodioVivo?: boolean;
  duplicado?: boolean;
  routingException?: string | null;
}) {
  const hayEpisodio =
    (input.routingException ?? null) === null && input.openedAs !== null;
  // Solo la rama que INSERTA pone la bandera. Duplicado, `attached`, excepción
  // y reentrega la dejan en su default.
  const abrio = hayEpisodio && !input.episodioVivo && !input.duplicado;
  return {
    result: 'captured' as const,
    proofId: 'p-1',
    matchMethod: input.duplicado ? 'duplicate' : 'reply_to_qr',
    attemptId: hayEpisodio ? 'attempt-1' : null,
    routingException: input.routingException ?? null,
    notifyLate: false,
    notifyLateAttempt: abrio && input.openedAs === 'late',
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// §5 · LOS OCHO CASOS OBLIGATORIOS
// ═══════════════════════════════════════════════════════════════════════════

describe('§5.A — respuesta exacta DENTRO de plazo', () => {
  it('abre episodio normal y recibe el acuse de 5D.8, sin cambios', () => {
    const a = resolveAssociation(entrada({ contextMessageId: WAMID_QR }));

    expect(a.match).toBe('reply_to_qr');
    expect(a.openedAs).toBe('normal');
    expect(a.routingException).toBeNull();

    expect(paymentProofReply(rpc({ openedAs: a.openedAs }))).toBe('ack');
  });

  it('el borde exacto de las 4 h todavía es normal: la ventana es abierta', () => {
    // `> QR_AUTO_MATCH_WINDOW_MS`, no `>=`. Un pago justo en el límite no se
    // marca tarde, que es la dirección honesta cuando el reloj empata.
    const justo = pedido({
      confirmationSentAt: new Date(AHORA.getTime() - QR_AUTO_MATCH_WINDOW_MS),
    });
    const a = resolveAssociation(entrada({ contextMessageId: WAMID_QR, orders: [justo] }));

    expect(a.openedAs).toBe('normal');
    expect(paymentProofReply(rpc({ openedAs: a.openedAs }))).toBe('ack');
  });
});

describe('§5.B — respuesta exacta FUERA de plazo', () => {
  it('abre episodio late y recibe el aviso de pago tardío, NO el acuse', () => {
    const a = resolveAssociation(
      entrada({ contextMessageId: WAMID_QR, orders: [pedidoDeHace(5)] }),
    );

    // La identidad se conserva: el cliente dijo qué está pagando.
    expect(a.match).toBe('reply_to_qr');
    expect(a.orderId).toBe('order-a');
    expect(a.openedAs).toBe('late');
    // Y NO es una excepción de routing: hay episodio, hay tarea, hay revisión.
    expect(a.routingException).toBeNull();

    const desenlace = rpc({ openedAs: a.openedAs });
    expect(desenlace.attemptId).not.toBeNull();
    expect(desenlace.notifyLateAttempt).toBe(true);
    expect(paymentProofReply(desenlace)).toBe('late_attempt_notice');
  });

  it('conserva el texto aprobado, palabra por palabra', () => {
    expect(PAYMENT_PROOF_LATE_ATTEMPT_NOTICE_TEXT).toBe(
      'Recibimos tu comprobante. Llegó fuera del tiempo previsto para completar el pedido, ' +
        'así que lo verificaremos manualmente. No necesitas volver a generar el pedido por ahora; ' +
        'te confirmaremos cuando termine la revisión.',
    );
  });

  it('el texto que sale NO es el de plazo vencido', () => {
    // Éste es el corazón del bug: los dos casos son tardíos y dan consejos
    // OPUESTOS sobre si hay que rehacer el pedido.
    expect(PAYMENT_PROOF_NOTICE_TEXT.late_attempt).not.toBe(
      PAYMENT_PROOF_NOTICE_TEXT.expired_target,
    );
    expect(PAYMENT_PROOF_LATE_ATTEMPT_NOTICE_TEXT).toContain(
      'No necesitas volver a generar el pedido por ahora',
    );
    expect(PAYMENT_PROOF_LATE_ATTEMPT_NOTICE_TEXT).not.toContain('vuelve a generar');
  });

  it('más allá de 24 h sigue siendo un pago tardío, no una excepción', () => {
    // El nivel 1 no caduca: la ventana de 24 h acota el DESCUBRIMIENTO, y aquí
    // no se descubre nada porque el cliente ya dijo cuál es.
    const a = resolveAssociation(
      entrada({ contextMessageId: WAMID_QR, orders: [pedidoDeHace(30 * 24)] }),
    );

    expect(a.openedAs).toBe('late');
    expect(paymentProofReply(rpc({ openedAs: a.openedAs }))).toBe('late_attempt_notice');
  });
});

describe('§5.C — rechazo previo + respuesta exacta fuera de plazo', () => {
  it('abre un episodio late NUEVO y vuelve a avisar', () => {
    // Un intento `rejected` no viaja en `OrderCandidate` —no cierra el pedido y
    // no ocupa el índice vivo, que solo cubre `pending_review|accepted`— así que
    // la entrada es idéntica a la de B. Eso ES el caso: rechazar no reenvía el
    // QR ni reinicia su reloj, y el cliente que reintenta merece el mismo aviso
    // que la primera vez.
    const a = resolveAssociation(
      entrada({ contextMessageId: WAMID_QR, orders: [pedidoDeHace(5)] }),
    );

    expect(a.openedAs).toBe('late');

    // Sin episodio vivo que reutilizar → la RPC inserta → este request abrió.
    const desenlace = rpc({ openedAs: a.openedAs, episodioVivo: false });
    expect(desenlace.notifyLateAttempt).toBe(true);
    expect(paymentProofReply(desenlace)).toBe('late_attempt_notice');
  });

  it('el aviso NO depende de cuántas veces se haya rechazado antes', () => {
    // Es la consecuencia de atarlo al hecho transaccional y no a una ventana:
    // cada episodio nuevo avisa una vez, sin importar la historia del pedido.
    for (const rechazosPrevios of [0, 1, 5]) {
      const desenlace = rpc({ openedAs: 'late', episodioVivo: false });
      expect(paymentProofReply(desenlace), `${rechazosPrevios} rechazos`).toBe(
        'late_attempt_notice',
      );
    }
  });
});

describe('§5.D — segundo archivo del MISMO episodio tardío', () => {
  it('NO vuelve a avisar: el aviso es del episodio, no del archivo', () => {
    // Tres fotos del mismo pago abren UN episodio. La primera lo abrió y avisó;
    // las otras dos se unen (`attached`) y la RPC no vuelve a poner la bandera,
    // porque no pasa por la rama que inserta.
    const segundo = rpc({ openedAs: 'late', episodioVivo: true });
    const tercero = rpc({ openedAs: 'late', episodioVivo: true });

    expect(segundo.notifyLateAttempt).toBe(false);
    expect(tercero.notifyLateAttempt).toBe(false);
    expect(paymentProofReply(segundo)).not.toBe('late_attempt_notice');
    expect(paymentProofReply(tercero)).not.toBe('late_attempt_notice');
  });

  it('reciben el acuse normal, y eso NO contradice el aviso tardío', () => {
    // «Enseguida verificamos el pago para comenzar a preparar tu pedido» dice lo
    // mismo que «lo verificaremos manualmente»: que alguien lo va a mirar. No
    // promete que el plazo esté bien ni pide rehacer nada, así que sumarlo
    // detrás del aviso tardío no le da al cliente dos consejos opuestos.
    expect(paymentProofReply(rpc({ openedAs: 'late', episodioVivo: true }))).toBe('ack');
  });

  it('una reentrega del mismo WAMID no llega ni a preguntar', () => {
    // La idempotencia del aviso tardío no necesita regla propia: `already_captured`
    // sale por `silent` desde 5D.8, y el UNIQUE de `source_message_id` garantiza
    // que `captured` ocurre una sola vez.
    expect(paymentProofReply({ result: 'already_captured' })).toBe('silent');
  });
});

describe('§5.E — plazo vencido SIN episodio', () => {
  it('conserva el texto aprobado, palabra por palabra', () => {
    expect(PAYMENT_PROOF_LATE_NOTICE_TEXT).toBe(
      'Recibimos tu comprobante, pero el tiempo para completar este pedido ya terminó. ' +
        'En un momento verificaremos el caso. Si aún no realizaste el pago, vuelve a generar ' +
        'tu pedido para continuar.',
    );
  });

  it('sale por su propia respuesta y manda su propio texto', async () => {
    const desenlace = rpc({ openedAs: null, routingException: 'expired_target' });
    // Lo pone la RPC bajo el lock del teléfono, no este módulo.
    const conAviso = { ...desenlace, notifyLate: true };

    expect(conAviso.attemptId).toBeNull();
    expect(paymentProofReply(conAviso)).toBe('expired_target_notice');

    const { deps, enviados } = puertos();
    expect(await sendPaymentProofLateNotice(mensaje(), deps, 'expired_target')).toBe('sent');
    expect(enviados[0].text).toBe(PAYMENT_PROOF_LATE_NOTICE_TEXT);
  });
});

describe('§5.F — plazo vencido dentro de la ventana de supresión', () => {
  it('callar, no acusar: el acuse normal sería peor que el silencio', () => {
    const desenlace = rpc({ openedAs: null, routingException: 'expired_target' });

    expect(desenlace.notifyLate).toBe(false);
    expect(paymentProofReply(desenlace)).toBe('silent');
  });
});

describe('§5.G — duplicado de un episodio tardío o aceptado', () => {
  it('hereda el episodio y no manda ningún segundo mensaje tardío', () => {
    // El duplicado NO pasa por la rama que inserta: hereda el `attempt_id` del
    // original, sea cual sea su estado. Sin inserción no hay bandera.
    const dup = rpc({ openedAs: 'late', duplicado: true });

    expect(dup.matchMethod).toBe('duplicate');
    expect(dup.notifyLateAttempt).toBe(false);
    expect(paymentProofReply(dup)).toBe('ack');
  });

  it('tampoco sobre un episodio ya aceptado', () => {
    const dup = rpc({ openedAs: 'normal', duplicado: true });

    expect(dup.notifyLateAttempt).toBe(false);
    expect(paymentProofReply(dup)).toBe('ack');
  });
});

describe('§5.H — el envío falla', () => {
  it('devuelve `send_failed`, no lanza, y no recuerda nada', async () => {
    const { deps, enviados, recordados } = puertos({ envio: 'fallo' });

    expect(await sendPaymentProofLateNotice(mensaje(), deps, 'late_attempt')).toBe('send_failed');
    expect(enviados).toHaveLength(1);
    // Solo se recuerda lo que el cliente REALMENTE recibió.
    expect(recordados).toEqual([]);
  });

  it('una excepción del transporte tampoco lanza', async () => {
    const { deps } = puertos({ envio: 'lanza' });

    expect(await sendPaymentProofLateNotice(mensaje(), deps, 'late_attempt')).toBe('send_failed');
  });

  it('el módulo NO puede tocar el comprobante ni el episodio: no recibe el puerto', () => {
    // Estructural, no una promesa. Cuando esto corre, el archivo ya está en R2 y
    // el episodio ya existe: un WhatsApp caído deja al cliente sin enterarse y
    // NO revierte nada. La garantía que importa —que la tarea se vea en el
    // panel— no depende de este mensaje.
    const src = readFileSync(fileURLToPath(new URL('./late-notice.ts', import.meta.url)), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/^\s*\/\/.*$/gm, ' ');

    expect(src).not.toContain('repository');
    expect(src).not.toContain('payment_attempts');
    expect(src).not.toContain('supabase');
    expect([...src.matchAll(/^import /gm)]).toHaveLength(1);
  });

  it('el webhook lo envuelve en try/catch: un aviso no reintenta el evento', () => {
    const kapso = readFileSync(
      fileURLToPath(new URL('../webhook/kapso.ts', import.meta.url)),
      'utf8',
    );
    const bloque = kapso.slice(kapso.indexOf('const respuesta = paymentProofReply(captura)'));
    const hasta = bloque.slice(0, bloque.indexOf('const ctx = extractMessageContext'));

    expect(hasta).toContain('sendLateNotice(message, kind)');
    expect([...hasta.matchAll(/try \{/g)]).toHaveLength(2);
    expect([...hasta.matchAll(/\} catch \{/g)]).toHaveLength(2);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// §3 · LAS CUATRO RESPUESTAS SON MUTUAMENTE EXCLUYENTES
// ═══════════════════════════════════════════════════════════════════════════

describe('§3 — nunca dos mensajes, y nunca el par contradictorio', () => {
  it('`ack` y cualquier aviso tardío no pueden salir a la vez', () => {
    // La decisión es UNA función pura que devuelve UN valor. No hay forma de
    // que dos ramas del webhook digan que sí, porque solo hay una respuesta.
    const casos = [
      rpc({ openedAs: 'normal' }),
      rpc({ openedAs: 'late' }),
      { ...rpc({ openedAs: null, routingException: 'expired_target' }), notifyLate: true },
      rpc({ openedAs: null, routingException: 'expired_target' }),
    ];

    for (const caso of casos) {
      const r = paymentProofReply(caso);
      expect(['ack', 'late_attempt_notice', 'expired_target_notice', 'silent']).toContain(r);
    }
  });

  it('los dos avisos tardíos son imposibles a la vez, y no por el orden de los `if`', () => {
    // Es estructural: `notifyLateAttempt` exige que la RPC haya INSERTADO un
    // episodio, y `notifyLate` exige `routing_exception='expired_target'` — y la
    // RPC anula el episodio en cuanto hay excepción. El estado en que las dos
    // banderas son `true` no existe en la base.
    const sql = leerSql();
    expect(sql).toContain('if v_exception is not null then');
    expect(sql).toContain('v_attempt_id := null;');
    // El `if` de `notify_late` sigue atado EXCLUSIVAMENTE a `expired_target`.
    expect(sql).toContain("if v_exception = 'expired_target' then");

    // Y si alguna vez llegaran las dos —solo por un cambio de la RPC—, gana el
    // episodio: hay pago que revisar, así que pedirle al cliente que rehaga el
    // pedido sería el peor de los dos errores posibles.
    expect(
      paymentProofReply({
        result: 'captured',
        notifyLate: true,
        notifyLateAttempt: true,
        routingException: 'expired_target',
      }),
    ).toBe('late_attempt_notice');
  });

  it('cada respuesta tiene exactamente un texto, y son distintos', () => {
    const kinds: PaymentProofNoticeKind[] = ['expired_target', 'late_attempt'];
    const textos = kinds.map((k) => PAYMENT_PROOF_NOTICE_TEXT[k]);

    expect(new Set(textos).size).toBe(kinds.length);
    for (const t of textos) expect(t.length).toBeGreaterThan(80);
    expect(Object.isFrozen(PAYMENT_PROOF_NOTICE_TEXT)).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// §4 · EL HECHO TRANSACCIONAL, EN EL SQL
// ═══════════════════════════════════════════════════════════════════════════

function leerSql(): string {
  return readFileSync(
    fileURLToPath(
      new URL('../../../supabase/migrations/0022_payment_attempt_rpcs.sql', import.meta.url),
    ),
    'utf8',
  );
}

describe('§4 — «este request creó el episodio tardío» sale de la RPC, no del reloj', () => {
  const sql = leerSql();
  const sinComentarios = sql.replace(/^\s*--.*$/gm, '');

  it('la bandera nace en `false` y solo se enciende en UN sitio', () => {
    expect(sinComentarios).toContain('v_late_attempt  boolean := false;');
    expect([...sinComentarios.matchAll(/v_late_attempt\s+:=/g)]).toHaveLength(1);
  });

  it('se enciende dentro de la rama que INSERTA el episodio, junto al otro hecho', () => {
    const i = sinComentarios.indexOf('v_attempt_nuevo := true;');
    const j = sinComentarios.indexOf('v_late_attempt  :=');

    expect(i).toBeGreaterThan(-1);
    expect(j).toBeGreaterThan(i);
    // Pegados: entre los dos no cabe ninguna otra sentencia que pudiera
    // separarlos por accidente en un refactor.
    expect(sinComentarios.slice(i, j).trim()).toBe('v_attempt_nuevo := true;');
  });

  it('lee `p_opened_as`, que es lo mismo que se inserta en la fila', () => {
    expect(sinComentarios).toContain(
      "v_late_attempt  := (coalesce(p_opened_as, 'normal') = 'late');",
    );
    expect(sinComentarios).toContain("coalesce(p_opened_as, 'normal'), 'pending_review')");
  });

  it('NO se enciende al unirse a un episodio ya abierto', () => {
    // La rama `attached` reutiliza el episodio de otro request; aquel ya avisó.
    const rama = sinComentarios.slice(
      sinComentarios.indexOf("v_match_method := 'attached';"),
    );
    expect(rama.slice(0, 200)).not.toContain('v_late_attempt');
  });

  it('la reentrega del mismo WAMID devuelve `false` explícito', () => {
    expect([...sql.matchAll(/'late_attempt_opened', false/g)]).toHaveLength(2);
  });

  it('viaja al llamante en el resultado normal', () => {
    expect(sinComentarios).toContain("'late_attempt_opened', v_late_attempt,");
  });

  it('NO se añadió tabla ni columna para esto: es un campo del JSON de vuelta', () => {
    expect(sql).not.toContain('alter table public.payment_attempts');
    expect(sql).not.toContain('create table');
  });
});

// ── puertos de prueba ──────────────────────────────────────────────────────

function mensaje(over: Record<string, unknown> = {}) {
  return {
    customerPhone: TELEFONO,
    providerPhoneNumberId: 'pn-1',
    providerMessageId: 'wamid.IN',
    ...over,
  } as Parameters<typeof sendPaymentProofLateNotice>[0];
}

function puertos(opciones: { envio?: 'ok' | 'fallo' | 'lanza' } = {}) {
  const enviados: Array<{ customerPhone: string; text: string }> = [];
  const recordados: string[] = [];

  const deps: LateNoticeDeps = {
    pause: null,
    send: {
      async send({ customerPhone, text }) {
        if (opciones.envio === 'lanza') throw new Error('kapso caído');
        enviados.push({ customerPhone, text });
        return opciones.envio === 'fallo'
          ? { ok: false, wamid: null }
          : { ok: true, wamid: 'wamid.OUT' };
      },
    },
    memory: {
      async record({ customerPhone }) {
        recordados.push(customerPhone);
      },
    },
    clock: () => new Date('2026-08-21T18:00:01.000Z'),
  };

  return { deps, enviados, recordados };
}
