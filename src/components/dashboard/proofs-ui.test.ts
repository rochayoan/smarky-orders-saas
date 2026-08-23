import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  PROOF_AVAILABILITY_MESSAGE,
  PROOF_RUNTIME_FALLBACK_MESSAGE,
  proofDisplay,
  sortProofsByReceivedAtDesc,
  toProofView,
  type RawProofRow,
} from '@/lib/dashboard/proof-view';

/**
 * Tests de PRESENTACIÓN de comprobantes (5D.6).
 *
 * El entorno es `node`, sin DOM, así que —igual que en el resto del dashboard y
 * del menú— la estructura del componente se verifica leyendo el fuente. Son
 * barreras contra regresiones, no un render.
 *
 * Lo que SÍ se prueba de verdad es la decisión: qué se dibuja para cada estado
 * vive en `proof-view.ts`, es una función pura, y se ejercita como tal. Sacarla
 * del componente fue precisamente para poder probarla sin DOM.
 */
const src = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const comp = (name: string) => src(`./${name}.tsx`);

const AHORA = Date.parse('2026-08-21T18:00:00.000Z');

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
    storage_expires_at: '2026-09-20T18:00:00.000Z',
    review_status: 'pending_review',
    reviewed_at: null,
    attempt_id: null,
    routing_exception: null,
    duplicate_of_id: null,
    ...over,
  };
}

describe('5D.6 — la sección vive DENTRO del pedido', () => {
  it('OrderDetailPanel monta PaymentSection entre Totales y Observaciones', () => {
    const panel = comp('OrderDetailPanel');
    const totales = panel.indexOf('Bloque: Totales');
    const proof = panel.indexOf('<PaymentSection');
    const observaciones = panel.indexOf('Bloque: Observaciones');

    expect(totales).toBeGreaterThan(-1);
    expect(proof).toBeGreaterThan(totales);
    expect(observaciones).toBeGreaterThan(proof);
  });

  it('no existe ninguna página ni drawer paralelo de comprobantes', () => {
    // El operador sigue trabajando dentro del pedido, con productos y total
    // delante. Un panel aparte partiría la decisión en dos pantallas.
    const section = comp('PaymentSection');
    expect(section).not.toContain('role="dialog"');
    expect(section).not.toContain('fixed inset-0');
    expect(comp('OrdersDashboard')).not.toContain('ProofDetailPanel');
  });

  it('la sección recibe la vista de pago ya sanitizada del detalle', () => {
    expect(comp('OrderDetailPanel')).toContain('payment={detail.payment}');
  });
});

describe('5D.6 — sin nada de pago no hay sección', () => {
  it('PaymentSection devuelve null sin intentos y sin sueltos', () => {
    const section = comp('PaymentSection');
    // Las DOS listas vacías. Con una sola condición, un pedido cuyo único
    // comprobante quedó en excepción no habría dibujado nada y el caso
    // habría desaparecido de la única pantalla donde se busca.
    expect(section).toMatch(
      /payment\.attempts\.length === 0 && payment\.unattached\.length === 0\) return null/,
    );
  });

  it('el detalle de un pedido sin comprobantes trae un array vacío', async () => {
    const { toOrderDetail } = await import('@/lib/dashboard/order-view');
    const { toOrderListItem } = await import('@/lib/dashboard/order-view');
    expect(typeof toOrderListItem).toBe('function');

    const detalle = toOrderDetail(
      {
        id: 'x',
        order_number: 'ORD-000001',
        customer_name: null,
        customer_phone: null,
        delivery_type: 'pickup',
        status: 'confirmed',
        subtotal_amount: 10,
        delivery_amount: 0,
        total_amount: 10,
        currency: 'BOB',
        notes: null,
        payment_method: 'qr',
        delivery_address: null,
        delivery_location_name: null,
        delivery_latitude: null,
        delivery_longitude: null,
        delivery_pricing: null,
        delivery_quote_status: null,
        delivery_distance_meters: null,
        created_at: '2026-08-21T17:00:00.000Z',
        updated_at: '2026-08-21T17:00:00.000Z',
        confirmed_at: null,
      },
      [],
    );

    expect(detalle.payment).toEqual({ attempts: [], unattached: [] });
  });
});

describe('5D.6 — varios comprobantes, del más reciente al más antiguo', () => {
  it('el orden lo fija la vista, no la confianza en el ORDER BY', () => {
    const vistas = [
      toProofView(fila({ id: 'a', received_at: '2026-08-20T10:00:00.000Z' }), AHORA),
      toProofView(fila({ id: 'c', received_at: '2026-08-21T15:00:00.000Z' }), AHORA),
      toProofView(fila({ id: 'b', received_at: '2026-08-21T09:00:00.000Z' }), AHORA),
    ];

    expect(sortProofsByReceivedAtDesc(vistas).map((v) => v.proofId)).toEqual(['c', 'b', 'a']);
  });

  it('cada tarjeta se identifica por su handle', () => {
    expect(comp('PaymentSection')).toContain('key={p.proofId}');
  });
});

describe('5D.6 — cada estado dice lo que le toca', () => {
  it('expirado → el mensaje de los 30 días', () => {
    const vista = toProofView(fila({ storage_expires_at: '2026-08-20T18:00:00.000Z' }), AHORA);

    expect(vista.availability).toBe('expired');
    expect(proofDisplay(vista)).toEqual({
      kind: 'message',
      text: PROOF_AVAILABILITY_MESSAGE.expired,
    });
  });

  it('fallido → «no se pudo guardar»', () => {
    const vista = toProofView(
      fila({ capture_status: 'failed', storage_expires_at: null }),
      AHORA,
    );

    expect(proofDisplay(vista)).toEqual({
      kind: 'message',
      text: 'No se pudo guardar el comprobante.',
    });
  });

  it('capturando → «se está guardando» y NO se pide el archivo', () => {
    const vista = toProofView(
      fila({ capture_status: 'capturing', storage_expires_at: null }),
      AHORA,
    );

    expect(proofDisplay(vista)).toEqual({
      kind: 'message',
      text: 'El comprobante se está guardando.',
    });
  });

  it('un PDF disponible ofrece acción, no una miniatura', () => {
    const vista = toProofView(fila({ media_mime_type: 'application/pdf' }), AHORA);

    expect(proofDisplay(vista)).toEqual({ kind: 'pdf' });
    expect(comp('PaymentSection')).toContain('Abrir comprobante');
  });
});

describe('5D.6 — la imagen rota tiene salida digna', () => {
  it('el componente maneja onError y no deja el icono roto', () => {
    // Hay una carrera real: la base dice «disponible» al abrir el pedido y el
    // objeto puede desaparecer antes de que el navegador lo pida.
    const section = comp('PaymentSection');

    expect(section).toContain('onError=');
    expect(section).toContain('setRuntimeFailed(true)');
    expect(section).toContain('PROOF_RUNTIME_FALLBACK_MESSAGE');
  });

  it('el fallback NO afirma expiración, porque onError no sabe qué falló', () => {
    // Un 410, un 503, un corte de red y una petición cancelada disparan el mismo
    // evento. El texto dice lo único que se sabe: no se pudo cargar.
    expect(PROOF_RUNTIME_FALLBACK_MESSAGE).not.toContain('30 días');
    expect(PROOF_RUNTIME_FALLBACK_MESSAGE).not.toBe(PROOF_AVAILABILITY_MESSAGE.expired);
    expect(PROOF_RUNTIME_FALLBACK_MESSAGE).toContain('No se pudo cargar');
  });

  it('ofrece reintentar, y el reintento cambia la URL', () => {
    const section = comp('PaymentSection');

    expect(section).toContain('Reintentar');
    expect(section).toContain('setAttempt((n) => n + 1)');
    // Sin `fetch` del archivo solo para averiguar el status: eso renunciaría al
    // renderizado nativo y al streaming.
    expect(section).not.toContain('fetch(');
  });

  it('la imagen se pide con <img>, no con next/image', () => {
    // El optimizador de Next pediría la URL desde el servidor, sin la cookie de
    // sesión, y el endpoint respondería 401.
    const section = comp('PaymentSection');

    expect(section).toContain('<img');
    expect(section).not.toContain("from 'next/image'");
  });
});

describe('5D.6 — bandeja de comprobantes sin asignar', () => {
  it('con cero comprobantes no se dibuja', () => {
    expect(comp('UnassignedProofsTray')).toMatch(/proofs\.length === 0\) return null/);
  });

  it('muestra lo justo: fecha, tipo, candidatos, teléfono enmascarado y revisión', () => {
    const tray = comp('UnassignedProofsTray');

    expect(tray).toContain('formatDate(p.receivedAt)');
    expect(tray).toContain('proofKindLabel(p.mimeType)');
    expect(tray).toContain('p.candidateCount');
    expect(tray).toContain('p.customerPhoneMasked');
    expect(tray).toContain('PROOF_REVIEW_LABEL[p.reviewStatus]');
    expect(tray).toContain('Ver');
  });

  it('5D.9I: ya permite asignar, pero NO sugiere ni infiere nada', () => {
    // Hasta 5D.9I la bandeja solo enseñaba, y este test congelaba eso. La fase
    // levantó la restricción a propósito —un `ambiguous` no podía salir de la
    // bandeja de ninguna manera—, así que aquí se acota lo que sí cambió.
    const tray = comp('UnassignedProofsTray');

    // Puede asignar…
    expect(tray).toContain('assignPaymentProofAction');

    // …pero la lista de pedidos la calcula el SERVIDOR. La bandeja no adivina
    // candidatos ni deduce a cuál pertenece: pinta lo que le dan.
    expect(tray).toContain('listProofCandidatesAction');
    expect(tray).not.toContain('sugerid');
    expect(tray).not.toMatch(/\.filter\(|\.sort\(\s*\(a, b\)\s*=>\s*a\.total/);

    // El monto que se ve es `totalAmount` del pedido, dato de la base. NUNCA
    // sale de leer el comprobante: eso era 5D.7, que sigue pausada.
    expect(tray).toContain('formatMoney(candidate.totalAmount)');
    expect(tray).not.toMatch(/detected_amount|detectedAmount|analysis_/);

    // Y sigue sin enseñar el teléfono completo.
    expect(tray).toContain('p.customerPhoneMasked');
    expect(tray).not.toContain('customerPhone}');
  });

  it('5D.9I: asignar nunca ocurre con un solo clic', () => {
    // Es irreversible en este MVP: no existe desasignar ni cambiar de pedido.
    const tray = comp('UnassignedProofsTray');

    // El botón de cada candidato solo ARMA la confirmación.
    expect(tray).toMatch(/onPick=\{\(\)\s*=>\s*\n?\s*setPendiente\(/);
    // Y la llamada real cuelga del botón de confirmar, no del de elegir.
    expect(tray).toContain('onClick={() => void asignar(confirmando)}');
    expect(tray).toContain('assignConfirmPrompt(confirmando.orderNumber)');
  });

  it('5D.9I: la bandeja no manda WhatsApp al asignar', () => {
    const tray = comp('UnassignedProofsTray');

    expect(tray).not.toMatch(/@\/lib\/kapso|sendText|notify/);
  });

  it('solo pide ambiguous sin pedido, y como mucho 20', async () => {
    const source = src('../../lib/dashboard/proofs-data-source.ts');

    expect(source).toContain("eq('match_method', 'ambiguous')");
    expect(source).toContain("is('order_id', null)");
    expect(source).toContain('UNASSIGNED_TRAY_LIMIT');
    const { UNASSIGNED_TRAY_LIMIT } = await import('@/lib/dashboard/proofs-data-source');
    expect(UNASSIGNED_TRAY_LIMIT).toBe(20);
  });

  it('un comprobante ASOCIADO no puede aparecer en la bandeja', () => {
    // La constraint `payment_proofs_match_coherence` de 0017 ata `ambiguous` con
    // `order_id null`, así que un asociado es estructuralmente inelegible. Aun
    // así la consulta pide las dos condiciones.
    const vista = toProofView(fila({ match_method: 'reply_to_qr' }), AHORA);

    expect(vista.matchMethod).toBe('reply_to_qr');
    expect(src('../../lib/dashboard/proofs-data-source.ts')).toContain("is('order_id', null)");
  });

  it('el enlace desaparece cuando no hay archivo que abrir', () => {
    expect(comp('UnassignedProofsTray')).toContain("display.kind !== 'message'");
  });
});
