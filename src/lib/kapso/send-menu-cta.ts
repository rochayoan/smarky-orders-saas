import 'server-only';
import { getKapsoClient } from './client';
import type { SendMenuCta } from '@/lib/webhook/kapso';

/**
 * Envío real del CTA URL "Ver menú" (server-only, Fase 5.2A).
 *
 * Wrapper mínimo sobre el cliente de Kapso ya existente: no crea un segundo
 * cliente HTTP ni repite la lógica de transporte, timeout o parseo.
 */
export const sendMenuCtaMessage: SendMenuCta = ({ toDigits, phoneNumberId }) =>
  getKapsoClient().sendMenuCtaUrl(toDigits, { phoneNumberId });
