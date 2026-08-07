import type { OrderSummary } from '@/lib/dashboard/order-view';

const CARDS: Array<{ key: keyof OrderSummary; label: string; accent: string }> = [
  { key: 'today', label: 'Pedidos de hoy', accent: 'text-zinc-900 dark:text-zinc-50' },
  { key: 'pending', label: 'Pendientes', accent: 'text-blue-600 dark:text-blue-400' },
  { key: 'preparing', label: 'En preparación', accent: 'text-indigo-600 dark:text-indigo-400' },
  { key: 'ready', label: 'Listos', accent: 'text-teal-600 dark:text-teal-400' },
  { key: 'completed', label: 'Completados', accent: 'text-green-600 dark:text-green-400' },
];

export function SummaryCards({ summary, loading }: { summary: OrderSummary | null; loading?: boolean }) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
      {CARDS.map((c) => (
        <div
          key={c.key}
          className="rounded-xl border border-black/[0.07] bg-white p-4 shadow-sm dark:border-white/10 dark:bg-zinc-900"
        >
          <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">{c.label}</p>
          {loading || !summary ? (
            <div className="mt-2 h-8 w-12 animate-pulse rounded bg-zinc-200 dark:bg-zinc-800" />
          ) : (
            <p className={`mt-1 text-3xl font-semibold tabular-nums ${c.accent}`}>{summary[c.key]}</p>
          )}
        </div>
      ))}
    </div>
  );
}
