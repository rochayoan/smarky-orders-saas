/**
 * TENANT CONTEXT — la identidad del negocio dueño del trabajo en curso.
 *
 * Fase 2C.1. Módulo PURO: sin Supabase, sin entorno, sin red.
 *
 * ── Por qué existe un tipo y no cuatro parámetros sueltos ───────────────────
 *
 * Porque el tenant se resuelve UNA vez, en la puerta de entrada, y a partir de
 * ahí solo viaja. Un tipo con nombre hace visible en cada firma si una función
 * trabaja dentro de un tenant o no, y convierte en un error de compilación lo
 * que de otro modo sería una llamada que «se olvidó» del tenant.
 *
 * La regla que acompaña al tipo: los repositorios lo RECIBEN, nunca lo
 * resuelven. Si dos capas pueden resolver el tenant por su cuenta, tarde o
 * temprano resuelven cosas distintas para el mismo evento.
 */

/**
 * Identidad completa del canal por el que entró un trabajo.
 *
 * Los cuatro campos significan cosas distintas y ninguno sustituye a otro:
 *
 *   tenantId       identidad PERSISTENTE. Es lo único que acaba escrito en las
 *                  trece columnas `tenant_id` del dominio.
 *   phoneNumberId  el canal CONCRETO por el que llegó el mensaje y por el que
 *                  hay que responder. Un tenant puede tener varios.
 *   locationId     la sede de la conexión. `null` legítimo: la columna
 *                  `whatsapp_connections.location_id` es nullable.
 *   connectionId   trazabilidad de CÓMO se resolvió. No se persiste en el
 *                  dominio; sirve para diagnosticar una resolución dudosa.
 */
export type TenantContext = {
  readonly tenantId: string;
  readonly phoneNumberId: string;
  readonly locationId: string | null;
  readonly connectionId: string;
};

/**
 * `phoneNumberId` es OBLIGATORIO, y no por simetría.
 *
 * Hoy `KapsoTransport` hace `options?.phoneNumberId || cfg.phoneNumberId`: si
 * quien envía no aporta el número, se usa el del entorno. Con un solo negocio
 * eso es invisible; con dos, responde a un cliente desde el número del OTRO
 * restaurante. Un contexto que siempre lleva el número quita la excusa para
 * ese fallback, porque ya no hay ninguna llamada que no pueda aportarlo.
 *
 * Por eso NO es `phoneNumberId?: string`.
 */

/** Error de construcción: alguien intentó fabricar un contexto incompleto. */
export class TenantContextError extends Error {
  readonly code = 'invalid_tenant_context';

  constructor(campo: string) {
    // Solo el NOMBRE del campo, nunca su valor: este mensaje puede acabar en un
    // log o en `webhook_events.error_message`.
    super(`tenant_context:missing_${campo}`);
    this.name = 'TenantContextError';
  }
}

/** Una cadena presente y con contenido real, ya recortada. */
function texto(valor: unknown): string | null {
  if (typeof valor !== 'string') return null;
  const limpio = valor.trim();
  return limpio === '' ? null : limpio;
}

/**
 * Único constructor autorizado de `TenantContext`.
 *
 * Existe para que haya UN sitio donde se comprueban los invariantes. Un objeto
 * literal escrito a mano en cualquier repositorio pasaría el compilador con un
 * `tenantId: ''` —TypeScript no distingue cadena vacía de cadena— y esa fila
 * quedaría escrita con un dueño que no existe.
 *
 * `locationId` es lo único que admite ausencia, porque el esquema la admite.
 */
export function buildTenantContext(input: {
  tenantId: string;
  phoneNumberId: string;
  locationId: string | null;
  connectionId: string;
}): TenantContext {
  const tenantId = texto(input.tenantId);
  if (tenantId === null) throw new TenantContextError('tenantId');

  const phoneNumberId = texto(input.phoneNumberId);
  if (phoneNumberId === null) throw new TenantContextError('phoneNumberId');

  const connectionId = texto(input.connectionId);
  if (connectionId === null) throw new TenantContextError('connectionId');

  return {
    tenantId,
    phoneNumberId,
    locationId: texto(input.locationId),
    connectionId,
  };
}
