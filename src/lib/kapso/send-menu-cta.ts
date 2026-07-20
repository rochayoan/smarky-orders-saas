import 'server-only';
import { getKapsoClient } from './client';
import { createMenuSessionWithUrl } from '@/lib/menu/session-service';
import type { SendMenuCta } from '@/lib/webhook/kapso';

/**
 * Envío real del CTA URL "Ver menú" (server-only, Fase 5.2B).
 *
 * Orquesta:
 * 1. Crear sesión segura:
 *    - Resolver phone_number_id efectivo (evento → env → error)
 *    - Token reproducible via HMAC
 *    - INSERT con validación de integridad
 * 2. Construir URL con token opaco
 * 3. Enviar vía Kapso con el phone_number_id resuelto
 *
 * Idempotencia: reintento = mismo source_message_id + mismos datos → misma sesión y URL.
 * Error si datos inconsistentes: phone_number_id o customer_phone distintos.
 */
export const sendMenuCtaMessage: SendMenuCta = async ({
  toDigits,
  phoneNumberId,
  sourceMessageId,
}) => {
  if (!sourceMessageId) {
    throw new Error('sendMenuCta: sourceMessageId required for idempotence');
  }

  // 1. Crear sesión segura con phone_number_id efectivo resuelto.
  const { session_url, effective_phone_number_id } = await createMenuSessionWithUrl({
    source_message_id: sourceMessageId,
    customer_phone: toDigits,
    phone_number_id_from_event: phoneNumberId,
  });

  // 2. Enviar el CTA con la URL que incluye el token opaco.
  // Usar el phone_number_id resuelto (mismo que se persistió en menu_sessions).
  return getKapsoClient().sendMenuCtaUrl(toDigits, {
    phoneNumberId: effective_phone_number_id,
    menuUrl: session_url,
  });
};
