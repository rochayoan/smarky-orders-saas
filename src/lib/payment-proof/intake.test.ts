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
} = {}): Dobles {
  const estado: Dobles = {
    insertadas: [],
    descargas: 0,
    subidas: 0,
    reclamos: [],
    guardados: [],
    fallos: [],
    candidatosPedidos: [],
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
