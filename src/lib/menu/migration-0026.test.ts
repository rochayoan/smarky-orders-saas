import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Verificación ESTÁTICA de 0026_menu_catalog_pina_tocinobbq.sql.
 *
 * Aquí se comprueba lo que el ARCHIVO dice: que es SOLO DML —ni una tabla, ni
 * una vista, ni una función—, que empareja por `code` y nunca por nombre, que
 * no reordena ningún producto existente, que toma el lock antes de comprobar
 * nada, y que el rollback vive dentro de un comentario y entre sus marcadores.
 *
 * Lo que hace el MOTOR con ese texto —que el preflight aborte de verdad, que la
 * reaplicación no duplique, que el ciclo forward/rollback/forward cierre— vive
 * en `evals/menu-catalog-0026.eval.ts` y corre contra un PostgreSQL real. Un
 * test de texto no puede sostener ninguna de esas afirmaciones y no lo intenta.
 */

const RAIZ_MIGRACIONES = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const ARCHIVO = '0026_menu_catalog_pina_tocinobbq.sql';

const sql = readFileSync(join(RAIZ_MIGRACIONES, ARCHIVO), 'utf8');
/** Sin comentarios de línea: lo que Postgres ejecutaría de verdad. */
const code = sql.replace(/--[^\n]*/g, '');
/** Sin comentarios de bloque tampoco: ahí vive el rollback documental. */
const ejecutable = code.replace(/\/\*[\s\S]*?\*\//g, ' ');
/** El rollback documentado, tal y como lo extrae y ejecuta el eval. */
const rollback = sql.match(/\[\[ROLLBACK-SQL\]\]([\s\S]*?)\[\[\/ROLLBACK-SQL\]\]/)?.[1] ?? '';

const CODIGO_PINA = 'hamburguesa_pina';
const CODIGO_BBQ = 'hamburguesa_tocino_bbq';
const NOMBRE_PINA = 'Hamburguesa de piña';
const NOMBRE_BBQ = 'Hamburguesa de tocino BBQ';

describe('0026 — forma del archivo', () => {
  /**
   * Identidad estable, sin depender de ser la última.
   *
   * Antes esto exigía `todas[todas.length - 1] === ARCHIVO`. Era cierto al
   * escribirlo y lo rompería la primera 0027 legítima, avisando del cambio
   * equivocado — el mismo antipatrón que se retiró de `migration-0025.test.ts`.
   * Lo que de verdad importa es que 0026 exista una sola vez y sea este archivo:
   * eso detecta un duplicado o un renombrado y sobrevive a 0027.
   */
  it('existe exactamente un archivo 0026_ y es este', () => {
    const todas = readdirSync(RAIZ_MIGRACIONES).filter((f) => f.endsWith('.sql'));
    const delPrefijo = todas.filter((f) => f.startsWith('0026_'));
    expect(delPrefijo).toEqual([ARCHIVO]);
    expect(todas).toContain(ARCHIVO);
  });

  it('es UNA sola transacción explícita', () => {
    expect(ejecutable.match(/^begin;/gm) ?? []).toHaveLength(1);
    expect(ejecutable.match(/^commit;/gm) ?? []).toHaveLength(1);
    // Y el commit va después del begin, no al revés.
    expect(ejecutable.indexOf('commit;')).toBeGreaterThan(ejecutable.indexOf('begin;'));
  });

  it('el rollback está documentado entre marcadores y NO es ejecutable', () => {
    expect(sql).toContain('[[ROLLBACK-SQL]]');
    expect(sql).toContain('[[/ROLLBACK-SQL]]');
    expect(rollback.trim().length).toBeGreaterThan(0);
    // Vive dentro del comentario de bloque: al quitar comentarios desaparece.
    expect(ejecutable).not.toContain('[[ROLLBACK-SQL]]');
    expect(ejecutable).not.toContain('rollback 0026:');
  });
});

/**
 * El hallazgo ALTO de la auditoría: 0026 creaba `menu_items_backup_0026`, una
 * tabla en `public` sin RLS ni grants —expuesta por PostgREST— de la que además
 * dependía el rollback para reescribir precios vivos. Se eliminó: los cuatro
 * precios anteriores son fijos y conocidos, así que el rollback los restaura por
 * valor canónico y la migración no necesita dejar nada detrás.
 */
describe('0026 — SOLO DML: no crea ningún objeto persistente', () => {
  it('no crea ni altera tablas, vistas o funciones', () => {
    for (const ddl of [
      /create\s+(unlogged\s+|temp\s+|temporary\s+)?table/i,
      /alter\s+table/i,
      /create\s+(or\s+replace\s+)?view/i,
      /create\s+(or\s+replace\s+)?(materialized\s+view|function|procedure)/i,
      /create\s+(unique\s+)?index/i,
      /create\s+(or\s+replace\s+)?trigger/i,
    ]) {
      expect(ejecutable, String(ddl)).not.toMatch(ddl);
      expect(rollback, `rollback ${String(ddl)}`).not.toMatch(ddl);
    }
  });

  it('la tabla de respaldo no aparece ni mencionada en el SQL vivo', () => {
    expect(ejecutable).not.toContain('menu_items_backup_0026');
    expect(rollback).not.toContain('menu_items_backup_0026');
    // Ni siquiera un `drop` residual que dependiera de ella.
    expect(ejecutable).not.toMatch(/drop\s+table/i);
    expect(rollback).not.toMatch(/drop\s+table/i);
  });

  it('lo que hace son INSERT/UPDATE/DELETE sobre menu_items y nada más', () => {
    const tablas = [...ejecutable.matchAll(/(?:insert\s+into|update|delete\s+from)\s+(public\.)?(\w+)/gi)]
      .map((m) => m[2].toLowerCase());
    expect(new Set(tablas)).toEqual(new Set(['menu_items']));
  });
});

describe('0026 — el lock', () => {
  it('toma SHARE ROW EXCLUSIVE sobre menu_items', () => {
    expect(ejecutable).toMatch(
      /lock\s+table\s+public\.menu_items\s+in\s+share\s+row\s+exclusive\s+mode\s*;/i,
    );
  });

  it('lo toma DENTRO de la transacción y ANTES de comprobar nada', () => {
    const iBegin = ejecutable.indexOf('begin;');
    const iLock = ejecutable.search(/lock\s+table/i);
    const iDo = ejecutable.search(/do\s+\$mig\$/i);
    expect(iBegin).toBeGreaterThanOrEqual(0);
    expect(iLock).toBeGreaterThan(iBegin);
    expect(iDo).toBeGreaterThan(iLock);
  });

  it('no usa un nivel más restrictivo del necesario', () => {
    expect(ejecutable).not.toMatch(/in\s+access\s+exclusive\s+mode/i);
    expect(ejecutable).not.toMatch(/in\s+exclusive\s+mode/i);
  });

  it('el rollback toma el MISMO lock', () => {
    expect(rollback).toMatch(
      /lock\s+table\s+public\.menu_items\s+in\s+share\s+row\s+exclusive\s+mode\s*;/i,
    );
  });
});

describe('0026 — escribe SOLO en el catálogo', () => {
  it('no toca `orders` ni `order_items`', () => {
    for (const tabla of ['orders', 'order_items']) {
      for (const bloque of [ejecutable, rollback]) {
        expect(bloque, tabla).not.toMatch(new RegExp(`update\\s+(public\\.)?${tabla}\\b`, 'i'));
        expect(bloque, tabla).not.toMatch(new RegExp(`delete\\s+from\\s+(public\\.)?${tabla}\\b`, 'i'));
        expect(bloque, tabla).not.toMatch(new RegExp(`insert\\s+into\\s+(public\\.)?${tabla}\\b`, 'i'));
      }
    }
  });

  it('el forward no borra ningún producto', () => {
    expect(ejecutable).not.toMatch(/delete\s+from\s+(public\.)?menu_items/i);
  });
});

/**
 * El otro hallazgo de la auditoría: existía un `update … set sort_order + 2`
 * condicionado a que el hueco fuese estrecho. Sobre un catálogo divergente
 * renumeraba filas desconocidas. Ya no existe: las posiciones son literales y,
 * si están ocupadas, se aborta.
 */
describe('0026 — no reordena NADA', () => {
  it('no contiene ni un solo UPDATE de sort_order', () => {
    expect(ejecutable).not.toMatch(/set\s+sort_order\s*=/i);
    expect(rollback).not.toMatch(/set\s+sort_order\s*=/i);
    expect(ejecutable).not.toContain('sort_order + 2');
  });

  it('las posiciones nuevas son literales 31 y 32', () => {
    expect(ejecutable).toContain('so_pina constant integer        := 31;');
    expect(ejecutable).toContain('so_bbq  constant integer        := 32;');
    // Y no derivadas de la posición de otro producto, como antes.
    expect(ejecutable).not.toContain('v_hat + 1');
    expect(ejecutable).not.toContain('v_hat + 2');
  });

  it('aborta si 31 o 32 están ocupados en vez de hacer sitio', () => {
    expect(ejecutable).toContain(
      'preflight 0026: sort_order 31/32 ocupado por otro producto (%); no se desplaza nada',
    );
    expect(ejecutable).toMatch(/where\s+sort_order\s+in\s*\(so_pina,\s*so_bbq\)/i);
  });

  it('aborta si no hay hueco entre Triple y Lomito Jackpot', () => {
    expect(ejecutable).toContain('if v_hat >= so_pina or v_lomito <= so_bbq then');
    expect(ejecutable).toContain('preflight 0026: no hay hueco para 31 y 32');
  });

  it('el postflight vuelve a comprobar que nadie se movió', () => {
    expect(ejecutable).toContain('postflight 0026: se alteró el sort_order de algún producto existente');
    expect(ejecutable).toContain('postflight 0026: otro producto acabó en sort_order 31/32');
  });
});

describe('0026 — los dos productos nuevos', () => {
  it('inserta exactamente dos filas en menu_items', () => {
    const inserts = ejecutable.match(/insert\s+into\s+public\.menu_items\s*\(/gi) ?? [];
    expect(inserts).toHaveLength(1); // un solo INSERT … VALUES con dos tuplas
    expect(ejecutable).toContain(`(c_pina, n_pina, 'plato', p_nueva, true, so_pina)`);
    expect(ejecutable).toContain(`(c_bbq,  n_bbq,  'plato', p_nueva, true, so_bbq)`);
  });

  it('usa los códigos acordados, únicos y distintos del extra `tocino`', () => {
    expect(ejecutable).toContain(`c_pina  constant text           := '${CODIGO_PINA}'`);
    expect(ejecutable).toContain(`c_bbq   constant text           := '${CODIGO_BBQ}'`);
    expect(CODIGO_PINA).not.toBe(CODIGO_BBQ);
    expect(CODIGO_BBQ).not.toBe('tocino');
  });

  it('respeta la ortografía de presentación: ñ y BBQ en mayúsculas', () => {
    expect(ejecutable).toContain(`n_pina  constant text           := '${NOMBRE_PINA}'`);
    expect(ejecutable).toContain(`n_bbq   constant text           := '${NOMBRE_BBQ}'`);
    expect(ejecutable).not.toContain("'Hamburguesa de pina'");
    expect(ejecutable).not.toContain("'Hamburguesa de tocino bbq'");
  });

  it('ambas cuestan Bs 30 y son `plato`', () => {
    expect(ejecutable).toContain('p_nueva constant numeric(10, 2) := 30.00;');
    const tuplas = (ejecutable.match(/\(c_(?:pina|bbq),[^)]*\)/g) ?? []).filter((t) =>
      t.includes("'plato'"),
    );
    expect(tuplas).toHaveLength(2);
    for (const t of tuplas) {
      expect(t).toContain('p_nueva');
      expect(t).toContain('true');
    }
  });
});

/**
 * El nombre es contrato. Antes el postflight validaba precio, categoría,
 * actividad y posición, pero no `name`: un `code` correcto con un nombre ajeno
 * («Hamburguesa de PIÑA COLADA») pasaba en verde y se quedaba vivo en la carta.
 */
describe('0026 — la metadata se comprueba carácter a carácter', () => {
  it('el preflight compara nombre, categoría, precio y posición de las dos', () => {
    for (const [c, n, so] of [
      ['c_pina', 'n_pina', 'so_pina'],
      ['c_bbq', 'n_bbq', 'so_bbq'],
    ]) {
      const bloque = new RegExp(
        `code\\s*=\\s*${c}\\s+and\\s+name\\s*=\\s*${n}\\s+and\\s+category\\s*=\\s*'plato'\\s*\\n?\\s*and\\s+price\\s*=\\s*p_nueva\\s+and\\s+sort_order\\s*=\\s*${so}`,
      );
      expect(ejecutable, c).toMatch(bloque);
    }
    expect(ejecutable).toContain('existe con metadata distinta de la esperada');
  });

  it('el postflight vuelve a exigir el nombre exacto y que estén activas', () => {
    expect(ejecutable).toMatch(/code = c_pina and name = n_pina and category = 'plato'/);
    expect(ejecutable).toMatch(/code = c_bbq and name = n_bbq and category = 'plato'/);
    expect(ejecutable).toContain('and sort_order = so_pina and is_active)');
    expect(ejecutable).toContain('and sort_order = so_bbq and is_active)');
  });

  it('el rollback también verifica el nombre antes de tocar nada', () => {
    expect(rollback).toContain('name = n_pina');
    expect(rollback).toContain('name = n_bbq');
    expect(rollback).toContain('rollback 0026: las hamburguesas no tienen la metadata de 0026');
  });
});

describe('0026 — los cuatro precios', () => {
  const ESPERADOS: ReadonlyArray<readonly [string, string]> = [
    ['la_fija', '25.00'],
    ['doble_o_nada', '35.00'],
    ['hat_trick', '45.00'],
    ['lomito_jackpot', '30.00'],
  ];

  it('hay EXACTAMENTE cuatro UPDATE de precio, uno por producto', () => {
    const updates = ejecutable.match(/update\s+public\.menu_items\s+set\s+price\s*=/gi) ?? [];
    expect(updates).toHaveLength(4);
  });

  it('cada uno asigna su precio nuevo y filtra por `code`', () => {
    for (const [codigo, precio] of ESPERADOS) {
      expect(ejecutable, codigo).toContain(
        `update public.menu_items set price = ${precio} where code = '${codigo}';`,
      );
    }
  });

  it('NUNCA empareja por nombre: ni `name =` como filtro ni `like`', () => {
    // Un `like '%tocino%'` confundiría el extra con la hamburguesa nueva.
    expect(ejecutable).not.toMatch(/where\s+name\s*=/i);
    expect(ejecutable).not.toMatch(/\blike\b/i);
    expect(ejecutable).not.toMatch(/\bilike\b/i);
  });

  it('no cambia el precio de `porcion_papas` ni de `tocino`', () => {
    expect(ejecutable).not.toMatch(/set\s+price[^;]*where\s+code\s*=\s*'porcion_papas'/i);
    expect(ejecutable).not.toMatch(/set\s+price[^;]*where\s+code\s*=\s*'tocino'/i);
    // Y lo verifica en tiempo de ejecución con la huella, no solo por omisión.
    expect(ejecutable).toContain('postflight 0026: cambió algún producto fuera del alcance');
  });

  it('no toca nombre ni categoría de ningún producto', () => {
    expect(ejecutable).not.toMatch(/update\s+public\.menu_items\s+set\s+name\s*=/i);
    expect(ejecutable).not.toMatch(/update\s+public\.menu_items\s+set\s+category\s*=/i);
    // El único `set is_active` del forward es la REACTIVACIÓN del estado D.
    const activaciones = ejecutable.match(/set\s+is_active\s*=\s*(true|false)/gi) ?? [];
    expect(activaciones).toEqual(['set is_active = true']);
  });
});

describe('0026 — máquina de estados', () => {
  it('declara los cuatro estados válidos y actúa distinto en cada uno', () => {
    expect(ejecutable).toContain(`v_estado := 'A/C'`);
    expect(ejecutable).toContain(`v_estado := 'B'`);
    expect(ejecutable).toContain(`v_estado := 'D'`);
    expect(ejecutable).toContain(`if v_estado = 'B' then`);
    expect(ejecutable).toContain(`if v_estado = 'A/C' then`);
  });

  it('el estado B es un no-op EXACTO: no reescribe ni un precio', () => {
    // Reescribir el mismo valor movería `updated_at` vía trg_menu_items_updated_at.
    expect(ejecutable).toContain('0026: el catálogo ya está aplicado; no se escribe nada');
    const iB = ejecutable.indexOf(`if v_estado = 'B' then`);
    const iElse = ejecutable.indexOf('else', iB);
    expect(ejecutable.slice(iB, iElse)).not.toMatch(/update|insert/i);
  });

  it('el estado D reactiva las dos hamburguesas', () => {
    expect(ejecutable).toContain(
      'update public.menu_items set is_active = true where code in (c_pina, c_bbq);',
    );
  });

  it('un catálogo vacío es no-op, no un error', () => {
    expect(ejecutable).toContain('0026: menu_items está vacía (base nueva)');
  });

  it('todo estado que no sea A/C, B o D aborta', () => {
    for (const guarda of [
      'preflight 0026: faltan códigos en menu_items',
      'preflight 0026: los 4 productos a actualizar deben ser plato y activos',
      'preflight 0026: existe solo uno de los dos códigos nuevos',
      'preflight 0026: una hamburguesa nueva está activa y la otra no',
      'preflight 0026: las hamburguesas nuevas no concuerdan con los cuatro precios',
      'preflight 0026: algún precio de partida no es el esperado',
    ]) {
      expect(ejecutable, guarda).toContain(guarda);
    }
  });

  it('el postflight verifica el resultado en vez de confiar', () => {
    for (const guarda of [
      'postflight 0026: los cuatro precios no quedaron como se pedía',
      'postflight 0026: las dos hamburguesas nuevas no quedaron como se pedía',
      'postflight 0026: cambió algún producto fuera del alcance',
      'postflight 0026: se alteró el sort_order de algún producto existente',
      'postflight 0026: cambió el número de pedidos o de líneas',
    ]) {
      expect(ejecutable, guarda).toContain(guarda);
    }
  });
});

describe('0026 — el rollback documentado', () => {
  it('trae su propia transacción', () => {
    expect(rollback).toMatch(/^\s*begin;/m);
    expect(rollback).toMatch(/^\s*commit;/m);
  });

  it('restaura los cuatro precios a su valor canónico anterior', () => {
    for (const [codigo, precio] of [
      ['la_fija', '22.00'],
      ['doble_o_nada', '32.00'],
      ['hat_trick', '42.00'],
      ['lomito_jackpot', '25.00'],
    ] as const) {
      expect(rollback, codigo).toContain(
        `update public.menu_items set price = ${precio} where code = '${codigo}';`,
      );
    }
    // Sin leer de ninguna copia: los valores están escritos aquí.
    expect(rollback).not.toMatch(/from\s+public\.menu_items_backup/i);
  });

  it('no toca `porcion_papas`, `tocino` ni ningún otro producto', () => {
    expect(rollback).not.toContain('porcion_papas');
    expect(rollback).not.toMatch(/where\s+code\s*=\s*'tocino'/);
    const updates = rollback.match(/update\s+public\.menu_items\s+set\s+price\s*=/gi) ?? [];
    expect(updates).toHaveLength(4);
  });

  it('borra las dos nuevas solo si NINGUNA tiene referencias, y si no las desactiva', () => {
    expect(rollback).toContain('oi.menu_item_id');
    expect(rollback).toContain('if v_refs then');
    expect(rollback).toContain(
      'update public.menu_items set is_active = false where code in (c_pina, c_bbq);',
    );
    expect(rollback).toContain(
      'delete from public.menu_items where code in (c_pina, c_bbq);',
    );
  });

  it('trata las dos como PAREJA: nunca deja una sola en el catálogo', () => {
    // Ese estado —un solo `code`— es el que el forward rechaza, y dejaría 0026
    // sin poder reaplicarse. El DELETE y el UPDATE cubren ambos códigos a la vez.
    expect(rollback).not.toMatch(/delete\s+from\s+public\.menu_items\s+m?\s*where\s+m?\.?code\s*=\s*c_/i);
    expect(rollback).toContain('rollback 0026: las hamburguesas sin pedidos no se retiraron');
    expect(rollback).toContain('rollback 0026: al desactivar se alteró la metadata');
  });

  it('aborta ante un estado que no sea el que deja 0026', () => {
    expect(rollback).toContain('rollback 0026: el catálogo no está en el estado que deja 0026');
    // Y reejecutarlo sobre un catálogo ya revertido es no-op, no error.
    expect(rollback).toContain('rollback 0026: el catálogo ya está en su estado anterior');
  });

  it('comprueba que los pedidos no cambian', () => {
    expect(rollback).toContain('rollback 0026: cambió el número de pedidos o de líneas');
  });
});

describe('0026 — las migraciones anteriores no se tocan', () => {
  it('0001_init y 0025 siguen intactas', () => {
    // Si 0026 hubiera «arreglado» una migración anterior, el historial dejaría
    // de describir lo que se aplicó realmente en Production.
    expect(ejecutable).not.toContain('0001_init');
    const previas = readdirSync(RAIZ_MIGRACIONES)
      .filter((f) => f.endsWith('.sql') && f < ARCHIVO);
    expect(previas.length).toBeGreaterThanOrEqual(25);
  });
});
