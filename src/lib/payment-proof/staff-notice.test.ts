import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  TELEGRAM_CAPTION_MAX_CHARS,
  type TelegramInlineKeyboard,
  type TelegramOutcome,
} from '@/lib/alerts/telegram';
import { INVOCATION_SAFETY_MARGIN_MS } from '@/lib/orders/notifications/retry-policy';
import {
  createInvocationDeadline,
  PAYMENT_PROOF_MAX_DURATION_SECONDS,
  STAFF_NOTICE_COST_MS,
  STAFF_NOTICE_MIN_SEND_MS,
  STAFF_NOTICE_OVERHEAD_MS,
  type InvocationDeadline,
} from './notice-budget';
import {
  buildStaffProofMessage,
  deliverStaffNotice,
  fitCaption,
  notifyStaffProofSafely,
  shouldNotifyStaff,
  staffNoticeFilename,
  staffNoticeKind,
  staffNoticeMedia,
  staffNoticeReason,
  STAFF_NOTICE_NO_FILE,
  STAFF_NOTICE_REASONS,
  type StaffNoticeSender,
  type StaffProofFacts,
  type StaffProofNoticeInput,
  type StaffProofNoticePort,
  type StaffProofOrder,
  type StaffProofOrderItem,
  itemLines,
  unaLinea,
  STAFF_NOTICE_MAX_ITEM_LINES,
} from './staff-notice';

/**
 * AVISO AL MOSTRADOR DE UN COMPROBANTE (5D.9L.2).
 *
 * Lo que estos tests protegen, en orden de gravedad:
 *
 *   1. que un archivo repetido NO genere un segundo aviso;
 *   2. que un caso problemático nunca se disfrace de rutinario;
 *   3. que un fallo de Telegram no pueda duplicar el mensaje;
 *   4. que el enlace abra el chat correcto;
 *   5. que el texto sea el aprobado.
 */

/** 2026-08-23 19:19 en La Paz (UTC−4) = 23:19 UTC. */
const AHORA = Date.UTC(2026, 7, 23, 23, 19);
const PROOF_ID = '11111111-2222-4333-8444-555555555555';
const ATTEMPT_ID = '99999999-8888-4777-8666-555555555555';
const TELEFONO = '59171234567';

function hechos(over: Partial<StaffProofFacts> = {}): StaffProofFacts {
  return {
    proofId: PROOF_ID,
    customerPhone: TELEFONO,
    matchMethod: 'reply_to_qr',
    routingException: null,
    attemptId: ATTEMPT_ID,
    notifyLate: false,
    notifyLateAttempt: false,
    ...over,
  };
}

function pedido(over: Partial<StaffProofOrder> = {}): StaffProofOrder {
  return {
    orderNumber: 'ORD-000039',
    customerName: 'Yoan',
    deliveryType: 'delivery',
    deliveryAmount: 10,
    totalAmount: 52,
    deliveryLatitude: -16.5,
    deliveryLongitude: -68.15,
    items: [{ name: 'Silpancho', quantity: 1, subtotal: 42 }],
    ...over,
  };
}

const BYTES = new Uint8Array([1, 2, 3, 4]);

// ═══════════════════════════════════════════════════════════════════════════
// EL TEXTO
// ═══════════════════════════════════════════════════════════════════════════

describe('5D.9L.2 — el mensaje del caso asociado', () => {
  it('es exactamente el aprobado', () => {
    expect(buildStaffProofMessage(hechos(), pedido(), AHORA)).toBe(
      [
        '🧾 Comprobante recibido',
        '',
        'Pedido: ORD-000039',
        'Cliente: Yoan',
        'Modalidad: Delivery',
        'Productos:',
        '• 1 × Silpancho — Bs 42,00',
        'Envío: Bs 10,00',
        'Total: Bs 52,00',
        '',
        '📍 Ubicación del delivery:',
        'https://www.google.com/maps/search/?api=1&query=-16.5,-68.15',
        '',
        'Estado: Pendiente de revisión',
        'Hora: 19:19',
        '',
        '💬 Abrir chat: https://wa.me/59171234567',
      ].join('\n'),
    );
  });

  it('un pedido para recoger NO menciona el envío', () => {
    const texto = buildStaffProofMessage(
      hechos(),
      pedido({ deliveryType: 'pickup', deliveryAmount: 0 }),
      AHORA,
    );
    expect(texto).toContain('Modalidad: Recojo');
    expect(texto).not.toContain('Envío');
  });

  it('los montos usan el formato boliviano, con coma decimal', () => {
    const texto = buildStaffProofMessage(
      hechos(),
      pedido({ totalAmount: 1234.5, deliveryAmount: 10 }),
      AHORA,
    );
    expect(texto).toContain('Total: Bs 1.234,50');
  });

  it('un pedido sin nombre conserva la línea con un marcador neutro', () => {
    const texto = buildStaffProofMessage(hechos(), pedido({ customerName: null }), AHORA);
    expect(texto).toContain('Cliente: —');
  });

  it('un nombre con saltos de línea no desalinea el mensaje', () => {
    const texto = buildStaffProofMessage(
      hechos(),
      pedido({ customerName: 'Yoan\nEstado: Pagado' }),
      AHORA,
    );
    expect(texto).toContain('Cliente: Yoan Estado: Pagado');
    // Y sigue habiendo UNA sola línea de estado, la verdadera.
    expect(texto.split('\n').filter((l) => l.startsWith('Estado:'))).toHaveLength(1);
  });

  it('siempre dice que está pendiente de revisión: nada se acepta solo', () => {
    expect(buildStaffProofMessage(hechos(), pedido(), AHORA)).toContain(
      'Estado: Pendiente de revisión',
    );
  });
});

describe('5D.9L.2 — el mensaje de revisión manual', () => {
  it('lleva motivo, pedido y enlace', () => {
    const texto = buildStaffProofMessage(
      hechos({ routingException: 'payment_already_accepted', attemptId: null }),
      pedido(),
      AHORA,
    );
    expect(texto).toBe(
      [
        '⚠️ Comprobante para revisión manual',
        '',
        'Motivo: El pedido ya tiene un pago aceptado',
        'Pedido: ORD-000039',
        'Cliente: Yoan',
        'Hora: 19:19',
        '',
        '💬 Abrir chat: https://wa.me/59171234567',
      ].join('\n'),
    );
  });

  it('sin pedido lo dice explícitamente, y sigue dando el chat', () => {
    const texto = buildStaffProofMessage(
      hechos({ matchMethod: 'unresolved', routingException: 'signal_conflict', attemptId: null }),
      null,
      AHORA,
    );
    expect(texto).toContain('Pedido: Sin pedido asociado');
    expect(texto).toContain('💬 Abrir chat: https://wa.me/59171234567');
    expect(texto).not.toContain('Cliente:');
  });

  it('sin teléfono omite la sección del chat, no inventa un enlace', () => {
    const texto = buildStaffProofMessage(
      hechos({ customerPhone: '', routingException: 'closed_order', attemptId: null }),
      null,
      AHORA,
    );
    expect(texto).not.toContain('wa.me');
    expect(texto).not.toContain('💬');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// A QUIÉN SE AVISA, Y DE QUÉ FORMA
// ═══════════════════════════════════════════════════════════════════════════

describe('5D.9L.2 — un duplicado exacto no vuelve a avisar', () => {
  it('`duplicate` es el único capturado que se calla', () => {
    expect(shouldNotifyStaff({ matchMethod: 'duplicate' })).toBe(false);
    for (const m of ['reply_to_qr', 'single_open_qr_order', 'ambiguous', 'unresolved'] as const) {
      expect(shouldNotifyStaff({ matchMethod: m }), m).toBe(true);
    }
  });

  it('la guarda se aplica en el ENVÍO, no solo al redactar', async () => {
    const enviados: StaffProofNoticeInput[] = [];
    const port: StaffProofNoticePort = {
      async notify(input) {
        enviados.push(input);
      },
    };

    await notifyStaffProofSafely(port, {
      facts: hechos({ matchMethod: 'duplicate' }),
      file: null,
      deadline: HOLGADO,
    });
    await notifyStaffProofSafely(port, { facts: hechos(), file: null, deadline: HOLGADO });

    expect(enviados).toHaveLength(1);
    expect(enviados[0].facts.matchMethod).toBe('reply_to_qr');
  });
});

describe('5D.9L.2 — asociado contra revisión manual', () => {
  it('solo es asociado si hay episodio, sin excepción y sin retraso', () => {
    expect(staffNoticeKind(hechos())).toBe('associated');
  });

  it('las cuatro excepciones de routing van a revisión manual', () => {
    for (const ex of [
      'signal_conflict',
      'expired_target',
      'payment_already_accepted',
      'closed_order',
    ] as const) {
      expect(staffNoticeKind(hechos({ routingException: ex, attemptId: null })), ex).toBe(
        'manual_review',
      );
    }
  });

  it('un pago tardío va a revisión manual por las DOS vías', () => {
    expect(staffNoticeKind(hechos({ notifyLate: true }))).toBe('manual_review');
    expect(staffNoticeKind(hechos({ notifyLateAttempt: true }))).toBe('manual_review');
  });

  it('sin episodio va a revisión manual aunque no haya excepción', () => {
    expect(staffNoticeKind(hechos({ attemptId: null, matchMethod: 'ambiguous' }))).toBe(
      'manual_review',
    );
  });
});

describe('5D.9L.2 — los motivos salen de un mapa cerrado', () => {
  it('cubre las cuatro excepciones del dominio de 0020', () => {
    expect(Object.keys(STAFF_NOTICE_REASONS).sort()).toEqual([
      'closed_order',
      'expired_target',
      'payment_already_accepted',
      'signal_conflict',
    ]);
    for (const texto of Object.values(STAFF_NOTICE_REASONS)) {
      expect(texto.length).toBeGreaterThan(10);
    }
  });

  it('la excepción gana a cualquier inferencia sobre match_method', () => {
    const r = staffNoticeReason(
      hechos({ matchMethod: 'unresolved', routingException: 'signal_conflict', attemptId: null }),
    );
    expect(r).toBe(STAFF_NOTICE_REASONS.signal_conflict);
  });

  it('ambiguo y sin resolver tienen su propio motivo', () => {
    expect(staffNoticeReason(hechos({ matchMethod: 'ambiguous', attemptId: null }))).toContain(
      'Varios pedidos',
    );
    expect(staffNoticeReason(hechos({ matchMethod: 'unresolved', attemptId: null }))).toContain(
      'No se pudo determinar',
    );
  });

  it('lo tardío se nombra cuando no hay excepción que lo explique mejor', () => {
    expect(staffNoticeReason(hechos({ notifyLateAttempt: true }))).toContain('fuera del plazo');
  });

  it('ningún motivo queda vacío, sea cual sea la combinación', () => {
    const combinaciones: StaffProofFacts[] = [
      hechos(),
      hechos({ attemptId: null }),
      hechos({ matchMethod: 'manual', attemptId: null }),
      hechos({ notifyLate: true }),
    ];
    for (const f of combinaciones) {
      expect(staffNoticeReason(f).trim().length).toBeGreaterThan(0);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// EL ARCHIVO
// ═══════════════════════════════════════════════════════════════════════════

describe('5D.9L.2 — foto o documento', () => {
  it('las imágenes normales van como foto', () => {
    for (const m of ['image/jpeg', 'image/png', 'image/webp']) {
      expect(staffNoticeMedia(m), m).toBe('photo');
    }
  });

  it('PDF y GIF van como documento', () => {
    expect(staffNoticeMedia('application/pdf')).toBe('document');
    expect(staffNoticeMedia('image/gif')).toBe('document');
  });

  it('un MIME que no reconocemos no se adjunta', () => {
    expect(staffNoticeMedia('application/zip')).toBeNull();
    expect(staffNoticeMedia('')).toBeNull();
  });

  it('el nombre sale del proof_id, JAMÁS del que eligió el cliente', () => {
    expect(staffNoticeFilename(PROOF_ID, 'image/jpeg')).toBe(`comprobante-${PROOF_ID}.jpg`);
    expect(staffNoticeFilename(PROOF_ID, 'application/pdf')).toBe(`comprobante-${PROOF_ID}.pdf`);
    expect(staffNoticeFilename(PROOF_ID, 'application/zip')).toBe(`comprobante-${PROOF_ID}.bin`);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// EL CAPTION
// ═══════════════════════════════════════════════════════════════════════════

describe('5D.9L.2 — el caption cabe en el tope de Telegram', () => {
  it('un mensaje real no se toca', () => {
    const texto = buildStaffProofMessage(hechos(), pedido(), AHORA);
    expect(texto.length).toBeLessThan(400);
  });

  it('un nombre patológico no puede desbordar el tope', () => {
    const texto = buildStaffProofMessage(
      hechos(),
      pedido({ customerName: 'x'.repeat(5000), orderNumber: 'y'.repeat(5000) }),
      AHORA,
    );
    expect(texto.length).toBeLessThanOrEqual(TELEGRAM_CAPTION_MAX_CHARS);
  });

  it('al recortar conserva la cabecera y el ENLACE, que es lo accionable', () => {
    const lineas = [
      '🧾 Comprobante recibido',
      '',
      ...Array.from({ length: 200 }, (_, i) => `Detalle ${i}: ${'z'.repeat(40)}`),
      '',
      '💬 Abrir chat: https://wa.me/59171234567',
    ];
    const texto = fitCaption(lineas);

    expect(texto.length).toBeLessThanOrEqual(TELEGRAM_CAPTION_MAX_CHARS);
    expect(texto.startsWith('🧾 Comprobante recibido')).toBe(true);
    expect(texto).toContain('💬 Abrir chat: https://wa.me/59171234567');
    // Y deja constancia de que falta detalle.
    expect(texto).toContain('…');
  });

  it('el enlace nunca queda cortado a medias', () => {
    const lineas = [
      '⚠️ Comprobante para revisión manual',
      ...Array.from({ length: 300 }, (_, i) => `Motivo ${i}`),
      '',
      '💬 Abrir chat: https://wa.me/59171234567',
    ];
    const texto = fitCaption(lineas);
    expect(texto).toMatch(/https:\/\/wa\.me\/59171234567$/);
  });

  it('es determinista: el mismo mensaje da el mismo recorte', () => {
    const lineas = Array.from({ length: 200 }, (_, i) => `Linea ${i}`);
    expect(fitCaption(lineas)).toBe(fitCaption(lineas));
  });

  it('respeta un tope arbitrario, no solo el de Telegram', () => {
    const lineas = ['Cabecera', 'a'.repeat(300), '', '💬 Abrir chat: https://wa.me/1'];
    expect(fitCaption(lineas, 60).length).toBeLessThanOrEqual(60);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LA CADENA DE ENVÍO — donde vive la garantía de NO duplicar
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Deadline con reloj a mano (5D.9L.2 · corrección del bloqueo).
 *
 * `gastado` es cuánto lleva consumido la invocación cuando se llega al aviso;
 * es la variable que decide todo lo de abajo.
 */
function deadline(gastado = 0): InvocationDeadline {
  const t0 = 1_800_000_000_000;
  return createInvocationDeadline(t0, PAYMENT_PROOF_MAX_DURATION_SECONDS, () => t0 + gastado);
}

/** Invocación recién empezada: presupuesto de sobra. */
const HOLGADO = deadline(0);

/** Cuánto hay que gastar para que no quede ni para un envío mínimo. */
const AGOTADO =
  PAYMENT_PROOF_MAX_DURATION_SECONDS * 1000 -
  INVOCATION_SAFETY_MARGIN_MS -
  (STAFF_NOTICE_MIN_SEND_MS + STAFF_NOTICE_OVERHEAD_MS - 1);

/** Transporte falso con bitácora. Devuelve los desenlaces que se le indiquen. */
function transporte(...respuestas: TelegramOutcome[]) {
  const llamadas: Array<{
    metodo: string;
    caption?: string;
    filename?: string;
    texto?: string;
    /** Techo que la cadena le pasó a ESTA llamada (5D.9L.2). */
    techo: number;
    /**
     * El teclado TAL Y COMO llegó (6D.3.D).
     *
     * Se guarda la referencia, no una copia: así se puede comprobar que en los
     * fallbacks viaja EL MISMO objeto y no uno reconstruido que casualmente se
     * le parezca.
     */
    markup?: TelegramInlineKeyboard;
    /** Distingue «no vino teclado» de «vino uno vacío». */
    traeMarkup: boolean;
  }> = [];
  let i = 0;
  const siguiente = (): TelegramOutcome => respuestas[i++] ?? { kind: 'sent' };

  const sender: StaffNoticeSender = {
    async sendText(texto, techo, replyMarkup) {
      llamadas.push({
        metodo: 'sendText',
        texto,
        techo,
        markup: replyMarkup,
        traeMarkup: replyMarkup !== undefined,
      });
      return siguiente();
    },
    async sendPhoto(input, techo) {
      llamadas.push({
        metodo: 'sendPhoto',
        caption: input.caption,
        filename: input.filename,
        techo,
        markup: input.replyMarkup,
        // `in`, no `!== undefined`: lo que se vigila es que la CLAVE no exista
        // cuando no hay teclado, que es lo que deja el payload byte a byte.
        traeMarkup: 'replyMarkup' in input,
      });
      return siguiente();
    },
    async sendDocument(input, techo) {
      llamadas.push({
        metodo: 'sendDocument',
        caption: input.caption,
        filename: input.filename,
        techo,
        markup: input.replyMarkup,
        traeMarkup: 'replyMarkup' in input,
      });
      return siguiente();
    },
  };
  return { sender, llamadas };
}

describe('5D.9L.2 — la cadena de envío', () => {
  it('una imagen sale por sendPhoto, UNA vez', async () => {
    const t = transporte({ kind: 'sent' });
    const r = await deliverStaffNotice(t.sender, 'hola', { bytes: BYTES, mimeType: 'image/jpeg' }, PROOF_ID, HOLGADO);

    expect(t.llamadas.map((l) => l.metodo)).toEqual(['sendPhoto']);
    expect(t.llamadas[0].caption).toBe('hola');
    expect(t.llamadas[0].filename).toBe(`comprobante-${PROOF_ID}.jpg`);
    expect(r).toMatchObject({ via: 'photo', attempts: 1 });
  });

  it('un PDF sale por sendDocument, UNA vez', async () => {
    const t = transporte({ kind: 'sent' });
    const r = await deliverStaffNotice(
      t.sender,
      'hola',
      { bytes: BYTES, mimeType: 'application/pdf' },
      PROOF_ID,
      HOLGADO,
    );

    expect(t.llamadas.map((l) => l.metodo)).toEqual(['sendDocument']);
    expect(r).toMatchObject({ via: 'document', attempts: 1 });
  });

  it('un GIF también sale por sendDocument', async () => {
    const t = transporte({ kind: 'sent' });
    await deliverStaffNotice(t.sender, 'hola', { bytes: BYTES, mimeType: 'image/gif' }, PROOF_ID, HOLGADO);
    expect(t.llamadas.map((l) => l.metodo)).toEqual(['sendDocument']);
  });

  it('sin archivo manda texto diciendo que no se adjuntó', async () => {
    const t = transporte({ kind: 'sent' });
    const r = await deliverStaffNotice(t.sender, 'hola', null, PROOF_ID, HOLGADO);

    expect(t.llamadas.map((l) => l.metodo)).toEqual(['sendText']);
    expect(t.llamadas[0].texto).toContain(STAFF_NOTICE_NO_FILE);
    expect(r).toMatchObject({ via: 'text', attempts: 1 });
  });

  it('un MIME que no se puede adjuntar degrada a texto sin intentar el medio', async () => {
    const t = transporte({ kind: 'sent' });
    await deliverStaffNotice(t.sender, 'hola', { bytes: BYTES, mimeType: 'application/zip' }, PROOF_ID, HOLGADO);
    expect(t.llamadas.map((l) => l.metodo)).toEqual(['sendText']);
  });

  it('RECHAZO PERMANENTE de la foto: reintenta como documento', async () => {
    const t = transporte({ kind: 'permanent', code: 'http_400' }, { kind: 'sent' });
    const r = await deliverStaffNotice(t.sender, 'hola', { bytes: BYTES, mimeType: 'image/png' }, PROOF_ID, HOLGADO);

    expect(t.llamadas.map((l) => l.metodo)).toEqual(['sendPhoto', 'sendDocument']);
    expect(r).toMatchObject({ via: 'document', attempts: 2 });
  });

  it('rechazado también como documento: acaba en texto', async () => {
    const t = transporte(
      { kind: 'permanent', code: 'http_400' },
      { kind: 'permanent', code: 'http_413' },
      { kind: 'sent' },
    );
    const r = await deliverStaffNotice(t.sender, 'hola', { bytes: BYTES, mimeType: 'image/png' }, PROOF_ID, HOLGADO);

    expect(t.llamadas.map((l) => l.metodo)).toEqual(['sendPhoto', 'sendDocument', 'sendText']);
    expect(t.llamadas[2].texto).toContain(STAFF_NOTICE_NO_FILE);
    expect(r).toMatchObject({ via: 'text', attempts: 3 });
  });

  it('un PDF rechazado NO intenta la foto: va directo a texto', async () => {
    const t = transporte({ kind: 'permanent', code: 'http_400' }, { kind: 'sent' });
    const r = await deliverStaffNotice(
      t.sender,
      'hola',
      { bytes: BYTES, mimeType: 'application/pdf' },
      PROOF_ID,
      HOLGADO,
    );

    expect(t.llamadas.map((l) => l.metodo)).toEqual(['sendDocument', 'sendText']);
    expect(r.attempts).toBe(2);
  });

  it('TIMEOUT: no manda un segundo mensaje, porque pudo haber llegado', async () => {
    const t = transporte({ kind: 'transient', code: 'timeout' });
    const r = await deliverStaffNotice(t.sender, 'hola', { bytes: BYTES, mimeType: 'image/jpeg' }, PROOF_ID, HOLGADO);

    expect(t.llamadas).toHaveLength(1);
    expect(r).toMatchObject({ via: 'photo', attempts: 1 });
    expect(r.outcome.kind).toBe('transient');
  });

  it('los tres desenlaces INCIERTOS se paran igual', async () => {
    for (const incierto of [
      { kind: 'transient', code: 'network_error' },
      { kind: 'rate_limited' },
      { kind: 'invalid' },
    ] as TelegramOutcome[]) {
      const t = transporte(incierto);
      await deliverStaffNotice(t.sender, 'hola', { bytes: BYTES, mimeType: 'image/jpeg' }, PROOF_ID, HOLGADO);
      expect(t.llamadas, incierto.kind).toHaveLength(1);
    }
  });

  it('nunca hace más de tres llamadas al transporte', async () => {
    const t = transporte(
      { kind: 'permanent', code: 'a' },
      { kind: 'permanent', code: 'b' },
      { kind: 'permanent', code: 'c' },
    );
    const r = await deliverStaffNotice(t.sender, 'hola', { bytes: BYTES, mimeType: 'image/jpeg' }, PROOF_ID, HOLGADO);
    expect(t.llamadas).toHaveLength(3);
    expect(r.attempts).toBe(3);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// EL PRESUPUESTO — que sin margen el aviso cueste CERO
// ═══════════════════════════════════════════════════════════════════════════

/** Deadline con reloj que se puede mover durante la propia cadena de envío. */
function relojMovil(gastadoInicial = 0) {
  const t0 = 1_800_000_000_000;
  let ahora = t0 + gastadoInicial;
  return {
    deadline: createInvocationDeadline(t0, PAYMENT_PROOF_MAX_DURATION_SECONDS, () => ahora),
    gastar: (ms: number) => (ahora += ms),
  };
}

/** Puerto espía: cuenta las veces que se le pide hacer el aviso entero. */
function espia() {
  const recibidos: StaffProofNoticeInput[] = [];
  const port: StaffProofNoticePort = {
    async notify(input) {
      recibidos.push(input);
    },
  };
  return { port, recibidos };
}

describe('5D.9L.2 — la puerta antes de CUALQUIER trabajo de Telegram', () => {
  it('con presupuesto, el aviso se pide', async () => {
    const e = espia();
    await notifyStaffProofSafely(e.port, { facts: hechos(), file: null, deadline: HOLGADO });
    expect(e.recibidos).toHaveLength(1);
  });

  it('SIN presupuesto no se pide nada: ni resumen, ni texto, ni POST', async () => {
    // Es la afirmación central de la corrección. El puerto es quien consulta
    // Supabase, redacta y envía; no llamarlo es coste CERO, no coste reducido.
    const e = espia();
    await notifyStaffProofSafely(e.port, {
      facts: hechos(),
      file: null,
      deadline: deadline(AGOTADO),
    });
    expect(e.recibidos).toHaveLength(0);
  });

  it('el peor caso REAL de captura cierra la puerta', async () => {
    // Descarga (3 × 8 s) + PUT (2 × 15 s) + GET de verificación (2 × 15 s).
    const e = espia();
    await notifyStaffProofSafely(e.port, {
      facts: hechos(),
      file: null,
      deadline: deadline(24_000 + 30_000 + 30_000),
    });
    expect(e.recibidos).toHaveLength(0);
  });

  it('el borde: con el coste completo justo, todavía avisa', async () => {
    const e = espia();
    const justo =
      PAYMENT_PROOF_MAX_DURATION_SECONDS * 1000 -
      INVOCATION_SAFETY_MARGIN_MS -
      STAFF_NOTICE_COST_MS;
    await notifyStaffProofSafely(e.port, {
      facts: hechos(),
      file: null,
      deadline: deadline(justo),
    });
    expect(e.recibidos).toHaveLength(1);

    const e2 = espia();
    await notifyStaffProofSafely(e2.port, {
      facts: hechos(),
      file: null,
      deadline: deadline(justo + 1),
    });
    expect(e2.recibidos).toHaveLength(0);
  });

  it('el deadline llega hasta el puerto: no se queda en la puerta', async () => {
    const e = espia();
    await notifyStaffProofSafely(e.port, { facts: hechos(), file: null, deadline: HOLGADO });
    expect(e.recibidos[0].deadline).toBe(HOLGADO);
  });
});

describe('5D.9L.2 — el tiempo se revalida antes de cada POST', () => {
  it('con holgura, el techo que recibe el transporte es el de la fase', async () => {
    const t = transporte({ kind: 'sent' });
    await deliverStaffNotice(
      t.sender,
      'hola',
      { bytes: BYTES, mimeType: 'image/jpeg' },
      PROOF_ID,
      HOLGADO,
    );
    expect(t.llamadas[0].techo).toBe(5_000);
  });

  it('cuando queda menos que el techo de la fase, manda lo que queda', async () => {
    const t = transporte({ kind: 'sent' });
    const r = relojMovil(
      PAYMENT_PROOF_MAX_DURATION_SECONDS * 1000 - INVOCATION_SAFETY_MARGIN_MS - 2_000,
    );
    await deliverStaffNotice(
      t.sender,
      'hola',
      { bytes: BYTES, mimeType: 'image/jpeg' },
      PROOF_ID,
      r.deadline,
    );
    expect(t.llamadas[0].techo).toBe(2_000 - STAFF_NOTICE_OVERHEAD_MS);
  });

  it('si la consulta del resumen se comió el presupuesto, NO se envía', async () => {
    // El caso que la puerta de entrada por sí sola no cubre: se entró con
    // presupuesto y se gastó por el camino.
    const t = transporte({ kind: 'sent' });
    const r = relojMovil();
    r.gastar(PAYMENT_PROOF_MAX_DURATION_SECONDS * 1000);

    const d = await deliverStaffNotice(
      t.sender,
      'hola',
      { bytes: BYTES, mimeType: 'image/jpeg' },
      PROOF_ID,
      r.deadline,
    );

    expect(t.llamadas).toHaveLength(0);
    expect(d.via).toBe('skipped');
    expect(d.outcome).toEqual({ kind: 'skipped', code: 'no_budget' });
    expect(d.attempts).toBe(0);
  });

  it('sin archivo tampoco se manda el texto si no queda presupuesto', async () => {
    const t = transporte({ kind: 'sent' });
    const d = await deliverStaffNotice(t.sender, 'hola', null, PROOF_ID, deadline(AGOTADO));
    expect(t.llamadas).toHaveLength(0);
    expect(d.via).toBe('skipped');
  });

  it('un transporte LENTO no arrastra a la cadena más allá del deadline', async () => {
    // El primer intento tarda todo lo que le dieron y lo rechazan de forma
    // permanente. El fallback tendría derecho a salir, pero ya no hay tiempo:
    // se para en vez de alargar la invocación.
    const r = relojMovil(
      PAYMENT_PROOF_MAX_DURATION_SECONDS * 1000 - INVOCATION_SAFETY_MARGIN_MS - 6_000,
    );
    const techos: number[] = [];
    const sender: StaffNoticeSender = {
      async sendText(_texto, techo) {
        techos.push(techo);
        return { kind: 'sent' };
      },
      async sendPhoto(_input, techo) {
        techos.push(techo);
        r.gastar(techo); // el POST consume TODO su techo
        return { kind: 'permanent', code: 'http_400' };
      },
      async sendDocument(_input, techo) {
        techos.push(techo);
        r.gastar(techo);
        return { kind: 'permanent', code: 'http_400' };
      },
    };

    const d = await deliverStaffNotice(
      sender,
      'hola',
      { bytes: BYTES, mimeType: 'image/png' },
      PROOF_ID,
      r.deadline,
    );

    // sendPhoto sale con 5 s y se los gasta enteros. Quedaban 6 s utilizables,
    // así que al volver hay 1 s — por debajo del mínimo viable una vez
    // descontado el colchón. El fallback NO sale: se para.
    expect(techos).toEqual([5_000]);
    expect(d.via).toBe('skipped');
    expect(d.attempts).toBe(1);
  });

  it('cada intento recibe MENOS techo que el anterior', async () => {
    const r = relojMovil();
    const techos: number[] = [];
    const sender: StaffNoticeSender = {
      async sendText(_texto, techo) {
        techos.push(techo);
        return { kind: 'sent' };
      },
      async sendPhoto(_input, techo) {
        techos.push(techo);
        r.gastar(51_000); // deja 4 s utilizables
        return { kind: 'permanent', code: 'http_400' };
      },
      async sendDocument(_input, techo) {
        techos.push(techo);
        r.gastar(2_000);
        return { kind: 'permanent', code: 'http_400' };
      },
    };

    await deliverStaffNotice(
      sender,
      'hola',
      { bytes: BYTES, mimeType: 'image/png' },
      PROOF_ID,
      r.deadline,
    );

    expect(techos).toEqual([5_000, 4_000 - STAFF_NOTICE_OVERHEAD_MS, 2_000 - STAFF_NOTICE_OVERHEAD_MS]);
    for (let i = 1; i < techos.length; i += 1) {
      expect(techos[i]).toBeLessThan(techos[i - 1]);
    }
  });

  it('quedarse sin presupuesto NO cuenta como envío: nada que duplicar', async () => {
    // At-most-once se mantiene por el lado seguro: un `skipped` no manda nada,
    // y nada en esta cadena reprograma un segundo intento por su cuenta.
    const t = transporte({ kind: 'sent' });
    const d = await deliverStaffNotice(
      t.sender,
      'hola',
      { bytes: BYTES, mimeType: 'image/jpeg' },
      PROOF_ID,
      deadline(AGOTADO),
    );
    expect(d.outcome.kind).toBe('skipped');
    expect(t.llamadas).toHaveLength(0);

    const fuente = readFileSync(
      fileURLToPath(new URL('./staff-notice.ts', import.meta.url)),
      'utf8',
    );
    const codigo = fuente.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');
    for (const prohibido of ['setTimeout', 'setInterval', 'retry', 'schedule']) {
      expect(codigo, prohibido).not.toContain(prohibido);
    }
  });
});


// ═══════════════════════════════════════════════════════════════════════════
// AISLAMIENTO
// ═══════════════════════════════════════════════════════════════════════════

describe('5D.9L.2 — un fallo del aviso no puede tocar nada', () => {
  it('un puerto que LANZA no propaga', async () => {
    const port: StaffProofNoticePort = {
      async notify() {
        throw new Error('telegram 500');
      },
    };
    await expect(
      notifyStaffProofSafely(port, { facts: hechos(), file: null, deadline: HOLGADO }),
    ).resolves.toBeUndefined();
  });

  it('un puerto que rechaza en cadena tampoco', async () => {
    const port: StaffProofNoticePort = { notify: () => Promise.reject(new Error('red')) };
    await expect(
      notifyStaffProofSafely(port, { facts: hechos(), file: null, deadline: HOLGADO }),
    ).resolves.toBeUndefined();
  });

  it('sin puerto cableado no pasa nada: es el comportamiento previo a 5D.9L.2', async () => {
    await expect(
      notifyStaffProofSafely(undefined, { facts: hechos(), file: null, deadline: HOLGADO }),
    ).resolves.toBeUndefined();
  });

  it('el módulo NO puede tocar pagos, almacenamiento ni la base', () => {
    const fuente = readFileSync(fileURLToPath(new URL('./staff-notice.ts', import.meta.url)), 'utf8');
    // Los comentarios SÍ nombran a Supabase y a R2 —para decir que no se usan—,
    // así que la comprobación es sobre el código, no sobre la prosa.
    const codigo = fuente.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');

    for (const prohibido of [
      'supabase',
      'Supabase',
      'kapso',
      'Kapso',
      './repository',
      'payment-proof-storage',
      'process.env',
      'fetch(',
      'payment_attempts',
      'review_status',
    ]) {
      expect(codigo, prohibido).not.toContain(prohibido);
    }

    // Lo único que toma del transporte es UNA constante; el resto son tipos,
    // que desaparecen al compilar.
    const imports = codigo
      .split('\n')
      .filter((l) => l.trimStart().startsWith('import') || l.includes("from '@/"))
      .join('\n');
    expect(imports).toContain('TELEGRAM_CAPTION_MAX_CHARS');
    expect(codigo).not.toContain('createTelegram');
  });

  it('el texto generado no contiene nada que parezca una credencial', () => {
    const texto = buildStaffProofMessage(hechos(), pedido(), AHORA);
    expect(texto).not.toMatch(/bot\d+:|Bearer |eyJ[A-Za-z0-9_-]{10,}/);
    // Ni la clave del objeto en R2.
    expect(texto).not.toContain('/2026/');
    expect(texto).not.toContain('r2');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// EL DETALLE DE PRODUCTOS
//
// El aviso llevaba cliente, modalidad, total, estado, hora y enlace, pero no
// decía QUÉ se había pedido: `readOrderSummary` nunca traía `order_items`. Con
// el comprobante delante, saber que son «1 × Silpancho» es justo lo que permite
// cotejarlo sin abrir el panel.
// ═══════════════════════════════════════════════════════════════════════════

describe('detalle de productos en el aviso', () => {
  it('UN producto: cantidad, nombre y subtotal', () => {
    const texto = buildStaffProofMessage(
      hechos(),
      pedido({ items: [{ name: 'Silpancho', quantity: 1, subtotal: 32 }] }),
      AHORA,
    );

    expect(texto).toContain('Productos:');
    expect(texto).toContain('• 1 × Silpancho — Bs 32,00');
  });

  it('VARIOS productos: una línea cada uno, y el orden no depende de la base', () => {
    const items: StaffProofOrderItem[] = [
      { name: 'Silpancho', quantity: 1, subtotal: 32 },
      { name: 'Coca 2L', quantity: 2, subtotal: 20 },
      { name: 'Api con pastel', quantity: 3, subtotal: 18 },
    ];

    const texto = buildStaffProofMessage(hechos(), pedido({ items }), AHORA);

    expect(texto).toContain('• 3 × Api con pastel — Bs 18,00');
    expect(texto).toContain('• 2 × Coca 2L — Bs 20,00');
    expect(texto).toContain('• 1 × Silpancho — Bs 32,00');

    // Mismo pedido en otro orden ⇒ EXACTAMENTE el mismo texto. Es lo que hace
    // reproducible el aviso, porque PostgREST no garantiza orden en un embed.
    const alReves = buildStaffProofMessage(
      hechos(),
      pedido({ items: [...items].reverse() }),
      AHORA,
    );
    expect(alReves).toBe(texto);
  });

  it('el detalle va ANTES del dinero, como en un recibo', () => {
    const texto = buildStaffProofMessage(hechos(), pedido(), AHORA);
    expect(texto.indexOf('Productos:')).toBeGreaterThan(texto.indexOf('Modalidad:'));
    expect(texto.indexOf('Productos:')).toBeLessThan(texto.indexOf('Total:'));
  });

  it('SIN productos el aviso no se rompe: sale entero, solo que sin el bloque', () => {
    const texto = buildStaffProofMessage(hechos(), pedido({ items: [] }), AHORA);

    expect(texto).not.toContain('Productos:');
    expect(texto).not.toContain('•');
    // Y todo lo demás sigue en su sitio.
    expect(texto).toContain('Pedido: ORD-000039');
    expect(texto).toContain('Cliente: Yoan');
    expect(texto).toContain('Modalidad: Delivery');
    expect(texto).toContain('Total: Bs 52,00');
    expect(texto).toContain('Estado: Pendiente de revisión');
    expect(texto).toContain('Hora: ');
    expect(texto).toContain('💬 Abrir chat: https://wa.me/');
  });

  it('un nombre con saltos de línea no desalinea el mensaje', () => {
    const texto = buildStaffProofMessage(
      hechos(),
      pedido({ items: [{ name: 'Silpancho\ncon\ttodo', quantity: 1, subtotal: 32 }] }),
      AHORA,
    );

    expect(texto).toContain('• 1 × Silpancho con todo — Bs 32,00');
    // La línea del producto sigue siendo UNA línea.
    const lineasProducto = texto.split('\n').filter((l) => l.startsWith('• '));
    expect(lineasProducto).toHaveLength(1);
  });

  it('un nombre larguísimo se recorta y no se come el caption', () => {
    const texto = buildStaffProofMessage(
      hechos(),
      pedido({ items: [{ name: 'X'.repeat(500), quantity: 1, subtotal: 32 }] }),
      AHORA,
    );

    expect(texto.length).toBeLessThanOrEqual(1024);
    expect(texto).toContain('💬 Abrir chat: https://wa.me/');
  });

  it('un carrito de 20 líneas cabe: se topan las líneas y se dice cuántas faltan', () => {
    // 20 es el máximo que admite create_order_web_v3, así que este es el peor
    // caso REAL, no uno inventado.
    const items: StaffProofOrderItem[] = Array.from({ length: 20 }, (_, i) => ({
      name: `Producto de nombre bastante largo ${String(i).padStart(2, '0')}`,
      quantity: 10,
      subtotal: 1234.5,
    }));

    const texto = buildStaffProofMessage(hechos(), pedido({ items }), AHORA);
    const lineasProducto = texto.split('\n').filter((l) => l.startsWith('• ') && l.includes('×'));

    expect(lineasProducto).toHaveLength(STAFF_NOTICE_MAX_ITEM_LINES);
    expect(texto).toContain('• … y 10 productos más');

    // Lo que NO puede perderse por meter productos.
    expect(texto.length).toBeLessThanOrEqual(1024);
    expect(texto).toContain('Total: Bs 52,00');
    expect(texto).toContain('Estado: Pendiente de revisión');
    expect(texto).toContain('Hora: ');
    expect(texto).toContain('💬 Abrir chat: https://wa.me/');
    // Y sin marca de recorte: el tope actuó antes que `fitCaption`.
    expect(texto).not.toContain('\n…');
  });

  it('«1 producto más» en singular', () => {
    const items: StaffProofOrderItem[] = Array.from(
      { length: STAFF_NOTICE_MAX_ITEM_LINES + 1 },
      (_, i) => ({ name: `Plato ${String(i).padStart(2, '0')}`, quantity: 1, subtotal: 10 }),
    );
    const texto = buildStaffProofMessage(hechos(), pedido({ items }), AHORA);
    expect(texto).toContain('• … y 1 producto más');
  });

  it('la rama de revisión manual NO lista productos', () => {
    // Ahí no hay pedido asociado del que fiarse; inventar un detalle sería peor
    // que no darlo.
    const texto = buildStaffProofMessage(
      hechos({ matchMethod: 'unresolved', routingException: 'signal_conflict', attemptId: null }),
      pedido(),
      AHORA,
    );
    expect(texto).toContain('⚠️ Comprobante para revisión manual');
    expect(texto).not.toContain('Productos:');
  });

  it('itemLines por sí sola no devuelve nada cuando no hay líneas', () => {
    expect(itemLines([])).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// CARACTERES QUE PUEDEN DESCUADRAR EL CAPTION
//
// `singleLine` limpiaba \r, \n y \t. Se le escapaban U+2028 y U+2029 —que
// también cortan línea— y las marcas bidireccionales, que no ocupan sitio pero
// invierten visualmente lo que va detrás. `unaLinea` cierra ese hueco antes de
// delegar en `singleLine`.
// ═══════════════════════════════════════════════════════════════════════════

describe('unaLinea — neutraliza controles sin tocar el idioma', () => {
  const SALTOS = [
    ['LF', '\u000A'], ['CR', '\u000D'], ['TAB', '\u0009'],
    ['VT', '\u000B'], ['FF', '\u000C'], ['NUL', '\u0000'],
    ['DEL', '\u007F'], ['C1 U+0085', '\u0085'], ['C1 U+009F', '\u009F'],
    ['LS U+2028', '\u2028'], ['PS U+2029', '\u2029'],
  ] as const;

  it('ningún control deja el texto en más de una línea', () => {
    for (const [etiqueta, ch] of SALTOS) {
      const r = unaLinea(`A${ch}B`, 60);
      expect(r.split(/\r|\n|\u2028|\u2029/), etiqueta).toHaveLength(1);
      // Y las palabras no se funden: el control deja un espacio.
      expect(r, etiqueta).toBe('A B');
    }
  });

  const INVISIBLES = [
    ['RLO U+202E', '\u202E'], ['LRO U+202D', '\u202D'], ['RLE U+202B', '\u202B'],
    ['LRM U+200E', '\u200E'], ['RLM U+200F', '\u200F'],
    ['RLI U+2067', '\u2067'], ['PDI U+2069', '\u2069'],
    ['ZWSP U+200B', '\u200B'], ['BOM U+FEFF', '\uFEFF'],
  ] as const;

  it('las marcas bidireccionales e invisibles se eliminan', () => {
    for (const [etiqueta, ch] of INVISIBLES) {
      const r = unaLinea(`Silpancho${ch}completo`, 60);
      expect(r, etiqueta).toBe('Silpanchocompleto');
      expect(r.includes(ch), etiqueta).toBe(false);
    }
  });

  it('el español y los emojis pasan intactos', () => {
    expect(unaLinea('Ñoquis con piña y jalapeño — ¡picante!', 80)).toBe(
      'Ñoquis con piña y jalapeño — ¡picante!',
    );
    expect(unaLinea('Café «Doble» 50% + té', 80)).toBe('Café «Doble» 50% + té');
    // El ZWJ (U+200D) NO se toca: es lo que mantiene unida la secuencia.
    expect(unaLinea('Familia 👨\u200D👩\u200D👧 grande', 80)).toBe('Familia 👨\u200D👩\u200D👧 grande');
    expect(unaLinea('Pollo 🍗 y papas 🍟', 80)).toBe('Pollo 🍗 y papas 🍟');
    // El selector de variación tampoco.
    expect(unaLinea('Sol ☀\uFE0F', 80)).toBe('Sol ☀\uFE0F');
  });

  it('sigue recortando a la longitud pedida', () => {
    expect(unaLinea('X'.repeat(100), 10)).toHaveLength(10);
    expect(unaLinea('\u202E'.repeat(100) + 'Hola', 40)).toBe('Hola');
  });
});

describe('el caption no se descuadra con nombres hostiles', () => {
  const HOSTIL = 'Silpancho\u2028completo\u202Eoiralp\u0000\u200B x';

  it('un nombre con controles deja UNA sola línea de producto', () => {
    const texto = buildStaffProofMessage(
      hechos(),
      pedido({ items: [{ name: HOSTIL, quantity: 1, subtotal: 32 }] }),
      AHORA,
    );

    const lineasProducto = texto.split('\n').filter((l) => l.startsWith('• '));
    expect(lineasProducto).toHaveLength(1);
    // Ni un solo carácter peligroso sobrevive en el mensaje entero.
    expect(texto).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/);
    expect(texto).not.toMatch(/[\u2028\u2029\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/);
  });

  it('y Total, Estado, Hora y el enlace siguen en su sitio', () => {
    const items = Array.from({ length: 20 }, (_, i) => ({
      name: `\u202E\u2028Producto hostil ${String(i).padStart(2, '0')}\u0000`,
      quantity: 10,
      subtotal: 1234.5,
    }));

    const texto = buildStaffProofMessage(hechos(), pedido({ items }), AHORA);

    expect(texto).toContain('Total: Bs 52,00');
    expect(texto).toContain('Estado: Pendiente de revisión');
    expect(texto).toContain('Hora: ');
    expect(texto).toContain('💬 Abrir chat: https://wa.me/59171234567');
    expect(texto.length).toBeLessThanOrEqual(1024);
  });

  it('el número de pedido también se sanea', () => {
    const texto = buildStaffProofMessage(
      hechos(),
      pedido({ orderNumber: 'ORD-\u2028000041\u202E' }),
      AHORA,
    );
    expect(texto).toContain('Pedido: ORD- 000041');
    expect(texto).not.toMatch(/[\u2028\u202E]/);
  });

  it('el nombre del cliente también se sanea', () => {
    const texto = buildStaffProofMessage(
      hechos(),
      pedido({ customerName: 'Ana\u2029Quispe\u200B' }),
      AHORA,
    );
    expect(texto).toContain('Cliente: Ana Quispe');
    expect(texto).not.toMatch(/[\u2029\u200B]/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 6D.3.D — EL TECLADO VIAJA POR LA CADENA
// ═══════════════════════════════════════════════════════════════════════════

/**
 * PROPAGACIÓN DEL TECLADO.
 *
 * Para este módulo el teclado es OPACO: no lo construye, no lo firma y no mira
 * dentro. Por eso aquí se usa un literal y no un token real — si estas pruebas
 * necesitaran firmar algo, sería la señal de que la responsabilidad se coló en
 * el sitio equivocado.
 *
 * Lo que se protege es lo único que este archivo decide: que el teclado llegue
 * a los TRES intentos, que sea el MISMO, y que sin él la petición no cambie.
 */
const TECLADO: TelegramInlineKeyboard = {
  inlineKeyboard: [
    [
      { text: '✅ Confirmar pago', callbackData: 'p1.a.AAAAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBB' },
      { text: '❌ Rechazar', callbackData: 'p1.r.AAAAAAAAAAAAAAAAAAAAAA.CCCCCCCCCCCCCCCCCCCCCC' },
    ],
  ],
};

const FOTO = { bytes: BYTES, mimeType: 'image/jpeg' };
const PDF = { bytes: BYTES, mimeType: 'application/pdf' };

describe('6D.3.D — el teclado llega a los tres intentos', () => {
  it('una foto lo lleva adjunto', async () => {
    const t = transporte({ kind: 'sent' });
    await deliverStaffNotice(t.sender, 'hola', FOTO, PROOF_ID, HOLGADO, TECLADO);

    expect(t.llamadas.map((l) => l.metodo)).toEqual(['sendPhoto']);
    expect(t.llamadas[0].markup).toBe(TECLADO);
    expect(t.llamadas[0].caption).toBe('hola');
  });

  it('un PDF lo lleva adjunto', async () => {
    const t = transporte({ kind: 'sent' });
    await deliverStaffNotice(t.sender, 'hola', PDF, PROOF_ID, HOLGADO, TECLADO);

    expect(t.llamadas.map((l) => l.metodo)).toEqual(['sendDocument']);
    expect(t.llamadas[0].markup).toBe(TECLADO);
  });

  it('un aviso sin archivo lo lleva en el texto', async () => {
    const t = transporte({ kind: 'sent' });
    await deliverStaffNotice(t.sender, 'hola', null, PROOF_ID, HOLGADO, TECLADO);

    expect(t.llamadas.map((l) => l.metodo)).toEqual(['sendText']);
    expect(t.llamadas[0].markup).toBe(TECLADO);
    expect(t.llamadas[0].texto).toBe(`hola\n\n${STAFF_NOTICE_NO_FILE}`);
  });

  it('photo → document conserva EL MISMO objeto, no una copia', async () => {
    const t = transporte({ kind: 'permanent', code: 'bad_request' }, { kind: 'sent' });
    await deliverStaffNotice(t.sender, 'hola', FOTO, PROOF_ID, HOLGADO, TECLADO);

    expect(t.llamadas.map((l) => l.metodo)).toEqual(['sendPhoto', 'sendDocument']);
    // `toBe`, identidad referencial: reconstruir el teclado en cada salto es
    // exactamente como se acaban mandando botones firmados con otra cosa.
    expect(t.llamadas[0].markup).toBe(TECLADO);
    expect(t.llamadas[1].markup).toBe(TECLADO);
    expect(t.llamadas[1].markup).toBe(t.llamadas[0].markup);
  });

  it('photo → document → text conserva EL MISMO objeto en los tres', async () => {
    const t = transporte(
      { kind: 'permanent', code: 'bad_request' },
      { kind: 'permanent', code: 'bad_request' },
      { kind: 'sent' },
    );
    await deliverStaffNotice(t.sender, 'hola', FOTO, PROOF_ID, HOLGADO, TECLADO);

    expect(t.llamadas.map((l) => l.metodo)).toEqual(['sendPhoto', 'sendDocument', 'sendText']);
    for (const l of t.llamadas) expect(l.markup).toBe(TECLADO);
  });

  it('el orden y el número de intentos NO cambian por llevar teclado', async () => {
    const respuestas: TelegramOutcome[] = [
      { kind: 'permanent', code: 'bad_request' },
      { kind: 'permanent', code: 'bad_request' },
      { kind: 'sent' },
    ];
    const con = transporte(...respuestas);
    const sin = transporte(...respuestas);

    const rCon = await deliverStaffNotice(con.sender, 'hola', FOTO, PROOF_ID, HOLGADO, TECLADO);
    const rSin = await deliverStaffNotice(sin.sender, 'hola', FOTO, PROOF_ID, HOLGADO);

    expect(rCon).toEqual(rSin);
    expect(con.llamadas.map((l) => l.metodo)).toEqual(sin.llamadas.map((l) => l.metodo));
    expect(con.llamadas.map((l) => l.techo)).toEqual(sin.llamadas.map((l) => l.techo));
  });
});

describe('6D.3.D — sin teclado, la petición es la de siempre', () => {
  it('el adjunto NO lleva la clave `replyMarkup`', async () => {
    // No basta con que valga `undefined`: el transporte mira `!== undefined`
    // para decidir si serializa, y una clave presente cambiaría el FormData.
    const t = transporte({ kind: 'sent' });
    await deliverStaffNotice(t.sender, 'hola', FOTO, PROOF_ID, HOLGADO);

    expect(t.llamadas[0].traeMarkup).toBe(false);
    expect(t.llamadas[0].markup).toBeUndefined();
  });

  it('`sendText` recibe `undefined`, no un teclado vacío', async () => {
    const t = transporte({ kind: 'sent' });
    await deliverStaffNotice(t.sender, 'hola', null, PROOF_ID, HOLGADO);

    expect(t.llamadas[0].traeMarkup).toBe(false);
    expect(t.llamadas[0].markup).toBeUndefined();
  });

  it('tampoco en los fallbacks', async () => {
    const t = transporte(
      { kind: 'permanent', code: 'bad_request' },
      { kind: 'permanent', code: 'bad_request' },
      { kind: 'sent' },
    );
    await deliverStaffNotice(t.sender, 'hola', FOTO, PROOF_ID, HOLGADO);

    expect(t.llamadas.map((l) => l.traeMarkup)).toEqual([false, false, false]);
  });
});

describe('6D.3.D — el caption no cambia ni un byte por llevar botones', () => {
  const casos: Array<[string, StaffProofFacts, StaffProofOrder | null]> = [
    ['asociado', hechos(), pedido()],
    ['tardío con episodio', hechos({ notifyLateAttempt: true }), pedido()],
    [
      'revisión manual sin episodio',
      hechos({ matchMethod: 'unresolved', attemptId: null }),
      null,
    ],
  ];

  for (const [nombre, facts, order] of casos) {
    it(`${nombre}: mismo texto se mande con teclado o sin él`, async () => {
      const texto = buildStaffProofMessage(facts, order, AHORA);

      const con = transporte({ kind: 'sent' });
      const sin = transporte({ kind: 'sent' });
      await deliverStaffNotice(con.sender, texto, FOTO, PROOF_ID, HOLGADO, TECLADO);
      await deliverStaffNotice(sin.sender, texto, FOTO, PROOF_ID, HOLGADO);

      // Idéntico carácter a carácter: el único cambio observable es el teclado.
      expect(con.llamadas[0].caption).toBe(sin.llamadas[0].caption);
      expect(con.llamadas[0].caption).toBe(texto);
      expect(con.llamadas[0].filename).toBe(sin.llamadas[0].filename);
    });
  }

  it('el texto de respaldo tampoco cambia', async () => {
    const con = transporte({ kind: 'sent' });
    const sin = transporte({ kind: 'sent' });
    await deliverStaffNotice(con.sender, 'hola', null, PROOF_ID, HOLGADO, TECLADO);
    await deliverStaffNotice(sin.sender, 'hola', null, PROOF_ID, HOLGADO);

    expect(con.llamadas[0].texto).toBe(sin.llamadas[0].texto);
  });

  it('el aviso sigue sin `parse_mode`: para Telegram esto es literal', () => {
    // Sin comentarios: el JSDoc explica precisamente que NO se manda
    // `parse_mode`, y buscarlo ahí haría fallar el test por decir la verdad.
    const fuente = readFileSync(fileURLToPath(new URL('./staff-notice.ts', import.meta.url)), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/^\s*\/\/.*$/gm, ' ');
    expect(fuente).not.toContain('parse_mode');
    expect(buildStaffProofMessage(hechos(), pedido(), AHORA)).not.toMatch(/[*_`]\w/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LA UBICACIÓN DE ENTREGA EN EL AVISO DE COMPROBANTE
//
// Reutiliza el MISMO formateador que la alerta de cotización pendiente, y las
// mismas coordenadas que ya viajaban en el embed del resumen: ni una consulta
// más, ni una segunda medición de distancia.
// ═══════════════════════════════════════════════════════════════════════════

describe('la ubicación de entrega en el aviso de comprobante', () => {
  it('un DELIVERY lleva la etiqueta y el enlace clicable', () => {
    const texto = buildStaffProofMessage(hechos(), pedido(), AHORA);
    expect(texto).toContain('📍 Ubicación del delivery:');
    expect(texto).toContain('https://www.google.com/maps/search/?api=1&query=-16.5,-68.15');
  });

  it('un pedido para RECOGER no lleva ubicación', () => {
    const texto = buildStaffProofMessage(
      hechos(),
      pedido({ deliveryType: 'pickup', deliveryAmount: 0 }),
      AHORA,
    );
    expect(texto).toContain('Modalidad: Recojo');
    expect(texto).not.toContain('📍');
    expect(texto).not.toContain('google.com/maps');
  });

  it('un delivery SIN coordenadas avisa igual, solo que sin la línea', () => {
    const texto = buildStaffProofMessage(
      hechos(),
      pedido({ deliveryLatitude: null, deliveryLongitude: null }),
      AHORA,
    );
    expect(texto).not.toContain('📍');
    expect(texto).toContain('Pedido: ORD-000039');
    expect(texto).toContain('Total: Bs 52,00');
    expect(texto).toContain('Estado: Pendiente de revisión');
    expect(texto).toContain('💬 Abrir chat:');
  });

  it('coordenadas inválidas se omiten sin romper el aviso', () => {
    for (const coords of [
      { deliveryLatitude: 91, deliveryLongitude: -68.15 },
      { deliveryLatitude: -16.5, deliveryLongitude: 181 },
      { deliveryLatitude: NaN, deliveryLongitude: NaN },
      { deliveryLatitude: -16.5, deliveryLongitude: null },
    ]) {
      const texto = buildStaffProofMessage(hechos(), pedido(coords), AHORA);
      expect(texto, JSON.stringify(coords)).not.toContain('google.com/maps');
      expect(texto, JSON.stringify(coords)).toContain('Estado: Pendiente de revisión');
    }
  });

  it('acepta los límites geográficos exactos', () => {
    const texto = buildStaffProofMessage(
      hechos(),
      pedido({ deliveryLatitude: 90, deliveryLongitude: -180 }),
      AHORA,
    );
    expect(texto).toContain('query=90,-180');
  });

  it('la ubicación NO desplaza al enlace de chat del final', () => {
    const lineas = buildStaffProofMessage(hechos(), pedido(), AHORA).split('\n');
    const ultima = [...lineas].reverse().find((l) => l !== '') as string;
    expect(ultima.startsWith('💬')).toBe(true);
  });

  it('el aviso de REVISIÓN MANUAL no publica ubicación', () => {
    // Sin pedido asociado no hay modalidad ni coordenadas de las que fiarse.
    const texto = buildStaffProofMessage(
      hechos({ matchMethod: 'unresolved', routingException: 'signal_conflict', attemptId: null }),
      null,
      AHORA,
    );
    expect(texto).toContain('Comprobante para revisión manual');
    expect(texto).not.toContain('📍');
  });

  it('no añade botones ni callback_data al texto', () => {
    const texto = buildStaffProofMessage(hechos(), pedido(), AHORA);
    expect(texto).not.toContain('callback_data');
    expect(texto).not.toContain('reply_markup');
  });

  it('no deja huecos dobles ni con ubicación ni sin ella', () => {
    expect(buildStaffProofMessage(hechos(), pedido(), AHORA)).not.toContain('\n\n\n');
    expect(
      buildStaffProofMessage(
        hechos(),
        pedido({ deliveryLatitude: null, deliveryLongitude: null }),
        AHORA,
      ),
    ).not.toContain('\n\n\n');
  });
});
