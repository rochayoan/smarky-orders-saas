import { describe, it, expect } from 'vitest';
import { parseKapsoProvenance } from './provenance';
import { DOCUMENTO_PDF_CON_CAPTION, DOCUMENTO_PDF_CON_CONTEXTO } from './document.fixtures';

/**
 * DOCUMENTOS EN LA VISTA DE PROCEDENCIA (Fase 6D.2F.5D.3).
 *
 * Archivo aparte de `provenance.test.ts` a propósito: aquel cubre la
 * clasificación por procedencia y no se toca. Aquí solo se comprueba lo que
 * añade 5D.3 — que un documento entrante llega con sus hechos, su adjunto y el
 * WAMID citado, y que ninguna URL se cuela por el camino.
 */

const EVENTO_RECIBIDO = 'whatsapp.message.received';

function sobre(message: Record<string, unknown>): Record<string, unknown> {
  return {
    message: {
      ...message,
      kapso: { direction: 'inbound', origin: 'cloud_api', status: 'received', ...(message.kapso as object) },
    },
    conversation: { id: 'conv-1', phone_number: '59171234567' },
    phone_number_id: 'pn-1',
  };
}

function mensajeDe(payload: Record<string, unknown>) {
  const resultado = parseKapsoProvenance(EVENTO_RECIBIDO, payload);
  if (resultado.kind !== 'customer_inbound') throw new Error(`kind inesperado: ${resultado.kind}`);
  return resultado.message;
}

describe('provenance — documento entrante', () => {
  it('se clasifica como document y guarda los hechos en metadata', () => {
    const mensaje = mensajeDe(sobre(DOCUMENTO_PDF_CON_CONTEXTO));

    expect(mensaje.contentType).toBe('document');
    expect(mensaje.metadata).toEqual({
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

  it('antes de 5D.3 estos hechos se perdían: metadata era null', () => {
    // `extractMetadata` solo cubría location e interactive. Un comprobante
    // llegaba sin media_id, sin sha256 y sin tamaño — o sea, sin nada con lo que
    // volver a descargarlo después.
    expect(mensajeDe(sobre(DOCUMENTO_PDF_CON_CONTEXTO)).metadata).not.toBeNull();
  });

  it('trae el adjunto con las referencias transitorias, aparte de metadata', () => {
    const mensaje = mensajeDe(sobre(DOCUMENTO_PDF_CON_CONTEXTO));

    expect(mensaje.document?.facts.mediaId).toBe('1234567890123456');
    expect(mensaje.document?.transient.kapsoMediaUrl).toContain('app.kapso.ai');
    // Y esas URLs NO están en lo que se persiste.
    expect(JSON.stringify(mensaje.metadata)).not.toContain('http');
  });

  it('extrae el WAMID del mensaje citado', () => {
    expect(mensajeDe(sobre(DOCUMENTO_PDF_CON_CONTEXTO)).contextMessageId).toBe('wamid.QR_ENVIADO_1');
  });

  it('sin context, contextMessageId es null', () => {
    expect(mensajeDe(sobre(DOCUMENTO_PDF_CON_CAPTION)).contextMessageId).toBeNull();
  });

  it('el caption del cliente es el content; la frase de kapso NO', () => {
    const mensaje = mensajeDe(sobre(DOCUMENTO_PDF_CON_CAPTION));

    expect(mensaje.content).toBe('Ya pagué, aquí está el comprobante');
  });

  it('sin caption, content queda NULL — no se inventa un marcador', () => {
    const mensaje = mensajeDe(sobre(DOCUMENTO_PDF_CON_CONTEXTO));

    expect(mensaje.content).toBeNull();
  });

  it('ni el content ni el metadata contienen una URL', () => {
    // `kapso.content` del fixture trae la frase compuesta CON la URL dentro.
    const mensaje = mensajeDe(sobre(DOCUMENTO_PDF_CON_CONTEXTO));
    const persistido = JSON.stringify({ content: mensaje.content, metadata: mensaje.metadata });

    expect(persistido).not.toContain('http');
    expect(persistido).not.toContain('kapso.ai');
    expect(persistido).not.toContain('lookaside');
    expect(persistido).not.toContain('Document attached');
  });
});

describe('provenance — documento saliente', () => {
  it('no trae adjunto: lo que mandamos nosotros no hay que descargarlo', () => {
    const payload = {
      message: {
        ...DOCUMENTO_PDF_CON_CONTEXTO,
        kapso: { direction: 'outbound', origin: 'cloud_api', status: 'sent' },
      },
      conversation: { id: 'conv-1', phone_number: '59171234567' },
      phone_number_id: 'pn-1',
    };

    const resultado = parseKapsoProvenance('whatsapp.message.sent', payload);
    if (resultado.kind === 'unknown' || resultado.kind === 'lifecycle') {
      throw new Error(`kind inesperado: ${resultado.kind}`);
    }

    expect(resultado.message.document).toBeNull();
    // Los hechos SÍ se guardan: metadata no depende de la dirección.
    expect(resultado.message.metadata).toMatchObject({ channel_event: 'document' });
  });
});
