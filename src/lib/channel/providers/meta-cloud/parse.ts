/**
 * NORMALIZADOR del webhook de WhatsApp Cloud API — sobre de Meta → `ChannelEvent`.
 *
 * Módulo PURO. Solo se llama con un cuerpo cuya firma YA se verificó: aquí no
 * se decide si el remitente es Meta, solo qué dice.
 *
 * ── Forma del sobre ─────────────────────────────────────────────────────────
 *
 *   { object: 'whatsapp_business_account',
 *     entry: [{ id: <WABA>,
 *               changes: [{ field: 'messages',
 *                           value: { metadata: { phone_number_id },
 *                                    contacts: [{ wa_id, profile: { name } }],
 *                                    messages: [...],     ← entrantes
 *                                    statuses: [...] } }, ← estados de salientes
 *                         { field: 'message_template_status_update',
 *                           value: { event, message_template_name, ... } }] }] }
 *
 * ── Qué se rechaza, y a qué nivel ───────────────────────────────────────────
 *
 *   sobre entero   no es un objeto, `object` no es de WhatsApp o `entry` no es
 *                  una lista → `{ ok: false }`
 *   un cambio      sin `phone_number_id` válido: todos sus elementos se
 *                  rechazan (sin canal no hay a quién atribuirlos)
 *   un elemento    sin WAMID, remitente imposible, fecha ilegible, estado
 *                  desconocido → se rechaza ESE elemento y se sigue
 *
 * Los motivos son códigos cortos. Ningún dato del payload sale en ellos.
 */

import { DELIVERY_STATUSES, toMessageType, type DeliveryStatus } from '../../providers';
import type {
  ChannelEvent,
  RejectedWebhookItem,
  WebhookParseResult,
} from '../../provider';

export const META_WEBHOOK_OBJECT = 'whatsapp_business_account';

/** Identificadores de Meta (phone_number_id, WABA): solo dígitos, texto. */
const META_ID = /^[0-9]{5,32}$/;
/** `wa_id` del contacto: mismo CHECK que `whatsapp_conversations.contact_wa_id`. */
const WA_ID = /^[0-9]{6,20}$/;
/** WAMID: ASCII imprimible, sin espacios, acotado. */
const WAMID = /^[\x21-\x7E]{1,512}$/;
/** Timestamp de Meta: segundos Unix, como cadena de dígitos. */
const UNIX_SECONDS = /^[0-9]{1,12}$/;

const MAX_CONTACT_NAME = 256;
const MAX_ERROR_TITLE = 512;

type Obj = Record<string, unknown>;

function esObjeto(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function lista(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function texto(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t === '' ? null : t;
}

function recortar(v: string | null, max: number): string | null {
  return v === null ? null : v.slice(0, max);
}

/** Segundos Unix (cadena o número) → Date, o null. */
function fecha(v: unknown): Date | null {
  const s = typeof v === 'number' && Number.isInteger(v) ? String(v) : v;
  if (typeof s !== 'string' || !UNIX_SECONDS.test(s)) return null;
  const segundos = Number(s);
  if (segundos <= 0) return null;
  const d = new Date(segundos * 1000);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** El texto legible de un mensaje, según su tipo. `null` si no tiene. */
function cuerpo(m: Obj): string | null {
  const de = (clave: string, campo: string): string | null => {
    const sub = m[clave];
    return esObjeto(sub) ? texto(sub[campo]) : null;
  };

  switch (m.type) {
    case 'text':
      return de('text', 'body');
    case 'image':
    case 'video':
    case 'document':
      return de(m.type, 'caption');
    case 'button':
      return de('button', 'text');
    case 'reaction':
      return de('reaction', 'emoji');
    case 'interactive': {
      const i = m.interactive;
      if (!esObjeto(i)) return null;
      const respuesta = esObjeto(i.button_reply) ? i.button_reply : esObjeto(i.list_reply) ? i.list_reply : null;
      return respuesta ? texto(respuesta.title) : null;
    }
    default:
      return null;
  }
}

function esDeliveryStatus(v: unknown): v is DeliveryStatus {
  return typeof v === 'string' && (DELIVERY_STATUSES as readonly string[]).includes(v);
}

/** Código de error de Meta: llega como número. Se guarda como texto. */
function codigoError(v: unknown): string | null {
  if (typeof v === 'number' && Number.isInteger(v)) return String(v);
  const t = texto(v);
  return t !== null && /^[A-Za-z0-9_.-]{1,64}$/.test(t) ? t : null;
}

function parseMessagesChange(
  value: Obj,
  events: ChannelEvent[],
  rejected: RejectedWebhookItem[],
): void {
  const mensajes = lista(value.messages);
  const estados = lista(value.statuses);

  const metadata = esObjeto(value.metadata) ? value.metadata : null;
  const phoneNumberId = metadata ? texto(metadata.phone_number_id) : null;
  if (phoneNumberId === null || !META_ID.test(phoneNumberId)) {
    for (let i = 0; i < mensajes.length + estados.length; i++) {
      rejected.push({ reason: 'missing_phone_number_id' });
    }
    return;
  }

  // Nombre de perfil por wa_id: el sobre los trae aparte de los mensajes.
  const nombres = new Map<string, string>();
  for (const c of lista(value.contacts)) {
    if (!esObjeto(c)) continue;
    const waId = texto(c.wa_id);
    const nombre = esObjeto(c.profile) ? texto(c.profile.name) : null;
    if (waId !== null && nombre !== null) nombres.set(waId, nombre);
  }

  for (const m of mensajes) {
    if (!esObjeto(m)) {
      rejected.push({ reason: 'message_not_object' });
      continue;
    }
    const id = texto(m.id);
    if (id === null || !WAMID.test(id)) {
      rejected.push({ reason: 'message_invalid_id' });
      continue;
    }
    const from = texto(m.from);
    if (from === null || !WA_ID.test(from)) {
      rejected.push({ reason: 'message_invalid_from' });
      continue;
    }
    const timestamp = fecha(m.timestamp);
    if (timestamp === null) {
      rejected.push({ reason: 'message_invalid_timestamp' });
      continue;
    }

    events.push({
      kind: 'message',
      phoneNumberId,
      providerMessageId: id,
      contactWaId: from,
      contactName: recortar(nombres.get(from) ?? null, MAX_CONTACT_NAME),
      messageType: toMessageType(m.type),
      body: cuerpo(m),
      timestamp,
      payload: m,
    });
  }

  for (const s of estados) {
    if (!esObjeto(s)) {
      rejected.push({ reason: 'status_not_object' });
      continue;
    }
    const id = texto(s.id);
    if (id === null || !WAMID.test(id)) {
      rejected.push({ reason: 'status_invalid_id' });
      continue;
    }
    if (!esDeliveryStatus(s.status)) {
      rejected.push({ reason: 'status_unsupported' });
      continue;
    }
    const timestamp = fecha(s.timestamp);
    if (timestamp === null) {
      rejected.push({ reason: 'status_invalid_timestamp' });
      continue;
    }

    let error: { code: string; title: string | null } | null = null;
    if (s.status === 'failed') {
      const primero = lista(s.errors).find(esObjeto);
      const code = primero ? codigoError(primero.code) : null;
      error = {
        code: code ?? 'unknown',
        title: primero ? recortar(texto(primero.title), MAX_ERROR_TITLE) : null,
      };
    }

    events.push({
      kind: 'status',
      phoneNumberId,
      providerMessageId: id,
      status: s.status,
      timestamp,
      error,
    });
  }
}

function parseTemplateChange(
  wabaId: string | null,
  value: Obj,
  events: ChannelEvent[],
  rejected: RejectedWebhookItem[],
): void {
  const nombre = texto(value.message_template_name);
  const estado = texto(value.event);
  if (wabaId === null || !META_ID.test(wabaId) || nombre === null || estado === null) {
    rejected.push({ reason: 'template_status_invalid' });
    return;
  }
  events.push({
    kind: 'template_status',
    wabaId,
    templateName: nombre,
    language: texto(value.message_template_language),
    status: estado,
    reason: texto(value.reason),
  });
}

export function parseMetaWebhook(body: unknown): WebhookParseResult {
  if (!esObjeto(body)) return { ok: false, reason: 'not_an_object' };
  if (body.object !== META_WEBHOOK_OBJECT) return { ok: false, reason: 'unsupported_object' };
  if (!Array.isArray(body.entry)) return { ok: false, reason: 'malformed_envelope' };

  const events: ChannelEvent[] = [];
  const rejected: RejectedWebhookItem[] = [];

  for (const entry of body.entry) {
    if (!esObjeto(entry)) {
      rejected.push({ reason: 'entry_not_object' });
      continue;
    }
    const wabaId = texto(entry.id);

    for (const change of lista(entry.changes)) {
      if (!esObjeto(change) || !esObjeto(change.value)) {
        rejected.push({ reason: 'change_not_object' });
        continue;
      }
      switch (change.field) {
        case 'messages':
          parseMessagesChange(change.value, events, rejected);
          break;
        case 'message_template_status_update':
          parseTemplateChange(wabaId, change.value, events, rejected);
          break;
        default:
          // Campos a los que la app no está suscrita para este MVP
          // (account_update, phone_number_quality_update…): se ignoran sin
          // contarlos como rechazo.
          break;
      }
    }
  }

  return { ok: true, events, rejected };
}
