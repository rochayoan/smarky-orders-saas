import type { ConversationThread as Thread } from '@/lib/channel-console/repository';
import type { ComposerTemplatesResult } from '@/lib/channel-console/templates';
import {
  deliveryState,
  formatMessageTime,
  formatWaId,
  lastOutboundNeedsAcknowledgment,
  messagePreview,
  windowView,
} from '@/lib/channel-console/view';
import { Composer } from './Composer';
import { DeliveryBadge } from './DeliveryBadge';
import { WindowBadge } from './WindowBadge';

export function ConversationThread({
  thread,
  nowMs,
  templates,
}: {
  thread: Thread;
  nowMs: number;
  templates: ComposerTemplatesResult;
}) {
  const { conversation, messages } = thread;
  const ventana = windowView(conversation.lastInboundAt, nowMs);
  const pendiente = lastOutboundNeedsAcknowledgment(messages, nowMs);

  return (
    <section className="flex min-h-[70vh] flex-col overflow-hidden rounded-xl border border-black/[0.07] bg-white dark:border-white/10 dark:bg-zinc-900">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-black/[0.06] px-4 py-3 dark:border-white/10">
        <div className="min-w-0">
          <h2 className="truncate text-base font-semibold tracking-tight">
            {conversation.contactName ?? formatWaId(conversation.contactWaId)}
          </h2>
          <p className="text-xs text-zinc-500">{formatWaId(conversation.contactWaId)}</p>
        </div>
        <WindowBadge window={ventana} />
      </header>

      <ol className="flex flex-1 flex-col gap-2 overflow-y-auto bg-zinc-50 px-4 py-4 dark:bg-zinc-950/40" aria-label="Mensajes">
        {messages.length === 0 && (
          <li className="m-auto text-sm text-zinc-500">Sin mensajes todavía.</li>
        )}
        {messages.map((m) => {
          const saliente = m.direction === 'outbound';
          const estado = deliveryState(m, nowMs);
          return (
            <li key={m.id} className={`flex ${saliente ? 'justify-end' : 'justify-start'}`}>
              <div
                className={`max-w-[80%] rounded-2xl px-3 py-2 text-sm shadow-sm ${
                  saliente
                    ? estado === 'unknown'
                      ? 'bg-amber-50 text-zinc-900 ring-1 ring-inset ring-amber-600/30 dark:bg-amber-950/40 dark:text-zinc-100'
                      : estado === 'failed'
                        ? 'bg-red-50 text-zinc-900 ring-1 ring-inset ring-red-600/20 dark:bg-red-950/30 dark:text-zinc-100'
                        : 'bg-zinc-900 text-white dark:bg-white dark:text-zinc-900'
                    : 'bg-white text-zinc-900 ring-1 ring-inset ring-black/[0.06] dark:bg-zinc-800 dark:text-zinc-100 dark:ring-white/10'
                }`}
              >
                {m.messageType === 'template' && (
                  <span className="mb-0.5 block text-[10px] font-medium uppercase tracking-wide opacity-70">Plantilla</span>
                )}
                <p className="whitespace-pre-wrap break-words">{messagePreview(m)}</p>
                <div className="mt-1 flex items-center justify-end gap-2 text-[11px] opacity-80">
                  <span>{formatMessageTime(m.messageTimestamp, nowMs)}</span>
                  <DeliveryBadge state={estado} errorCode={m.errorCode} />
                </div>
              </div>
            </li>
          );
        })}
      </ol>

      <Composer
        conversationId={conversation.id}
        windowOpen={ventana.open}
        pendingState={pendiente.required ? pendiente.state : null}
        templates={templates}
      />
    </section>
  );
}
