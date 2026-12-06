/**
 * VALIDACIÓN de un mensaje saliente — antes de registrar nada y antes de red.
 *
 * Módulo PURO y común a todos los proveedores. Los formatos coinciden con los
 * CHECK de `whatsapp_conversations` / `whatsapp_messages`: lo que pasa aquí no
 * puede ser rechazado después por la base con un 23514.
 */

import type { OutboundMessage } from './provider';

/** Igual que `whatsapp_conversations.contact_wa_id`. */
export const CONTACT_WA_ID_PATTERN = /^[0-9]{6,20}$/;
/** Igual que `whatsapp_messages.template_name`. */
export const TEMPLATE_NAME_PATTERN = /^[a-z0-9_]{1,512}$/;
/** `es`, `en_US`, `pt_BR`… */
export const TEMPLATE_LANGUAGE_PATTERN = /^[a-z]{2,3}(_[A-Z]{2})?$/;
/** Límite de WhatsApp para el cuerpo de un texto. */
export const MAX_TEXT_BODY_LENGTH = 4096;
/** Tope de los componentes de una plantilla, serializados. */
export const MAX_TEMPLATE_COMPONENTS_BYTES = 16 * 1024;
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type OutboundValidation = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export function validateOutboundMessage(message: OutboundMessage): OutboundValidation {
  if (typeof message.to !== 'string' || !CONTACT_WA_ID_PATTERN.test(message.to)) {
    return { ok: false, reason: 'invalid_recipient' };
  }

  if (message.kind === 'text') {
    if (typeof message.body !== 'string' || message.body.trim() === '') {
      return { ok: false, reason: 'empty_body' };
    }
    if (message.body.length > MAX_TEXT_BODY_LENGTH) {
      return { ok: false, reason: 'body_too_long' };
    }
    return { ok: true };
  }

  if (message.kind === 'template') {
    if (typeof message.name !== 'string' || !TEMPLATE_NAME_PATTERN.test(message.name)) {
      return { ok: false, reason: 'invalid_template_name' };
    }
    if (typeof message.language !== 'string' || !TEMPLATE_LANGUAGE_PATTERN.test(message.language)) {
      return { ok: false, reason: 'invalid_template_language' };
    }
    if (message.components !== undefined) {
      if (
        !Array.isArray(message.components) ||
        !message.components.every((c) => typeof c === 'object' && c !== null && !Array.isArray(c))
      ) {
        return { ok: false, reason: 'invalid_template_components' };
      }
      if (new TextEncoder().encode(JSON.stringify(message.components)).byteLength > MAX_TEMPLATE_COMPONENTS_BYTES) {
        return { ok: false, reason: 'template_components_too_large' };
      }
    }
    if (message.preview !== undefined) {
      if (typeof message.preview !== 'string' || message.preview.trim() === '' || message.preview.length > MAX_TEXT_BODY_LENGTH) {
        return { ok: false, reason: 'invalid_template_preview' };
      }
    }
    return { ok: true };
  }

  return { ok: false, reason: 'unsupported_kind' };
}
