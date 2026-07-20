'use client';

import { useMemo, useState } from 'react';
import type { MenuItem } from '@/types';
import { useCart } from '@/lib/cart/use-cart';
import { filterMenuItems, groupByCategory, type CategoryFilter } from '@/lib/menu/catalog';
import { CartButton } from './CartButton';
import { CartPanel } from './CartPanel';
import { CategoryTabs } from './CategoryTabs';
import { ProductCard } from './ProductCard';
import { SearchBar } from './SearchBar';

const CHECKOUT_NOTICE = 'Checkout disponible en la siguiente fase';

/**
 * Tienda: catálogo + carrito local.
 *
 * Recibe los productos ya leídos de Supabase por el Server Component. No hace
 * ningún fetch propio ni envía todavía nada al backend.
 */
export function MenuStore({ items }: { items: MenuItem[] }) {
  const [category, setCategory] = useState<CategoryFilter>('all');
  const [query, setQuery] = useState('');
  const [cartOpen, setCartOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const cart = useCart(items);

  const groups = useMemo(
    () => groupByCategory(filterMenuItems(items, category, query)),
    [items, category, query],
  );

  const hasResults = groups.length > 0;
  const showCartButton = cart.hydrated && cart.units > 0 && !cartOpen;

  return (
    <>
      <div className="sticky top-0 z-20 space-y-3 bg-zinc-100 px-4 pt-4 pb-3">
        <SearchBar value={query} onChange={setQuery} />
        <CategoryTabs active={category} onChange={setCategory} />
      </div>

      <div className="space-y-6 px-4 pb-40">
        {hasResults ? (
          groups.map((group) => (
            <section key={group.category} aria-label={group.label}>
              <h2 className="mb-2 text-sm font-bold tracking-wide text-zinc-500 uppercase">
                {group.label}
              </h2>
              <div className="space-y-3">
                {group.items.map((item) => (
                  <ProductCard
                    key={item.code}
                    item={item}
                    quantity={cart.quantity(item.code)}
                    onAdd={() => cart.add(item.code)}
                    onRemove={() => cart.remove(item.code)}
                  />
                ))}
              </div>
            </section>
          ))
        ) : (
          <p className="rounded-2xl bg-white px-4 py-10 text-center text-sm text-zinc-500 ring-1 ring-zinc-200">
            No encontramos nada con “{query.trim()}”. Prueba con otra palabra o
            elige otra categoría.
          </p>
        )}
      </div>

      {showCartButton ? (
        <CartButton
          units={cart.units}
          total={cart.summary.total}
          onOpen={() => {
            setNotice(null);
            setCartOpen(true);
          }}
        />
      ) : null}

      <CartPanel
        open={cartOpen && cart.units > 0}
        summary={cart.summary}
        items={items}
        onClose={() => setCartOpen(false)}
        onAdd={cart.add}
        onRemove={cart.remove}
        onContinue={() => setNotice(CHECKOUT_NOTICE)}
        checkoutNotice={notice}
      />
    </>
  );
}
