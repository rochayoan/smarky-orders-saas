import Link from 'next/link';
import type { ConversationSummary } from '@/lib/channel-console/repository';
import {
  deliveryState,
  formatMessageTime,
  formatWaId,
  messagePreview,
  windowView,
} from '@/lib/channel-console/view';
import { WindowBadge } from './WindowBadge';

export function ConversationList({
  conversations,
  selectedId,
  nowMs,
}: {
  conversations: readonly ConversationSummary[];
  selectedId: string | null;
  nowMs: number;
}) {
  if (conversations.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-black/10 px-4 py-10 text-center text-sm text-zinc-500 dark:border-white/15">
        Todavía no hay conversaciones. Aparecerán aquí cuando un cliente escriba al número.
      </div>
    );
  }

  return (
    <ul className="divide-y divide-black/[0.06] overflow-hidden rounded-xl border border-black/[0.07] bg-white dark:divide-white/10 dark:border-white/10 dark:bg-zinc-900">
      {conversations.map((c) => {
        const activa = c.id === selectedId;
        const ultimo = c.lastMessage;
        const estado = ultimo ? deliveryState(ultimo, nowMs) : null;
        return (
          <li key={c.id}>
            <Link
              href={`/conversaciones?c=${c.id}`}
              aria-current={activa ? 'true' : undefined}
              className={`block px-4 py-3 transition ${
                activa ? 'bg-zinc-100 dark:bg-white/[0.06]' : 'hover:bg-black/[0.03] dark:hover:bg-white/[0.04]'
              }`}
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="truncate text-sm font-semibold">{c.contactName ?? formatWaId(c.contactWaId)}</span>
                <span className="shrink-0 text-[11px] text-zinc-400">
                  {c.lastMessageAt ? formatMessageTime(c.lastMessageAt, nowMs) : ''}
                </span>
              </div>
              <div className="mt-0.5 flex items-center justify-between gap-2">
                <span className="truncate text-xs text-zinc-500">
                  {ultimo ? (ultimo.direction === 'outbound' ? 'Tú: ' : '') + messagePreview(ultimo) : ' '}
                </span>
                {estado === 'unknown' ? (
                  <span
                    className="shrink-0 text-[11px] font-medium text-amber-700 dark:text-amber-300"
                    title="El último envío no tiene confirmación"
                    data-delivery-state="unknown"
                  >
                    ⚠
                  </span>
                ) : (
                  <WindowBadge window={windowView(c.lastInboundAt, nowMs)} compact />
                )}
              </div>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
