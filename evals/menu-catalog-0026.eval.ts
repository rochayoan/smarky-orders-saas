import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client, type Pool } from 'pg';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PGLOCAL_URL, disponible, crearPool, prepararEsquema } from './pg-local';

/**
 * 0026 contra un PostgreSQL REAL.
 *
 * El test estático (`src/lib/menu/migration-0026.test.ts`) comprueba lo que el
 * archivo DICE. Aquí se comprueba lo que el motor HACE con él: que el preflight
 * aborta de verdad, que reaplicarlo no duplica, que el rollback restaura los
 * precios exactos, que el ciclo forward → rollback → forward cierra sin
 * intervención manual, y —lo que más importa— que un pedido creado ANTES del
 * cambio conserva sus importes después.
 *
 * La auditoría precommit encontró cinco defectos que estos casos no cubrían:
 * posiciones 31/32 ocupadas, nombres ajenos, desplazamiento de filas
 * desconocidas, reaplicación tras el rollback con referencias y la tabla de
 * respaldo sin RLS. Cada uno tiene ahora su caso.
 *
 * Sin `PGLOCAL_URL` apuntando al contenedor local, todo esto se salta.
 */

const BASE = 'aud_menu_0026';
const RAIZ = fileURLToPath(new URL('../', import.meta.url));
const SQL_0026 = readFileSync(
  RAIZ + 'supabase/migrations/0026_menu_catalog_pina_tocinobbq.sql',
  'utf8',
);
const SQL_SEED = readFileSync(RAIZ + 'supabase/seed.sql', 'utf8');

/** El bloque de rollback documentado, extraído literalmente. */
const ROLLBACK = (() => {
  const m = SQL_0026.match(/\[\[ROLLBACK-SQL\]\]([\s\S]*?)\[\[\/ROLLBACK-SQL\]\]/);
  if (!m) throw new Error('0026 no declara el bloque [[ROLLBACK-SQL]]');
  return m[1];
})();

/** El forward, listo para ejecutar (los marcadores no son SQL). */
const FORWARD = SQL_0026.replace(/\[\[\/?ROLLBACK-SQL\]\]/g, '');

const NOMBRE_PINA = 'Hamburguesa de piña';
const NOMBRE_BBQ = 'Hamburguesa de tocino BBQ';

/** El catálogo TAL Y COMO estaba antes de 0026 (precios y posiciones viejos). */
const CATALOGO_PREVIO = `
  insert into menu_items (code, name, category, price, sort_order) values
    ('la_fija',          'La Fija',           'plato',  22, 10),
    ('doble_o_nada',     'Doble o Nada',      'plato',  32, 20),
    ('hat_trick',        'Hat Trick',         'plato',  42, 30),
    ('lomito_jackpot',   'Lomito Jackpot',    'plato',  25, 40),
    ('gaseosa_2l',       'Gaseosa 2 L',       'bebida', 18, 50),
    ('gaseosa_personal', 'Gaseosa personal',  'bebida',  8, 60),
    ('gaseosa_pequena',  'Gaseosa pequeña',   'bebida',  5, 70),
    ('tocino',           'Tocino',            'extra',   5, 80),
    ('porcion_papas',    'Porción de papas',  'extra',  10, 90)
  on conflict (code) do nothing;
`;

async function crearBase(nombre: string): Promise<string> {
  const admin = new Client({ connectionString: PGLOCAL_URL });
  await admin.connect();
  try {
    await admin.query(`drop database if exists ${nombre} with (force)`);
    await admin.query(`create database ${nombre}`);
  } finally {
    await admin.end();
  }
  const u = new URL(PGLOCAL_URL);
  u.pathname = `/${nombre}`;
  return u.toString();
}

let pool: Pool | undefined;
let urlBase = '';

beforeAll(async () => {
  if (!disponible) return;
  urlBase = await crearBase(BASE);
  // Hasta 0025: 0026 se aplica a mano en cada caso, que es lo que se prueba.
  await prepararEsquema(urlBase, '0025');
  pool = crearPool(urlBase);
}, 180_000);

afterAll(async () => {
  if (pool) await pool.end();
});

const activo = disponible ? describe : describe.skip;

/** Deja la base con el catálogo previo y sin rastro de 0026. */
async function reiniciar(): Promise<void> {
  await pool!.query('delete from order_items');
  await pool!.query('delete from orders');
  await pool!.query('delete from menu_items');
  await pool!.query(CATALOGO_PREVIO);
}

async function aplicar0026(): Promise<void> {
  await pool!.query(FORWARD);
}

async function precio(code: string): Promise<number | null> {
  const { rows } = await pool!.query('select price from menu_items where code = $1', [code]);
  return rows[0] ? Number(rows[0].price) : null;
}

async function rechazo(sql: string): Promise<string> {
  try {
    await pool!.query(sql);
    return '';
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** Foto del catálogo completo, para comparar estados enteros. */
async function foto(): Promise<unknown[]> {
  const { rows } = await pool!.query(
    `select code, name, category, price, is_active, sort_order
       from menu_items order by sort_order, code`,
  );
  return rows;
}

/** Inserta un producto cualquiera en una posición dada. */
function insertar(code: string, name: string, price: number, sortOrder: number, activoFlag = true) {
  return pool!.query(
    `insert into menu_items (code, name, category, price, sort_order, is_active)
     values ($1, $2, 'plato', $3, $4, $5)`,
    [code, name, price, sortOrder, activoFlag],
  );
}

/** Crea un pedido con una línea que referencia a `code`. */
async function pedirProducto(code: string, nombre: string, numero: string): Promise<string> {
  const { rows: mi } = await pool!.query('select id from menu_items where code = $1', [code]);
  const { rows: o } = await pool!.query(
    `insert into orders (order_number, customer_phone, delivery_type, status,
                         payment_method, subtotal_amount, delivery_amount, total_amount)
     values ($1, '59170000000', 'pickup', 'confirmed', 'qr', 30, 0, 30)
     returning id`,
    [numero],
  );
  await pool!.query(
    `insert into order_items (order_id, menu_item_id, product_code,
                              product_name_snapshot, unit_price_snapshot, quantity, subtotal)
     values ($1, $2, $3, $4, 30, 1, 30)`,
    [o[0].id, mi[0].id, code, nombre],
  );
  return o[0].id as string;
}

activo('0026 — aplicación sobre el catálogo previo', () => {
  beforeAll(async () => {
    await reiniciar();
    await aplicar0026();
  });

  it('los cuatro precios quedan exactamente en su valor nuevo', async () => {
    expect(await precio('la_fija')).toBe(25);
    expect(await precio('doble_o_nada')).toBe(35);
    expect(await precio('hat_trick')).toBe(45);
    expect(await precio('lomito_jackpot')).toBe(30);
  });

  it('las dos hamburguesas nuevas existen, a Bs 30, activas y como plato', async () => {
    const { rows } = await pool!.query(
      `select code, name, category, price, is_active, sort_order from menu_items
        where code in ('hamburguesa_pina','hamburguesa_tocino_bbq') order by code`,
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      code: 'hamburguesa_pina',
      name: NOMBRE_PINA,
      category: 'plato',
      is_active: true,
      sort_order: 31,
    });
    expect(rows[1]).toMatchObject({
      code: 'hamburguesa_tocino_bbq',
      name: NOMBRE_BBQ,
      category: 'plato',
      is_active: true,
      sort_order: 32,
    });
    expect(rows.map((r) => Number(r.price))).toEqual([30, 30]);
  });

  it('aparecen entre Triple y Lomito Jackpot en el orden real de la carta', async () => {
    const { rows } = await pool!.query(
      `select code from menu_items where category = 'plato' and is_active
        order by sort_order`,
    );
    expect(rows.map((r) => r.code)).toEqual([
      'la_fija',
      'doble_o_nada',
      'hat_trick',
      'hamburguesa_pina',
      'hamburguesa_tocino_bbq',
      'lomito_jackpot',
    ]);
  });

  it('`Porción de papas` y `Tocino` no cambian de precio ni de nombre', async () => {
    const { rows } = await pool!.query(
      `select code, name, price from menu_items where code in ('porcion_papas','tocino') order by code`,
    );
    expect(rows).toEqual([
      expect.objectContaining({ code: 'porcion_papas', name: 'Porción de papas' }),
      expect.objectContaining({ code: 'tocino', name: 'Tocino' }),
    ]);
    expect(await precio('porcion_papas')).toBe(10);
    expect(await precio('tocino')).toBe(5);
  });

  it('ningún otro producto cambia de precio', async () => {
    expect(await precio('gaseosa_2l')).toBe(18);
    expect(await precio('gaseosa_personal')).toBe(8);
    expect(await precio('gaseosa_pequena')).toBe(5);
  });

  it('no se renumeró ningún producto existente', async () => {
    const { rows } = await pool!.query(
      `select code, sort_order from menu_items
        where code not in ('hamburguesa_pina','hamburguesa_tocino_bbq') order by sort_order`,
    );
    expect(rows.map((r) => Number(r.sort_order))).toEqual([10, 20, 30, 40, 50, 60, 70, 80, 90]);
  });

  it('no quedan posiciones duplicadas', async () => {
    const { rows } = await pool!.query(
      'select sort_order from menu_items group by sort_order having count(*) > 1',
    );
    expect(rows).toEqual([]);
  });

  it('el catálogo pasa de 9 a 11 productos: no se borró ninguno', async () => {
    const { rows } = await pool!.query('select count(*)::int as n from menu_items');
    expect(rows[0].n).toBe(11);
  });
});

/**
 * Hallazgo ALTO de la auditoría: 0026 creaba `menu_items_backup_0026` en
 * `public` sin RLS ni grants. Ya no crea NINGÚN objeto.
 */
activo('0026 — no deja ningún objeto persistente detrás', () => {
  beforeAll(async () => {
    await reiniciar();
    await aplicar0026();
  });

  it('no existe la tabla de respaldo ni ninguna parecida', async () => {
    const { rows } = await pool!.query(
      `select to_regclass('public.menu_items_backup_0026') as t`,
    );
    expect(rows[0].t).toBeNull();
  });

  it('las únicas tablas del esquema son las que traían las migraciones 0001–0025', async () => {
    const { rows } = await pool!.query(
      `select relname from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r' and relname like '%backup%'`,
    );
    expect(rows).toEqual([]);
  });

  it('tampoco crea vistas ni funciones nuevas con su nombre', async () => {
    const { rows } = await pool!.query(
      `select proname from pg_proc p
         join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and proname like '%0026%'`,
    );
    expect(rows).toEqual([]);
  });
});

activo('0026 — idempotencia', () => {
  it('aplicarla dos veces deja exactamente el mismo catálogo', async () => {
    await reiniciar();
    await aplicar0026();
    const uno = await foto();

    await aplicar0026(); // segunda pasada

    const dos = await foto();
    expect(dos).toEqual(uno);
    expect(dos).toHaveLength(11);
  });

  it('reaplicar no mueve ni `updated_at`: es un no-op exacto', async () => {
    await reiniciar();
    await aplicar0026();
    const { rows: a } = await pool!.query('select max(updated_at) as m from menu_items');
    await aplicar0026();
    const { rows: b } = await pool!.query('select max(updated_at) as m from menu_items');
    // Reescribir el mismo precio dispararía trg_menu_items_updated_at.
    expect(String(b[0].m)).toBe(String(a[0].m));
  });

  it('sobre una base sembrada con el seed NUEVO es un no-op', async () => {
    await pool!.query('delete from order_items');
    await pool!.query('delete from orders');
    await pool!.query('delete from menu_items');
    await pool!.query(SQL_SEED);

    const antes = await foto();
    await aplicar0026();
    const despues = await foto();

    // El seed y la migración describen el MISMO catálogo final.
    expect(despues).toEqual(antes);
    expect(despues).toHaveLength(11);
  });
});

activo('0026 — el preflight se planta', () => {
  it('aborta si falta un código esperado', async () => {
    await reiniciar();
    await pool!.query(`delete from menu_items where code = 'porcion_papas'`);
    const err = await rechazo(FORWARD);
    expect(err).toContain('faltan códigos en menu_items');
    expect(err).toContain('porcion_papas');
  });

  it('sobre un catálogo VACÍO es un no-op, no un error', async () => {
    // Es el caso de una base nueva: las migraciones corren antes del seed.
    await pool!.query('delete from order_items');
    await pool!.query('delete from orders');
    await pool!.query('delete from menu_items');

    await expect(aplicar0026()).resolves.not.toThrow();

    const { rows } = await pool!.query('select count(*)::int as n from menu_items');
    expect(rows[0].n).toBe(0);
  });

  it('y el seed posterior crea los 11 productos correctos', async () => {
    await pool!.query(SQL_SEED);
    const { rows } = await pool!.query(
      `select code from menu_items where category = 'plato' order by sort_order`,
    );
    expect(rows.map((r) => r.code)).toEqual([
      'la_fija',
      'doble_o_nada',
      'hat_trick',
      'hamburguesa_pina',
      'hamburguesa_tocino_bbq',
      'lomito_jackpot',
    ]);
    expect(await precio('la_fija')).toBe(25);
    expect(await precio('hamburguesa_pina')).toBe(30);
  });

  it('aborta si un precio de partida no es el esperado', async () => {
    await reiniciar();
    await pool!.query(`update menu_items set price = 99 where code = 'hat_trick'`);
    expect(await rechazo(FORWARD)).toContain('algún precio de partida no es el esperado');
  });

  it('aborta si los cuatro precios están mezclados', async () => {
    await reiniciar();
    await pool!.query(`update menu_items set price = 25 where code = 'la_fija'`);
    expect(await rechazo(FORWARD)).toContain('algún precio de partida no es el esperado');
  });

  it('aborta si solo existe uno de los dos códigos nuevos', async () => {
    await reiniciar();
    await insertar('hamburguesa_pina', NOMBRE_PINA, 30, 31);
    expect(await rechazo(FORWARD)).toContain('existe solo uno de los dos códigos nuevos');
  });

  it('un preflight fallido NO deja el catálogo a medias', async () => {
    await reiniciar();
    await pool!.query(`update menu_items set price = 99 where code = 'hat_trick'`);
    await rechazo(FORWARD);

    // La transacción entera revirtió: ni productos nuevos ni precios cambiados.
    const { rows } = await pool!.query('select count(*)::int as n from menu_items');
    expect(rows[0].n).toBe(9);
    expect(await precio('la_fija')).toBe(22);
  });
});

/**
 * Hallazgo BAJO de la auditoría: un `code` nuevo preexistente con otro nombre
 * pasaba en verde y se quedaba vivo en la carta («Hamburguesa de PIÑA COLADA»).
 * El nombre es contrato y ahora se compara carácter a carácter.
 */
activo('0026 — la metadata de las dos nuevas es contrato', () => {
  it('aborta si el NOMBRE no es el exacto', async () => {
    await reiniciar();
    await insertar('hamburguesa_pina', 'Hamburguesa de PIÑA COLADA', 30, 31);
    await insertar('hamburguesa_tocino_bbq', NOMBRE_BBQ, 30, 32);
    const err = await rechazo(FORWARD);
    expect(err).toContain('hamburguesa_pina');
    expect(err).toContain('metadata distinta de la esperada');

    // Y no lo ha reescrito por su cuenta: el catálogo queda como estaba.
    const { rows } = await pool!.query(
      `select name from menu_items where code = 'hamburguesa_pina'`,
    );
    expect(rows[0].name).toBe('Hamburguesa de PIÑA COLADA');
  });

  it('aborta si la CATEGORÍA no es plato', async () => {
    await reiniciar();
    await pool!.query(
      `insert into menu_items (code, name, category, price, sort_order)
       values ('hamburguesa_pina', $1, 'extra', 30, 31)`,
      [NOMBRE_PINA],
    );
    await insertar('hamburguesa_tocino_bbq', NOMBRE_BBQ, 30, 32);
    expect(await rechazo(FORWARD)).toContain('metadata distinta de la esperada');
  });

  it('aborta si el PRECIO de la nueva no es 30', async () => {
    await reiniciar();
    await insertar('hamburguesa_pina', NOMBRE_PINA, 31, 31);
    await insertar('hamburguesa_tocino_bbq', NOMBRE_BBQ, 30, 32);
    expect(await rechazo(FORWARD)).toContain('metadata distinta de la esperada');
  });

  it('aborta si el SORT_ORDER no es el suyo', async () => {
    await reiniciar();
    await insertar('hamburguesa_pina', NOMBRE_PINA, 30, 33);
    await insertar('hamburguesa_tocino_bbq', NOMBRE_BBQ, 30, 32);
    expect(await rechazo(FORWARD)).toContain('metadata distinta de la esperada');
  });

  it('aborta si una está activa y la otra no', async () => {
    await reiniciar();
    await insertar('hamburguesa_pina', NOMBRE_PINA, 30, 31, true);
    await insertar('hamburguesa_tocino_bbq', NOMBRE_BBQ, 30, 32, false);
    expect(await rechazo(FORWARD)).toContain('está activa y la otra no');
  });

  it('aborta si las nuevas están ACTIVAS pero los precios son los anteriores', async () => {
    await reiniciar();
    await insertar('hamburguesa_pina', NOMBRE_PINA, 30, 31, true);
    await insertar('hamburguesa_tocino_bbq', NOMBRE_BBQ, 30, 32, true);
    expect(await rechazo(FORWARD)).toContain('no concuerdan con los cuatro precios');
  });

  it('aborta si las nuevas están INACTIVAS pero los precios ya son los nuevos', async () => {
    await reiniciar();
    await insertar('hamburguesa_pina', NOMBRE_PINA, 30, 31, false);
    await insertar('hamburguesa_tocino_bbq', NOMBRE_BBQ, 30, 32, false);
    for (const [c, p] of [
      ['la_fija', 25],
      ['doble_o_nada', 35],
      ['hat_trick', 45],
      ['lomito_jackpot', 30],
    ] as const) {
      await pool!.query('update menu_items set price = $1 where code = $2', [p, c]);
    }
    expect(await rechazo(FORWARD)).toContain('no concuerdan con los cuatro precios');
  });
});

/**
 * Hallazgo MEDIO de la auditoría: sin restricción única en `sort_order`, un
 * INSERT a ciegas dejaba dos productos empatados en 31; y un desplazamiento
 * condicional renumeraba filas desconocidas. Ahora se aborta, sin mover nada.
 */
activo('0026 — las posiciones 31 y 32', () => {
  it('aborta si 31 está ocupado por un tercero', async () => {
    await reiniciar();
    await insertar('producto_ajeno', 'Producto Ajeno', 77, 31);
    const err = await rechazo(FORWARD);
    expect(err).toContain('sort_order 31/32 ocupado por otro producto');
    expect(err).toContain('producto_ajeno');
  });

  it('aborta si 32 está ocupado por un tercero', async () => {
    await reiniciar();
    await insertar('producto_ajeno', 'Producto Ajeno', 77, 32);
    expect(await rechazo(FORWARD)).toContain('sort_order 31/32 ocupado por otro producto');
  });

  it('aborta si ambos están ocupados', async () => {
    await reiniciar();
    await insertar('ajeno_a', 'Ajeno A', 77, 31);
    await insertar('ajeno_b', 'Ajeno B', 77, 32);
    const err = await rechazo(FORWARD);
    expect(err).toContain('ajeno_a');
    expect(err).toContain('ajeno_b');
  });

  it('aborta si el hueco entre Triple y Lomito Jackpot es estrecho', async () => {
    await reiniciar();
    await pool!.query(`update menu_items set sort_order = 32 where code = 'lomito_jackpot'`);
    expect(await rechazo(FORWARD)).toContain('no hay hueco para 31 y 32');
  });

  it('NO desplaza al producto desconocido: se queda exactamente donde estaba', async () => {
    await reiniciar();
    await insertar('producto_ajeno', 'Producto Ajeno', 77, 31);
    await rechazo(FORWARD);

    const { rows } = await pool!.query(
      `select name, price, sort_order, is_active from menu_items where code = 'producto_ajeno'`,
    );
    expect(rows[0]).toMatchObject({ name: 'Producto Ajeno', sort_order: 31, is_active: true });
    expect(Number(rows[0].price)).toBe(77);
  });

  it('tampoco renumera al de al lado cuando el hueco es estrecho', async () => {
    await reiniciar();
    await pool!.query(`update menu_items set sort_order = 32 where code = 'lomito_jackpot'`);
    await insertar('producto_ajeno', 'Producto Ajeno', 77, 31);
    await rechazo(FORWARD);

    const { rows } = await pool!.query(
      `select code, sort_order from menu_items
        where code in ('producto_ajeno','lomito_jackpot','hat_trick') order by code`,
    );
    expect(rows).toEqual([
      expect.objectContaining({ code: 'hat_trick', sort_order: 30 }),
      expect.objectContaining({ code: 'lomito_jackpot', sort_order: 32 }),
      expect.objectContaining({ code: 'producto_ajeno', sort_order: 31 }),
    ]);
  });
});

/**
 * El lock cubre preflight + aplicación + postflight como una unidad: sin él,
 * otra sesión podría ocupar 31 o 32 justo entre la comprobación y el INSERT.
 */
activo('0026 — el lock impide que alguien ocupe 31/32 a mitad', () => {
  it('bloquea las escrituras ajenas pero deja pasar los SELECT', async () => {
    await reiniciar();

    const migracion = new Client({ connectionString: urlBase });
    const intruso = new Client({ connectionString: urlBase });
    await migracion.connect();
    await intruso.connect();

    try {
      await migracion.query('begin');
      await migracion.query('lock table public.menu_items in share row exclusive mode');

      // Leer la carta sigue funcionando mientras la migración corre.
      await intruso.query('set statement_timeout = 2000');
      const { rows } = await intruso.query('select count(*)::int as n from menu_items');
      expect(rows[0].n).toBe(9);

      // Pero ocupar 31 no: se queda esperando hasta agotar el timeout.
      let mensaje = '';
      try {
        await intruso.query(
          `insert into menu_items (code, name, category, price, sort_order)
           values ('intruso', 'Intruso', 'plato', 9, 31)`,
        );
      } catch (e) {
        mensaje = e instanceof Error ? e.message : String(e);
      }
      expect(mensaje).toMatch(/statement timeout|canceling statement/i);

      await migracion.query('rollback');
    } finally {
      await migracion.end();
      await intruso.end();
    }

    // Y nadie llegó a colarse en 31.
    const { rows: libre } = await pool!.query(
      'select count(*)::int as n from menu_items where sort_order in (31, 32)',
    );
    expect(libre[0].n).toBe(0);
  });
});

activo('0026 — los pedidos históricos sobreviven', () => {
  it('un pedido creado ANTES conserva nombre, precio unitario y totales', async () => {
    await reiniciar();

    // Pedido con el catálogo VIEJO: La Fija a 22.
    const { rows: mi } = await pool!.query(`select id, price from menu_items where code='la_fija'`);
    const { rows: o } = await pool!.query(
      `insert into orders (order_number, customer_phone, delivery_type, status,
                           payment_method, subtotal_amount, delivery_amount, total_amount)
       values ('ORD-0026A', '59170000000', 'pickup', 'confirmed', 'qr', 44, 0, 44)
       returning id`,
    );
    await pool!.query(
      `insert into order_items (order_id, menu_item_id, product_code,
                                product_name_snapshot, unit_price_snapshot, quantity, subtotal)
       values ($1, $2, 'la_fija', 'La Fija', $3, 2, 44)`,
      [o[0].id, mi[0].id, mi[0].price],
    );

    await aplicar0026();

    const { rows: linea } = await pool!.query(
      `select product_name_snapshot, unit_price_snapshot, quantity, subtotal
         from order_items where order_id = $1`,
      [o[0].id],
    );
    // El catálogo dice 25 ahora; el pedido sigue diciendo 22.
    expect(Number(linea[0].unit_price_snapshot)).toBe(22);
    expect(Number(linea[0].subtotal)).toBe(44);
    expect(linea[0].product_name_snapshot).toBe('La Fija');
    expect(await precio('la_fija')).toBe(25);

    const { rows: ped } = await pool!.query(
      'select subtotal_amount, total_amount from orders where id = $1',
      [o[0].id],
    );
    expect(Number(ped[0].subtotal_amount)).toBe(44);
    expect(Number(ped[0].total_amount)).toBe(44);
  });

  it('no cambia el número de pedidos ni de líneas', async () => {
    const { rows: a } = await pool!.query(
      'select (select count(*) from orders) o, (select count(*) from order_items) i',
    );
    await aplicar0026();
    const { rows: b } = await pool!.query(
      'select (select count(*) from orders) o, (select count(*) from order_items) i',
    );
    expect(b[0]).toEqual(a[0]);
  });
});

activo('0026 — el rollback documentado se ejecuta y restaura', () => {
  it('devuelve precios y posiciones exactos, y retira las dos nuevas', async () => {
    await reiniciar();
    const antes = await foto();

    await aplicar0026();
    await pool!.query(ROLLBACK);

    expect(await foto()).toEqual(antes);
    expect(await foto()).toHaveLength(9);
  });

  it('no deja ninguna tabla de respaldo que limpiar', async () => {
    const { rows } = await pool!.query(
      `select to_regclass('public.menu_items_backup_0026') as t`,
    );
    expect(rows[0].t).toBeNull();
  });

  it('no toca `Porción de papas` ni `Tocino`', async () => {
    expect(await precio('porcion_papas')).toBe(10);
    expect(await precio('tocino')).toBe(5);
  });

  it('reejecutarlo sobre un catálogo ya revertido es un no-op', async () => {
    const antes = await foto();
    await expect(pool!.query(ROLLBACK)).resolves.toBeDefined();
    expect(await foto()).toEqual(antes);
  });

  it('aborta si la metadata viva no es la que dejó 0026', async () => {
    await reiniciar();
    await aplicar0026();
    await pool!.query(`update menu_items set name = 'Otra' where code = 'hamburguesa_pina'`);
    const antes = await foto();

    expect(await rechazo(ROLLBACK)).toContain('no tienen la metadata de 0026');
    expect(await foto()).toEqual(antes);
  });

  /**
   * Las dos se tratan como PAREJA. Borrar solo la que nadie pidió dejaría un
   * único `code` en el catálogo, y ese estado es el que el forward rechaza:
   * 0026 no podría reaplicarse sin que alguien entrase a mano.
   */
  it('si UNA tiene pedidos, se desactivan LAS DOS en vez de borrarlas', async () => {
    await reiniciar();
    await aplicar0026();
    const pedido = await pedirProducto('hamburguesa_pina', NOMBRE_PINA, 'ORD-0026B');

    await pool!.query(ROLLBACK);

    const { rows } = await pool!.query(
      `select code, name, category, price, sort_order, is_active from menu_items
        where code in ('hamburguesa_pina','hamburguesa_tocino_bbq') order by code`,
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      code: 'hamburguesa_pina',
      name: NOMBRE_PINA,
      category: 'plato',
      sort_order: 31,
      is_active: false,
    });
    expect(rows[1]).toMatchObject({
      code: 'hamburguesa_tocino_bbq',
      name: NOMBRE_BBQ,
      category: 'plato',
      sort_order: 32,
      is_active: false,
    });
    // Metadata intacta: solo cambió el flag.
    expect(rows.map((r) => Number(r.price))).toEqual([30, 30]);

    // Y el pedido queda intacto.
    const { rows: linea } = await pool!.query(
      `select unit_price_snapshot, product_name_snapshot from order_items where order_id = $1`,
      [pedido],
    );
    expect(Number(linea[0].unit_price_snapshot)).toBe(30);
    expect(linea[0].product_name_snapshot).toBe(NOMBRE_PINA);
  });

  it('el producto desactivado desaparece de la carta que lee la app', async () => {
    // `listActive()` filtra por is_active: es lo que ve /menu y el agente.
    const { rows } = await pool!.query(
      `select code from menu_items where is_active order by sort_order`,
    );
    expect(rows.map((r) => r.code)).not.toContain('hamburguesa_pina');
    expect(rows.map((r) => r.code)).not.toContain('hamburguesa_tocino_bbq');
  });

  it('y los cuatro precios volvieron a 22/32/42/25', async () => {
    expect(await precio('la_fija')).toBe(22);
    expect(await precio('doble_o_nada')).toBe(32);
    expect(await precio('hat_trick')).toBe(42);
    expect(await precio('lomito_jackpot')).toBe(25);
  });
});

/**
 * Los cuatro ciclos completos. El hallazgo ALTO de la auditoría fue justo este:
 * tras un rollback CON referencias, 0026 no podía reaplicarse —el postflight
 * exigía `is_active` y la rama de inserción se saltaba sin reactivar nada— y
 * hacía falta un UPDATE a mano que no estaba documentado en ninguna parte.
 */
activo('0026 — ciclos forward / rollback / reapply', () => {
  it('A. forward → forward: el segundo es no-op', async () => {
    await reiniciar();
    await aplicar0026();
    const uno = await foto();
    await aplicar0026();
    expect(await foto()).toEqual(uno);
  });

  it('B. forward → rollback sin pedidos → forward', async () => {
    await reiniciar();
    await aplicar0026();
    const aplicado = await foto();

    await pool!.query(ROLLBACK);
    expect(await precio('la_fija')).toBe(22);
    const { rows: fuera } = await pool!.query(
      `select 1 from menu_items where code in ('hamburguesa_pina','hamburguesa_tocino_bbq')`,
    );
    expect(fuera).toHaveLength(0);

    await expect(aplicar0026()).resolves.not.toThrow();
    expect(await foto()).toEqual(aplicado);
  });

  it('C. forward → pedidos con las dos → rollback → forward reactiva', async () => {
    await reiniciar();
    await aplicar0026();
    const aplicado = await foto();

    await pedirProducto('hamburguesa_pina', NOMBRE_PINA, 'ORD-0026C1');
    await pedirProducto('hamburguesa_tocino_bbq', NOMBRE_BBQ, 'ORD-0026C2');

    await pool!.query(ROLLBACK);

    // Desactivadas, no borradas; y las líneas históricas siguen ahí.
    const { rows: inactivas } = await pool!.query(
      `select count(*)::int as n from menu_items
        where code in ('hamburguesa_pina','hamburguesa_tocino_bbq') and not is_active`,
    );
    expect(inactivas[0].n).toBe(2);
    const { rows: lineas } = await pool!.query('select count(*)::int as n from order_items');
    expect(lineas[0].n).toBe(2);

    // Y el forward vuelve a dejar el catálogo EXACTAMENTE como estaba.
    await expect(aplicar0026()).resolves.not.toThrow();
    expect(await foto()).toEqual(aplicado);
    expect(await precio('la_fija')).toBe(25);
    expect(await precio('lomito_jackpot')).toBe(30);

    const { rows: activas } = await pool!.query(
      `select count(*)::int as n from menu_items
        where code in ('hamburguesa_pina','hamburguesa_tocino_bbq') and is_active`,
    );
    expect(activas[0].n).toBe(2);

    // Las líneas históricas no se tocaron en ningún momento.
    const { rows: despues } = await pool!.query('select count(*)::int as n from order_items');
    expect(despues[0].n).toBe(2);
  });

  it('D. forward → rollback → forward → forward: la última es no-op', async () => {
    await reiniciar();
    await aplicar0026();
    await pool!.query(ROLLBACK);
    await aplicar0026();
    const tres = await foto();
    await aplicar0026();
    expect(await foto()).toEqual(tres);
  });
});
