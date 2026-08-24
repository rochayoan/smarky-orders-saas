import { getServerEnv } from '@/lib/env/env';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { log } from '@/lib/log';
import { createPaymentProofIntake } from '@/lib/payment-proof/service';
import { handlePaymentProofReplay, type ReplayEventRow } from '@/lib/payment-proof/replay';

// Requiere APIs de Node (service_role, descarga de media, R2) — no Edge.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * POST /api/internal/payment-proof/replay
 *
 * Rescate de comprobantes de la ventana de cutover (5D.9J). Lee
 * `webhook_events` en un intervalo y ejecuta ÚNICAMENTE el intake de
 * comprobantes sobre los que traían un adjunto y todavía no tienen fila.
 *
 * NO ejecuta `processMessage`, ni el agente, ni pedidos, ni delivery, ni
 * notificaciones. NO modifica `webhook_events.status`. La ruta solo cablea
 * dependencias; la lógica está en `lib/payment-proof/replay.ts`.
 *
 * Protegido con el Bearer interno (`VERCEL_INTERNAL_TOKEN`), igual que el
 * worker del inbox.
 */
export async function POST(request: Request): Promise<Response> {
  // 5D.9L.2: origen del deadline de los 60 s. El replay recorre una ventana
  // entera de `webhook_events` en una sola invocación, así que es la ruta donde
  // el presupuesto se agota antes — y donde más importa que el aviso al
  // mostrador se calle en lugar de alargar la invocación.
  const invocationStartedAt = Date.now();

  let internalToken: string | undefined;
  try {
    internalToken = getServerEnv().VERCEL_INTERNAL_TOKEN;
  } catch {
    log.error('payment_proof_replay_env_unavailable');
    return Response.json({ error: 'internal_error' }, { status: 500 });
  }

  try {
    const supabase = getSupabaseAdmin();
    const intake = createPaymentProofIntake({
      startedAt: invocationStartedAt,
      maxDurationSeconds: maxDuration,
    });

    const resultado = await handlePaymentProofReplay(request, {
      internalToken,
      capture: (message) => intake.capture(message),
      store: {
        async listEventsInWindow({ from, to }) {
          // Todos los estados: una fila `failed` con intentos agotados ya no la
          // recoge nadie, y solaparse con el worker es inofensivo porque el
          // WAMID hace idempotente cualquier orden de llegada.
          const { data, error } = await supabase
            .from('webhook_events')
            .select('id, event_name, payload, created_at')
            .gte('created_at', from)
            .lt('created_at', to)
            .order('created_at', { ascending: true });

          if (error) throw new Error(`replay:list_failed:${error.code ?? ''}`);

          return ((data ?? []) as Array<{
            id: string;
            event_name: string | null;
            payload: unknown;
            created_at: string;
          }>).map<ReplayEventRow>((r) => ({
            id: r.id,
            eventName: r.event_name,
            payload: r.payload,
            createdAt: r.created_at,
          }));
        },

        async hasProof(sourceMessageId) {
          const { data, error } = await supabase
            .from('payment_proofs')
            .select('id')
            .eq('source_message_id', sourceMessageId)
            .maybeSingle();

          if (error) throw new Error(`replay:proof_lookup_failed:${error.code ?? ''}`);
          return data !== null;
        },
      },
    });

    if (resultado.status === 200) {
      // Solo recuentos. Ni teléfonos, ni WAMIDs, ni payloads.
      log.info('payment_proof_replay_done', {
        dry_run: resultado.body.dryRun,
        eventos: resultado.body.eventos,
        con_media: resultado.body.conMedia,
        ya_capturados: resultado.body.yaCapturados,
        pendientes: resultado.body.pendientes,
      });
    }

    return Response.json(resultado.body, { status: resultado.status });
  } catch {
    log.error('payment_proof_replay_failed');
    return Response.json({ error: 'internal_error' }, { status: 500 });
  }
}
