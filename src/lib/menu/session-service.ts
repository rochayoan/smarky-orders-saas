import 'server-only';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { getServerEnv } from '@/lib/env/env';
import { createMenuSessionRepository } from './session-repository';
import { generateMenuSessionToken, hashMenuSessionToken } from './session-token';

/**
 * Servicio de sesiones de menú (server-only).
 *
 * Orquesta:
 * 1. Resolución del phone_number_id efectivo (evento → env → error si ninguno)
 * 2. Generación reproducible del token: HMAC(MENU_SESSION_SECRET, source_message_id)
 * 3. Hashing del token (SHA-256) para persistencia segura
 * 4. INSERT con validación de integridad (conflicto = error si datos distintos)
 * 5. Renovación de expires_at si sesión actual está vencida
 * 6. Construcción de URL con token opaco
 *
 * Idempotencia: mismo source_message_id + mismos datos → reutiliza sesión existente.
 * Reintento tardío: renueva expires_at, mantiene token_hash intacto.
 * Inconsistencia: error si source_message_id existe con datos diferentes.
 */

export async function createMenuSessionWithUrl(params: {
  source_message_id: string;
  customer_phone: string;
  phone_number_id_from_event: string | null;
}): Promise<{ session_url: string; effective_phone_number_id: string }> {
  const env = getServerEnv();
  const appBaseUrl = env.APP_BASE_URL ?? 'https://la-fija-orders.vercel.app';
  const secret = env.MENU_SESSION_SECRET;

  if (!secret) {
    throw new Error('MENU_SESSION_SECRET not configured');
  }

  // 1. Resolver phone_number_id efectivo: evento → env → error
  const effectivePhoneNumberId =
    params.phone_number_id_from_event || env.KAPSO_PHONE_NUMBER_ID;

  if (!effectivePhoneNumberId) {
    throw new Error(
      'createMenuSessionWithUrl: no phone_number_id available ' +
        '(event provided none and KAPSO_PHONE_NUMBER_ID not configured)',
    );
  }

  // 2. Generar token reproducible: HMAC(secret, source_message_id).
  // Reintento = mismo message_id → mismo token (idempotencia garantizada).
  const token = generateMenuSessionToken(params.source_message_id, secret);
  const tokenHash = hashMenuSessionToken(token);

  // 3. INSERT con validación: si conflicto UNIQUE, valida datos y renueva si vencida.
  const repo = createMenuSessionRepository(getSupabaseAdmin());
  await repo.getOrCreate({
    source_message_id: params.source_message_id,
    token_hash: tokenHash,
    customer_phone: params.customer_phone,
    phone_number_id: effectivePhoneNumberId,
  });

  // 4. Construir la URL final (token opaco = seguro de enviar en la URL).
  const url = new URL(`${appBaseUrl}/menu`);
  url.searchParams.set('session', token);

  return { session_url: url.toString(), effective_phone_number_id: effectivePhoneNumberId };
}
