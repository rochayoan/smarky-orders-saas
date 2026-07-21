import { z } from 'zod';
import { extractBearer, safeCompare } from '@/lib/security/auth';
import { log } from '@/lib/log';
import type { DispatchResult } from './web-notify';

/**
 * Handler del reintento interno de notificaciones (Fase 5.2D.4).
 *
 * Recuperación MANUAL y explícita: una persona autorizada indica un `order_id`
 * concreto y el endpoint ejecuta `initializeAndDispatch`, que puede crear las
 * filas faltantes de `order_notifications`. No escanea pedidos ni acepta
 * `order_number`.
 *
 * A diferencia del checkout, aquí SÍ se espera el resultado del dispatch: no hay
 * navegador esperando y quien invoca necesita saber cómo terminó.
 *
 * El request nunca puede indicar el destino: ni teléfono, ni phone_number_id,
 * ni texto, ni modo de dispatch. Todo se resuelve desde la base de datos.
 */

/** Único cuerpo aceptado. `strictObject` rechaza cualquier campo extra. */
export const retryRequestSchema = z.strictObject({
  order_id: z.uuid(),
});

export interface NotificationRetryDeps {
  /** Token interno configurado. Ausente o vacío = no configurado. */
  internalToken?: string | null;
  /**
   * Recuperación explícita. La ruta real inyecta
   * `initializeAndDispatchWebOrderWhatsApp`; nunca `dispatchExisting`.
   */
  dispatch(orderId: string): Promise<DispatchResult>;
}

function jsonResponse(status: number, body: unknown): Response {
  return Response.json(body, { status });
}

/**
 * `POST /api/internal/order-notifications/retry`.
 *
 * 1. Bearer interno en tiempo constante (mismo patrón que /api/flow/order-summary).
 * 2. Cuerpo JSON válido.
 * 3. Contrato Zod estricto: solo `order_id` (UUID).
 * 4. Dispatch esperado, con try/catch total.
 *
 * Nunca devuelve teléfono, phone_number_id, claim_token, wamid, nombres,
 * productos, texto enviado ni mensajes técnicos.
 */
export async function handleNotificationRetry(
  request: Request,
  deps: NotificationRetryDeps,
): Promise<Response> {
  // 1. Autenticación. Sin token configurado se responde igual que con un token
  // inválido (401), como ya hace /api/flow/order-summary: no se revela el
  // estado de configuración a quien no está autenticado.
  const provided = extractBearer(request.headers.get('authorization'));
  if (!deps.internalToken || !safeCompare(provided, deps.internalToken)) {
    return jsonResponse(401, { error: 'unauthorized' });
  }

  // 2. Cuerpo JSON.
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return jsonResponse(400, { error: 'invalid_json' });
  }

  // 3. Contrato. No se reflejan los valores recibidos: podrían traer un token.
  const parsed = retryRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return jsonResponse(422, { error: 'validation_error' });
  }
  const orderId = parsed.data.order_id;

  // 4. Recuperación explícita, esperando el resultado.
  try {
    const result = await deps.dispatch(orderId);

    log.info('internal.order_notifications.retry', {
      order_id: orderId,
      ok: result.ok,
      confirmation: result.confirmation,
      location_request: result.locationRequest,
      reason: result.reason ?? null,
    });

    // 200 aunque el resultado operativo sea failed/blocked: la petición se
    // atendió correctamente y el estado se reporta en el cuerpo.
    return jsonResponse(200, {
      ok: result.ok,
      order_id: orderId,
      confirmation: result.confirmation,
      location_request: result.locationRequest,
      reason: result.reason ?? null,
    });
  } catch {
    // Sin error.message: nada técnico sale ni al log ni a la respuesta.
    log.error('internal.order_notifications.retry_failed', { order_id: orderId });
    return jsonResponse(500, { error: 'internal_error' });
  }
}
