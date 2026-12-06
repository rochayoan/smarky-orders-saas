import { templateStatusView } from '@/lib/channel-console/template-messages';

const TONO = {
  ok: 'bg-green-50 text-green-700 ring-green-600/20 dark:bg-green-950/40 dark:text-green-300',
  wait: 'bg-amber-50 text-amber-800 ring-amber-600/20 dark:bg-amber-950/40 dark:text-amber-300',
  bad: 'bg-red-50 text-red-700 ring-red-600/20 dark:bg-red-950/30 dark:text-red-300',
  off: 'bg-zinc-100 text-zinc-600 ring-black/5 dark:bg-zinc-800 dark:text-zinc-300 dark:ring-white/10',
} as const;

export function TemplateStatusBadge({ status }: { status: string }) {
  const v = templateStatusView(status);
  return (
    <span
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${TONO[v.tone]}`}
      data-template-status={status}
    >
      {v.label}
    </span>
  );
}
