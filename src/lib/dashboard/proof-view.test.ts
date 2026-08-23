import { describe, it, expect } from 'vitest';
import {
  PROOF_AVAILABILITY_MESSAGE,
  PROOF_MATCH_LABEL,
  PROOF_MISSING_UNEXPECTED_MESSAGE,
  PROOF_RUNTIME_FALLBACK_MESSAGE,
  PROOF_SERVE_MIME_EXTENSIONS,
  PROOF_UNSUPPORTED_MESSAGE,
  isPreviewableImage,
  isServeableProofMime,
  proofAvailability,
  proofDisplay,
  proofFileUrl,
  proofKindLabel,
  proofServeExtension,
  sortProofsByReceivedAtDesc,
  toProofView,
  toUnassignedProofView,
  type ProofView,
  type RawProofRow,
} from './proof-view';
import { PAYMENT_PROOF_MIME_EXTENSIONS } from '@/lib/storage/object-key';

const AHORA = Date.parse('2026-08-21T18:00:00.000Z');
const MANANA = '2026-08-22T18:00:00.000Z';
const AYER = '2026-08-20T18:00:00.000Z';

function fila(over: Partial<RawProofRow> = {}): RawProofRow {
  return {
    id: '11111111-2222-4333-8444-555555555555',
    received_at: '2026-08-21T17:30:00.000Z',
    content_type: 'image',
    media_mime_type: 'image/jpeg',
    media_byte_size: 40_000,
    match_method: 'reply_to_qr',
    candidate_count: 1,
    capture_status: 'stored',
    storage_expires_at: MANANA,
    review_status: 'pending_review',
    reviewed_at: null,
    attempt_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    routing_exception: null,
    duplicate_of_id: null,
    ...over,
  };
}

/**
 * ── LA PRUEBA QUE IMPORTA ───────────────────────────────────────────────────
 *
 * No basta comprobar que faltan algunos campos: si mañana alguien añade uno al
 * `select` y lo copia a la vista «por si acaso», un test de campos concretos no
 * se entera. Aquí se rellena una fila con TODOS los campos sensibles usando
 * valores centinela únicos y se busca cada uno en el JSON serializado.
 *
 * Un centinela que aparezca significa que ese dato viajó al navegador, aunque
 * fuera dentro de otra clave o anidado.
 */
describe('proof-view — ningún campo sensible cruza la frontera', () => {
  const CENTINELAS: Record<string, string> = {
    storage_key: 'CENTINELA_STORAGE_KEY_lafija/2026/08/abc.jpg',
    storage_namespace: 'CENTINELA_NAMESPACE_lafija',
    storage_provider: 'CENTINELA_PROVIDER_r2',
    source_message_id: 'CENTINELA_WAMID_wamid.HBgMNTkxNzE',
    context_message_id: 'CENTINELA_CONTEXT_wamid.QR',
    media_id: 'CENTINELA_MEDIA_ID_1234567890',
    media_sha256: 'CENTINELA_SHA256_deadbeefcafe',
    media_filename: 'CENTINELA_FILENAME_comprobante.jpg',
    capture_error_code: 'CENTINELA_ERROR_unauthorized',
    capture_claimed_at: 'CENTINELA_CLAIMED_2026-08-21T17:00:00Z',
    order_id: 'CENTINELA_ORDER_99999999-8888-4777-8666-555555555555',
    customer_phone: 'CENTINELA_PHONE_59171234567',
    analysis_classification: 'CENTINELA_ANALYSIS_CLASSIFICATION',
    analysis_error_code: 'CENTINELA_ANALYSIS_ERROR',
    analysis_claim_token: 'CENTINELA_ANALYSIS_TOKEN',
    analysis_claimed_at: 'CENTINELA_ANALYSIS_CLAIMED',
    analysis_completed_at: 'CENTINELA_ANALYSIS_COMPLETED',
    analysis_next_attempt_at: 'CENTINELA_ANALYSIS_NEXT',
    review_notes: 'CENTINELA_REVIEW_NOTES',
  };

  const CENTINELAS_NUMERICOS: Record<string, number> = {
    capture_attempt_count: 987_654,
    capture_max_attempts: 876_543,
    analysis_attempt_count: 765_432,
    analysis_max_attempts: 654_321,
    analysis_confidence: 0.987_654,
  };

  const cruda = {
    ...fila(),
    ...CENTINELAS,
    ...CENTINELAS_NUMERICOS,
    analysis_status: 'completed',
  } as unknown as RawProofRow;

  it('ningún centinela de texto aparece en la vista serializada', () => {
    const json = JSON.stringify(toProofView(cruda, AHORA));

    for (const [campo, centinela] of Object.entries(CENTINELAS)) {
      expect(json, `se filtró ${campo}`).not.toContain(centinela);
    }
  });

  it('ningún centinela numérico aparece en la vista serializada', () => {
    const json = JSON.stringify(toProofView(cruda, AHORA));

    for (const [campo, centinela] of Object.entries(CENTINELAS_NUMERICOS)) {
      expect(json, `se filtró ${campo}`).not.toContain(String(centinela));
    }
  });

  it('la vista tiene EXACTAMENTE las catorce claves acordadas', () => {
    // Si alguien añade una clave, este test falla y obliga a decidirlo a
    // conciencia en vez de que se cuele en un refactor.
    //
    // 5D.9J añadió dos, y las dos se decidieron aquí: `attemptId` decide en qué
    // tarjeta se pinta el archivo y `routingException` explica por qué no hay
    // tarjeta. Ninguna identifica a nadie ni abre nada — son los mismos handles
    // internos que `proofId`, cuya excepción ya está razonada arriba.
    expect(Object.keys(toProofView(cruda, AHORA)).sort()).toEqual([
      'attemptId',
      'availability',
      'byteSize',
      'candidateCount',
      'contentType',
      'expiresAt',
      'isDuplicate',
      'matchMethod',
      'mimeType',
      'proofId',
      'receivedAt',
      'reviewStatus',
      'reviewedAt',
      'routingException',
    ]);
  });

  it('`duplicate_of_id` NO sale: el UUID de otro comprobante no dice nada', () => {
    // Sale un BOOLEANO derivado. El identificador interno de otra fila no le
    // sirve a quien mira la pantalla, y `proofId` es la única excepción de esta
    // frontera —razonada arriba— que no se extiende a nada más.
    const original = '99999999-8888-4777-8666-555555555555';
    const vista = toProofView({ ...cruda, duplicate_of_id: original }, AHORA);

    expect(JSON.stringify(vista)).not.toContain(original);
    expect(vista.isDuplicate).toBe(true);
  });

  it('`isDuplicate` mira los DOS hechos, no solo la etiqueta', () => {
    // El puente de compatibilidad rellena `duplicate_of_id` sobre filas del
    // código viejo y NO reescribe `match_method`, a propósito. Contar repetidos
    // solo por el método dejaría sin marcar justamente los archivos de la
    // ventana de corte.
    expect(toProofView({ ...cruda, match_method: 'duplicate' }, AHORA).isDuplicate).toBe(true);
    expect(
      toProofView(
        { ...cruda, match_method: 'single_open_qr_order', duplicate_of_id: 'otro' },
        AHORA,
      ).isDuplicate,
    ).toBe(true);
    expect(toProofView(cruda, AHORA).isDuplicate).toBe(false);
  });

  it('la vista de la bandeja añade SOLO el teléfono enmascarado', () => {
    const vista = toUnassignedProofView(
      { ...cruda, customer_phone: '59171234203' },
      AHORA,
    );

    expect(vista.customerPhoneMasked).toBe('*******4203');
    // El número completo NO está, ni en esa clave ni en ninguna otra.
    expect(JSON.stringify(vista)).not.toContain('59171234203');
  });

  it('ni siquiera el teléfono del pedido asociado sale en la vista normal', () => {
    // `toProofView` no lo mapea; el detalle del pedido ya lo tiene una vez.
    expect(JSON.stringify(toProofView({ ...cruda }, AHORA))).not.toContain('4203');
  });
});

describe('proofAvailability — reloj OPERATIVO, no el de evento', () => {
  it('capturing → pending', () => {
    expect(proofAvailability('capturing', null, AHORA)).toBe('pending');
  });

  it('failed → unavailable', () => {
    expect(proofAvailability('failed', null, AHORA)).toBe('unavailable');
  });

  it('stored con caducidad futura → available', () => {
    expect(proofAvailability('stored', MANANA, AHORA)).toBe('available');
  });

  it('stored con caducidad pasada → expired', () => {
    expect(proofAvailability('stored', AYER, AHORA)).toBe('expired');
  });

  it('el instante EXACTO de caducidad ya es expired', () => {
    const justo = '2026-08-21T18:00:00.000Z';

    expect(proofAvailability('stored', justo, AHORA)).toBe('expired');
    expect(proofAvailability('stored', justo, AHORA - 1)).toBe('available');
  });

  it('stored sin caducidad NO se da por disponible', () => {
    // 0017 obliga a que los cinco campos de storage vayan juntos, así que esto
    // no debería existir. Si existiera, prometer un archivo que no se puede
    // comprobar sería peor que decir que no está.
    expect(proofAvailability('stored', null, AHORA)).toBe('unavailable');
  });

  it('una caducidad ilegible NO se da por disponible', () => {
    expect(proofAvailability('stored', 'no-es-una-fecha', AHORA)).toBe('unavailable');
  });

  it('el mismo comprobante cambia de estado con el paso del tiempo', () => {
    // Es la diferencia con `receivedAt`: aquello NO puede envejecer, esto SÍ.
    const antes = toProofView(fila({ storage_expires_at: MANANA }), AHORA);
    const despues = toProofView(fila({ storage_expires_at: MANANA }), Date.parse(MANANA) + 1);

    expect(antes.availability).toBe('available');
    expect(despues.availability).toBe('expired');
  });
});

describe('proof-view — expiresAt solo cuando hay archivo', () => {
  it('available lo expone', () => {
    expect(toProofView(fila(), AHORA).expiresAt).toBe(MANANA);
  });

  it('expired NO lo expone', () => {
    expect(toProofView(fila({ storage_expires_at: AYER }), AHORA).expiresAt).toBeNull();
  });

  it('pending NO lo expone', () => {
    expect(
      toProofView(fila({ capture_status: 'capturing', storage_expires_at: null }), AHORA).expiresAt,
    ).toBeNull();
  });
});

describe('proof-view — MIME', () => {
  it('la lista de lo que se SIRVE coincide con la de lo que se GUARDA', () => {
    // Son dos decisiones distintas y por eso son dos listas. Que se separen es
    // legítimo; que se separen sin que nadie se entere, no.
    expect(Object.keys(PROOF_SERVE_MIME_EXTENSIONS).sort()).toEqual(
      Object.keys(PAYMENT_PROOF_MIME_EXTENSIONS).sort(),
    );
  });

  it('acepta exactamente los cinco', () => {
    for (const mime of ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf']) {
      expect(isServeableProofMime(mime), mime).toBe(true);
    }
  });

  it('SVG está prohibido', () => {
    expect(isServeableProofMime('image/svg+xml')).toBe(false);
    expect(proofServeExtension('image/svg+xml')).toBeNull();
  });

  it('image/jpg NO es un alias silencioso', () => {
    expect(isServeableProofMime('image/jpg')).toBe(false);
  });

  it('un MIME desconocido no llega a la vista', () => {
    expect(toProofView(fila({ media_mime_type: 'application/zip' }), AHORA).mimeType).toBeNull();
    expect(toProofView(fila({ media_mime_type: null }), AHORA).mimeType).toBeNull();
  });

  it('la previsualización la decide el MIME, NUNCA content_type', () => {
    // Imagen enviada como documento: `content_type='document'` pero es un JPEG.
    // Decidir por `content_type` la escondería tras un icono de archivo.
    const comoDocumento = toProofView(
      fila({ content_type: 'document', media_mime_type: 'image/jpeg' }),
      AHORA,
    );

    expect(comoDocumento.contentType).toBe('document');
    expect(isPreviewableImage(comoDocumento.mimeType)).toBe(true);
    expect(proofDisplay(comoDocumento).kind).toBe('image');
  });

  it('un PDF nunca se previsualiza como imagen', () => {
    expect(isPreviewableImage('application/pdf')).toBe(false);
    expect(proofKindLabel('application/pdf')).toBe('PDF');
    expect(proofKindLabel('image/png')).toBe('Imagen');
    expect(proofKindLabel(null)).toBe('Archivo');
  });
});

describe('proofDisplay — qué dibuja el panel', () => {
  const base: Pick<ProofView, 'availability' | 'mimeType'> = {
    availability: 'available',
    mimeType: 'image/jpeg',
  };

  it('disponible + imagen → imagen', () => {
    expect(proofDisplay(base)).toEqual({ kind: 'image' });
  });

  it('disponible + PDF → pdf', () => {
    expect(proofDisplay({ ...base, mimeType: 'application/pdf' })).toEqual({ kind: 'pdf' });
  });

  it('disponible con MIME que no servimos → mensaje, sin enlace roto', () => {
    expect(proofDisplay({ ...base, mimeType: null })).toEqual({
      kind: 'message',
      text: PROOF_UNSUPPORTED_MESSAGE,
    });
  });

  it('expirado → el mensaje de los 30 días', () => {
    const d = proofDisplay({ ...base, availability: 'expired' });

    expect(d.kind).toBe('message');
    expect(d).toHaveProperty('text', PROOF_AVAILABILITY_MESSAGE.expired);
    expect(PROOF_AVAILABILITY_MESSAGE.expired).toContain('30 días');
  });

  it('capturando → «se está guardando», y NO se ofrece el archivo', () => {
    expect(proofDisplay({ ...base, availability: 'pending' })).toEqual({
      kind: 'message',
      text: 'El comprobante se está guardando.',
    });
  });

  it('fallido → «no se pudo guardar», sin código de error', () => {
    const d = proofDisplay({ ...base, availability: 'unavailable' });

    expect(d).toEqual({ kind: 'message', text: 'No se pudo guardar el comprobante.' });
    // Ningún texto operativo revela el motivo técnico: eso es diagnóstico, no UI.
    for (const texto of Object.values(PROOF_AVAILABILITY_MESSAGE)) {
      expect(texto).not.toContain('unauthorized');
      expect(texto).not.toContain('transient');
      expect(texto).not.toContain('object_conflict');
    }
  });

  it('el fallback de runtime NO afirma que expiró', () => {
    // El evento `error` de un `<img>` se dispara igual con un 410, con un 503,
    // con un corte de red o con una petición cancelada. Decir «se conservan
    // durante 30 días» sería explicar con una causa concreta una señal que no
    // distingue ninguna.
    expect(PROOF_RUNTIME_FALLBACK_MESSAGE).not.toContain('30 días');
    expect(PROOF_RUNTIME_FALLBACK_MESSAGE).not.toBe(PROOF_AVAILABILITY_MESSAGE.expired);
    expect(PROOF_RUNTIME_FALLBACK_MESSAGE).toBe(
      'No se pudo cargar el comprobante.\nIntenta abrirlo nuevamente.',
    );
  });

  it('el texto del objeto que falta ANTES de tiempo tampoco menciona los 30 días', () => {
    // Solo la expiración CONOCIDA puede explicarse con la retención.
    expect(PROOF_MISSING_UNEXPECTED_MESSAGE).not.toContain('30 días');
    expect(PROOF_AVAILABILITY_MESSAGE.expired).toContain('30 días');
  });
});

describe('proof-view — orden y URL', () => {
  it('el más reciente va primero', () => {
    const ordenados = sortProofsByReceivedAtDesc([
      { receivedAt: '2026-08-20T10:00:00.000Z' },
      { receivedAt: '2026-08-21T10:00:00.000Z' },
      { receivedAt: '2026-08-19T10:00:00.000Z' },
    ]);

    expect(ordenados.map((p) => p.receivedAt)).toEqual([
      '2026-08-21T10:00:00.000Z',
      '2026-08-20T10:00:00.000Z',
      '2026-08-19T10:00:00.000Z',
    ]);
  });

  it('no muta la entrada', () => {
    const original = [{ receivedAt: '2026-08-19T10:00:00.000Z' }, { receivedAt: '2026-08-21T10:00:00.000Z' }];
    sortProofsByReceivedAtDesc(original);

    expect(original[0].receivedAt).toBe('2026-08-19T10:00:00.000Z');
  });

  it('la URL lleva el handle y nada más', () => {
    const url = proofFileUrl('11111111-2222-4333-8444-555555555555');

    expect(url).toBe('/api/dashboard/proofs/file?id=11111111-2222-4333-8444-555555555555');
    expect(url).not.toContain('storage');
    expect(url).not.toContain('token');
  });

  it('el reintento añade un contador, y solo a partir del segundo intento', () => {
    const id = '11111111-2222-4333-8444-555555555555';

    expect(proofFileUrl(id, 0)).not.toContain('&r=');
    expect(proofFileUrl(id, 1)).toBe(`${proofFileUrl(id)}&r=1`);
    expect(proofFileUrl(id, 2)).toContain('&r=2');
  });
});

describe('proof-view — etiquetas de vínculo y revisión', () => {
  it('cada match_method tiene texto de persona, sin jerga', () => {
    expect(PROOF_MATCH_LABEL.reply_to_qr).toBe('Vinculado por respuesta al QR');
    expect(PROOF_MATCH_LABEL.single_open_qr_order).toBe('Vinculado por pedido único abierto');
    expect(PROOF_MATCH_LABEL.ambiguous).toBe('Sin asignar');
    // 5D.9I. Dice que fue una persona, no el sistema.
    expect(PROOF_MATCH_LABEL.manual).toBe('Asignado manualmente');
  });

  it('el dominio entero tiene etiqueta y ninguna es un botón', () => {
    // Ocho desde 5D.9J. El número importa: si el dominio creciera sin
    // etiqueta, `PROOF_MATCH_LABEL[m]` devolvería `undefined` en pantalla.
    expect(Object.keys(PROOF_MATCH_LABEL)).toHaveLength(8);
    expect(toProofView(fila({ review_status: 'accepted', reviewed_at: AYER }), AHORA)).toMatchObject(
      { reviewStatus: 'accepted', reviewedAt: AYER },
    );
  });
});
