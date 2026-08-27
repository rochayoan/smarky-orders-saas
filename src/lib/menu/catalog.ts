/**
 * Catálogo visual del menú — lógica PURA (sin `server-only`, sin Supabase).
 *
 * Se usa desde componentes cliente (`/menu`) y desde tests. Los **nombres y
 * precios** siguen viniendo de Supabase (`menu_items`): aquí solo vive lo
 * presentacional (etiquetas de categoría, descripciones de vitrina, imagen).
 *
 * OJO: no importar este módulo desde `@/lib/menu` (ese índice es server-only).
 */
import type { MenuCategory, MenuItem } from '@/types';

// ── Categorías ──────────────────────────────────────────────────────────────

/** Pestaña "Todo" + las 3 categorías reales del esquema. */
export type CategoryFilter = 'all' | MenuCategory;

export const CATEGORY_TABS: ReadonlyArray<{ id: CategoryFilter; label: string }> = [
  { id: 'all', label: 'Todo' },
  { id: 'plato', label: 'Hamburguesas' },
  { id: 'bebida', label: 'Bebidas' },
  { id: 'extra', label: 'Extras' },
] as const;

const CATEGORY_LABELS: Record<MenuCategory, string> = {
  plato: 'Hamburguesas',
  bebida: 'Bebidas',
  extra: 'Extras',
};

/** Etiqueta visible de una categoría del esquema (`plato` → `Hamburguesas`). */
export function categoryLabel(category: MenuCategory): string {
  return CATEGORY_LABELS[category];
}

// ── Copy de vitrina ─────────────────────────────────────────────────────────

/**
 * Descripciones cortas por `code`. Son texto de UI, NO datos de negocio:
 * `menu_items` no tiene columna `description` y el esquema no se modifica en
 * esta fase. Si un producto nuevo no está aquí, la tarjeta simplemente no
 * muestra descripción (y la búsqueda solo lo encuentra por nombre).
 */
const PRODUCT_DESCRIPTIONS: Record<string, string> = {
  la_fija: 'Hamburguesa simple de carne, queso y salsa de la casa.',
  doble_o_nada: 'Doble carne, doble queso. Para el que viene con hambre.',
  hat_trick: 'Triple carne, triple queso. El pedido de los valientes.',
  hamburguesa_pina: 'Carne, queso, lechuga, tomate, salsa y piña.',
  hamburguesa_tocino_bbq: 'Carne, queso, lechuga, tomate, salsa, tocino y BBQ.',
  lomito_jackpot: 'Lomito jugoso con verduras frescas y salsa especial.',
  gaseosa_2l: 'Botella de 2 litros para compartir.',
  gaseosa_personal: 'Botella personal bien helada.',
  gaseosa_pequena: 'Vaso pequeño para acompañar.',
  tocino: 'Porción extra de tocino crocante.',
  porcion_papas: 'Papas fritas doradas con sal.',
};

/** Descripción de vitrina de un producto, o `null` si no hay copy definido. */
export function productDescription(code: string): string | null {
  return PRODUCT_DESCRIPTIONS[code] ?? null;
}

// ── Imágenes ────────────────────────────────────────────────────────────────

/**
 * Foto de cada producto, mapeada por `code`.
 *
 * Los 11 productos actuales tienen su foto real en `public/menu/` (WebP). El
 * `emoji` se conserva como fallback: si una foto falla al cargar, `ProductImage`
 * cae al placeholder (gradiente + emoji) vía `onError`.
 *
 * Para un producto nuevo sin foto, dejar `src: null`: se dibuja el placeholder
 * sin pedir ninguna imagen a la red (ver `public/menu/README.md`).
 *
 * No usar la imagen general del menú como foto de cada producto.
 */
export interface ProductImage {
  /** Ruta pública de la foto, o `null` si aún no existe (usar placeholder). */
  src: string | null;
  /** Nombre de archivo esperado en `public/menu/`. */
  file: string;
  /** Emoji del placeholder mientras no hay foto. */
  emoji: string;
}

const PRODUCT_IMAGES: Record<string, ProductImage> = {
  la_fija: { src: '/menu/la-fija.webp', file: 'la-fija.webp', emoji: '🍔' },
  doble_o_nada: { src: '/menu/doble-o-nada.webp', file: 'doble-o-nada.webp', emoji: '🍔' },
  hat_trick: { src: '/menu/hat-trick.webp', file: 'hat-trick.webp', emoji: '🍔' },
  // Los archivos de estas dos llegaron con guion bajo, no con guion medio como
  // los anteriores. Se respeta el nombre tal cual: `code` y `file` se mapean
  // aquí explícitamente, así que no tienen por qué coincidir.
  hamburguesa_pina: {
    src: '/menu/hamburguesa_pina.webp',
    file: 'hamburguesa_pina.webp',
    emoji: '🍔',
  },
  hamburguesa_tocino_bbq: {
    src: '/menu/hamburguesa_tocinobbq.webp',
    file: 'hamburguesa_tocinobbq.webp',
    emoji: '🍔',
  },
  lomito_jackpot: { src: '/menu/lomito-jackpot.webp', file: 'lomito-jackpot.webp', emoji: '🥪' },
  gaseosa_2l: { src: '/menu/gaseosa-2l.webp', file: 'gaseosa-2l.webp', emoji: '🥤' },
  gaseosa_personal: { src: '/menu/gaseosa-personal.webp', file: 'gaseosa-personal.webp', emoji: '🥤' },
  gaseosa_pequena: { src: '/menu/gaseosa-peque.webp', file: 'gaseosa-peque.webp', emoji: '🥤' },
  tocino: { src: '/menu/tocino.webp', file: 'tocino.webp', emoji: '🥓' },
  porcion_papas: { src: '/menu/porcion-papas.webp', file: 'porcion-papas.webp', emoji: '🍟' },
};

const FALLBACK_EMOJI: Record<MenuCategory, string> = {
  plato: '🍔',
  bebida: '🥤',
  extra: '🍟',
};

/** Imagen (o placeholder) de un producto. Nunca devuelve `undefined`. */
export function productImage(item: Pick<MenuItem, 'code' | 'category'>): ProductImage {
  return (
    PRODUCT_IMAGES[item.code] ?? {
      src: null,
      file: `${item.code.replace(/_/g, '-')}.webp`,
      emoji: FALLBACK_EMOJI[item.category] ?? '🍽️',
    }
  );
}

// ── Filtrado y búsqueda ─────────────────────────────────────────────────────

/** Minúsculas sin acentos, para comparar "Gaseosa pequeña" con "pequena". */
export function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .trim();
}

/**
 * Filtra el catálogo por categoría y por texto (nombre + descripción).
 * Ambos filtros son locales: no hay ida y vuelta al servidor.
 */
export function filterMenuItems(
  items: MenuItem[],
  category: CategoryFilter,
  query: string,
): MenuItem[] {
  const needle = normalizeText(query);

  return items.filter((item) => {
    if (category !== 'all' && item.category !== category) return false;
    if (needle === '') return true;

    const haystack = normalizeText(
      `${item.name} ${productDescription(item.code) ?? ''}`,
    );
    return haystack.includes(needle);
  });
}

/** Agrupa los productos por categoría, respetando el orden recibido. */
export function groupByCategory(
  items: MenuItem[],
): Array<{ category: MenuCategory; label: string; items: MenuItem[] }> {
  const groups = new Map<MenuCategory, MenuItem[]>();

  for (const item of items) {
    const bucket = groups.get(item.category);
    if (bucket) bucket.push(item);
    else groups.set(item.category, [item]);
  }

  return [...groups.entries()].map(([category, groupItems]) => ({
    category,
    label: categoryLabel(category),
    items: groupItems,
  }));
}
