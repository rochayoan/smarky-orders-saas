import { describe, it, expect } from 'vitest';
import {
  buildTemplateSend,
  paramValueError,
  parseTemplate,
  scanVariables,
  templateShape,
  validateTemplateDraft,
  type TemplateDefinition,
  type TemplateDraft,
} from './templates';

/** Plantilla tal como la devuelve la Graph API. */
const CRUDA = {
  id: '1234567890',
  name: 'pedido_listo',
  language: 'es',
  status: 'APPROVED',
  category: 'UTILITY',
  components: [
    { type: 'HEADER', format: 'TEXT', text: 'Pedido {{1}}' },
    { type: 'BODY', text: 'Hola {{1}}, tu pedido {{2}} está listo.' },
    { type: 'FOOTER', text: 'Smarky' },
    {
      type: 'BUTTONS',
      buttons: [
        { type: 'QUICK_REPLY', text: 'Gracias' },
        { type: 'URL', text: 'Ver', url: 'https://ejemplo.com/p/{{1}}' },
      ],
    },
  ],
  rejected_reason: 'NONE',
  quality_score: { score: 'GREEN' },
};

const def = (over: Partial<TemplateDefinition> = {}): TemplateDefinition => ({
  ...(parseTemplate(CRUDA) as TemplateDefinition),
  ...over,
});

const VALORES = { 'header:1': 'A12', 'body:1': 'Ana', 'body:2': 'A12', 'button:1': 'A12' };

describe('lectura de plantillas', () => {
  it('normaliza la respuesta de Meta', () => {
    expect(parseTemplate(CRUDA)).toEqual({
      id: '1234567890',
      name: 'pedido_listo',
      language: 'es',
      status: 'APPROVED',
      category: 'UTILITY',
      parameterFormat: 'POSITIONAL',
      header: { format: 'TEXT', text: 'Pedido {{1}}' },
      body: 'Hola {{1}}, tu pedido {{2}} está listo.',
      footer: 'Smarky',
      buttons: [
        { type: 'QUICK_REPLY', text: 'Gracias', url: null, phoneNumber: null },
        { type: 'URL', text: 'Ver', url: 'https://ejemplo.com/p/{{1}}', phoneNumber: null },
      ],
      rejectedReason: null,
      qualityScore: 'GREEN',
    });
  });

  it('descarta lo que no tiene forma y no se inventa estados', () => {
    expect(parseTemplate(null)).toBeNull();
    expect(parseTemplate({ ...CRUDA, id: 'x/../1' })).toBeNull();
    expect(parseTemplate({ ...CRUDA, name: 'Con Mayúsculas' })).toBeNull();
    expect(parseTemplate({ ...CRUDA, status: 'WHATEVER' })?.status).toBe('UNKNOWN');
    expect(parseTemplate({ ...CRUDA, rejected_reason: 'INVALID_FORMAT' })?.rejectedReason).toBe('INVALID_FORMAT');
  });
});

describe('variables', () => {
  it('posicionales 1..n (con repetición), con nombre por aparición', () => {
    expect(scanVariables('Hola {{2}} y {{1}} y {{1}}')).toEqual({ ok: true, format: 'POSITIONAL', names: ['1', '2'] });
    expect(scanVariables('Hola {{ nombre }}, {{pedido}}')).toEqual({ ok: true, format: 'NAMED', names: ['nombre', 'pedido'] });
    expect(scanVariables('sin variables')).toEqual({ ok: true, format: 'none', names: [] });
  });

  it('rechaza saltos, mezclas y marcadores raros', () => {
    expect(scanVariables('{{1}} {{3}}')).toEqual({ ok: false, code: 'non_sequential_variables' });
    expect(scanVariables('{{1}} {{nombre}}')).toEqual({ ok: false, code: 'mixed_variable_formats' });
    expect(scanVariables('{{Nombre Completo}}')).toEqual({ ok: false, code: 'invalid_variable' });
  });

  it('valores: sin saltos de línea, tabuladores ni 5 espacios seguidos (132018)', () => {
    expect(paramValueError('Ana', 'text', 100)).toBeNull();
    expect(paramValueError('   ', 'text', 100)).toBe('required');
    expect(paramValueError('a\nb', 'text', 100)).toBe('no_line_breaks');
    expect(paramValueError('a\tb', 'text', 100)).toBe('no_line_breaks');
    expect(paramValueError('a     b', 'text', 100)).toBe('too_many_spaces');
    expect(paramValueError('x'.repeat(101), 'text', 100)).toBe('too_long');
    expect(paramValueError('a b', 'url_suffix', 100)).toBe('invalid_url_suffix');
  });
});

describe('forma de envío', () => {
  it('cabecera, cuerpo y botón URL dinámico', () => {
    const s = templateShape(def());
    expect(s.sendable && s.slots.map((x) => x.key)).toEqual(['header:1', 'body:1', 'body:2', 'button:1']);
  });

  it('cabeceras multimedia y botones raros no se envían desde aquí', () => {
    expect(templateShape(def({ header: { format: 'IMAGE', text: null } }))).toEqual({
      sendable: false,
      reason: 'unsupported_header_image',
    });
    expect(templateShape(def({ buttons: [{ type: 'COPY_CODE', text: null, url: null, phoneNumber: null }] }))).toEqual({
      sendable: false,
      reason: 'unsupported_button_copy_code',
    });
  });

  it('una variable que no coincide con el formato declarado invalida la plantilla', () => {
    expect(templateShape(def({ parameterFormat: 'NAMED' })).sendable).toBe(false);
  });
});

describe('construir el envío', () => {
  it('componentes en el formato de la Graph API y texto final para el historial', () => {
    const r = buildTemplateSend(def(), VALORES);
    expect(r).toEqual({
      ok: true,
      components: [
        { type: 'header', parameters: [{ type: 'text', text: 'A12' }] },
        { type: 'body', parameters: [{ type: 'text', text: 'Ana' }, { type: 'text', text: 'A12' }] },
        { type: 'button', sub_type: 'url', index: '1', parameters: [{ type: 'text', text: 'A12' }] },
      ],
      preview: 'Pedido A12\n\nHola Ana, tu pedido A12 está listo.\n\nSmarky',
    });
  });

  it('variables con nombre llevan parameter_name', () => {
    const d = def({
      parameterFormat: 'NAMED',
      header: null,
      body: 'Hola {{nombre}}, gracias.',
      buttons: [],
    });
    const r = buildTemplateSend(d, { 'body:nombre': 'Ana' });
    expect(r.ok && r.components).toEqual([
      { type: 'body', parameters: [{ type: 'text', parameter_name: 'nombre', text: 'Ana' }] },
    ]);
  });

  it('faltan, sobran o son inválidas → errores por variable, nada que enviar', () => {
    const r = buildTemplateSend(def(), { 'body:1': 'Ana\nB', 'body:2': '', 'body:9': 'x', 'button:1': 'A 1' });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason === 'invalid_variables' && r.errors).toEqual([
      { key: 'body:9', code: 'unexpected' },
      { key: 'header:1', code: 'required' },
      { key: 'body:1', code: 'no_line_breaks' },
      { key: 'body:2', code: 'required' },
      { key: 'button:1', code: 'invalid_url_suffix' },
    ]);
  });

  it('la cabecera resultante no puede pasar de 60 caracteres', () => {
    const r = buildTemplateSend(def(), { ...VALORES, 'header:1': 'x'.repeat(58) });
    expect(!r.ok && r.reason === 'invalid_variables' && r.errors).toEqual([{ key: 'header:1', code: 'header_too_long' }]);
  });

  it('una plantilla sin variables se envía sin componentes', () => {
    const r = buildTemplateSend(def({ header: null, body: 'Hola.', footer: null, buttons: [] }), {});
    expect(r).toEqual({ ok: true, components: [], preview: 'Hola.' });
  });
});

describe('borrador de plantilla nueva', () => {
  const base: TemplateDraft = {
    name: 'pedido_listo',
    language: 'es',
    category: 'UTILITY',
    headerText: 'Pedido {{1}}',
    headerExample: 'A12',
    body: 'Hola {{1}}, tu pedido {{2}} está listo.',
    bodyExamples: ['Ana', 'A12'],
    footer: 'Smarky',
    quickReplies: ['Gracias', '', ''],
    urlButton: { text: 'Ver', url: 'https://ejemplo.com/p/{{1}}', example: 'A12' },
  };

  it('genera el cuerpo de creación con ejemplos', () => {
    expect(validateTemplateDraft(base)).toEqual({
      ok: true,
      payload: {
        name: 'pedido_listo',
        language: 'es',
        category: 'UTILITY',
        parameter_format: 'POSITIONAL',
        components: [
          { type: 'HEADER', format: 'TEXT', text: 'Pedido {{1}}', example: { header_text: ['A12'] } },
          { type: 'BODY', text: 'Hola {{1}}, tu pedido {{2}} está listo.', example: { body_text: [['Ana', 'A12']] } },
          { type: 'FOOTER', text: 'Smarky' },
          {
            type: 'BUTTONS',
            buttons: [
              { type: 'QUICK_REPLY', text: 'Gracias' },
              { type: 'URL', text: 'Ver', url: 'https://ejemplo.com/p/{{1}}', example: ['https://ejemplo.com/p/A12'] },
            ],
          },
        ],
      },
    });
  });

  const errores = (d: Partial<TemplateDraft>) => {
    const r = validateTemplateDraft({ ...base, ...d });
    return r.ok ? [] : r.errors;
  };

  it('nombre, idioma y categoría', () => {
    expect(errores({ name: 'Pedido Listo' })).toContainEqual({ field: 'name', code: 'invalid_name' });
    expect(errores({ language: 'español' })).toContainEqual({ field: 'language', code: 'invalid_language' });
    expect(errores({ category: 'AUTHENTICATION' })).toContainEqual({ field: 'category', code: 'invalid_category' });
  });

  it('reglas de variables del cuerpo', () => {
    expect(errores({ body: '{{1}} tu pedido está listo', bodyExamples: ['Ana'] })).toContainEqual({ field: 'body', code: 'variable_at_edge' });
    expect(errores({ body: 'Tu pedido {{1}}', bodyExamples: ['A'] })).toContainEqual({ field: 'body', code: 'variable_at_edge' });
    expect(errores({ body: 'Hola {{1}}{{2}} listo', bodyExamples: ['a', 'b'] })).toContainEqual({ field: 'body', code: 'adjacent_variables' });
    expect(errores({ body: 'Hola {{1}} y {{3}}.', bodyExamples: ['a', 'b'] })).toContainEqual({ field: 'body', code: 'non_sequential_variables' });
    expect(errores({ body: 'Hola {{nombre}}.', bodyExamples: ['a'] })).toContainEqual({ field: 'body', code: 'named_variables_unsupported' });
    expect(errores({ bodyExamples: ['Ana'] })).toContainEqual({ field: 'bodyExamples', code: 'examples_mismatch' });
    expect(errores({ bodyExamples: ['Ana', 'A\n12'] })).toContainEqual({ field: 'bodyExample:2', code: 'no_line_breaks' });
    expect(errores({ body: '' })).toContainEqual({ field: 'body', code: 'required' });
  });

  it('cabecera, pie y botones', () => {
    expect(errores({ headerText: 'Pedido {{1}} de {{2}}' })).toContainEqual({ field: 'headerText', code: 'too_many_variables' });
    expect(errores({ headerExample: '' })).toContainEqual({ field: 'headerExample', code: 'required' });
    expect(errores({ footer: 'Pie {{1}}' })).toContainEqual({ field: 'footer', code: 'variables_not_allowed' });
    expect(errores({ quickReplies: ['Sí', 'Sí', ''] })).toContainEqual({ field: 'quickReplies', code: 'duplicated' });
    expect(errores({ quickReplies: ['a', 'b', 'c', 'd'] })).toContainEqual({ field: 'quickReplies', code: 'too_many' });
    expect(errores({ urlButton: { text: 'Ver', url: 'http://ejemplo.com' } })).toContainEqual({ field: 'urlValue', code: 'invalid_url' });
    expect(errores({ urlButton: { text: 'Ver', url: 'https://ejemplo.com/{{1}}/x' } })).toContainEqual({ field: 'urlValue', code: 'invalid_url' });
    expect(errores({ urlButton: { text: 'Ver', url: 'https://ejemplo.com/{{1}}', example: '' } })).toContainEqual({ field: 'urlExample', code: 'required' });
  });

  it('lo opcional vacío no genera componentes', () => {
    const r = validateTemplateDraft({
      ...base,
      headerText: '',
      footer: ' ',
      quickReplies: ['', '', ''],
      urlButton: { text: '', url: '' },
      body: 'Gracias por tu compra.',
      bodyExamples: [],
    });
    expect(r.ok && r.payload.components).toEqual([{ type: 'BODY', text: 'Gracias por tu compra.' }]);
  });
});
