import { describe, it, expect, vi } from 'vitest';
import type { ProvenanceMessage } from '@/lib/kapso/channel/provenance';
import {
  WEBHOOK_LEASE_SECONDS,
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_RETRY_DELAYS_MS,
} from '@/lib/webhook/inbox';
import {
  capturePaymentProof,
  PAYMENT_PROOF_CAPTURE_LEASE_MS,
  type PaymentProofIntakeDeps,
} from './intake';
import { PaymentProofInProgressError, PaymentProofRetryableError } from './errors';
import type {
  ExistingProof,
  NewProofClaim,
  PaymentProofRepository,
  RouteAndClaimResult,
} from './repository';
import type { OrderCandidate, PriorSameFile } from './association';
import {
  createInvocationDeadline,
  PAYMENT_PROOF_MAX_DURATION_SECONDS,
  STAFF_NOTICE_COST_MS,
} from './notice-budget';
import type { StaffProofNoticeInput, StaffProofNoticePort } from './staff-notice';

/**
 * INTAKE DE COMPROBANTES — la máquina de estados (Fase 6D.2F.5D.5).
 *
 * Todo con dobles: ni red, ni Supabase, ni R2. Lo que se prueba aquí es lo que
 * ninguna pieza por separado puede probar — que los dos relojes no se mezclan,
 * que el claim no se puede pisar, y que un fallo llega al inbox durable
 * exactamente cuando debe y solo entonces.
 */

const WAMID = 'wamid.COMPROBANTE_1';
const TELEFONO = '59171234567';
/** Instante del PROVEEDOR. No envejece nunca. */
const RECIBIDO = new Date('2026-08-21T18:00:00.000Z');
/** Reloj del PROCESO. Se mueve. */
const OPERATIVO = new Date('2026-08-21T18:00:05.000Z');
const PROOF_ID = '11111111-2222-4333-8444-555555555555';
const CREADO = '2026-08-21T18:00:05.000Z';
const ATTEMPT_ID = '99999999-8888-4777-8666-555555555555';
/** Arranque de la invocación (5D.9L.2). Solo lo mira el aviso al mostrador. */
const T_INVOCACION = 1_800_000_000_000;

const REFS = {
  kapsoMediaUrl: 'https://app.kapso.ai/media/x',
  link: null,
  metaUrl: null,
};

function mensaje(over: Partial<ProvenanceMessage> = {}): ProvenanceMessage {
  return {
    providerMessageId: WAMID,
    providerConversationId: 'conv-1',
    customerPhone: TELEFONO,
    providerPhoneNumberId: 'pn-1',
    messageTimestamp: RECIBIDO.toISOString(),
    direction: 'inbound',
    origin: 'cloud_api',
    status: 'received',
    content: null,
    contentType: 'image',
    metadata: null,
    contextMessageId: null,
    image: {
      facts: {
        mediaId: 'media-1',
        sha256: 'abc',
        mimeType: 'image/jpeg',
        byteSize: 3,
        filename: null,
      },
      transient: REFS,
      caption: null,
    },
    ...over,
  } as ProvenanceMessage;
}

/** El mismo comprobante, pero adjuntado desde el explorador de archivos. */
function comoDocumento(mimeType: string, filename: string): ProvenanceMessage {
  return mensaje({
    contentType: 'document',
    image: null,
    document: {
      facts: { mediaId: 'media-2', sha256: 'def', mimeType, byteSize: 3, filename },
      transient: REFS,
      caption: null,
    },
  });
}

function filaExistente(over: Partial<ExistingProof> = {}): ExistingProof {
  return {
    proofId: PROOF_ID,
    createdAt: CREADO,
    captureStatus: 'capturing',
    captureErrorCode: null,
    captureAttemptCount: 1,
    captureMaxAttempts: 3,
    captureClaimedAt: OPERATIVO.toISOString(),
    mediaMimeType: 'image/jpeg',
    mediaByteSize: 3,
    attemptId: null,
    matchMethod: 'single_open_qr_order',
    routingException: null,
    ...over,
  };
}

interface Dobles {
  deps: PaymentProofIntakeDeps;
  insertadas: NewProofClaim[];
  descargas: number;
  subidas: number;
  reclamos: { attempt: number }[];
  guardados: { attempt: number }[];
  fallos: { attempt: number; errorCode: string }[];
  candidatosPedidos: { receivedAt: Date | null }[];
  resumenes: number;
}

function dobles(options: {
  candidatos?: readonly OrderCandidate[];
  previos?: readonly PriorSameFile[];
  insert?: RouteAndClaimResult;
  existente?: ExistingProof | null;
  reclaimOk?: boolean;
  storedOk?: boolean;
  failedOk?: boolean;
  configurado?: boolean;
  descarga?: { ok: true; bytes: Uint8Array; mimeType: string } | { ok: false; error: string };
  subida?: { ok: false; error: string };
  operationalNow?: Date;
  /** 5D.9L.2: puerto espía del aviso al mostrador. Sin él, no hay aviso. */
  staffNotice?: StaffProofNoticePort;
  /** 5D.9L.2: ms que la invocación lleva gastados cuando empieza la captura. */
  gastado?: number;
} = {}): Dobles {
  const estado: Dobles = {
    insertadas: [],
    descargas: 0,
    subidas: 0,
    reclamos: [],
    guardados: [],
    fallos: [],
    candidatosPedidos: [],
    resumenes: 0,
    deps: null as unknown as PaymentProofIntakeDeps,
  };

  const repository: PaymentProofRepository = {
    async findOrderCandidates(input) {
      estado.candidatosPedidos.push({ receivedAt: input.receivedAt });
      return options.candidatos ?? [candidatoAbierto()];
    },
    async findPriorSameFile() {
      return options.previos ?? [];
    },
    async routeAndClaim(input) {
      estado.insertadas.push(input);
      return (
        options.insert ?? {
          ok: true,
          proof: {
            proofId: PROOF_ID,
            createdAt: CREADO,
            attempt: 1,
            maxAttempts: 3,
            mediaMimeType: input.mediaMimeType,
            mediaByteSize: input.mediaByteSize,
            // La RPC no degrada nada por defecto: devuelve lo que se le propuso.
            attemptId: input.association.orderId === null ? null : ATTEMPT_ID,
            matchMethod: input.association.match as never,
            routingException: input.association.routingException,
            attemptCreated: input.association.orderId !== null,
            notifyLate: false,
            notifyLateAttempt: false,
          },
        }
      );
    },
    async readProof() {
      return options.existente === undefined ? filaExistente() : options.existente;
    },
    async reclaim(input) {
      estado.reclamos.push({ attempt: input.attempt });
      return options.reclaimOk ?? true;
    },
    async markStored(input) {
      estado.guardados.push({ attempt: input.attempt });
      return options.storedOk ?? true;
    },
    async markFailed(input) {
      estado.fallos.push({ attempt: input.attempt, errorCode: input.errorCode });
      return options.failedOk ?? true;
    },
    async readOrderSummary() {
      // Este doble NO lo usa el intake: el resumen lo lee la fábrica de
      // `service.ts`, ya fuera del orquestador. Aquí solo satisface el puerto.
      estado.resumenes += 1;
      return null;
    },
  };

  estado.deps = {
    repository,
    storage: {
      isConfigured: () => options.configurado ?? true,
      async put() {
        estado.subidas += 1;
        if (options.subida) return options.subida;
        return {
          ok: true,
          key: `ns/2026/08/${PROOF_ID}.jpg`,
          provider: 'r2',
          namespace: 'ns',
          storedAt: '2026-08-21T18:00:06.000Z',
          expiresAt: '2026-09-20T18:00:06.000Z',
        };
      },
    },
    download: {
      async download() {
        estado.descargas += 1;
        return (
          options.descarga ?? { ok: true, bytes: new Uint8Array([1, 2, 3]), mimeType: 'image/jpeg' }
        );
      },
    },
    clock: () => options.operationalNow ?? OPERATIVO,
    // 5D.9L.2: deadline de la invocación. Por defecto recién empezada, así que
    // el presupuesto no interfiere con los tests que no van de presupuesto.
    deadline: createInvocationDeadline(
      T_INVOCACION,
      PAYMENT_PROOF_MAX_DURATION_SECONDS,
      () => T_INVOCACION + (options.gastado ?? 0),
    ),
    staffNotice: options.staffNotice,
  };

  return estado;
}

function candidatoAbierto(over: Partial<OrderCandidate> = {}): OrderCandidate {
  return {
    orderId: 'order-a',
    customerPhone: TELEFONO,
    paymentMethod: 'qr',
    status: 'confirmed',
    confirmationExternalMessageId: 'wamid.QR',
    confirmationSentAt: new Date(RECIBIDO.getTime() - 60 * 60 * 1000),
    hasAcceptedProof: false,
    ...over,
  };
}

// ══════════════════════════════════════════════════════════════════════════
describe('camino feliz', () => {
  it('imagen normal: asocia, reclama, descarga y guarda', async () => {
    const d = dobles();

    const res = await capturePaymentProof(mensaje(), d.deps);

    expect(res).toMatchObject({ result: 'captured', proofId: PROOF_ID });
    expect(d.insertadas[0].association.match).toBe('single_open_qr_order');
    expect(d.insertadas[0].contentType).toBe('image');
    expect(d.descargas).toBe(1);
    expect(d.subidas).toBe(1);
    expect(d.guardados).toEqual([{ attempt: 1 }]);
  });

  it('IMAGEN COMO DOCUMENTO: mismo recorrido, content_type distinto', async () => {
    // Adjuntada desde el explorador en vez de la galería. Es la misma foto.
    const d = dobles();

    const res = await capturePaymentProof(comoDocumento('image/jpeg', 'comprobante.jpg'), d.deps);

    expect(res).toMatchObject({ result: 'captured' });
    // `content_type` registra CÓMO llegó; el MIME dice QUÉ es. Las dos son ciertas.
    expect(d.insertadas[0].contentType).toBe('document');
    expect(d.insertadas[0].mediaMimeType).toBe('image/jpeg');
    expect(d.insertadas[0].mediaFilename).toBe('comprobante.jpg');
  });

  it('PDF como documento', async () => {
    const d = dobles({
      descarga: { ok: true, bytes: new Uint8Array([1, 2, 3]), mimeType: 'application/pdf' },
    });

    const res = await capturePaymentProof(comoDocumento('application/pdf', 'C.pdf'), d.deps);

    expect(res).toMatchObject({ result: 'captured' });
    expect(d.insertadas[0].contentType).toBe('document');
  });

  it('octet-stream que resulta ser PDF: gana el tipo REAL de la descarga', async () => {
    // El sniffer ya decidió dentro de `downloadMedia`; aquí lo que importa es
    // que el tipo con el que se sube es el real, no el declarado.
    const d = dobles({
      descarga: { ok: true, bytes: new Uint8Array([1, 2, 3]), mimeType: 'application/pdf' },
    });
    const put = vi.spyOn(d.deps.storage, 'put');

    await capturePaymentProof(comoDocumento('application/pdf', 'C.pdf'), d.deps);

    expect(put.mock.calls[0][0].mimeType).toBe('application/pdf');
  });

  it('AMBIGUOUS se captura igual, sin order_id', async () => {
    // El archivo caduca en horas; una bandeja de sin asignar vacía no sirve.
    const d = dobles({
      candidatos: [
        candidatoAbierto({ orderId: 'a', confirmationExternalMessageId: 'wamid.A' }),
        candidatoAbierto({ orderId: 'b', confirmationExternalMessageId: 'wamid.B' }),
      ],
    });

    const res = await capturePaymentProof(mensaje(), d.deps);

    expect(res).toMatchObject({ result: 'captured' });
    // 5D.9J: dos QR abiertos DENTRO de la ventana automática ya no paran el
    // routing. Se elige el de confirmación más reciente y se deja dicho que se
    // eligió — `current_qr_order`, nunca `single_open_qr_order`.
    expect(d.insertadas[0].association.match).toBe('current_qr_order');
    expect(d.insertadas[0].association.orderId).not.toBeNull();
    expect(d.insertadas[0].association.candidateCount).toBe(2);
  });
});

// ══════════════════════════════════════════════════════════════════════════
describe('lo que NO se captura', () => {
  it('no_match: ni fila, ni descarga, ni R2', async () => {
    const d = dobles({ candidatos: [] });

    expect(await capturePaymentProof(mensaje(), d.deps)).toEqual({
      result: 'skipped',
      reason: 'no_match',
    });
    expect(d.insertadas).toHaveLength(0);
    expect(d.descargas).toBe(0);
    expect(d.subidas).toBe(0);
  });

  it('un MIME que no sirve se descarta ANTES de consultar nada', async () => {
    const d = dobles();

    const res = await capturePaymentProof(comoDocumento('application/vnd.ms-excel', 'x.xls'), d.deps);

    expect(res).toEqual({ result: 'skipped', reason: 'unsupported_mime' });
    expect(d.candidatosPedidos).toHaveLength(0);
    expect(d.descargas).toBe(0);
  });

  it('un mensaje sin adjunto no es candidato', async () => {
    const d = dobles();
    const texto = mensaje({ contentType: 'text', image: null, content: 'hola' });

    expect(await capturePaymentProof(texto, d.deps)).toEqual({
      result: 'skipped',
      reason: 'not_media',
    });
  });

  it('sin WAMID no hay claim posible', async () => {
    const d = dobles();

    expect(await capturePaymentProof(mensaje({ providerMessageId: null }), d.deps)).toEqual({
      result: 'skipped',
      reason: 'no_wamid',
    });
    expect(d.insertadas).toHaveLength(0);
  });
});

// ══════════════════════════════════════════════════════════════════════════
describe('storage sin configurar', () => {
  it('lanza ANTES del INSERT: no deja una fila condenada', async () => {
    // Crear la fila la condenaría: nacería y moriría `failed` sin que nadie
    // pudiera hacer nada, y el archivo se perdería al caducar sus URLs.
    const d = dobles({ configurado: false });

    await expect(capturePaymentProof(mensaje(), d.deps)).rejects.toBeInstanceOf(
      PaymentProofRetryableError,
    );
    expect(d.insertadas).toHaveLength(0);
    // La asociación SÍ corrió: es una lectura barata, y saber si el mensaje iba a
    // capturarse es justo lo que evita molestar al almacenamiento sin motivo.
    expect(d.candidatosPedidos).toHaveLength(1);
  });

  it('el mensaje del error no filtra nada', async () => {
    const d = dobles({ configurado: false });

    await expect(capturePaymentProof(mensaje(), d.deps)).rejects.toThrow(
      'payment_proof_capture:not_configured',
    );
  });
});

// ══════════════════════════════════════════════════════════════════════════
describe('LOS DOS RELOJES', () => {
  it('A · la asociación usa receivedAt, NO el reloj operativo', async () => {
    const d = dobles({ operationalNow: new Date('2026-09-01T00:00:00.000Z') });

    await capturePaymentProof(mensaje(), d.deps);

    expect(d.candidatosPedidos[0].receivedAt?.toISOString()).toBe(RECIBIDO.toISOString());
  });

  it('E · el mismo inbound procesado mucho después asocia IGUAL', async () => {
    const ahora = dobles({ operationalNow: OPERATIVO });
    const tarde = dobles({ operationalNow: new Date('2026-09-15T03:00:00.000Z') });

    await capturePaymentProof(mensaje(), ahora.deps);
    await capturePaymentProof(mensaje(), tarde.deps);

    expect(tarde.insertadas[0].association.match).toBe(ahora.insertadas[0].association.match);
    expect(tarde.insertadas[0].association.orderId).toBe(ahora.insertadas[0].association.orderId);
    expect(tarde.insertadas[0].association.candidateCount).toBe(ahora.insertadas[0].association.candidateCount);
  });

  it('C · un webhook VIEJO con un claim RECIÉN creado sigue fresco', async () => {
    // El caso que delata la mezcla de relojes: el mensaje es de hace horas, pero
    // el claim se creó hace un segundo. Nadie debe robárselo.
    const operationalNow = new Date('2026-08-22T06:00:00.000Z');
    const d = dobles({
      insert: { ok: false, conflict: true },
      existente: filaExistente({
        captureClaimedAt: new Date(operationalNow.getTime() - 1_000).toISOString(),
      }),
      operationalNow,
    });

    await expect(capturePaymentProof(mensaje(), d.deps)).rejects.toBeInstanceOf(
      PaymentProofInProgressError,
    );
    expect(d.reclamos).toHaveLength(0);
    expect(d.descargas).toBe(0);
  });

  it('B · con receivedAt el claim parecería fresco para siempre; con el operativo no', async () => {
    // `capture_claimed_at` es POSTERIOR a `receivedAt`, así que compararlo
    // contra el instante del proveedor daría «fresco» eternamente.
    const claimedAt = new Date(RECIBIDO.getTime() + 5_000);
    const operationalNow = new Date(RECIBIDO.getTime() + 10 * 60 * 60 * 1000);
    const d = dobles({
      insert: { ok: false, conflict: true },
      existente: filaExistente({ captureClaimedAt: claimedAt.toISOString() }),
      operationalNow,
    });

    const res = await capturePaymentProof(mensaje(), d.deps);

    expect(claimedAt.getTime()).toBeGreaterThan(RECIBIDO.getTime());
    expect(res).toMatchObject({ result: 'captured' });
    expect(d.reclamos).toEqual([{ attempt: 1 }]);
  });

  it('D · pasado el lease operativo, el claim es reclamable', async () => {
    const claimedAt = new Date(OPERATIVO.getTime());
    const d = dobles({
      insert: { ok: false, conflict: true },
      existente: filaExistente({ captureClaimedAt: claimedAt.toISOString() }),
      operationalNow: new Date(claimedAt.getTime() + PAYMENT_PROOF_CAPTURE_LEASE_MS + 1),
    });

    await capturePaymentProof(mensaje(), d.deps);

    expect(d.reclamos).toEqual([{ attempt: 1 }]);
  });

  it('el borde del lease: a los 60 s justos ya es reclamable, un ms antes no', async () => {
    // La regla es `claimedAt > operationalNow - LEASE`. En el instante exacto la
    // desigualdad estricta falla, así que el claim deja de estar fresco.
    const claimedAt = new Date(OPERATIVO.getTime());
    function conAntiguedad(ms: number) {
      return dobles({
        insert: { ok: false, conflict: true },
        existente: filaExistente({ captureClaimedAt: claimedAt.toISOString() }),
        operationalNow: new Date(claimedAt.getTime() + ms),
      });
    }

    const justoAntes = conAntiguedad(PAYMENT_PROOF_CAPTURE_LEASE_MS - 1);
    await expect(capturePaymentProof(mensaje(), justoAntes.deps)).rejects.toBeInstanceOf(
      PaymentProofInProgressError,
    );
    expect(justoAntes.reclamos).toHaveLength(0);

    const justoEnElBorde = conAntiguedad(PAYMENT_PROOF_CAPTURE_LEASE_MS);
    expect(await capturePaymentProof(mensaje(), justoEnElBorde.deps)).toMatchObject({
      result: 'captured',
    });
    expect(justoEnElBorde.reclamos).toEqual([{ attempt: 1 }]);
  });

  it('el lease cubre el CRASH: al reclamarse el evento, el claim ya venció', async () => {
    // `WEBHOOK_LEASE_SECONDS` NO es el retraso entre reintentos — eso son
    // `WEBHOOK_RETRY_DELAYS_MS`. Es el lease del `processing`: cuando un proceso
    // muere SIN soltar la fila, esta vuelve a estar disponible a los 90 s.
    //
    // Esa es la invariante que importa, y es la del camino de crash: para
    // cuando el inbox pueda reclamar el evento abandonado, el claim de captura
    // (60 s) ya venció, así que el nuevo intento puede tomarlo.
    expect(PAYMENT_PROOF_CAPTURE_LEASE_MS).toBeLessThan(WEBHOOK_LEASE_SECONDS * 1000);
  });

  it('el presupuesto de reintentos ALCANZA a vencer el lease de captura', async () => {
    // La otra mitad, y la que el test anterior NO demuestra: por el camino de
    // `throw`, el evento vuelve enseguida (2 s), mucho antes de que venza el
    // claim. Si los reintentos se agotaran dentro de esos 60 s, un claim
    // abandonado no se reclamaría nunca.
    //
    // Elegibilidad acumulada desde el primer fallo, con los retrasos REALES:
    let acumulado = 0;
    const elegibilidades: number[] = [];
    for (let intentos = 1; intentos < WEBHOOK_MAX_ATTEMPTS; intentos += 1) {
      const indice = Math.min(intentos - 1, WEBHOOK_RETRY_DELAYS_MS.length - 1);
      acumulado += WEBHOOK_RETRY_DELAYS_MS[indice];
      elegibilidades.push(acumulado);
    }

    // El ÚLTIMO intento disponible cae MUY por encima del lease de captura.
    const ultimo = elegibilidades[elegibilidades.length - 1];
    expect(ultimo).toBeGreaterThan(PAYMENT_PROOF_CAPTURE_LEASE_MS);
    // Y con margen: no es que quepa por los pelos.
    expect(ultimo).toBeGreaterThan(PAYMENT_PROOF_CAPTURE_LEASE_MS * 2);
  });

  it('G · sin instante del proveedor: solo nivel 1; sin reply exacto, no_match', async () => {
    const sinReloj = mensaje({ messageTimestamp: null });
    const d = dobles();

    expect(await capturePaymentProof(sinReloj, d.deps)).toEqual({
      result: 'skipped',
      reason: 'no_match',
    });
    expect(d.candidatosPedidos[0].receivedAt).toBeNull();
  });

  it('G · sin instante del proveedor, un reply exacto SÍ funciona', async () => {
    const sinReloj = mensaje({ messageTimestamp: null, contextMessageId: 'wamid.QR' });
    const d = dobles();

    const res = await capturePaymentProof(sinReloj, d.deps);

    expect(res).toMatchObject({ result: 'captured' });
    expect(d.insertadas[0].association.match).toBe('reply_to_qr');
    // `received_at` es NOT NULL: se usa el operativo y queda constancia.
    expect(d.insertadas[0].receivedAt.toISOString()).toBe(OPERATIVO.toISOString());
  });
});

// ══════════════════════════════════════════════════════════════════════════
describe('reentrega — máquina de estados del reclaim', () => {
  it('M · ya guardado: ni descarga ni sube otra vez', async () => {
    const d = dobles({
      insert: { ok: false, conflict: true },
      existente: filaExistente({ captureStatus: 'stored', captureClaimedAt: null }),
    });

    expect(await capturePaymentProof(mensaje(), d.deps)).toEqual({
      result: 'already_captured',
      proofId: PROOF_ID,
    });
    expect(d.descargas).toBe(0);
    expect(d.subidas).toBe(0);
    expect(d.reclamos).toHaveLength(0);
  });

  it('I · failed con error REINTENTABLE se reclama', async () => {
    const d = dobles({
      insert: { ok: false, conflict: true },
      existente: filaExistente({
        captureStatus: 'failed',
        captureErrorCode: 'transient',
        captureClaimedAt: null,
        captureAttemptCount: 1,
      }),
    });

    const res = await capturePaymentProof(mensaje(), d.deps);

    expect(d.reclamos).toEqual([{ attempt: 1 }]);
    expect(res).toMatchObject({ result: 'captured' });
    // El cierre usa el intento NUEVO: el fencing avanzó.
    expect(d.guardados).toEqual([{ attempt: 2 }]);
  });

  it('H · failed con error TERMINAL no se reclama, aunque sobre presupuesto', async () => {
    const d = dobles({
      insert: { ok: false, conflict: true },
      existente: filaExistente({
        captureStatus: 'failed',
        captureErrorCode: 'unauthorized',
        captureClaimedAt: null,
        captureAttemptCount: 1,
        captureMaxAttempts: 3,
      }),
    });

    const res = await capturePaymentProof(mensaje(), d.deps);

    expect(res).toEqual({
      result: 'failed',
      proofId: PROOF_ID,
      errorCode: 'unauthorized',
      terminal: true,
    });
    expect(d.reclamos).toHaveLength(0);
    expect(d.descargas).toBe(0);
  });

  it('unsupported_mime con 1/3 tampoco se reclama', async () => {
    const d = dobles({
      insert: { ok: false, conflict: true },
      existente: filaExistente({
        captureStatus: 'failed',
        captureErrorCode: 'unsupported_mime',
        captureClaimedAt: null,
        captureAttemptCount: 1,
      }),
    });

    expect(await capturePaymentProof(mensaje(), d.deps)).toMatchObject({ terminal: true });
    expect(d.reclamos).toHaveLength(0);
  });

  it('reintentable pero SIN presupuesto no se reclama', async () => {
    const d = dobles({
      insert: { ok: false, conflict: true },
      existente: filaExistente({
        captureStatus: 'failed',
        captureErrorCode: 'transient',
        captureClaimedAt: null,
        captureAttemptCount: 3,
        captureMaxAttempts: 3,
      }),
    });

    expect(await capturePaymentProof(mensaje(), d.deps)).toMatchObject({
      result: 'failed',
      errorCode: 'transient',
    });
    expect(d.reclamos).toHaveLength(0);
  });

  it('dos reclamadores compiten y solo uno gana', async () => {
    const d = dobles({
      insert: { ok: false, conflict: true },
      existente: filaExistente({
        captureStatus: 'failed',
        captureErrorCode: 'transient',
        captureClaimedAt: null,
      }),
      // El CAS devuelve 0 filas: otro se lo llevó.
      reclaimOk: false,
    });

    await expect(capturePaymentProof(mensaje(), d.deps)).rejects.toBeInstanceOf(
      PaymentProofInProgressError,
    );
    expect(d.descargas).toBe(0);
  });

  it('un estado desconocido no se toca', async () => {
    const d = dobles({
      insert: { ok: false, conflict: true },
      existente: filaExistente({ captureStatus: 'algo_raro' }),
    });

    await expect(capturePaymentProof(mensaje(), d.deps)).rejects.toBeInstanceOf(
      PaymentProofInProgressError,
    );
    expect(d.reclamos).toHaveLength(0);
  });
});

// ══════════════════════════════════════════════════════════════════════════
describe('fallos de captura y propagación al inbox', () => {
  it('la descarga falla con algo reintentable: marca failed y LANZA', async () => {
    const d = dobles({ descarga: { ok: false, error: 'transient' } });

    await expect(capturePaymentProof(mensaje(), d.deps)).rejects.toBeInstanceOf(
      PaymentProofRetryableError,
    );
    expect(d.fallos).toEqual([{ attempt: 1, errorCode: 'transient' }]);
    expect(d.subidas).toBe(0);
  });

  it('R2 falla con algo reintentable: marca failed y LANZA', async () => {
    const d = dobles({ subida: { ok: false, error: 'transient' } });

    await expect(capturePaymentProof(mensaje(), d.deps)).rejects.toThrow(
      'payment_proof_capture:transient',
    );
    expect(d.fallos).toEqual([{ attempt: 1, errorCode: 'transient' }]);
  });

  it('J · un error TERMINAL marca failed, NO lanza y NO toca el contador', async () => {
    const d = dobles({ subida: { ok: false, error: 'object_conflict' } });

    const res = await capturePaymentProof(mensaje(), d.deps);

    expect(res).toEqual({
      result: 'failed',
      proofId: PROOF_ID,
      errorCode: 'object_conflict',
      terminal: true,
    });
    // El CAS va con el intento REAL (1), no con el máximo: el contador no miente.
    expect(d.fallos).toEqual([{ attempt: 1, errorCode: 'object_conflict' }]);
  });

  it('K · reintentable en el ÚLTIMO intento no vuelve a lanzar', async () => {
    const d = dobles({
      insert: {
        ok: true,
        proof: {
          proofId: PROOF_ID,
          createdAt: CREADO,
          attempt: 3,
          maxAttempts: 3,
          mediaMimeType: 'image/jpeg',
          mediaByteSize: 3,
          attemptId: ATTEMPT_ID,
          matchMethod: 'single_open_qr_order',
          routingException: null,
          attemptCreated: true,
          notifyLate: false,
          notifyLateAttempt: false,
        },
      },
      descarga: { ok: false, error: 'transient' },
    });

    const res = await capturePaymentProof(mensaje(), d.deps);

    expect(res).toMatchObject({ result: 'failed', errorCode: 'transient', terminal: false });
    expect(d.fallos).toEqual([{ attempt: 3, errorCode: 'transient' }]);
  });

  it('L · claim perdido: no propaga el fallo viejo', async () => {
    // Un escritor rezagado no puede convertir el éxito de otro en un 500 nuestro.
    const d = dobles({ descarga: { ok: false, error: 'transient' }, failedOk: false });

    const res = await capturePaymentProof(mensaje(), d.deps);

    expect(res).toEqual({ result: 'lost_claim', proofId: PROOF_ID });
  });

  it('L · claim perdido en el ÉXITO tampoco se fuerza', async () => {
    const d = dobles({ storedOk: false });

    expect(await capturePaymentProof(mensaje(), d.deps)).toEqual({
      result: 'lost_claim',
      proofId: PROOF_ID,
    });
  });

  it('tamaño distinto del declarado: size_mismatch, reintentable, sin subir', async () => {
    // Casi siempre es una transferencia truncada, y eso sí se arregla reintentando.
    const d = dobles({
      descarga: { ok: true, bytes: new Uint8Array([1, 2]), mimeType: 'image/jpeg' },
    });

    await expect(capturePaymentProof(mensaje(), d.deps)).rejects.toThrow(
      'payment_proof_capture:size_mismatch',
    );
    expect(d.subidas).toBe(0);
    expect(d.fallos).toEqual([{ attempt: 1, errorCode: 'size_mismatch' }]);
  });

  it('sin tamaño declarado no hay nada que comparar', async () => {
    const sinTamano = mensaje({
      image: {
        facts: { mediaId: 'm', sha256: null, mimeType: 'image/jpeg', byteSize: null, filename: null },
        transient: REFS,
        caption: null,
      },
    });
    const d = dobles();

    expect(await capturePaymentProof(sinTamano, d.deps)).toMatchObject({ result: 'captured' });
  });

  it('el MIME real que no pasa la lista blanca es terminal', async () => {
    const d = dobles({ descarga: { ok: false, error: 'unsupported_mime' } });

    const res = await capturePaymentProof(mensaje(), d.deps);

    expect(res).toMatchObject({ result: 'failed', errorCode: 'unsupported_mime', terminal: true });
  });
});

// ═══════════════════════════════════════════════════════════════════════
describe('CRASH — un claim abandonado SIEMPRE vuelve a ser reclamable', () => {
  it('el ciclo completo: crash → reentrega temprana → lease vencido → stored', async () => {
    // Es el escenario que casi se nos escapa. Un proceso muere entre el INSERT y
    // el CAS de cierre; la fila queda `capturing`. Si una reentrega temprana
    // devolviera un desenlace normal, el inbox marcaría el evento `processed` y
    // NADIE volvería cuando el claim venciera: `capturing` para siempre.

    // ── t=0 · primer intento: reclama e insertaría… y el proceso muere ────────
    const t0 = new Date('2026-08-21T18:00:05.000Z');
    const primero = dobles({ operationalNow: t0 });
    // Se simula el crash haciendo que la descarga nunca vuelva a cerrar la fila:
    // el proceso desaparece justo después del INSERT.
    primero.deps.download = {
      async download() {
        throw new Error('el proceso muere aqui');
      },
    };
    await expect(capturePaymentProof(mensaje(), primero.deps)).rejects.toThrow();
    expect(primero.insertadas).toHaveLength(1);
    // Nadie cerró nada: la fila se queda `capturing` con su claim de t=0.
    expect(primero.fallos).toHaveLength(0);
    expect(primero.guardados).toHaveLength(0);

    const abandonada = filaExistente({
      captureStatus: 'capturing',
      captureAttemptCount: 1,
      captureClaimedAt: t0.toISOString(),
    });

    // ── t=20 s · reentrega TEMPRANA: el claim aún es fresco ──────────────────
    const temprana = dobles({
      insert: { ok: false, conflict: true },
      existente: abandonada,
      operationalNow: new Date(t0.getTime() + 20_000),
    });

    // LO IMPORTANTE: lanza. Así el evento NO se resuelve y el inbox lo reagenda.
    await expect(capturePaymentProof(mensaje(), temprana.deps)).rejects.toBeInstanceOf(
      PaymentProofInProgressError,
    );
    // Y no toca la fila: ni contador, ni estado, ni código de error.
    expect(temprana.reclamos).toHaveLength(0);
    expect(temprana.fallos).toHaveLength(0);
    expect(temprana.guardados).toHaveLength(0);

    // ── t=61 s · el lease venció: ahora sí se reclama y se captura ───────────
    const tardia = dobles({
      insert: { ok: false, conflict: true },
      existente: abandonada,
      operationalNow: new Date(t0.getTime() + PAYMENT_PROOF_CAPTURE_LEASE_MS + 1_000),
    });

    const res = await capturePaymentProof(mensaje(), tardia.deps);

    expect(tardia.reclamos).toEqual([{ attempt: 1 }]);
    expect(res).toMatchObject({ result: 'captured' });
    expect(tardia.guardados).toEqual([{ attempt: 2 }]);
  });
});

// ═══════════════════════════════════════════════════════════════════════
describe('R2 mal configurado NO puede tumbar el resto del sistema', () => {
  function sinConfigurar(options: Parameters<typeof dobles>[0] = {}) {
    const d = dobles({ ...options, configurado: false });
    // Si alguien preguntara por la config, se sabría.
    const espia = vi.spyOn(d.deps.storage, 'isConfigured');
    return { d, espia };
  }

  it('un mensaje de TEXTO ni pregunta por el almacenamiento', async () => {
    const { d, espia } = sinConfigurar();
    const texto = mensaje({ contentType: 'text', image: null, content: 'hola' });

    expect(await capturePaymentProof(texto, d.deps)).toEqual({
      result: 'skipped',
      reason: 'not_media',
    });
    expect(espia).not.toHaveBeenCalled();
  });

  it('una UBICACIÓN tampoco', async () => {
    const { d, espia } = sinConfigurar();
    const ubicacion = mensaje({ contentType: 'location', image: null });

    expect(await capturePaymentProof(ubicacion, d.deps)).toMatchObject({ result: 'skipped' });
    expect(espia).not.toHaveBeenCalled();
  });

  it('un archivo que NO es comprobante posible tampoco', async () => {
    const { d, espia } = sinConfigurar();

    await capturePaymentProof(comoDocumento('application/vnd.ms-excel', 'x.xls'), d.deps);

    expect(espia).not.toHaveBeenCalled();
  });

  it('una imagen que da no_match tampoco: nunca iba a almacenarse', async () => {
    const { d, espia } = sinConfigurar({ candidatos: [] });

    expect(await capturePaymentProof(mensaje(), d.deps)).toEqual({
      result: 'skipped',
      reason: 'no_match',
    });
    expect(espia).not.toHaveBeenCalled();
  });

  it('un comprobante REALMENTE capturable sí pregunta — y lanza sin dejar fila', async () => {
    const { d, espia } = sinConfigurar();

    await expect(capturePaymentProof(mensaje(), d.deps)).rejects.toThrow(
      'payment_proof_capture:not_configured',
    );
    expect(espia).toHaveBeenCalledTimes(1);
    expect(d.insertadas).toHaveLength(0);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 5D.9L.2 · EL AVISO AL MOSTRADOR, EJECUTANDO EL INTAKE
//
// Nada de leer el archivo: se corre `capturePaymentProof` con los dobles de
// siempre y se mira si el puerto espía recibió o no la llamada. Es la única
// forma de comprobar que el aviso cuelga del desenlace y no de la forma del
// código.
// ══════════════════════════════════════════════════════════════════════════

/** Puerto espía: registra cada aviso y, si se le pide, revienta. */
function espia(options: { throws?: boolean } = {}) {
  const avisos: StaffProofNoticeInput[] = [];
  const port: StaffProofNoticePort = {
    async notify(input) {
      avisos.push(input);
      if (options.throws) throw new Error('telegram 500 x-api-key=SECRETO');
    },
  };
  return { port, avisos };
}

const PDF = { ok: true as const, bytes: new Uint8Array([9, 9, 9]), mimeType: 'application/pdf' };
const GIF = { ok: true as const, bytes: new Uint8Array([7, 7, 7]), mimeType: 'image/gif' };

describe('5D.9L.2 — cuándo avisa de verdad', () => {
  it('imagen asociada: avisa UNA vez, con los hechos escritos', async () => {
    const s = espia();
    const d = dobles({ staffNotice: s.port });

    const r = await capturePaymentProof(mensaje(), d.deps);

    expect(r.result).toBe('captured');
    expect(s.avisos).toHaveLength(1);
    expect(s.avisos[0].facts).toMatchObject({
      proofId: PROOF_ID,
      customerPhone: TELEFONO,
      attemptId: ATTEMPT_ID,
      routingException: null,
      notifyLate: false,
      notifyLateAttempt: false,
    });
    expect(s.avisos[0].file).toEqual({ bytes: new Uint8Array([1, 2, 3]), mimeType: 'image/jpeg' });
  });

  it('PDF asociado: el aviso lleva el MIME real, no el declarado', async () => {
    const s = espia();
    const d = dobles({ staffNotice: s.port, descarga: PDF });

    await capturePaymentProof(comoDocumento('application/pdf', 'comprobante.pdf'), d.deps);

    expect(s.avisos).toHaveLength(1);
    expect(s.avisos[0].file?.mimeType).toBe('application/pdf');
  });

  it('GIF: también avisa, y el medio lo decide el aviso, no el intake', async () => {
    const s = espia();
    const d = dobles({ staffNotice: s.port, descarga: GIF });

    await capturePaymentProof(comoDocumento('image/gif', 'x.gif'), d.deps);

    expect(s.avisos).toHaveLength(1);
    expect(s.avisos[0].file?.mimeType).toBe('image/gif');
  });

  it('sin puerto cableado el intake se comporta igual que antes de 5D.9L.2', async () => {
    const d = dobles();
    const r = await capturePaymentProof(mensaje(), d.deps);
    expect(r.result).toBe('captured');
  });
});

describe('5D.9L.2 — los casos que van a revisión manual sí avisan', () => {
  /** Fuerza el veredicto que la RPC devuelve, que es la autoridad. */
  function conVeredicto(over: {
    attemptId?: string | null;
    matchMethod?: string;
    routingException?: string | null;
    notifyLate?: boolean;
    notifyLateAttempt?: boolean;
  }) {
    return {
      ok: true as const,
      proof: {
        proofId: PROOF_ID,
        createdAt: CREADO,
        attempt: 1,
        maxAttempts: 3,
        mediaMimeType: 'image/jpeg',
        mediaByteSize: 3,
        attemptId: over.attemptId === undefined ? null : over.attemptId,
        matchMethod: (over.matchMethod ?? 'unresolved') as never,
        routingException: (over.routingException ?? null) as never,
        attemptCreated: false,
        notifyLate: over.notifyLate ?? false,
        notifyLateAttempt: over.notifyLateAttempt ?? false,
      },
    };
  }

  for (const excepcion of [
    'signal_conflict',
    'expired_target',
    'payment_already_accepted',
    'closed_order',
  ] as const) {
    it(`${excepcion}: avisa con el archivo adjunto`, async () => {
      const s = espia();
      const d = dobles({
        staffNotice: s.port,
        insert: conVeredicto({ routingException: excepcion }),
      });

      const r = await capturePaymentProof(mensaje(), d.deps);

      expect(r.result).toBe('captured');
      expect(s.avisos).toHaveLength(1);
      expect(s.avisos[0].facts.routingException).toBe(excepcion);
      expect(s.avisos[0].facts.attemptId).toBeNull();
      expect(s.avisos[0].file).not.toBeNull();
    });
  }

  it('comprobante sin pedido: avisa igual', async () => {
    const s = espia();
    const d = dobles({
      staffNotice: s.port,
      insert: conVeredicto({ matchMethod: 'ambiguous', routingException: null }),
    });

    await capturePaymentProof(mensaje(), d.deps);

    expect(s.avisos).toHaveLength(1);
    expect(s.avisos[0].facts.matchMethod).toBe('ambiguous');
  });

  it('tardío con episodio (notifyLateAttempt): avisa', async () => {
    const s = espia();
    const d = dobles({
      staffNotice: s.port,
      insert: conVeredicto({ attemptId: ATTEMPT_ID, matchMethod: 'reply_to_qr', notifyLateAttempt: true }),
    });

    await capturePaymentProof(mensaje(), d.deps);

    expect(s.avisos).toHaveLength(1);
    expect(s.avisos[0].facts.notifyLateAttempt).toBe(true);
  });

  it('tardío sin episodio (notifyLate): avisa', async () => {
    const s = espia();
    const d = dobles({
      staffNotice: s.port,
      insert: conVeredicto({ routingException: 'expired_target', notifyLate: true }),
    });

    await capturePaymentProof(mensaje(), d.deps);

    expect(s.avisos[0].facts.notifyLate).toBe(true);
  });
});

describe('5D.9L.2 — los casos que NO avisan', () => {
  it('reentrega del mismo WAMID sobre una fila ya guardada: cero avisos', async () => {
    const s = espia();
    const d = dobles({
      staffNotice: s.port,
      insert: { ok: false, conflict: true },
      existente: filaExistente({ captureStatus: 'stored' }),
    });

    const r = await capturePaymentProof(mensaje(), d.deps);

    expect(r.result).toBe('already_captured');
    expect(s.avisos).toHaveLength(0);
    expect(d.descargas).toBe(0);
  });

  it('SHA duplicado: la fila es nueva, pero el archivo ya se anunció', async () => {
    const s = espia();
    const d = dobles({
      staffNotice: s.port,
      insert: {
        ok: true,
        proof: {
          proofId: PROOF_ID,
          createdAt: CREADO,
          attempt: 1,
          maxAttempts: 3,
          mediaMimeType: 'image/jpeg',
          mediaByteSize: 3,
          attemptId: ATTEMPT_ID,
          matchMethod: 'duplicate' as never,
          routingException: null,
          attemptCreated: false,
          notifyLate: false,
          notifyLateAttempt: false,
        },
      },
    });

    const r = await capturePaymentProof(mensaje(), d.deps);

    // La EVIDENCIA sí se captura: lo único que se calla es el aviso.
    expect(r.result).toBe('captured');
    expect(d.subidas).toBe(1);
    expect(s.avisos).toHaveLength(0);
  });

  it('claim perdido en el cierre (lost_claim): cero avisos', async () => {
    const s = espia();
    const d = dobles({ staffNotice: s.port, storedOk: false });

    const r = await capturePaymentProof(mensaje(), d.deps);

    expect(r.result).toBe('lost_claim');
    expect(s.avisos).toHaveLength(0);
  });

  it('la descarga falla y la captura queda `failed`: cero avisos', async () => {
    const s = espia();
    const d = dobles({
      staffNotice: s.port,
      descarga: { ok: false, error: 'unsupported_mime' },
    });

    const r = await capturePaymentProof(mensaje(), d.deps);

    expect(r.result).toBe('failed');
    expect(s.avisos).toHaveLength(0);
  });

  it('la subida a R2 falla y el evento se reintenta: cero avisos', async () => {
    const s = espia();
    const d = dobles({ staffNotice: s.port, subida: { ok: false, error: 'unavailable' } });

    // `unavailable` es reintentable: el intake LANZA para que el inbox durable
    // reentregue. Ni siquiera en esa ruta se avisa.
    await expect(capturePaymentProof(mensaje(), d.deps)).rejects.toThrow(
      PaymentProofRetryableError,
    );

    expect(d.subidas).toBe(1);
    expect(s.avisos).toHaveLength(0);
  });

  it('captura en curso por otro proceso: cero avisos', async () => {
    const s = espia();
    const d = dobles({
      staffNotice: s.port,
      insert: { ok: false, conflict: true },
      existente: filaExistente({ captureStatus: 'capturing' }),
    });

    await expect(capturePaymentProof(mensaje(), d.deps)).rejects.toThrow(
      PaymentProofInProgressError,
    );
    expect(s.avisos).toHaveLength(0);
  });

  it('un mensaje sin archivo ni siquiera llega al aviso', async () => {
    const s = espia();
    const d = dobles({ staffNotice: s.port });

    const r = await capturePaymentProof(mensaje({ image: null, contentType: 'text' }), d.deps);

    expect(r.result).toBe('skipped');
    expect(s.avisos).toHaveLength(0);
  });
});

describe('5D.9L.2 — el aviso no puede tocar la captura', () => {
  it('un puerto que LANZA deja el desenlace en `captured`', async () => {
    const s = espia({ throws: true });
    const d = dobles({ staffNotice: s.port });

    const r = await capturePaymentProof(mensaje(), d.deps);

    expect(r.result).toBe('captured');
    expect(s.avisos).toHaveLength(1);
    // Y el mensaje técnico del throw no se filtra al resultado.
    expect(JSON.stringify(r)).not.toContain('SECRETO');
  });

  it('va DESPUÉS del cierre: si el CAS no se gana, no hay aviso', async () => {
    const s = espia();
    const d = dobles({ staffNotice: s.port, storedOk: false });

    await capturePaymentProof(mensaje(), d.deps);

    expect(d.guardados).toHaveLength(1);
    expect(s.avisos).toHaveLength(0);
  });

  it('NO vuelve a descargar el archivo: reutiliza los bytes ya subidos', async () => {
    const s = espia();
    const d = dobles({ staffNotice: s.port });

    await capturePaymentProof(mensaje(), d.deps);

    // UNA descarga (la de la captura) y UNA subida. El aviso no añade ninguna.
    expect(d.descargas).toBe(1);
    expect(d.subidas).toBe(1);
    // Y son EXACTAMENTE los mismos bytes que se subieron.
    expect(s.avisos[0].file?.bytes).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('el intake no escribe nada por causa del aviso', async () => {
    const s = espia({ throws: true });
    const d = dobles({ staffNotice: s.port });

    await capturePaymentProof(mensaje(), d.deps);

    // Un solo cierre, ningún `markFailed`, ningún reclamo extra.
    expect(d.guardados).toHaveLength(1);
    expect(d.fallos).toHaveLength(0);
    expect(d.reclamos).toHaveLength(0);
    // Y el intake NO lee el resumen del pedido: eso vive en la fábrica.
    expect(d.resumenes).toBe(0);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 5D.9L.2 · EL DEADLINE DE LA INVOCACIÓN
//
// La captura de un comprobante puede gastarse los 60 s ella sola: hasta tres
// candidatos de descarga (8 s cada uno), dos intentos de PUT (15 s cada uno) y,
// si el objeto ya existía, un GET de verificación con otros dos. Nada de eso lo
// trajo esta fase, pero el aviso se engancha DESPUÉS de todo ello.
//
// Lo que se prueba aquí es la consecuencia: cuando ya no queda margen, el aviso
// añade CERO milisegundos — y aun así la captura termina exactamente igual.
// ══════════════════════════════════════════════════════════════════════════

/** Lo que hay que haber gastado para que ya no quede margen para el aviso. */
const SIN_MARGEN = PAYMENT_PROOF_MAX_DURATION_SECONDS * 1000 - STAFF_NOTICE_COST_MS;

describe('5D.9L.2 — sin presupuesto, el aviso no cuesta nada', () => {
  it('con la invocación recién empezada sí avisa', async () => {
    const s = espia();
    const d = dobles({ staffNotice: s.port, gastado: 0 });

    expect(await capturePaymentProof(mensaje(), d.deps)).toMatchObject({ result: 'captured' });
    expect(s.avisos).toHaveLength(1);
  });

  it('con la invocación gastada NO se llama al puerto', async () => {
    const s = espia();
    const d = dobles({ staffNotice: s.port, gastado: SIN_MARGEN });

    await capturePaymentProof(mensaje(), d.deps);

    expect(s.avisos).toHaveLength(0);
  });

  it('y la captura termina IGUAL: el deadline no cambia ningún desenlace', async () => {
    // Se comparan las dos ejecuciones entre sí en vez de contra una constante
    // escrita a mano: lo que hay que afirmar es que son indistinguibles, y una
    // constante afirmaría además cuál es el desenlace, que es otra cosa.
    const conTiempo = dobles({ staffNotice: espia().port, gastado: 0 });
    const s = espia();
    const sinTiempo = dobles({ staffNotice: s.port, gastado: SIN_MARGEN });

    const esperado = await capturePaymentProof(mensaje(), conTiempo.deps);
    const obtenido = await capturePaymentProof(mensaje(), sinTiempo.deps);

    expect(obtenido).toEqual(esperado);
    expect(obtenido).toMatchObject({ result: 'captured', proofId: PROOF_ID });

    // Misma escritura y mismos bytes subidos: lo único que desaparece es el
    // empujón al mostrador.
    expect(sinTiempo.guardados).toEqual(conTiempo.guardados);
    expect(sinTiempo.fallos).toHaveLength(0);
    expect(sinTiempo.descargas).toBe(1);
    expect(sinTiempo.subidas).toBe(1);
    expect(s.avisos).toHaveLength(0);
  });

  it('el peor caso REAL de captura deja el aviso fuera', async () => {
    // Descarga (3 × 8 s) + PUT (2 × 15 s) + GET de verificación (2 × 15 s).
    const s = espia();
    const d = dobles({ staffNotice: s.port, gastado: 24_000 + 30_000 + 30_000 });

    expect(await capturePaymentProof(mensaje(), d.deps)).toMatchObject({ result: 'captured' });
    expect(s.avisos).toHaveLength(0);
  });

  it('el deadline que llega al aviso es el de la invocación, no uno por mensaje', async () => {
    // Dos capturas dentro del MISMO tick comparten deadline. Si cada mensaje
    // estrenara el suyo, el cuarto comprobante de un tick largo creería tener
    // 60 s por delante justo cuando ya no queda ninguno.
    const s = espia();
    const d = dobles({ staffNotice: s.port });

    await capturePaymentProof(mensaje(), d.deps);
    await capturePaymentProof(mensaje({ providerMessageId: 'wamid.OTRO' }), d.deps);

    expect(s.avisos).toHaveLength(2);
    expect(s.avisos[0].deadline).toBe(s.avisos[1].deadline);
    expect(s.avisos[0].deadline.at).toBe(T_INVOCACION + 60_000);
  });

  it('el intake NO usa el deadline para decidir nada de la captura', async () => {
    // Con la invocación vencida del todo, la máquina de estados sigue igual: el
    // deadline gobierna trabajo OPCIONAL, no la persistencia del comprobante.
    const d = dobles({ gastado: 120_000 });

    expect(await capturePaymentProof(mensaje(), d.deps)).toMatchObject({ result: 'captured' });
    expect(d.guardados).toHaveLength(1);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 5D.9M · RECOJO + QR → COMPROBANTE, POR EL ORQUESTADOR
//
// La parte que decide la BASE —abrir el intento, ponerlo pending_review, dejar
// el comprobante con su attempt_id— se ejercita contra Postgres de verdad en
// `evals/pickup-qr.eval.ts`. Aquí se cubre el tramo que vive en TypeScript: que
// el orquestador recorra el camino entero para un pedido de recojo pagado por
// QR, y que una reentrega del mismo WAMID no vuelva a descargar, subir ni
// avisar.
//
// La modalidad no aparece en estas aserciones porque no aparece en el dominio:
// `OrderCandidate` no tiene `delivery_type`, así que un pedido de recojo y uno
// de delivery entran por aquí indistinguibles. Esa equivalencia se comprueba
// donde SÍ es observable —en la base— y no se simula con dobles.
// ══════════════════════════════════════════════════════════════════════════

describe('5D.9M — un comprobante de pedido para recoger', () => {
  /** Pedido de recojo pagado por QR: confirmado desde que nació, con su QR enviado. */
  function pedidoRecojoQr(): OrderCandidate {
    return candidatoAbierto({ status: 'confirmed', paymentMethod: 'qr' });
  }

  it('se captura entero y queda asociado al pedido, sin excepción de routing', async () => {
    const s = espia();
    const d = dobles({ candidatos: [pedidoRecojoQr()], staffNotice: s.port });

    const r = await capturePaymentProof(mensaje(), d.deps);

    expect(r).toMatchObject({
      result: 'captured',
      proofId: PROOF_ID,
      attemptId: ATTEMPT_ID,
      routingException: null,
    });
    // Se propuso el pedido correcto a la RPC, y con el WAMID del QR como prueba.
    expect(d.insertadas).toHaveLength(1);
    expect(d.insertadas[0].association.orderId).toBe('order-a');
    // Archivo descargado una vez y subido una vez.
    expect(d.descargas).toBe(1);
    expect(d.subidas).toBe(1);
    expect(d.guardados).toHaveLength(1);
    expect(d.fallos).toHaveLength(0);
  });

  it('el mostrador recibe UN aviso con los hechos del comprobante capturado', async () => {
    const s = espia();
    const d = dobles({ candidatos: [pedidoRecojoQr()], staffNotice: s.port });

    await capturePaymentProof(mensaje(), d.deps);

    expect(s.avisos).toHaveLength(1);
    expect(s.avisos[0].facts).toMatchObject({
      proofId: PROOF_ID,
      attemptId: ATTEMPT_ID,
      routingException: null,
      notifyLate: false,
      notifyLateAttempt: false,
    });
    // Con episodio, sin excepción y sin retraso: es un aviso normal, no de
    // revisión manual.
    expect(s.avisos[0].facts.matchMethod).not.toBe('duplicate');
  });

  it('reprocesar el MISMO WAMID no descarga, no sube y no vuelve a avisar', async () => {
    const s = espia();
    // La reentrega encuentra la fila ya `stored`: es el estado en el que la deja
    // la primera pasada.
    const d = dobles({
      candidatos: [pedidoRecojoQr()],
      existente: filaExistente({ captureStatus: 'stored', attemptId: ATTEMPT_ID }),
      // El claim CHOCA: `source_message_id` es UNIQUE y la fila ya existe. Es
      // exactamente lo que devuelve la RPC ante una reentrega.
      insert: { ok: false, conflict: true },
      staffNotice: s.port,
    });

    const r = await capturePaymentProof(mensaje(), d.deps);

    expect(r).toMatchObject({ result: 'already_captured', proofId: PROOF_ID });
    expect(d.descargas).toBe(0);
    expect(d.subidas).toBe(0);
    expect(d.guardados).toHaveLength(0);
    expect(d.reclamos).toHaveLength(0);
    expect(s.avisos).toHaveLength(0);
  });
});
