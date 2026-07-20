'use client';

import type { MenuItem } from '@/types';
import { formatBs } from '@/lib/orders/calculate';
import { productDescription } from '@/lib/menu/catalog';
import { ProductImage } from './ProductImage';
import { QuantityControl } from './QuantityControl';

/** Tarjeta de producto: foto, nombre, descripción, precio y acción. */
export function ProductCard({
  item,
  quantity,
  onAdd,
  onRemove,
}: {
  item: MenuItem;
  quantity: number;
  onAdd: () => void;
  onRemove: () => void;
}) {
  const description = productDescription(item.code);
  const inCart = quantity > 0;

  return (
    <article
      className={`flex gap-3 rounded-2xl bg-white p-3 ring-1 transition-shadow ${
        inCart ? 'ring-2 ring-[#0b3d2e]' : 'ring-zinc-200'
      }`}
    >
      <ProductImage item={item} className="h-24 w-24 shrink-0 rounded-xl" />

      <div className="flex min-w-0 flex-1 flex-col">
        <h3 className="text-base leading-tight font-semibold text-zinc-900">{item.name}</h3>

        {description ? (
          <p className="mt-1 line-clamp-2 text-sm leading-snug text-zinc-500">{description}</p>
        ) : null}

        <div className="mt-auto flex items-center justify-between gap-2 pt-2">
          <span className="text-base font-bold text-[#0b3d2e] tabular-nums">
            {formatBs(item.price)}
          </span>

          {inCart ? (
            <QuantityControl
              name={item.name}
              quantity={quantity}
              onAdd={onAdd}
              onRemove={onRemove}
            />
          ) : (
            <button
              type="button"
              onClick={onAdd}
              aria-label={`Agregar ${item.name} al carrito`}
              className="rounded-full bg-[#0b3d2e] px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#0e5040] active:bg-[#082a20]"
            >
              Agregar
            </button>
          )}
        </div>
      </div>
    </article>
  );
}
