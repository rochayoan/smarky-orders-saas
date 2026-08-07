'use client';

import { ORDER_STATUSES, DELIVERY_TYPES } from '@/types';
import { statusLabel } from '@/lib/dashboard/status';
import { deliveryTypeLabel } from '@/lib/dashboard/format';
import type { DateRange } from '@/lib/dashboard/filters';

export interface FilterState {
  status: string;
  deliveryType: string;
  dateRange: DateRange;
  search: string;
}

const DATE_OPTIONS: Array<{ value: DateRange; label: string }> = [
  { value: 'today', label: 'Hoy' },
  { value: 'yesterday', label: 'Ayer' },
  { value: 'last7', label: 'Últimos 7 días' },
  { value: 'all', label: 'Todos' },
];

const selectCls =
  'rounded-lg border border-black/10 bg-white px-3 py-2 text-sm text-zinc-800 shadow-sm ' +
  'focus:border-zinc-400 focus:outline-none dark:border-white/15 dark:bg-zinc-900 dark:text-zinc-100';

export function OrderFilters({
  value,
  onChange,
}: {
  value: FilterState;
  onChange: (next: FilterState) => void;
}) {
  const set = (patch: Partial<FilterState>) => onChange({ ...value, ...patch });

  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="flex flex-wrap gap-1 rounded-lg bg-black/[0.03] p-1 dark:bg-white/[0.06]">
        {DATE_OPTIONS.map((o) => (
          <button
            key={o.value}
            type="button"
            onClick={() => set({ dateRange: o.value })}
            className={`rounded-md px-3 py-1.5 text-sm font-medium transition ${
              value.dateRange === o.value
                ? 'bg-white text-zinc-900 shadow-sm dark:bg-zinc-700 dark:text-white'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            {o.label}
          </button>
        ))}
      </div>

      <select
        aria-label="Filtrar por estado"
        className={selectCls}
        value={value.status}
        onChange={(e) => set({ status: e.target.value })}
      >
        <option value="">Todos los estados</option>
        {ORDER_STATUSES.map((s) => (
          <option key={s} value={s}>
            {statusLabel(s)}
          </option>
        ))}
      </select>

      <select
        aria-label="Filtrar por tipo de entrega"
        className={selectCls}
        value={value.deliveryType}
        onChange={(e) => set({ deliveryType: e.target.value })}
      >
        <option value="">Delivery y recojo</option>
        {DELIVERY_TYPES.map((d) => (
          <option key={d} value={d}>
            {deliveryTypeLabel(d)}
          </option>
        ))}
      </select>

      <input
        type="search"
        inputMode="search"
        placeholder="Buscar N.º o cliente…"
        aria-label="Buscar por número de pedido o cliente"
        className={`${selectCls} min-w-[10rem] flex-1`}
        value={value.search}
        onChange={(e) => set({ search: e.target.value })}
      />
    </div>
  );
}
