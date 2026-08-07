'use client';

import { useCallback, useEffect, useRef, useState, useTransition } from 'react';
import type { OrdersListResult } from '@/lib/dashboard/orders-repository';
import type { OrderStatus } from '@/types';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '@/lib/dashboard/filters';
import { createPollingController } from '@/lib/dashboard/polling';
import { updateOrderStatusAction } from '@/app/dashboard/actions';
import { DashboardHeader } from './DashboardHeader';
import { SummaryCards } from './SummaryCards';
import { OrderFilters, type FilterState } from './OrderFilters';
import { OrderList } from './OrderList';
import { OrderDetailPanel } from './OrderDetailPanel';

const POLL_MS = 12_000;
const INITIAL_FILTERS: FilterState = { status: '', deliveryType: '', dateRange: 'today', search: '' };

function buildQuery(filters: FilterState, offset: number, limit: number): string {
  const p = new URLSearchParams();
  if (filters.status) p.set('status', filters.status);
  if (filters.deliveryType) p.set('deliveryType', filters.deliveryType);
  p.set('dateRange', filters.dateRange);
  if (filters.search.trim()) p.set('search', filters.search.trim());
  p.set('limit', String(limit));
  p.set('offset', String(offset));
  return p.toString();
}

export function OrdersDashboard({ initial, serverNow }: { initial: OrdersListResult; serverNow: number }) {
  const [data, setData] = useState<OrdersListResult>(initial);
  const [filters, setFilters] = useState<FilterState>(INITIAL_FILTERS);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [busyOrder, setBusyOrder] = useState<string | null>(null);
  const [, startAction] = useTransition();
  // Se inicializa con la hora del servidor para no provocar mismatch de hidratación.
  const [lastUpdated, setLastUpdated] = useState<number>(serverNow);

  const filtersRef = useRef(filters);
  const countRef = useRef(initial.orders.length);

  // Los refs se sincronizan en efectos (nunca durante el render).
  useEffect(() => {
    filtersRef.current = filters;
  }, [filters]);
  useEffect(() => {
    countRef.current = data.orders.length;
  }, [data.orders.length]);

  const fetchPage = useCallback(
    async (offset: number, limit: number, mode: 'replace' | 'append' | 'silent') => {
      if (mode === 'silent') setRefreshing(true);
      else setLoading(true);
      setError(false);
      try {
        const res = await fetch(`/api/dashboard/orders?${buildQuery(filtersRef.current, offset, limit)}`, {
          cache: 'no-store',
        });
        if (res.status === 401) {
          window.location.href = '/dashboard/login';
          return;
        }
        if (!res.ok) {
          setError(true);
          return;
        }
        const next = (await res.json()) as OrdersListResult;
        setData((prev) => (mode === 'append' ? { ...next, orders: [...prev.orders, ...next.orders] } : next));
        setLastUpdated(Date.now());
      } catch {
        setError(true);
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [],
  );

  const loadFirst = useCallback(() => fetchPage(0, DEFAULT_PAGE_SIZE, 'replace'), [fetchPage]);
  const loadMore = useCallback(
    () => fetchPage(countRef.current, DEFAULT_PAGE_SIZE, 'append'),
    [fetchPage],
  );
  const refresh = useCallback(
    () => fetchPage(0, Math.min(Math.max(countRef.current, DEFAULT_PAGE_SIZE), MAX_PAGE_SIZE), 'silent'),
    [fetchPage],
  );

  // Acción rápida contextual desde la tarjeta: usa la MISMA Server Action y
  // validaciones existentes. Evita doble clic con `busyOrder`.
  const handleQuickAction = useCallback(
    (orderNumber: string, to: OrderStatus) => {
      if (busyOrder) return;
      setBusyOrder(orderNumber);
      startAction(async () => {
        try {
          await updateOrderStatusAction(orderNumber, to);
          await refresh();
        } finally {
          setBusyOrder(null);
        }
      });
    },
    [busyOrder, refresh],
  );

  // Refetch al cambiar filtros (búsqueda con debounce).
  useEffect(() => {
    const t = setTimeout(() => {
      loadFirst();
    }, filters.search ? 400 : 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters.status, filters.deliveryType, filters.dateRange, filters.search]);

  // Polling moderado, pausado con la pestaña oculta y sin solaparse.
  useEffect(() => {
    const controller = createPollingController({
      intervalMs: POLL_MS,
      isActive: () => typeof document === 'undefined' || document.visibilityState === 'visible',
      onTick: () => refresh(),
    });
    controller.start();
    return () => controller.stop();
  }, [refresh]);

  return (
    <>
      <DashboardHeader nowMs={serverNow} lastUpdated={lastUpdated} refreshing={refreshing} onRefresh={refresh} />

      <div className="mb-6">
        <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-400">Resumen de hoy</p>
        <SummaryCards summary={data.summary} loading={loading && data.orders.length === 0} />
      </div>

      <div className="mb-4">
        <OrderFilters value={filters} onChange={setFilters} />
      </div>

      <OrderList
        orders={data.orders}
        loading={loading}
        error={error}
        activeOrder={selected}
        busyOrder={busyOrder}
        onSelect={setSelected}
        onQuickAction={handleQuickAction}
        hasMore={data.hasMore}
        onLoadMore={loadMore}
        onRetry={loadFirst}
      />

      {selected && (
        <OrderDetailPanel
          key={selected}
          orderNumber={selected}
          onClose={() => setSelected(null)}
          onUpdated={() => refresh()}
        />
      )}
    </>
  );
}
