import { getServerEnv } from '@/lib/env/env';
import { log } from '@/lib/log';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { createTenantResolverRepository } from '@/lib/tenant/resolver-repository';
import { resolveTenantByPhoneNumberId } from '@/lib/tenant/resolver';
import { createRpcChannelStore } from '@/lib/channel/store';
import { readMetaCloudConfig } from '@/lib/channel/providers/meta-cloud/config';
import {
  handleMetaWebhookPost,
  handleMetaWebhookVerification,
  type MetaWebhookDeps,
} from '@/lib/channel/providers/meta-cloud/webhook';

// node:crypto y service_role: no Edge. Nunca en caché.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/**
 * /api/meta/webhook — WhatsApp Cloud API directa (sandbox del App Review).
 *
 * Solo cablea. La lógica, el orden y las garantías están en
 * `src/lib/channel/providers/meta-cloud/webhook.ts`.
 *
 * Sin `META_CLOUD_ENABLED=true` responde 404 sin tocar la base: en Production,
 * que no define `META_*`, esta ruta no existe a efectos prácticos.
 */
function deps(): MetaWebhookDeps {
  return {
    loadConfig: () => readMetaCloudConfig(getServerEnv()),
    ingestDeps: () => {
      const supabase = getSupabaseAdmin();
      const repository = createTenantResolverRepository(supabase);
      return {
        resolveTenant: (phoneNumberId) => resolveTenantByPhoneNumberId(phoneNumberId, { repository }),
        store: createRpcChannelStore({
          rpc: (fn, args) => supabase.rpc(fn, args),
        }),
      };
    },
    logger: log,
  };
}

export function GET(request: Request): Response {
  return handleMetaWebhookVerification(request, deps());
}

export function POST(request: Request): Promise<Response> {
  return handleMetaWebhookPost(request, deps());
}
