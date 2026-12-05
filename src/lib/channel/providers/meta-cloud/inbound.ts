/**
 * Mitad RECEPTORA del proveedor `meta_cloud`.
 *
 * Ata el app secret a la verificación: quien tiene el adaptador puede
 * verificar firmas, pero no ve el secreto.
 */

import type { WhatsAppInboundProvider } from '../../provider';
import type { Secret } from '../../secret';
import { parseMetaWebhook } from './parse';
import { verifyMetaSignature } from './signature';

export function createMetaCloudInbound(config: { readonly appSecret: Secret }): WhatsAppInboundProvider {
  const { appSecret } = config;
  return {
    id: 'meta_cloud',
    verifyWebhook: (rawBody, headers) => verifyMetaSignature(rawBody, headers, appSecret),
    parseWebhook: parseMetaWebhook,
  };
}
