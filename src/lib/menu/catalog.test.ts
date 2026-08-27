import { describe, expect, it } from 'vitest';
import type { MenuItem } from '@/types';
import {
  CATEGORY_TABS,
  categoryLabel,
  filterMenuItems,
  groupByCategory,
  normalizeText,
  productDescription,
  productImage,
} from './catalog';

function item(
  code: string,
  name: string,
  category: MenuItem['category'],
  price: number,
  sort_order: number,
): MenuItem {
  return {
    id: `id-${code}`,
    code,
    name,
    category,
    price,
    is_active: true,
    sort_order,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
}

/** Mismo catálogo que `supabase/seed.sql`. */
const MENU: MenuItem[] = [
  item('la_fija', 'La Fija', 'plato', 22, 10),
  item('doble_o_nada', 'Doble o Nada', 'plato', 32, 20),
  item('hat_trick', 'Hat Trick', 'plato', 42, 30),
  item('lomito_jackpot', 'Lomito Jackpot', 'plato', 25, 40),
  item('gaseosa_2l', 'Gaseosa 2 L', 'bebida', 18, 50),
  item('gaseosa_personal', 'Gaseosa personal', 'bebida', 8, 60),
  item('gaseosa_pequena', 'Gaseosa pequeña', 'bebida', 5, 70),
  item('tocino', 'Tocino', 'extra', 5, 80),
  item('porcion_papas', 'Porción de papas', 'extra', 10, 90),
];

describe('categorías', () => {
  it('expone las 4 pestañas en orden', () => {
    expect(CATEGORY_TABS.map((t) => t.id)).toEqual(['all', 'plato', 'bebida', 'extra']);
    expect(CATEGORY_TABS.map((t) => t.label)).toEqual([
      'Todo',
      'Hamburguesas',
      'Bebidas',
      'Extras',
    ]);
  });

  it('traduce las categorías del esquema a etiquetas visibles', () => {
    expect(categoryLabel('plato')).toBe('Hamburguesas');
    expect(categoryLabel('bebida')).toBe('Bebidas');
    expect(categoryLabel('extra')).toBe('Extras');
  });

  it('no expone categorías ficticias (Combos, Papas, Promos…)', () => {
    // Solo existen 3 categorías reales en el esquema + la pestaña "all".
    const realIds = CATEGORY_TABS.map((t) => t.id);
    expect(realIds).toEqual(['all', 'plato', 'bebida', 'extra']);
    expect(realIds).toHaveLength(4);

    const labels = CATEGORY_TABS.map((t) => t.label.toLowerCase());
    for (const fake of ['combos', 'combo', 'papas', 'promos', 'promociones', 'menús']) {
      expect(labels, fake).not.toContain(fake);
    }
  });
});

describe('filterMenuItems — filtrado por categoría', () => {
  it('"all" devuelve todo el catálogo sin reordenar', () => {
    expect(filterMenuItems(MENU, 'all', '')).toEqual(MENU);
  });

  it('filtra hamburguesas', () => {
    const result = filterMenuItems(MENU, 'plato', '');
    expect(result.map((i) => i.code)).toEqual([
      'la_fija',
      'doble_o_nada',
      'hat_trick',
      'lomito_jackpot',
    ]);
  });

  it('filtra bebidas y extras', () => {
    expect(filterMenuItems(MENU, 'bebida', '').map((i) => i.code)).toEqual([
      'gaseosa_2l',
      'gaseosa_personal',
      'gaseosa_pequena',
    ]);
    expect(filterMenuItems(MENU, 'extra', '').map((i) => i.code)).toEqual([
      'tocino',
      'porcion_papas',
    ]);
  });
});

describe('filterMenuItems — búsqueda', () => {
  it('encuentra por nombre, sin distinguir mayúsculas', () => {
    expect(filterMenuItems(MENU, 'all', 'hat').map((i) => i.code)).toEqual(['hat_trick']);
    expect(filterMenuItems(MENU, 'all', 'LOMITO').map((i) => i.code)).toEqual([
      'lomito_jackpot',
    ]);
  });

  it('ignora acentos en ambos sentidos', () => {
    expect(filterMenuItems(MENU, 'all', 'pequena').map((i) => i.code)).toEqual([
      'gaseosa_pequena',
    ]);
    // "Porción" aparece en el nombre de las papas y en la descripción del
    // tocino ("Porción extra de tocino crocante"): ambos son coincidencias.
    expect(filterMenuItems(MENU, 'all', 'porción').map((i) => i.code)).toEqual([
      'tocino',
      'porcion_papas',
    ]);
    expect(filterMenuItems(MENU, 'extra', 'porcion de papas').map((i) => i.code)).toEqual([
      'porcion_papas',
    ]);
  });

  it('encuentra por descripción', () => {
    expect(filterMenuItems(MENU, 'all', 'triple carne').map((i) => i.code)).toEqual([
      'hat_trick',
    ]);
    expect(filterMenuItems(MENU, 'all', 'crocante').map((i) => i.code)).toEqual(['tocino']);
  });

  it('combina búsqueda con la categoría activa', () => {
    expect(filterMenuItems(MENU, 'bebida', 'gaseosa')).toHaveLength(3);
    expect(filterMenuItems(MENU, 'extra', 'gaseosa')).toEqual([]);
  });

  it('ignora espacios sobrantes y devuelve vacío si no hay coincidencias', () => {
    expect(filterMenuItems(MENU, 'all', '   ')).toEqual(MENU);
    expect(filterMenuItems(MENU, 'all', 'sushi')).toEqual([]);
  });

  it('normalizeText baja a minúsculas y quita acentos', () => {
    expect(normalizeText('  Porción DE Papas ')).toBe('porcion de papas');
  });
});

describe('descripciones e imágenes', () => {
  it('los 9 productos del seed tienen descripción', () => {
    for (const menuItem of MENU) {
      expect(productDescription(menuItem.code), menuItem.code).toBeTruthy();
    }
  });

  it('un código desconocido no tiene descripción', () => {
    expect(productDescription('producto_inexistente')).toBeNull();
  });

  it('los 9 productos conocidos tienen foto real en /menu/*.webp', () => {
    for (const menuItem of MENU) {
      const image = productImage(menuItem);
      expect(image.src, menuItem.code).toMatch(/^\/menu\/[a-z0-9-]+\.webp$/);
      // El src apunta al mismo archivo declarado en `file` (coherencia).
      expect(image.src, menuItem.code).toBe(`/menu/${image.file}`);
      // El emoji se conserva como fallback defensivo (onError → placeholder).
      expect(image.emoji, menuItem.code).not.toBe('');
    }
  });

  it('un producto nuevo (código no mapeado) cae al placeholder de su categoría', () => {
    const image = productImage({ code: 'combo_nuevo', category: 'bebida' });
    expect(image.src).toBeNull();
    expect(image.file).toBe('combo-nuevo.webp');
    expect(image.emoji).toBe('🥤');
  });
});

describe('groupByCategory', () => {
  it('agrupa conservando el orden de llegada', () => {
    const groups = groupByCategory(MENU);
    expect(groups.map((g) => g.category)).toEqual(['plato', 'bebida', 'extra']);
    expect(groups.map((g) => g.label)).toEqual(['Hamburguesas', 'Bebidas', 'Extras']);
    expect(groups[0].items).toHaveLength(4);
    expect(groups[1].items).toHaveLength(3);
    expect(groups[2].items).toHaveLength(2);
  });

  it('con lista vacía devuelve ningún grupo', () => {
    expect(groupByCategory([])).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LAS DOS HAMBURGUESAS NUEVAS (0026)
//
// `catalog.ts` NO decide precios ni nombres —eso vive en `menu_items`—, así que
// lo que se protege aquí es lo único que sí decide: que cada `code` nuevo tenga
// su copy exacto y apunte a un archivo que EXISTE y es un WebP de verdad. Una
// ruta mal escrita no da error de compilación: da un 404 silencioso y una
// tarjeta con placeholder que nadie mira hasta que un cliente lo dice.
// ═══════════════════════════════════════════════════════════════════════════

describe('0026 — catálogo presentacional de las hamburguesas nuevas', () => {
  const NUEVAS = [
    {
      code: 'hamburguesa_pina',
      descripcion: 'Carne, queso, lechuga, tomate, salsa y piña.',
      src: '/menu/hamburguesa_pina.webp',
      file: 'hamburguesa_pina.webp',
    },
    {
      code: 'hamburguesa_tocino_bbq',
      descripcion: 'Carne, queso, lechuga, tomate, salsa, tocino y BBQ.',
      src: '/menu/hamburguesa_tocinobbq.webp',
      file: 'hamburguesa_tocinobbq.webp',
    },
  ] as const;

  it('cada una tiene su descripción EXACTA', () => {
    for (const n of NUEVAS) {
      expect(productDescription(n.code), n.code).toBe(n.descripcion);
    }
  });

  it('la descripción no inventa ingredientes que nadie pidió', () => {
    for (const n of NUEVAS) {
      const d = productDescription(n.code) ?? '';
      expect(d.toLowerCase(), n.code).not.toContain('papas');
      expect(d.toLowerCase(), n.code).not.toContain('combo');
    }
  });

  it('cada una apunta a su imagen EXACTA', () => {
    for (const n of NUEVAS) {
      const img = productImage({ code: n.code, category: 'plato' });
      expect(img.src, n.code).toBe(n.src);
      expect(img.file, n.code).toBe(n.file);
    }
  });

  it('no cae al placeholder: `src` no es null', () => {
    for (const n of NUEVAS) {
      expect(productImage({ code: n.code, category: 'plato' }).src, n.code).not.toBeNull();
    }
  });

  it('los archivos EXISTEN y son WebP válidos', async () => {
    const { readFileSync, existsSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const { join } = await import('node:path');
    const publico = fileURLToPath(new URL('../../../public/menu/', import.meta.url));

    for (const n of NUEVAS) {
      const ruta = join(publico, n.file);
      expect(existsSync(ruta), n.file).toBe(true);

      // Cabecera RIFF....WEBP: los 4 primeros bytes y los 4 del offset 8.
      const cabecera = readFileSync(ruta).subarray(0, 12);
      expect(cabecera.subarray(0, 4).toString('ascii'), n.file).toBe('RIFF');
      expect(cabecera.subarray(8, 12).toString('ascii'), n.file).toBe('WEBP');
    }
  });

  it('la ruta pública coincide con el archivo real, sin renombrar nada', () => {
    for (const n of NUEVAS) {
      expect(n.src, n.code).toBe(`/menu/${n.file}`);
    }
  });

  it('los dos códigos son distintos entre sí y del extra `tocino`', () => {
    const codigos = NUEVAS.map((n) => n.code);
    expect(new Set(codigos).size).toBe(2);
    expect(codigos).not.toContain('tocino');
    // Y `tocino` sigue siendo el extra de siempre, no la hamburguesa.
    expect(productDescription('tocino')).toBe('Porción extra de tocino crocante.');
    expect(productImage({ code: 'tocino', category: 'extra' }).src).toBe('/menu/tocino.webp');
  });

  const items: MenuItem[] = [
    item('doble_o_nada', 'Doble o Nada', 'plato', 35, 2),
    item('hamburguesa_pina', 'Hamburguesa de piña', 'plato', 30, 4),
    item('hamburguesa_tocino_bbq', 'Hamburguesa de tocino BBQ', 'plato', 30, 5),
    item('tocino', 'Tocino', 'extra', 8, 9),
  ];
  const buscar = (q: string) => filterMenuItems(items, 'all', q).map((i) => i.code);

  it('el buscador las encuentra con y sin ñ, y con BBQ en cualquier caja', () => {
    // Piña, con y sin acento, en cualquier caja.
    for (const q of ['Hamburguesa de piña', 'Hamburguesa de pina', 'PIÑA', 'piña', 'pina']) {
      expect(buscar(q), q).toContain('hamburguesa_pina');
    }
    // BBQ en mayúsculas y minúsculas.
    for (const q of ['Hamburguesa de tocino BBQ', 'hamburguesa de tocino bbq', 'BBQ', 'bbq']) {
      expect(buscar(q), q).toContain('hamburguesa_tocino_bbq');
    }
  });

  /**
   * El nombre completo encuentra el producto, que es lo que esta fase promete.
   *
   * `filterMenuItems` compara por SUBCADENA (`haystack.includes(needle)`), así
   * que hoy una consulta que se salta una palabra interior —«hamburguesa piña»,
   * sin el «de»— no encuentra nada. Es un límite PREEXISTENTE, anterior a 0026:
   * «doble nada» tampoco encuentra «Doble o Nada».
   *
   * Se deja anotado aquí, pero NO se convierte en aserción: exigir que esas
   * búsquedas sigan fallando pondría en rojo a quien mejorase el emparejador a
   * tokens, que es justo lo contrario de lo que interesa. Lo que sí se fija es
   * el comportamiento deseado, y ese seguiría cumpliéndose con un emparejador
   * mejor. NO afecta al agente de WhatsApp: aquél no usa esta función — lee
   * nombres y precios con `get_menu_items` y resuelve la frase el modelo.
   */
  it('el nombre completo encuentra el producto', () => {
    expect(buscar('hamburguesa de piña')).toContain('hamburguesa_pina');
    expect(buscar('hamburguesa de tocino bbq')).toContain('hamburguesa_tocino_bbq');
    expect(buscar('doble o nada')).toContain('doble_o_nada');
  });

  it('buscar «tocino» NO devuelve solo el extra: distingue los dos productos', () => {
    const codigos = buscar('tocino');
    // Ambos contienen la palabra; lo que importa es que la hamburguesa no
    // desaparezca ni suplante al extra.
    expect(codigos).toContain('hamburguesa_tocino_bbq');
    expect(codigos).toContain('tocino');
    // Y filtrando por categoría se separan sin ambigüedad.
    expect(filterMenuItems(items, 'plato', 'tocino').map((i) => i.code)).toEqual([
      'hamburguesa_tocino_bbq',
    ]);
    expect(filterMenuItems(items, 'extra', 'tocino').map((i) => i.code)).toEqual(['tocino']);
  });

  it('no se tocó el copy ni la imagen de ningún producto anterior', () => {
    const previos: Record<string, [string, string]> = {
      la_fija: ['Hamburguesa simple de carne, queso y salsa de la casa.', '/menu/la-fija.webp'],
      doble_o_nada: ['Doble carne, doble queso. Para el que viene con hambre.', '/menu/doble-o-nada.webp'],
      hat_trick: ['Triple carne, triple queso. El pedido de los valientes.', '/menu/hat-trick.webp'],
      lomito_jackpot: ['Lomito jugoso con verduras frescas y salsa especial.', '/menu/lomito-jackpot.webp'],
      porcion_papas: ['Papas fritas doradas con sal.', '/menu/porcion-papas.webp'],
      gaseosa_2l: ['Botella de 2 litros para compartir.', '/menu/gaseosa-2l.webp'],
      gaseosa_personal: ['Botella personal bien helada.', '/menu/gaseosa-personal.webp'],
      gaseosa_pequena: ['Vaso pequeño para acompañar.', '/menu/gaseosa-peque.webp'],
    };
    for (const [code, [desc, src]] of Object.entries(previos)) {
      expect(productDescription(code), code).toBe(desc);
      expect(productImage({ code, category: 'plato' }).src, code).toBe(src);
    }
  });
});
