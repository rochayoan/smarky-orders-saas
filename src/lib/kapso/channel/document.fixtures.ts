/**
 * Payloads de documento OBSERVADOS en Production durante 5D.0 (6D.2F.5D).
 *
 * No son inventados ni derivados de la documentación: son la forma con la que
 * llegaron dos comprobantes reales. Los identificadores están cambiados; la
 * ESTRUCTURA no, que es lo único que estos fixtures tienen que garantizar.
 *
 * Dos hechos de la observación que estos fixtures fijan:
 *
 *   · sin caption, la clave `caption` NO EXISTE (no llega como `""`);
 *   · el mismo PDF enviado dos veces trajo el MISMO `sha256` con `id` DISTINTO.
 */

const SHA256_REAL = 'f0e1d2c3b4a5968778695a4b3c2d1e0fa1b2c3d4e5f60718293a4b5c6d7e8f90';

/** PDF SIN caption, en respuesta al mensaje del QR. */
export const DOCUMENTO_PDF_CON_CONTEXTO: Record<string, unknown> = {
  id: 'wamid.DOC_PDF_1',
  from: '59171234567',
  type: 'document',
  timestamp: '1755400000',
  context: {
    from: '59177777777',
    id: 'wamid.QR_ENVIADO_1',
  },
  document: {
    filename: 'Comprobante.pdf',
    id: '1234567890123456',
    link: 'https://app.kapso.ai/api/media/1234567890123456',
    mime_type: 'application/pdf',
    sha256: SHA256_REAL,
    url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1234567890123456',
  },
  kapso: {
    has_media: true,
    media_url: 'https://app.kapso.ai/api/media/1234567890123456',
    media_data: {
      byte_size: 193740,
      content_type: 'application/pdf',
      filename: 'Comprobante.pdf',
      url: 'https://app.kapso.ai/api/media/1234567890123456',
    },
    content: 'Document attached: Comprobante.pdf (189 KB) URL: https://app.kapso.ai/api/media/1234567890123456',
  },
};

/**
 * El MISMO PDF reenviado: mismo `sha256`, `media_id` y WAMID distintos.
 * Es la prueba de que `sha256` NO puede deduplicar.
 */
export const DOCUMENTO_PDF_REENVIADO: Record<string, unknown> = {
  ...DOCUMENTO_PDF_CON_CONTEXTO,
  id: 'wamid.DOC_PDF_2',
  document: {
    ...(DOCUMENTO_PDF_CON_CONTEXTO.document as Record<string, unknown>),
    id: '9999999999999999',
  },
};

/** PDF CON caption y SIN `context`: no responde a nada. */
export const DOCUMENTO_PDF_CON_CAPTION: Record<string, unknown> = {
  id: 'wamid.DOC_PDF_3',
  from: '59171234567',
  type: 'document',
  timestamp: '1755400100',
  document: {
    filename: 'pago.pdf',
    id: '5555555555555555',
    link: 'https://app.kapso.ai/api/media/5555555555555555',
    mime_type: 'application/pdf',
    sha256: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff6666aaaa7777bbbb8888',
    url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=5555555555555555',
    caption: 'Ya pagué, aquí está el comprobante',
  },
  kapso: {
    has_media: true,
    media_url: 'https://app.kapso.ai/api/media/5555555555555555',
    media_data: { byte_size: 88123, content_type: 'application/pdf', filename: 'pago.pdf' },
  },
};

/**
 * IMAGEN ENVIADA COMO DOCUMENTO.
 *
 * Es lo que pasa cuando alguien adjunta la captura del pago desde el explorador
 * de archivos en vez de desde la galería: WhatsApp lo manda con
 * `type='document'` aunque el archivo sea un JPG. La MISMA foto habría llegado
 * como `type='image'` de haberla elegido en la galería.
 *
 * Un comprobante así es igual de válido que un PDF, y el parser del canal no
 * puede rechazarlo por no serlo.
 */
export const DOCUMENTO_IMAGEN_JPG: Record<string, unknown> = {
  id: 'wamid.DOC_JPG',
  from: '59171234567',
  type: 'document',
  timestamp: '1755400200',
  context: {
    from: '59177777777',
    id: 'wamid.QR_ENVIADO_2',
  },
  document: {
    filename: 'comprobante.jpg',
    id: '3333333333333333',
    link: 'https://app.kapso.ai/api/media/3333333333333333',
    mime_type: 'image/jpeg',
    sha256: 'cccc1111dddd2222eeee3333ffff4444aaaa5555bbbb6666cccc7777dddd8888',
    url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=3333333333333333',
  },
  kapso: {
    has_media: true,
    media_url: 'https://app.kapso.ai/api/media/3333333333333333',
    media_data: {
      byte_size: 245111,
      content_type: 'image/jpeg',
      filename: 'comprobante.jpg',
    },
  },
};

/** Documento que NO es un comprobante posible. Lo filtra la política, no el parser. */
export const DOCUMENTO_XLSX: Record<string, unknown> = {
  id: 'wamid.DOC_XLSX',
  from: '59171234567',
  type: 'document',
  document: {
    filename: 'planilla.xlsx',
    id: '7777777777777777',
    mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    sha256: 'bbbb1111cccc2222dddd3333eeee4444ffff5555aaaa6666bbbb7777cccc8888',
  },
  kapso: { has_media: true, media_data: { byte_size: 12345 } },
};
