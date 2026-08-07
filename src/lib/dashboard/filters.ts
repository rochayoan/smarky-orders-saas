/**
 * Normalizacion de filtros de la lista de pedidos — modulo PURO.
 *
 * Nunca se descarga la tabla completa: el limite se acota SIEMPRE. Los enums se
 * validan; los valores desconocidos se ignoran (no rompen la consulta).
 */
import { ORDER_STATUSES, DELIVERY_TYPES, type OrderStatus, type DeliveryType } from '@/types';

export type DateRange = 'today' | 'yesterday' | 'last7' | 'all';
export const DATE_RANGES: readonly DateRange[] = ['today', 'yesterday', 'last7', 'all'];

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 50;

export interface OrderFiltersInput {
  status?: string | null;
  deliveryType?: string | null;
  dateRange?: string | null;
  search?: string | null;
  limit?: number | string | null;
  offset?: number | string | null;
}

export interface OrderFilters {
  status: OrderStatus | null;
  deliveryType: DeliveryType | null;
  dateRange: DateRange;
  /** Busqueda por numero de pedido o nombre de cliente (saneada). */
  search: string | null;
  limit: number;
  offset: number;
}

function asInt(v: unknown, fallback: number): number {
  const num = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isInteger(num) ? num : fallback;
}

export function normalizeFilters(input: OrderFiltersInput = {}): OrderFilters {
  const status = ORDER_STATUSES.includes(input.status as OrderStatus)
    ? (input.status as OrderStatus)
    : null;
  const deliveryType = DELIVERY_TYPES.includes(input.deliveryType as DeliveryType)
    ? (input.deliveryType as DeliveryType)
    : null;
  const dateRange = DATE_RANGES.includes(input.dateRange as DateRange)
    ? (input.dateRange as DateRange)
    : 'today';

  const rawSearch = typeof input.search === 'string' ? input.search : '';
  // Whitelist: solo letras, digitos, espacio y guion. Elimina comodines/control
  // (evita inyeccion en ILIKE) y acota la longitud.
  const cleaned = rawSearch.replace(/[^\p{L}\p{N}\s-]/gu, '').trim().slice(0, 60);
  const search = cleaned === '' ? null : cleaned;

  const limit = Math.min(Math.max(asInt(input.limit, DEFAULT_PAGE_SIZE), 1), MAX_PAGE_SIZE);
  const offset = Math.max(asInt(input.offset, 0), 0);

  return { status, deliveryType, dateRange, search, limit, offset };
}

/** Limites de fecha [desde, hasta) en ISO, segun el rango y un `now` inyectado. */
export function dateBounds(range: DateRange, now: number): { since: string | null; until: string | null } {
  if (range === 'all') return { since: null, until: null };
  const d = new Date(now);
  const startOfToday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const DAY = 86_400_000;
  switch (range) {
    case 'today':
      return { since: new Date(startOfToday).toISOString(), until: null };
    case 'yesterday':
      return { since: new Date(startOfToday - DAY).toISOString(), until: new Date(startOfToday).toISOString() };
    case 'last7':
      return { since: new Date(startOfToday - 6 * DAY).toISOString(), until: null };
    default:
      return { since: null, until: null };
  }
}
