'use client';

import { formatLongDate, formatTime } from '@/lib/dashboard/format';

export function DashboardHeader({
  nowMs,
  lastUpdated,
  refreshing,
  onRefresh,
}: {
  nowMs: number | null;
  lastUpdated: number | null;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Pedidos</h1>
        <p className="mt-0.5 text-sm capitalize text-zinc-500">
          {nowMs !== null ? formatLongDate(nowMs) : ' '}
        </p>
      </div>
      <div className="flex items-center gap-3">
        <span className="flex items-center gap-1.5 text-xs text-zinc-400">
          <span className={`h-1.5 w-1.5 rounded-full ${refreshing ? 'animate-pulse bg-blue-500' : 'bg-green-500'}`} aria-hidden />
          {lastUpdated ? `Actualizado ${formatTime(new Date(lastUpdated).toISOString())}` : 'Sin actualizar'}
        </span>
        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshing}
          className="rounded-lg border border-black/10 px-3 py-1.5 text-sm font-medium text-zinc-700 hover:bg-black/[0.04] disabled:opacity-50 dark:border-white/15 dark:text-zinc-200 dark:hover:bg-white/[0.06]"
        >
          {refreshing ? 'Actualizando…' : '↻ Actualizar'}
        </button>
      </div>
    </div>
  );
}
