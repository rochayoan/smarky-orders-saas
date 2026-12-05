/**
 * FIRMA DEL WEBHOOK de WhatsApp Cloud API — `X-Hub-Signature-256`.
 *
 * Meta firma cada POST con HMAC-SHA256 del CUERPO, usando el app secret:
 *
 *     X-Hub-Signature-256: sha256=<64 hex>
 *
 * Reglas de este módulo:
 *
 *   · se firma sobre los BYTES recibidos, no sobre un JSON re-serializado ni
 *     sobre un string re-codificado. Cualquier transformación previa (parsear,
 *     normalizar espacios, decodificar y volver a codificar) cambia los bytes,
 *     y una firma válida dejaría de serlo — o peor, una manipulada podría
 *     coincidir con una forma canónica;
 *   · el formato se exige ANTES de comparar: prefijo `sha256=` y exactamente
 *     64 hex. Sin eso no se calcula nada;
 *   · la comparación es en tiempo constante (`safeCompare`);
 *   · el app secret llega envuelto en `Secret` y solo se revela aquí, dentro
 *     de la llamada a `createHmac`.
 *
 * Distinto del formato de Kapso (`verifyHmacSha256`, hex sin prefijo): son dos
 * proveedores, dos cabeceras, dos formatos, y no se mezclan.
 */

import { createHmac } from 'node:crypto';
import { isHexSha256, safeCompare } from '@/lib/security/compare';
import type { WebhookHeaders, WebhookVerification } from '../../provider';
import type { Secret } from '../../secret';

export const META_SIGNATURE_HEADER = 'x-hub-signature-256';
const PREFIJO = 'sha256=';

/** Busca la cabecera sin distinguir mayúsculas. */
function cabecera(headers: WebhookHeaders, nombre: string): string | null {
  for (const [clave, valor] of Object.entries(headers)) {
    if (clave.toLowerCase() === nombre && typeof valor === 'string') return valor;
  }
  return null;
}

export function verifyMetaSignature(
  rawBody: Uint8Array,
  headers: WebhookHeaders,
  appSecret: Secret,
): WebhookVerification {
  const valor = cabecera(headers, META_SIGNATURE_HEADER);
  if (valor === null || valor.trim() === '') {
    return { ok: false, reason: 'missing_signature' };
  }

  const firma = valor.trim();
  if (!firma.startsWith(PREFIJO)) {
    return { ok: false, reason: 'malformed_signature' };
  }

  const hex = firma.slice(PREFIJO.length);
  if (!isHexSha256(hex)) {
    return { ok: false, reason: 'malformed_signature' };
  }

  const esperada = createHmac('sha256', appSecret.reveal()).update(rawBody).digest('hex');

  return safeCompare(esperada, hex.toLowerCase())
    ? { ok: true }
    : { ok: false, reason: 'invalid_signature' };
}
