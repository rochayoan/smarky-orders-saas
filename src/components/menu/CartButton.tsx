'use client';

import { formatBs } from '@/lib/orders/calculate';

/** Botón fijo al pie. Solo se renderiza cuando hay productos en el carrito. */
export function CartButton({
  units,
  total,
  onOpen,
}: {
  units: number;
  total: number;
  onOpen: () => void;
}) {
  return (
    <div className="fixed inset-x-0 bottom-0 z-30 bg-gradient-to-t from-zinc-100 via-zinc-100/95 to-transparent px-4 pt-6 pb-[max(1rem,env(safe-area-inset-bottom))]">
      <button
        type="button"
        onClick={onOpen}
        aria-label={`Ver carrito: ${units} ${units === 1 ? 'producto' : 'productos'}, total ${formatBs(total)}`}
        className="flex w-full items-center justify-between gap-3 rounded-full bg-[#0b3d2e] px-5 py-4 text-white shadow-lg shadow-black/20 transition-colors hover:bg-[#0e5040] active:bg-[#082a20]"
      >
        <span className="flex items-center gap-2">
          <span
            className="flex h-7 min-w-7 items-center justify-center rounded-full bg-white px-1.5 text-sm font-bold text-[#0b3d2e] tabular-nums"
            aria-hidden
          >
            {units}
          </span>
          <span className="text-base font-semibold">Ver carrito</span>
        </span>
        <span className="text-base font-bold tabular-nums">{formatBs(total)}</span>
      </button>
    </div>
  );
}
