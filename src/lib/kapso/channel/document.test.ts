import { describe, it, expect } from 'vitest';
import { documentMetadata, isDocumentMessage, parseDocument } from './document';
import { extractContextMessageId } from './context';
import { isPaymentProofMime } from '@/lib/storage/object-key';
import {
  DOCUMENTO_IMAGEN_JPG,
  DOCUMENTO_PDF_CON_CAPTION,
  DOCUMENTO_PDF_CON_CONTEXTO,
  DOCUMENTO_PDF_REENVIADO,
  DOCUMENTO_XLSX,
} from './document.fixtures';

describe('isDocumentMessage', () => {
  it('reconoce el tipo documento', () => {
    expect(isDocumentMessage(DOCUMENTO_PDF_CON_CONTEXTO)).toBe(true);
  });

  it('no confunde otros tipos', () => {
    expect(isDocumentMessage({ type: 'image' })).toBe(false);
    expect(isDocumentMessage({ type: 'text' })).toBe(false);
    expect(isDocumentMessage({})).toBe(false);
    expect(isDocumentMessage(undefined)).toBe(false);
    expect(isDocumentMessage(null)).toBe(false);
  });
});

describe('parseDocument', () => {
  it('extrae los hechos durables del contrato real', () => {
    const doc = parseDocument(DOCUMENTO_PDF_CON_CONTEXTO);

    expect(doc?.facts).toEqual({
      mediaId: '1234567890123456',
      sha256: 'f0e1d2c3b4a5968778695a4b3c2d1e0fa1b2c3d4e5f60718293a4b5c6d7e8f90',
      mimeType: 'application/pdf',
      byteSize: 193740,
      filename: 'Comprobante.pdf',
    });
  });

  it('separa las tres referencias transitorias', () => {
    const doc = parseDocument(DOCUMENTO_PDF_CON_CONTEXTO);

    expect(doc?.transient.kapsoMediaUrl).toContain('app.kapso.ai');
    expect(doc?.transient.link).toContain('app.kapso.ai');
    expect(doc?.transient.metaUrl).toContain('lookaside.fbsbx.com');
  });

  it('sin caption, es null — la clave ni siquiera existe', () => {
    // Observado en 5D.0: a diferencia de la imagen, no llega como cadena vacía.
    expect('caption' in (DOCUMENTO_PDF_CON_CONTEXTO.document as object)).toBe(false);
    expect(parseDocument(DOCUMENTO_PDF_CON_CONTEXTO)?.caption).toBeNull();
  });

  it('con caption, conserva el texto del cliente', () => {
    expect(parseDocument(DOCUMENTO_PDF_CON_CAPTION)?.caption).toBe(
      'Ya pagué, aquí está el comprobante',
    );
  });

  it('el mismo archivo reenviado: mismo sha256, media_id distinto', () => {
    // El hecho que prohíbe deduplicar por sha256. Mandar dos veces el
    // comprobante es algo que la gente hace, y son dos mensajes reales.
    const a = parseDocument(DOCUMENTO_PDF_CON_CONTEXTO);
    const b = parseDocument(DOCUMENTO_PDF_REENVIADO);

    expect(a?.facts.sha256).toBe(b?.facts.sha256);
    expect(a?.facts.mediaId).not.toBe(b?.facts.mediaId);
  });

  it('un MIME que no sirve como comprobante se parsea IGUAL: filtrar es de otra capa', () => {
    const doc = parseDocument(DOCUMENTO_XLSX);

    expect(doc?.facts.mimeType).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(doc?.facts.mediaId).toBe('7777777777777777');
    // El parser no opina. Quien rechaza es la politica de Payment Proof.
    expect(isPaymentProofMime(doc?.facts.mimeType)).toBe(false);
  });

  it('acepta byte_size como cadena', () => {
    const doc = parseDocument({
      type: 'document',
      document: { id: 'x', mime_type: 'application/pdf' },
      kapso: { media_data: { byte_size: '4096' } },
    });

    expect(doc?.facts.byteSize).toBe(4096);
  });

  it('devuelve null si no es un documento', () => {
    expect(parseDocument({ type: 'image' })).toBeNull();
    expect(parseDocument(undefined)).toBeNull();
  });
});

describe('IMAGEN ENVIADA COMO DOCUMENTO — el contrato que no se puede romper', () => {
  // Adjuntar la captura del pago desde el explorador en vez de desde la galería
  // hace que WhatsApp la mande con type='document' aunque sea un JPG. Es una
  // diferencia de CÓMO se adjuntó, no de QUÉ se adjuntó, y ese comprobante tiene
  // que poder llegar entero al flujo de Payment Proof.

  it('se parsea con TODOS los hechos, sin perder ninguno por no ser PDF', () => {
    const doc = parseDocument(DOCUMENTO_IMAGEN_JPG);

    expect(doc).not.toBeNull();
    expect(doc?.facts).toEqual({
      mediaId: '3333333333333333',
      sha256: 'cccc1111dddd2222eeee3333ffff4444aaaa5555bbbb6666cccc7777dddd8888',
      mimeType: 'image/jpeg',
      byteSize: 245111,
      filename: 'comprobante.jpg',
    });
  });

  it('conserva las tres referencias transitorias', () => {
    const doc = parseDocument(DOCUMENTO_IMAGEN_JPG);

    expect(doc?.transient.kapsoMediaUrl).toContain('app.kapso.ai');
    expect(doc?.transient.link).toContain('app.kapso.ai');
    expect(doc?.transient.metaUrl).toContain('lookaside.fbsbx.com');
  });

  it('conserva el contextMessageId: sigue siendo una respuesta al QR', () => {
    expect(extractContextMessageId(DOCUMENTO_IMAGEN_JPG)).toBe('wamid.QR_ENVIADO_2');
  });

  it('sus hechos durables llegan a metadata igual que los de un PDF', () => {
    expect(documentMetadata(DOCUMENTO_IMAGEN_JPG)).toEqual({
      channel_event: 'document',
      media: {
        media_id: '3333333333333333',
        sha256: 'cccc1111dddd2222eeee3333ffff4444aaaa5555bbbb6666cccc7777dddd8888',
        mime_type: 'image/jpeg',
        byte_size: 245111,
        filename: 'comprobante.jpg',
      },
    });
  });

  it('QUIEN decide que image/jpeg sirve es la política de Payment Proof', () => {
    // El parser del canal no tiene lista blanca. La whitelist final vive en
    // `storage/object-key.ts` y admite las cuatro imágenes más el PDF.
    const doc = parseDocument(DOCUMENTO_IMAGEN_JPG);

    expect(isPaymentProofMime(doc?.facts.mimeType)).toBe(true);
    expect(isPaymentProofMime('application/pdf')).toBe(true);
    expect(isPaymentProofMime('image/png')).toBe(true);
    expect(isPaymentProofMime('image/webp')).toBe(true);
    expect(isPaymentProofMime('image/gif')).toBe(true);
    // Y sigue sin admitir lo que no es un comprobante posible.
    expect(isPaymentProofMime('image/svg+xml')).toBe(false);
    expect(
      isPaymentProofMime('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
    ).toBe(false);
  });
});

describe('documentMetadata', () => {
  it('guarda los hechos y NINGUNA url', () => {
    const metadata = documentMetadata(DOCUMENTO_PDF_CON_CONTEXTO);

    expect(metadata).toEqual({
      channel_event: 'document',
      media: {
        media_id: '1234567890123456',
        sha256: 'f0e1d2c3b4a5968778695a4b3c2d1e0fa1b2c3d4e5f60718293a4b5c6d7e8f90',
        mime_type: 'application/pdf',
        byte_size: 193740,
        filename: 'Comprobante.pdf',
      },
    });
  });

  it('ni una URL ni el texto compuesto de kapso sobreviven', () => {
    // `kapso.content` mezcla el caption con filename, tamaño y una URL de acceso
    // al archivo del cliente. Persistirlo sería meter esa URL en la base.
    const serializado = JSON.stringify(documentMetadata(DOCUMENTO_PDF_CON_CONTEXTO));

    expect(serializado).not.toContain('http');
    expect(serializado).not.toContain('app.kapso.ai');
    expect(serializado).not.toContain('lookaside');
    expect(serializado).not.toContain('Document attached');
  });

  it('omite las claves ausentes en vez de escribirlas a null', () => {
    const metadata = documentMetadata({
      type: 'document',
      document: { id: 'solo-el-id' },
    });

    expect(metadata).toEqual({ channel_event: 'document', media: { media_id: 'solo-el-id' } });
  });

  it('sin ningún hecho, solo queda el nombre del evento', () => {
    expect(documentMetadata({ type: 'document' })).toEqual({ channel_event: 'document' });
    expect(documentMetadata({ type: 'image' })).toEqual({ channel_event: 'document' });
  });
});
