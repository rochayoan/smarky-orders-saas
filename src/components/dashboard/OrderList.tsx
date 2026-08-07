'use client';

import type { OrderListItem } from '@/lib/dashboard/order-view';
import { StatusBadge } from './StatusBadge';
import { formatMoney, formatTime, deliveryTypeLabel } from '@/lib/dashboard/format';

function Flag({ tone, children }: { tone: 'amber' | 'red'; children: React.ReactNode }) {
  const cls =
    tone === 'red'
      ? 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300'
      : 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300';
  return (
    <span className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium ${cls}`}>
      {children}
    </span>
  );
}

function OrderCard({ order, active, onSelect }: { order: OrderListItem; active: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={`w-full rounded-xl border p-4 text-left transition hover:shadow-md ${
        active
          ? 'border-zinc-400 bg-zinc-50 dark:border-zinc-500 dark:bg-zinc-800/60'
          : 'border-black/[0.07] bg-white dark:border-white/10 dark:bg-zinc-900'
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-semibold tracking-tight text-zinc-900 dark:text-zinc-50">{order.orderNumber}</p>
          <p className="truncate text-sm text-zinc-500">{order.customerName ?? 'Sin nombre'}</p>
        </div>
        <StatusBadge status={order.status} />
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-zinc-600 dark:text-zinc-400">
        <span className="tabular-nums">{formatTime(order.createdAt)}</span>
        <span>{deliveryTypeLabel(order.deliveryType)}</span>
        <span>{order.itemCount} {order.itemCount === 1 ? 'producto' : 'productos'}</span>
        <span className="ml-auto font-medium text-zinc-900 tabular-nums dark:text-zinc-100">
          {formatMoney(order.total, order.currency)}
        </span>
      </div>

      {(order.locationPending || order.manualReview || order.notificationIssue) && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {order.locationPending && <Flag tone="amber">📍 Ubicación pendiente</Flag>}
          {order.manualReview && <Flag tone="red">⚠ Revisión manual</Flag>}
          {order.notificationIssue && <Flag tone="amber">✉ Problema de notificación</Flag>}
        </div>
      )}
    </button>
  );
}

function Skeleton() {
  return (
    <div className="space-y-3">
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="h-24 animate-pulse rounded-xl border border-black/[0.05] bg-zinc-100 dark:border-white/5 dark:bg-zinc-900" />
      ))}
    </div>
  );
}

export function OrderList({
  orders,
  loading,
  error,
  activeOrder,
  onSelect,
  hasMore,
  onLoadMore,
  onRetry,
}: {
  orders: OrderListItem[];
  loading: boolean;
  error: boolean;
  activeOrder: string | null;
  onSelect: (orderNumber: string) => void;
  hasMore: boolean;
  onLoadMore: () => void;
  onRetry: () => void;
}) {
  if (loading && orders.length === 0) return <Skeleton />;

  if (error && orders.length === 0) {
    return (
      <div className="rounded-xl border border-red-200 bg-red-50 p-8 text-center dark:border-red-900 dark:bg-red-950/40">
        <p className="text-sm text-red-700 dark:text-red-300">No se pudieron cargar los pedidos.</p>
        <button
          type="button"
          onClick={onRetry}
          className="mt-3 rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700"
        >
          Reintentar
        </button>
      </div>
    );
  }

  if (orders.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-black/15 p-12 text-center dark:border-white/15">
        <p className="text-sm font-medium text-zinc-600 dark:text-zinc-300">Sin pedidos</p>
        <p className="mt-1 text-sm text-zinc-400">No hay pedidos para los filtros seleccionados.</p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {orders.map((o) => (
        <OrderCard key={o.orderNumber} order={o} active={activeOrder === o.orderNumber} onSelect={() => onSelect(o.orderNumber)} />
      ))}
      {hasMore && (
        <button
          type="button"
          onClick={onLoadMore}
          disabled={loading}
          className="w-full rounded-lg border border-black/10 py-2.5 text-sm font-medium text-zinc-600 hover:bg-black/[0.03] disabled:opacity-50 dark:border-white/15 dark:text-zinc-300 dark:hover:bg-white/5"
        >
          {loading ? 'Cargando…' : 'Cargar más'}
        </button>
      )}
    </div>
  );
}
