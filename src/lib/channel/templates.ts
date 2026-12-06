/**
 * PLANTILLAS de WhatsApp — dominio PURO (sin red, sin entorno; seguro en cliente).
 *
 *   parseTemplate          respuesta de la Graph API → `TemplateDefinition`
 *   templateShape          ¿se puede enviar desde aquí? ¿qué variables pide?
 *   buildTemplateSend      valores de la persona → componentes de envío + texto
 *   validateTemplateDraft  borrador de plantilla nueva → cuerpo de creación
 *
 * La validación de variables existe en los DOS sentidos: al crear (ejemplos,
 * numeración, posición) y al enviar (cada variable presente, con un valor que
 * WhatsApp acepta). Lo que pasa aquí no debería volver como error 132000
 * («número de parámetros») ni 132018 («formato de parámetro»).
 *
 * Alcance deliberado. Se ENVÍA: cabecera de texto, cuerpo, pie y botones de
 * respuesta rápida, teléfono y URL (fija o con un sufijo variable). Se CREA:
 * lo mismo, en categorías MARKETING y UTILITY, con variables posicionales.
 * Lo demás (cabeceras multimedia, códigos de copia, OTP, flujos, carruseles)
 * se lista con su estado pero se marca como no enviable desde la consola.
 */

import { MAX_TEXT_BODY_LENGTH, TEMPLATE_LANGUAGE_PATTERN, TEMPLATE_NAME_PATTERN } from './outbound-message';

// ── Vocabulario ──────────────────────────────────────────────────────────────

export const TEMPLATE_STATUSES = [
  'APPROVED',
  'PENDING',
  'REJECTED',
  'PAUSED',
  'DISABLED',
  'IN_APPEAL',
  'PENDING_DELETION',
  'DELETED',
  'LIMIT_EXCEEDED',
  'ARCHIVED',
] as const;
export type TemplateStatus = (typeof TEMPLATE_STATUSES)[number] | 'UNKNOWN';

export const TEMPLATE_CATEGORIES = ['MARKETING', 'UTILITY', 'AUTHENTICATION'] as const;
/** AUTHENTICATION tiene un formato propio (OTP); no se crea desde la consola. */
export const CREATABLE_TEMPLATE_CATEGORIES = ['MARKETING', 'UTILITY'] as const;
export type CreatableTemplateCategory = (typeof CREATABLE_TEMPLATE_CATEGORIES)[number];

export const MAX_HEADER_TEXT_LENGTH = 60;
export const MAX_BODY_TEXT_LENGTH = 1024;
export const MAX_FOOTER_TEXT_LENGTH = 60;
export const MAX_BUTTON_TEXT_LENGTH = 25;
export const MAX_QUICK_REPLIES = 3;
export const MAX_URL_LENGTH = 2000;
export const MAX_PARAM_LENGTH = 1024;
export const MAX_URL_SUFFIX_LENGTH = 1000;
const MAX_TEXT_FIELD = 4096;

export interface TemplateButton {
  readonly type: string;
  readonly text: string | null;
  readonly url: string | null;
  readonly phoneNumber: string | null;
}

export interface TemplateDefinition {
  readonly id: string;
  readonly name: string;
  readonly language: string;
  readonly status: TemplateStatus;
  readonly category: string;
  readonly parameterFormat: 'POSITIONAL' | 'NAMED';
  /** `null` = sin cabecera. `format` TEXT, IMAGE, VIDEO, DOCUMENT, LOCATION… */
  readonly header: { readonly format: string; readonly text: string | null } | null;
  readonly body: string | null;
  readonly footer: string | null;
  readonly buttons: readonly TemplateButton[];
  readonly rejectedReason: string | null;
  readonly qualityScore: string | null;
}

// ── Lectura defensiva de la Graph API ────────────────────────────────────────

type Obj = Record<string, unknown>;
const esObjeto = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const texto = (v: unknown, max = MAX_TEXT_FIELD): string | null =>
  typeof v === 'string' && v.length > 0 && v.length <= max ? v : null;
const etiqueta = (v: unknown): string | null =>
  typeof v === 'string' && /^[A-Za-z_]{1,40}$/.test(v) ? v.toUpperCase() : null;

/** Una plantilla de la Graph API, o `null` si no tiene la forma mínima. */
export function parseTemplate(raw: unknown): TemplateDefinition | null {
  if (!esObjeto(raw)) return null;
  const id = typeof raw.id === 'string' && /^[0-9]{1,32}$/.test(raw.id) ? raw.id : null;
  const name = typeof raw.name === 'string' && TEMPLATE_NAME_PATTERN.test(raw.name) ? raw.name : null;
  const language =
    typeof raw.language === 'string' && TEMPLATE_LANGUAGE_PATTERN.test(raw.language) ? raw.language : null;
  if (!id || !name || !language) return null;

  const statusRaw = etiqueta(raw.status);
  const status: TemplateStatus =
    statusRaw && (TEMPLATE_STATUSES as readonly string[]).includes(statusRaw) ? (statusRaw as TemplateStatus) : 'UNKNOWN';

  let header: TemplateDefinition['header'] = null;
  let body: string | null = null;
  let footer: string | null = null;
  const buttons: TemplateButton[] = [];
  const components = Array.isArray(raw.components) ? raw.components.slice(0, 20) : [];
  for (const c of components) {
    if (!esObjeto(c)) continue;
    const tipo = etiqueta(c.type);
    if (tipo === 'HEADER') header = { format: etiqueta(c.format) ?? 'UNKNOWN', text: texto(c.text) };
    else if (tipo === 'BODY') body = texto(c.text);
    else if (tipo === 'FOOTER') footer = texto(c.text);
    else if (tipo === 'BUTTONS' && Array.isArray(c.buttons)) {
      for (const b of c.buttons.slice(0, 20)) {
        if (!esObjeto(b)) continue;
        buttons.push({
          type: etiqueta(b.type) ?? 'UNKNOWN',
          text: texto(b.text, 200),
          url: texto(b.url, MAX_URL_LENGTH),
          phoneNumber: texto(b.phone_number, 40),
        });
      }
    } else if (tipo) {
      // CAROUSEL, LIMITED_TIME_OFFER…: se conserva como botón «desconocido»
      // para que la plantilla quede marcada como no enviable.
      buttons.push({ type: `COMPONENT_${tipo}`, text: null, url: null, phoneNumber: null });
    }
  }

  const quality = esObjeto(raw.quality_score) ? etiqueta(raw.quality_score.score) : null;
  const rechazo = texto(raw.rejected_reason, 200);
  return {
    id,
    name,
    language,
    status,
    category: etiqueta(raw.category) ?? 'UNKNOWN',
    parameterFormat: raw.parameter_format === 'NAMED' ? 'NAMED' : 'POSITIONAL',
    header,
    body,
    footer,
    buttons,
    rejectedReason: rechazo && rechazo !== 'NONE' ? rechazo : null,
    qualityScore: quality && quality !== 'UNKNOWN' ? quality : null,
  };
}

// ── Variables ────────────────────────────────────────────────────────────────

const MARCADOR = /\{\{([^{}]*)\}\}/g;
const POSICIONAL = /^[1-9][0-9]{0,2}$/;
const CON_NOMBRE = /^[a-z_][a-z0-9_]{0,63}$/;

export type VariableScan =
  | { readonly ok: true; readonly format: 'none' | 'POSITIONAL' | 'NAMED'; readonly names: readonly string[] }
  | { readonly ok: false; readonly code: 'invalid_variable' | 'mixed_variable_formats' | 'non_sequential_variables' };

/**
 * Variables de un texto, en el orden en que se ENVÍAN: posicionales 1..n,
 * con nombre por primera aparición. Las posicionales tienen que ser
 * exactamente {{1}}..{{n}} (se pueden repetir).
 */
export function scanVariables(text: string | null): VariableScan {
  if (!text) return { ok: true, format: 'none', names: [] };
  const vistos: string[] = [];
  let posicionales = 0;
  let nombradas = 0;
  for (const m of text.matchAll(MARCADOR)) {
    const n = m[1].trim();
    if (POSICIONAL.test(n)) posicionales++;
    else if (CON_NOMBRE.test(n)) nombradas++;
    else return { ok: false, code: 'invalid_variable' };
    if (!vistos.includes(n)) vistos.push(n);
  }
  if (posicionales > 0 && nombradas > 0) return { ok: false, code: 'mixed_variable_formats' };
  if (vistos.length === 0) return { ok: true, format: 'none', names: [] };
  if (nombradas > 0) return { ok: true, format: 'NAMED', names: vistos };
  const orden = vistos.map(Number).sort((a, b) => a - b);
  if (orden.some((v, i) => v !== i + 1)) return { ok: false, code: 'non_sequential_variables' };
  return { ok: true, format: 'POSITIONAL', names: orden.map(String) };
}

export interface TemplateSlot {
  /** `header:1`, `body:2`, `body:first_name`, `button:0`. */
  readonly key: string;
  readonly component: 'header' | 'body' | 'button';
  /** Número o nombre de la variable; el índice para botones. */
  readonly name: string;
  readonly kind: 'text' | 'url_suffix';
  readonly maxLength: number;
}

export type TemplateShape =
  | { readonly sendable: true; readonly slots: readonly TemplateSlot[] }
  | { readonly sendable: false; readonly reason: string };

const BOTONES_SIN_VARIABLES = new Set(['QUICK_REPLY', 'PHONE_NUMBER']);

/** Qué pide una plantilla para enviarse desde aquí. No mira el estado. */
export function templateShape(def: TemplateDefinition): TemplateShape {
  const slots: TemplateSlot[] = [];
  const formatoOk = (s: VariableScan & { ok: true }) => s.format === 'none' || s.format === def.parameterFormat;

  if (def.header) {
    if (def.header.format !== 'TEXT') return { sendable: false, reason: `unsupported_header_${def.header.format.toLowerCase()}` };
    const s = scanVariables(def.header.text);
    if (!s.ok || !formatoOk(s) || s.names.length > 1) return { sendable: false, reason: 'invalid_header_variables' };
    for (const n of s.names) {
      slots.push({ key: `header:${n}`, component: 'header', name: n, kind: 'text', maxLength: MAX_HEADER_TEXT_LENGTH });
    }
  }

  if (!def.body) return { sendable: false, reason: 'missing_body' };
  const sb = scanVariables(def.body);
  if (!sb.ok || !formatoOk(sb)) return { sendable: false, reason: 'invalid_body_variables' };
  for (const n of sb.names) {
    slots.push({ key: `body:${n}`, component: 'body', name: n, kind: 'text', maxLength: MAX_PARAM_LENGTH });
  }

  def.buttons.forEach((b, i) => {
    if (BOTONES_SIN_VARIABLES.has(b.type)) return;
    if (b.type !== 'URL' || !b.url) {
      slots.push({ key: '__unsupported__', component: 'button', name: b.type, kind: 'text', maxLength: 0 });
      return;
    }
    const s = scanVariables(b.url);
    if (!s.ok || s.names.length > 1 || (s.names.length === 1 && !/\{\{[^{}]*\}\}$/.test(b.url))) {
      slots.push({ key: '__unsupported__', component: 'button', name: 'URL', kind: 'text', maxLength: 0 });
      return;
    }
    if (s.names.length === 1) {
      slots.push({ key: `button:${i}`, component: 'button', name: String(i), kind: 'url_suffix', maxLength: MAX_URL_SUFFIX_LENGTH });
    }
  });
  const raro = slots.find((s) => s.key === '__unsupported__');
  if (raro) return { sendable: false, reason: `unsupported_button_${raro.name.toLowerCase()}` };
  return { sendable: true, slots };
}

// ── Envío ────────────────────────────────────────────────────────────────────

export interface VariableError {
  readonly key: string;
  readonly code: string;
}

/** Reglas de WhatsApp para el VALOR de una variable de texto. `null` = válido. */
export function paramValueError(value: string, kind: TemplateSlot['kind'], maxLength: number): string | null {
  const v = value.trim();
  if (v === '') return 'required';
  if (v.length > maxLength) return 'too_long';
  if (kind === 'url_suffix') return /\s/.test(v) ? 'invalid_url_suffix' : null;
  // 132018: sin saltos de línea ni tabuladores, y no más de 4 espacios seguidos.
  if (/[\n\r\t]/.test(v)) return 'no_line_breaks';
  if (/ {5,}/.test(v)) return 'too_many_spaces';
  return null;
}

function sustituir(text: string, valores: ReadonlyMap<string, string>): string {
  return text.replace(MARCADOR, (todo, n: string) => valores.get(n.trim()) ?? todo);
}

export type TemplateSendBuild =
  | {
      readonly ok: true;
      /** Componentes en el formato de la Graph API. */
      readonly components: readonly Readonly<Record<string, unknown>>[];
      /** Texto final, como lo verá el cliente; se guarda para el historial. */
      readonly preview: string;
    }
  | { readonly ok: false; readonly reason: 'template_unsupported'; readonly detail: string }
  | { readonly ok: false; readonly reason: 'invalid_variables'; readonly errors: readonly VariableError[] };

export function buildTemplateSend(def: TemplateDefinition, values: Readonly<Record<string, string>>): TemplateSendBuild {
  const shape = templateShape(def);
  if (!shape.sendable) return { ok: false, reason: 'template_unsupported', detail: shape.reason };

  const errors: VariableError[] = [];
  const esperadas = new Set(shape.slots.map((s) => s.key));
  for (const k of Object.keys(values)) {
    if (!esperadas.has(k)) errors.push({ key: k, code: 'unexpected' });
  }
  const limpio = new Map<string, string>();
  for (const s of shape.slots) {
    const v = values[s.key];
    const e = typeof v === 'string' ? paramValueError(v, s.kind, s.maxLength) : 'required';
    if (e) errors.push({ key: s.key, code: e });
    else limpio.set(s.key, (v as string).trim());
  }
  if (errors.length > 0) return { ok: false, reason: 'invalid_variables', errors };

  const porComponente = (c: TemplateSlot['component']) => new Map(
    shape.slots.filter((s) => s.component === c).map((s) => [s.name, limpio.get(s.key) as string]),
  );
  const cabecera = def.header?.text ? sustituir(def.header.text, porComponente('header')) : null;
  if (cabecera && cabecera.length > MAX_HEADER_TEXT_LENGTH) {
    const k = shape.slots.find((s) => s.component === 'header')?.key ?? 'header';
    return { ok: false, reason: 'invalid_variables', errors: [{ key: k, code: 'header_too_long' }] };
  }
  const cuerpo = sustituir(def.body as string, porComponente('body'));
  const preview = [cabecera, cuerpo, def.footer].filter((x): x is string => !!x && x.trim() !== '').join('\n\n');
  if (preview.length > MAX_TEXT_BODY_LENGTH) {
    return { ok: false, reason: 'invalid_variables', errors: [{ key: 'body', code: 'message_too_long' }] };
  }

  const parametro = (s: TemplateSlot) => ({
    type: 'text',
    ...(def.parameterFormat === 'NAMED' && s.component !== 'button' ? { parameter_name: s.name } : {}),
    text: limpio.get(s.key) as string,
  });
  const components: Record<string, unknown>[] = [];
  for (const c of ['header', 'body'] as const) {
    const propios = shape.slots.filter((s) => s.component === c);
    if (propios.length > 0) components.push({ type: c, parameters: propios.map(parametro) });
  }
  for (const s of shape.slots.filter((x) => x.component === 'button')) {
    components.push({ type: 'button', sub_type: 'url', index: s.name, parameters: [parametro(s)] });
  }
  return { ok: true, components, preview };
}

// ── Creación ─────────────────────────────────────────────────────────────────

export interface TemplateDraft {
  readonly name: string;
  readonly language: string;
  readonly category: string;
  readonly headerText?: string;
  readonly headerExample?: string;
  readonly body: string;
  /** Un ejemplo por variable del cuerpo, en orden {{1}}..{{n}}. */
  readonly bodyExamples: readonly string[];
  readonly footer?: string;
  readonly quickReplies: readonly string[];
  readonly urlButton?: { readonly text: string; readonly url: string; readonly example?: string };
}

export interface DraftError {
  readonly field: string;
  readonly code: string;
}

export type DraftValidation =
  | { readonly ok: true; readonly payload: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly errors: readonly DraftError[] };

const vacio = (v: string | undefined): boolean => v === undefined || v.trim() === '';

export function validateTemplateDraft(d: TemplateDraft): DraftValidation {
  const errors: DraftError[] = [];
  const err = (field: string, code: string) => errors.push({ field, code });

  const name = d.name.trim();
  if (!TEMPLATE_NAME_PATTERN.test(name)) err('name', 'invalid_name');
  const language = d.language.trim();
  if (!TEMPLATE_LANGUAGE_PATTERN.test(language)) err('language', 'invalid_language');
  if (!(CREATABLE_TEMPLATE_CATEGORIES as readonly string[]).includes(d.category)) err('category', 'invalid_category');

  const components: Record<string, unknown>[] = [];

  // Cabecera de texto, opcional, con como mucho una variable {{1}}.
  if (!vacio(d.headerText)) {
    const h = (d.headerText as string).trim();
    const s = scanVariables(h);
    if (h.length > MAX_HEADER_TEXT_LENGTH) err('headerText', 'too_long');
    else if (/[\n\r]/.test(h)) err('headerText', 'no_line_breaks');
    else if (!s.ok || s.format === 'NAMED') err('headerText', s.ok ? 'named_variables_unsupported' : s.code);
    else if (s.names.length > 1) err('headerText', 'too_many_variables');
    else if (s.names.length === 1) {
      const e = paramValueError(d.headerExample ?? '', 'text', MAX_HEADER_TEXT_LENGTH);
      if (e) err('headerExample', e);
      else if (h.replace(MARCADOR, (d.headerExample as string).trim()).length > MAX_HEADER_TEXT_LENGTH) err('headerExample', 'too_long');
      else components.push({ type: 'HEADER', format: 'TEXT', text: h, example: { header_text: [(d.headerExample as string).trim()] } });
    } else components.push({ type: 'HEADER', format: 'TEXT', text: h });
  }

  // Cuerpo: obligatorio, variables {{1}}..{{n}} con un ejemplo cada una.
  const body = d.body.trim();
  if (body === '') err('body', 'required');
  else if (body.length > MAX_BODY_TEXT_LENGTH) err('body', 'too_long');
  else {
    const s = scanVariables(body);
    if (!s.ok) err('body', s.code);
    else if (s.format === 'NAMED') err('body', 'named_variables_unsupported');
    else if (s.names.length > 0 && (/^\{\{[^{}]*\}\}/.test(body) || /\{\{[^{}]*\}\}$/.test(body))) {
      // WhatsApp rechaza plantillas que empiezan o terminan con una variable.
      err('body', 'variable_at_edge');
    } else if (/\}\}\s*\{\{/.test(body)) err('body', 'adjacent_variables');
    else {
      const ejemplos = d.bodyExamples.map((e) => e.trim());
      if (ejemplos.length !== s.names.length) err('bodyExamples', 'examples_mismatch');
      ejemplos.forEach((e, i) => {
        const x = paramValueError(e, 'text', MAX_PARAM_LENGTH);
        if (x) err(`bodyExample:${i + 1}`, x);
      });
      components.push({
        type: 'BODY',
        text: body,
        ...(s.names.length > 0 ? { example: { body_text: [ejemplos] } } : {}),
      });
    }
  }

  if (!vacio(d.footer)) {
    const f = (d.footer as string).trim();
    if (f.length > MAX_FOOTER_TEXT_LENGTH) err('footer', 'too_long');
    else if (/\{\{|\}\}/.test(f)) err('footer', 'variables_not_allowed');
    else components.push({ type: 'FOOTER', text: f });
  }

  const botones: Record<string, unknown>[] = [];
  const respuestas = d.quickReplies.map((q) => q.trim()).filter((q) => q !== '');
  if (respuestas.length > MAX_QUICK_REPLIES) err('quickReplies', 'too_many');
  if (new Set(respuestas).size !== respuestas.length) err('quickReplies', 'duplicated');
  respuestas.forEach((q, i) => {
    if (q.length > MAX_BUTTON_TEXT_LENGTH) err(`quickReply:${i + 1}`, 'too_long');
    else botones.push({ type: 'QUICK_REPLY', text: q });
  });

  if (d.urlButton && !(vacio(d.urlButton.text) && vacio(d.urlButton.url))) {
    const t = d.urlButton.text.trim();
    const url = d.urlButton.url.trim();
    if (t === '') err('urlText', 'required');
    else if (t.length > MAX_BUTTON_TEXT_LENGTH) err('urlText', 'too_long');
    const base = url.replace(/\{\{1\}\}$/, '');
    const dinamica = base !== url;
    let valida = false;
    try {
      const u = new URL(base || 'x:');
      valida = u.protocol === 'https:' && u.hostname.includes('.') && !/\{\{|\}\}/.test(base);
    } catch {
      valida = false;
    }
    if (url.length > MAX_URL_LENGTH || !valida) err('urlValue', 'invalid_url');
    else if (dinamica) {
      const e = paramValueError(d.urlButton.example ?? '', 'url_suffix', MAX_URL_SUFFIX_LENGTH);
      if (e) err('urlExample', e);
      else if (t !== '' && t.length <= MAX_BUTTON_TEXT_LENGTH) {
        botones.push({ type: 'URL', text: t, url, example: [`${base}${(d.urlButton.example as string).trim()}`] });
      }
    } else if (t !== '' && t.length <= MAX_BUTTON_TEXT_LENGTH) botones.push({ type: 'URL', text: t, url });
  }
  if (botones.length > 0) components.push({ type: 'BUTTONS', buttons: botones });

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    payload: { name, language, category: d.category, parameter_format: 'POSITIONAL', components },
  };
}
