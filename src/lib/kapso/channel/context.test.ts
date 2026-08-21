import { describe, it, expect } from 'vitest';
import { extractContextMessageId } from './context';
import { DOCUMENTO_PDF_CON_CAPTION, DOCUMENTO_PDF_CON_CONTEXTO } from './document.fixtures';

describe('extractContextMessageId', () => {
  it('devuelve el WAMID citado del contrato real', () => {
    expect(extractContextMessageId(DOCUMENTO_PDF_CON_CONTEXTO)).toBe('wamid.QR_ENVIADO_1');
  });

  it('sin context es null: no responder a nada es lo normal', () => {
    expect(extractContextMessageId(DOCUMENTO_PDF_CON_CAPTION)).toBeNull();
    expect(extractContextMessageId({ type: 'text' })).toBeNull();
    expect(extractContextMessageId(undefined)).toBeNull();
    expect(extractContextMessageId(null)).toBeNull();
  });

  it('funciona para cualquier tipo de mensaje, no solo documentos', () => {
    expect(extractContextMessageId({ type: 'text', context: { id: 'wamid.X' } })).toBe('wamid.X');
    expect(extractContextMessageId({ type: 'image', context: { id: 'wamid.Y' } })).toBe('wamid.Y');
  });

  it('un context sin id, o con basura, es null', () => {
    expect(extractContextMessageId({ context: {} })).toBeNull();
    expect(extractContextMessageId({ context: { from: '591700' } })).toBeNull();
    expect(extractContextMessageId({ context: { id: '' } })).toBeNull();
    expect(extractContextMessageId({ context: { id: '   ' } })).toBeNull();
    expect(extractContextMessageId({ context: { id: 12345 } })).toBeNull();
    expect(extractContextMessageId({ context: 'wamid.X' })).toBeNull();
    expect(extractContextMessageId({ context: ['wamid.X'] })).toBeNull();
  });

  it('NO extrae el teléfono de context.from', () => {
    // La identidad durable del cliente sale de `conversation.phone_number`. Un
    // segundo sitio de donde sacar un teléfono es un segundo sitio donde
    // equivocarse.
    const resultado = extractContextMessageId(DOCUMENTO_PDF_CON_CONTEXTO);

    expect(resultado).not.toContain('591');
  });
});
