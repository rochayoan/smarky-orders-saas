import type { OrderSummary } from '@/lib/dashboard/order-view';

const CARDS: Array<{ key: keyof OrderSummary; label: string; icon: string; num: string; bar: string }> = [
  { key: 'today', label: 'Pedidos de hoy', icon: '📋', num: 'text-zinc-900 dark:text-zinc-50', bar: 'bg-zinc-400 dark:bg-zinc-500' },
  { key: 'pending', label: 'Pendientes', icon: '🕒', num: 'text-blue-600 dark:text-blue-400', bar: 'bg-blue-500' },
  { key: 'preparing', label: 'En preparación', icon: '🍳', num: 'text-indigo-600 dark:text-indigo-400', bar: 'bg-indigo-500' },
  { key: 'ready', label: 'Listos', icon: '✅', num: 'text-teal-600 dark:text-teal-400', bar: 'bg-teal-500' },
  { key: 'completed', label: 'Completados', icon: '🎉', num: 'text-green-600 dark:text-green-400', bar: 'bg-green-500' },
];

export function SummaryCards({ summary, loading }: { summary: OrderSummary | null; loading?: boolean }) {
  return (
    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
      {CARDS.map((c) => (
        <div
          key={c.key}
          className="relative overflow-hidden rounded-xl border border-black/[0.07] bg-white px-4 py-3 shadow-sm dark:border-white/10 dark:bg-zinc-900"
        >
          <span className={`absolute inset-y-0 left-0 w-1 ${c.bar}`} aria-hidden />
          <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-500">
            <span aria-hidden className="text-sm">{c.icon}</span>
            <span className="truncate">{c.label}</span>
          </div>
          {loading || !summary ? (
            <div className="mt-1.5 h-8 w-10 animate-pulse rounded bg-zinc-200 dark:bg-zinc-800" />
          ) : (
            <p className={`mt-0.5 text-3xl font-bold leading-tight tabular-nums ${c.num}`}>{summary[c.key]}</p>
          )}
        </div>
      ))}
    </div>
  );
}
