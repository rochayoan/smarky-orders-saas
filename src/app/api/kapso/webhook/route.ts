import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getServerEnv } from '@/lib/env/env';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { log } from '@/lib/log';
import {
  attachLocationForOrder,
  confirmDraftOrder,
  ensureLocationRequestForOrder,
} from '@/lib/orders/service';
import { sendMenuCtaMessage } from '@/lib/kapso/send-menu-cta';
import { createSupabaseOutboundStore } from '@/lib/orders/notifications/service';
import { createAgentChannel } from '@/lib/agent/service';
import { quoteDynamicDeliveryForOrder } from '@/lib/delivery/quote-service';
import {
  handleKapsoWebhook,
  type InsertProcessingInput,
  type WebhookEventStatus,
  type WebhookEventStore,
} from '@/lib/webhook/kapso';

// Requiere APIs de Node (crypto, service_role) — no Edge. Siempre dinámico.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// 6D.2C: al recibir la ubicación de un delivery dinámico se consulta Mapbox
// (con un reintento) y se envía la confirmación de forma síncrona; se amplía el
// presupuesto de la invocación como en la ruta de checkout.
export const maxDuration = 60;

/** Código Postgres de violación de unicidad. */
const UNIQUE_VIOLATION = '23505';

/** Store de `webhook_events` respaldado por Supabase (service_role). */
function createSupabaseWebhookStore(supabase: SupabaseClient): WebhookEventStore {
  return {
    async findByKey(key: string) {
      const { data, error } = await supabase
        .from('webhook_events')
        .select('id, status')
        .eq('event_id', key)
        .maybeSingle();
      if (error) throw new Error(`webhook.findByKey: ${error.message}`);
      if (!data) return null;
      return { id: data.id as string, status: data.status as WebhookEventStatus };
    },

    async claimFailedForRetry(id: string): Promise<boolean> {
      // Transición atómica failed -> processing: el WHERE status='failed' hace
      // que solo una ejecución concurrente actualice la fila.
      const { data, error } = await supabase
        .from('webhook_events')
        .update({ status: 'processing', error_message: null })
        .eq('id', id)
        .eq('status', 'failed')
        .select('id');
      if (error) throw new Error(`webhook.claimFailedForRetry: ${error.message}`);
      return (data?.length ?? 0) > 0;
    },

    async insertProcessing(input: InsertProcessingInput) {
      const { data, error } = await supabase
        .from('webhook_events')
        .insert({
          event_id: input.event_id,
          event_name: input.event_name,
          message_id: input.message_id,
          payload: input.payload as never,
          status: 'processing',
        })
        .select('id')
        .single();

      if (error) {
        if (error.code === UNIQUE_VIOLATION) return { duplicate: true as const };
        throw new Error(`webhook.insertProcessing: ${error.message}`);
      }
      return { id: data.id as string };
    },

    async markProcessed(id: string): Promise<void> {
      const { error } = await supabase
        .from('webhook_events')
        .update({ status: 'processed', processed_at: new Date().toISOString() })
        .eq('id', id);
      if (error) throw new Error(`webhook.markProcessed: ${error.message}`);
    },

    async markFailed(id: string, errorMessage: string): Promise<void> {
      const { error } = await supabase
        .from('webhook_events')
        .update({ status: 'failed', error_message: errorMessage })
        .eq('id', id);
      if (error) throw new Error(`webhook.markFailed: ${error.message}`);
    },
  };
}

/**
 * POST /api/kapso/webhook — base segura (Fase 3.1).
 *
 * Valida firma HMAC sobre el body crudo, versión y evento; registra el evento en
 * `webhook_events` con idempotencia. Sin procesamiento de negocio todavía.
 */
export async function POST(request: Request): Promise<Response> {
  const env = getServerEnv();

  // El body crudo es necesario para validar el HMAC de la firma.
  const rawBody = await request.text();

  const headers = {
    signature: request.headers.get('x-webhook-signature'),
    version: request.headers.get('x-webhook-payload-version'),
    event: request.headers.get('x-webhook-event'),
    idempotencyKey: request.headers.get('x-idempotency-key'),
  };

  try {
    const supabase = getSupabaseAdmin();
    const result = await handleKapsoWebhook({
      rawBody,
      headers,
      secret: env.KAPSO_WEBHOOK_SECRET ?? '',
      store: createSupabaseWebhookStore(supabase),
      confirmOrder: confirmDraftOrder,
      ensureLocationRequest: ensureLocationRequestForOrder,
      attachOrderLocation: attachLocationForOrder,
      sendMenuCta: sendMenuCtaMessage,
      // Fase 6D.2C: cotización de delivery dinámico tras guardar el GPS.
      quoteDynamicDelivery: quoteDynamicDeliveryForOrder,
      // Fase 5.2D.5C: reconciliación de eventos salientes de Kapso.
      outbound: createSupabaseOutboundStore(supabase),
      // Fase 6D.2F.2B: historial del cliente + human takeover. NO responde: en
      // esta fase el Agent Core solo persiste y pausa (sin OpenAI, sin tools).
      // Requiere la migración 0014 aplicada.
      agentChannel: createAgentChannel(),
    });

    // Logs estructurados sin secretos (nunca firma, secreto ni payload completo).
    const logFields = { event: headers.event, outcome: result.outcome };
    if (result.outcome === 'unsupported_batch') {
      // Mala configuración: el webhook de Kapso debe estar SIN buffering.
      log.warn('webhook_unsupported_batch', {
        ...logFields,
        hint: 'configure_kapso_webhook_without_buffering',
      });
    } else if (result.outcome === 'invalid_signature') {
      log.warn('webhook_rejected', logFields);
    } else if (result.body.handled === 'menu_cta' && result.body.result === 'sent') {
      // Fase 5.2A. Sin teléfono (ni siquiera enmascarado) ni URL de la API:
      // el wamid del CTA no se persiste porque no hay pedido al que asociarlo.
      log.info('menu_cta_sent', logFields);
    } else {
      log.info('webhook_handled', logFields);
    }

    return NextResponse.json(result.body, { status: result.status });
  } catch (error) {
    log.error('webhook_unhandled_error', {
      event: headers.event,
      reason: error instanceof Error ? error.message : 'unknown',
    });
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}
