import 'server-only';
import { getServerEnv } from '@/lib/env/env';
import { log } from '@/lib/log';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { createRpcOutboundStore } from '@/lib/channel/outbound-store';
import { readMetaCloudConfig } from '@/lib/channel/providers/meta-cloud/config';
import { createMetaCloudOutbound } from '@/lib/channel/providers/meta-cloud/transport';
import { createMetaTemplatesApi } from '@/lib/channel/providers/meta-cloud/templates-api';
import {
  createMemoryTemplateCache,
  createTemplateService,
  type TemplateService,
} from '@/lib/channel/template-service';
import {
  sendChannelMessage,
  type SendMessageOutcome,
  type SendMessageRequest,
} from '@/lib/channel/send';

/**
 * Cableado de RUNTIME del envío por Meta Cloud API.
 *
 * `src/lib/channel/` es puro (sin Supabase, sin entorno, sin red global); aquí
 * se le dan las piezas reales. La consola de F5 llama a `sendViaMetaCloud`
 * con el tenant y la conexión del usuario autenticado.
 *
 * Apagado (Production, sin `META_*`) → `MetaCloudDisabledError`. Nunca cae a
 * otro proveedor ni a credenciales globales.
 */

export class MetaCloudDisabledError extends Error {
  readonly code = 'meta_cloud_disabled';
  constructor() {
    super('meta_cloud: el módulo está apagado en este deployment');
    this.name = 'MetaCloudDisabledError';
  }
}

export async function sendViaMetaCloud(request: SendMessageRequest): Promise<SendMessageOutcome> {
  const env = getServerEnv();
  const config = readMetaCloudConfig(env);
  if (!config.enabled) throw new MetaCloudDisabledError();

  const supabase = getSupabaseAdmin();
  return sendChannelMessage(request, {
    provider: createMetaCloudOutbound({ graphBaseUrl: config.graphBaseUrl, fetch: globalThis.fetch }),
    store: createRpcOutboundStore({ rpc: (fn, args) => supabase.rpc(fn, args) }),
    // Solo las variables de la lista blanca; nada más del entorno entra.
    credentials: { META_SYSTEM_USER_TOKEN: env.META_SYSTEM_USER_TOKEN },
    logger: log,
  });
}

/**
 * Caché del listado de plantillas, por proceso. Indexada por tenant + WABA
 * (ver `template-service.ts`); la consulta de estado no la usa.
 */
const templateCache = createMemoryTemplateCache();

/** Plantillas por Meta Cloud API (F6). Apagado → `MetaCloudDisabledError`. */
export function getMetaTemplateService(): TemplateService {
  const env = getServerEnv();
  const config = readMetaCloudConfig(env);
  if (!config.enabled) throw new MetaCloudDisabledError();

  return createTemplateService({
    api: createMetaTemplatesApi({ graphBaseUrl: config.graphBaseUrl, fetch: globalThis.fetch }),
    // Solo las variables de la lista blanca; nada más del entorno entra.
    credentials: { META_SYSTEM_USER_TOKEN: env.META_SYSTEM_USER_TOKEN },
    cache: templateCache,
    nowMs: () => Date.now(),
    logger: log,
  });
}
