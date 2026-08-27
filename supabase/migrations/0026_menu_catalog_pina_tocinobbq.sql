-- ============================================================================
-- 0026_menu_catalog_pina_tocinobbq.sql — Actualización de catálogo
--
-- DOS HAMBURGUESAS NUEVAS Y CUATRO PRECIOS NUEVOS.
--
-- == Por qué esto es una migración y no un cambio de código ==================
--
-- En EJECUCIÓN, `menu_items` es la única fuente de `name`, `price`, `category`,
-- `sort_order` e `is_active`: `/menu`, el agente y la creación de pedidos leen
-- de ahí. `src/lib/menu/catalog.ts` solo guarda lo presentacional (descripción e
-- imagen) indexado por `code`, así que ningún precio se puede cambiar editando
-- TypeScript.
--
-- El repositorio SÍ tiene `supabase/seed.sql`, pero solo BOOTSTRAPEA una base
-- vacía: termina en `on conflict (code) do nothing`, de modo que nunca pisa un
-- catálogo ya cargado. Sirve para levantar un entorno nuevo, no para cambiar
-- Production. De ahí que este cambio necesite una migración además del seed —
-- y los dos se mantienen de acuerdo: si divergen, un entorno nuevo nacería con
-- un catálogo distinto al real.
--
-- == Qué cambia exactamente ==================================================
--
--   INSERT ×2   hamburguesa_pina        'Hamburguesa de piña'       Bs 30.00  pos 31
--               hamburguesa_tocino_bbq  'Hamburguesa de tocino BBQ' Bs 30.00  pos 32
--
--   UPDATE ×4   la_fija         22.00 → 25.00     (Simple)
--               doble_o_nada    32.00 → 35.00     (Doble)
--               hat_trick       42.00 → 45.00     (Triple)
--               lomito_jackpot  25.00 → 30.00     (Lomito Jackpot)
--
-- NINGÚN otro producto cambia. En particular `porcion_papas` y `tocino` quedan
-- intactos, y el archivo lo VERIFICA al final en vez de limitarse a prometerlo.
--
-- == SOLO DML: este archivo no crea ningún objeto ============================
--
-- Ni tabla, ni vista, ni función, ni índice. Una versión anterior guardaba los
-- precios viejos en una tabla `menu_items_backup_0026` y el rollback los leía
-- de ahí. Se eliminó por tres motivos:
--
--   1. una tabla nueva en `public` sin RLS queda expuesta por PostgREST, y el
--      resto del repositorio activa RLS en las 13 tablas que crea (0020 además
--      revoca de anon/authenticated antes de conceder a service_role);
--   2. el rollback pasaba a depender de datos EXTERNOS y modificables para
--      reescribir precios vivos — justo la pieza que debe ser confiable;
--   3. no hacía falta: los cuatro precios anteriores son conocidos y fijos
--      (22/32/42/25), así que el rollback los restaura por valor canónico.
--
-- Lo que antes verificaba la copia —que nada ajeno cambiara— ahora lo verifica
-- una HUELLA `md5` calculada al principio y comparada al final, dentro de la
-- misma transacción y sin dejar nada detrás.
--
-- == Los productos se identifican por `code`, nunca por nombre ===============
--
-- `code` es `text not null unique`: es el identificador canónico y el mismo con
-- el que `findActiveByCodes` resuelve precios al crear un pedido. Emparejar por
-- `name` sería frágil —hay un extra llamado 'Tocino' que NO es la hamburguesa
-- de tocino BBQ— y un `like '%tocino%'` los confundiría. Aquí no se usa ningún
-- emparejamiento difuso.
--
-- El NOMBRE, en cambio, sí es parte del contrato y se comprueba carácter a
-- carácter en el preflight y en el postflight: un `code` correcto con un nombre
-- ajeno significa que la fila no es la que esta migración cree, y se aborta.
--
-- == Las posiciones existentes NO se tocan ===================================
--
-- Las dos hamburguesas ocupan EXCLUSIVAMENTE `sort_order` 31 y 32 —el hueco que
-- ya existe entre Hat Trick (30) y Lomito Jackpot (40)—, y este archivo no
-- contiene ni un solo `update … set sort_order`. Si 31 o 32 estuvieran ocupados
-- por cualquier otro `code`, se ABORTA: nunca se desplaza, renumera ni modifica
-- una fila desconocida para hacerles sitio.
--
-- `sort_order` no tiene restricción única en 0001_init, así que un INSERT a
-- ciegas habría dejado dos productos empatados y un orden indeterminado en la
-- carta. Por eso la comprobación es explícita.
--
-- == Los pedidos históricos NO se tocan ======================================
--
-- `order_items` congela `product_name_snapshot` y `unit_price_snapshot` como
-- columnas `not null` al crear el pedido, y ningún camino de lectura vuelve a
-- consultar `menu_items`. Cambiar un precio hoy no reescribe ni un solo pedido
-- de ayer. Este archivo NO ejecuta ningún UPDATE sobre `orders` ni sobre
-- `order_items`, y lo comprueba contando filas antes y después.
--
-- ============================================================================
-- ROLLBACK — documental, NO ejecutable desde aquí. Revisar antes de usar.
-- ============================================================================
/*
  Restaura los cuatro precios a sus valores canónicos (22/32/42/25) y retira las
  dos hamburguesas. No necesita ninguna copia de seguridad: los valores viejos
  están escritos aquí y son fijos.

  Toma el MISMO lock que el forward y verifica el estado vivo antes de escribir:
  si el catálogo no es el que 0026 dejó, se detiene sin tocar nada.

  == Las dos hamburguesas se tratan como PAREJA ==============================

  `order_items.menu_item_id` es `on delete restrict`, así que un producto ya
  vendido no se puede borrar — y con razón. El patrón que documenta 0001_init es
  «no se borran productos usados en pedidos (se desactivan con is_active). Los
  snapshots preservan la info aunque el menú cambie».

  Pero la decisión se toma para LAS DOS A LA VEZ, no producto a producto: se
  borran solo si NINGUNA de las dos tiene referencias, y si alguna las tiene se
  desactivan AMBAS. Hacerlo por separado podría dejar una borrada y la otra
  desactivada, y ese estado —un solo `code` presente— es precisamente el que el
  forward rechaza, con lo que 0026 ya no podría reaplicarse sin intervención
  manual. Tratarlas como pareja mantiene el catálogo en un estado del que el
  forward siempre sabe salir.

  Al desactivar no se toca nada más: nombre, precio, categoría y `sort_order` se
  conservan exactos, y el forward posterior solo tiene que reactivarlas.

  En ningún caso se toca `orders` ni `order_items`.

  Ejecutar tal cual: el bloque ya trae su propia transacción. Los marcadores NO
  son decorativos — la prueba de rollback extrae literalmente lo que hay entre
  ellos y lo EJECUTA, así que esto no puede quedarse obsoleto sin que algo se
  ponga en rojo.

  [[ROLLBACK-SQL]]
    begin;

    lock table public.menu_items in share row exclusive mode;

    do $rb$
    declare
      c_pina   constant text := 'hamburguesa_pina';
      c_bbq    constant text := 'hamburguesa_tocino_bbq';
      n_pina   constant text := 'Hamburguesa de piña';
      n_bbq    constant text := 'Hamburguesa de tocino BBQ';
      v_nuevos   integer;
      v_activos  integer;
      v_antes    integer;
      v_despues  integer;
      v_refs     boolean;
      v_pedidos  bigint;
      v_items    bigint;
    begin
      if (select count(*) from public.menu_items) = 0 then
        raise notice 'rollback 0026: menu_items está vacía; nada que revertir';
        return;
      end if;

      select count(*) into v_pedidos from public.orders;
      select count(*) into v_items   from public.order_items;

      select count(*) into v_nuevos
        from public.menu_items where code in (c_pina, c_bbq);
      select count(*) into v_activos
        from public.menu_items where code in (c_pina, c_bbq) and is_active;

      select count(*) into v_antes from (values
        ('la_fija', 22.00), ('doble_o_nada', 32.00),
        ('hat_trick', 42.00), ('lomito_jackpot', 25.00)
      ) as e(code, price)
      join public.menu_items m on m.code = e.code and m.price = e.price;

      select count(*) into v_despues from (values
        ('la_fija', 25.00), ('doble_o_nada', 35.00),
        ('hat_trick', 45.00), ('lomito_jackpot', 30.00)
      ) as e(code, price)
      join public.menu_items m on m.code = e.code and m.price = e.price;

      -- Ya revertido: no-op, no error. Reejecutar un rollback es razonable.
      if v_antes = 4 and (v_nuevos = 0 or (v_nuevos = 2 and v_activos = 0)) then
        raise notice 'rollback 0026: el catálogo ya está en su estado anterior';
        return;
      end if;

      -- A partir de aquí solo se acepta el estado que deja 0026 aplicada.
      if v_nuevos <> 2 or v_activos <> 2 or v_despues <> 4 then
        raise exception
          'rollback 0026: el catálogo no está en el estado que deja 0026; no se toca nada'
          using errcode = '22023';
      end if;

      if not exists (
        select 1 from public.menu_items
         where code = c_pina and name = n_pina and category = 'plato'
           and price = 30.00 and sort_order = 31
      ) or not exists (
        select 1 from public.menu_items
         where code = c_bbq and name = n_bbq and category = 'plato'
           and price = 30.00 and sort_order = 32
      ) then
        raise exception
          'rollback 0026: las hamburguesas no tienen la metadata de 0026; no se toca nada'
          using errcode = '22023';
      end if;

      -- ── Los cuatro precios, a su valor canónico anterior ──────────────────
      update public.menu_items set price = 22.00 where code = 'la_fija';
      update public.menu_items set price = 32.00 where code = 'doble_o_nada';
      update public.menu_items set price = 42.00 where code = 'hat_trick';
      update public.menu_items set price = 25.00 where code = 'lomito_jackpot';

      -- ── Las dos nuevas, como pareja ───────────────────────────────────────
      select exists (
        select 1 from public.order_items oi
          join public.menu_items m on m.id = oi.menu_item_id
         where m.code in (c_pina, c_bbq)
      ) into v_refs;

      if v_refs then
        update public.menu_items set is_active = false where code in (c_pina, c_bbq);
      else
        delete from public.menu_items where code in (c_pina, c_bbq);
      end if;

      -- ── Postflight del rollback ───────────────────────────────────────────
      if (select count(*) from (values
            ('la_fija', 22.00), ('doble_o_nada', 32.00),
            ('hat_trick', 42.00), ('lomito_jackpot', 25.00)
          ) as e(code, price)
          join public.menu_items m on m.code = e.code and m.price = e.price) <> 4 then
        raise exception 'rollback 0026: los cuatro precios no volvieron a su valor anterior'
          using errcode = '22023';
      end if;

      if v_refs then
        if (select count(*) from public.menu_items
             where code in (c_pina, c_bbq) and is_active) <> 0 then
          raise exception 'rollback 0026: las hamburguesas referenciadas siguen activas'
            using errcode = '22023';
        end if;
        if (select count(*) from public.menu_items
             where (code = c_pina and name = n_pina and category = 'plato'
                    and price = 30.00 and sort_order = 31)
                or (code = c_bbq and name = n_bbq and category = 'plato'
                    and price = 30.00 and sort_order = 32)) <> 2 then
          raise exception 'rollback 0026: al desactivar se alteró la metadata'
            using errcode = '22023';
        end if;
      elsif (select count(*) from public.menu_items where code in (c_pina, c_bbq)) <> 0 then
        raise exception 'rollback 0026: las hamburguesas sin pedidos no se retiraron'
          using errcode = '22023';
      end if;

      if (select count(*) from public.orders) <> v_pedidos
         or (select count(*) from public.order_items) <> v_items then
        raise exception 'rollback 0026: cambió el número de pedidos o de líneas'
          using errcode = '22023';
      end if;
    end;
    $rb$;

    commit;
  [[/ROLLBACK-SQL]]
*/

begin;

-- ── Lock: SHARE ROW EXCLUSIVE ───────────────────────────────────────────────
--
-- El preflight comprueba, entre otras cosas, que `sort_order` 31 y 32 están
-- libres. Sin lock, otra sesión podría ocupar cualquiera de los dos ENTRE esa
-- comprobación y el INSERT, y el resultado sería el empate de posiciones que
-- este archivo existe para evitar. El lock cubre preflight, aplicación y
-- postflight como una sola unidad.
--
-- Se elige el nivel MÍNIMO que sirve:
--
--   ACCESS SHARE / ROW SHARE  no bloquean escrituras          → insuficiente
--   ROW EXCLUSIVE             no bloquea otras escrituras     → insuficiente
--   SHARE                     bloquea escrituras PERO NO entra en conflicto
--                             consigo mismo: dos 0026 simultáneas pasarían las
--                             dos el preflight                → insuficiente
--   SHARE ROW EXCLUSIVE       bloquea todo DML y SÍ entra en conflicto consigo
--                             mismo; deja pasar los SELECT    → ELEGIDO
--   EXCLUSIVE                 bloquearía además `select … for update`
--   ACCESS EXCLUSIVE          bloquearía hasta los SELECT     → excesivo
--
-- La carta se sigue leyendo con normalidad mientras corre. El lock se libera
-- solo, con el COMMIT o el ROLLBACK de esta misma transacción.
lock table public.menu_items in share row exclusive mode;

do $mig$
declare
  c_pina  constant text           := 'hamburguesa_pina';
  c_bbq   constant text           := 'hamburguesa_tocino_bbq';
  n_pina  constant text           := 'Hamburguesa de piña';
  n_bbq   constant text           := 'Hamburguesa de tocino BBQ';
  so_pina constant integer        := 31;
  so_bbq  constant integer        := 32;
  p_nueva constant numeric(10, 2) := 30.00;

  v_faltan   text;
  v_nuevos   integer;
  v_activos  integer;
  v_antes    integer;
  v_despues  integer;
  v_intruso  text;
  v_hat      integer;
  v_lomito   integer;
  v_estado   text;
  v_ajenos   text;
  v_orden    text;
  v_pedidos  bigint;
  v_items    bigint;
begin
  -- ── Catálogo vacío: no hay nada que migrar ──────────────────────────────
  --
  -- Una base recién creada aplica TODAS las migraciones antes de sembrar nada,
  -- así que aquí `menu_items` puede estar legítimamente vacía. Ese entorno no
  -- necesita esta migración: `supabase/seed.sql` ya trae las dos hamburguesas y
  -- los cuatro precios nuevos. Exigirle los nueve productos sería romper cada
  -- entorno nuevo —y cada arnés de evals— por un cambio que no le aplica.
  if (select count(*) from public.menu_items) = 0 then
    raise notice '0026: menu_items está vacía (base nueva); el seed ya trae el catálogo';
    return;
  end if;

  -- Testigos de que los pedidos históricos no se tocan.
  select count(*) into v_pedidos from public.orders;
  select count(*) into v_items   from public.order_items;

  -- ── Huellas de lo que NO debe cambiar ────────────────────────────────────
  --
  -- `v_ajenos` cubre TODA la fila de cada producto ajeno a los seis que esta
  -- migración lee o escribe; `v_orden`, el `sort_order` de todo lo preexistente.
  -- Comparadas al final, demuestran que no se movió ni se alteró nada más, sin
  -- necesidad de ninguna tabla de respaldo.
  select coalesce(md5(string_agg(
           code || '|' || name || '|' || category || '|' || price || '|' ||
           sort_order || '|' || is_active, ',' order by code)), '')
    into v_ajenos
    from public.menu_items
   where code not in ('la_fija', 'doble_o_nada', 'hat_trick', 'lomito_jackpot', c_pina, c_bbq);

  select coalesce(md5(string_agg(code || '|' || sort_order, ',' order by code)), '')
    into v_orden
    from public.menu_items
   where code not in (c_pina, c_bbq);

  -- ── PREFLIGHT COMÚN ──────────────────────────────────────────────────────
  --
  -- Los seis códigos que este archivo lee o escribe tienen que existir. Si el
  -- catálogo de destino no es el esperado, esto se detiene ANTES de escribir
  -- nada en vez de inventar filas.
  select string_agg(esperado, ', ')
    into v_faltan
    from unnest(array[
      'la_fija', 'doble_o_nada', 'hat_trick', 'lomito_jackpot', 'porcion_papas', 'tocino'
    ]) as esperado
   where not exists (select 1 from public.menu_items m where m.code = esperado);

  if v_faltan is not null then
    raise exception 'preflight 0026: faltan códigos en menu_items: %', v_faltan
      using errcode = '22023';
  end if;

  -- Los cuatro que cambian de precio son hamburguesas activas. Si alguno
  -- estuviera inactivo o en otra categoría, el catálogo no es el que se auditó.
  if exists (
    select 1 from public.menu_items
     where code in ('la_fija', 'doble_o_nada', 'hat_trick', 'lomito_jackpot')
       and (category <> 'plato' or is_active is not true)
  ) then
    raise exception 'preflight 0026: los 4 productos a actualizar deben ser plato y activos'
      using errcode = '22023';
  end if;

  -- ── Las posiciones 31 y 32 tienen que estar libres ───────────────────────
  --
  -- Ni se desplaza ni se renumera nada: si el hueco no existe, se aborta. El
  -- producto desconocido se queda exactamente donde está.
  select sort_order into v_hat    from public.menu_items where code = 'hat_trick';
  select sort_order into v_lomito from public.menu_items where code = 'lomito_jackpot';

  if v_hat >= so_pina or v_lomito <= so_bbq then
    raise exception
      'preflight 0026: no hay hueco para 31 y 32 entre Triple (%) y Lomito Jackpot (%)',
      v_hat, v_lomito
      using errcode = '22023';
  end if;

  select string_agg(code, ', ' order by code)
    into v_intruso
    from public.menu_items
   where sort_order in (so_pina, so_bbq)
     and code not in (c_pina, c_bbq);

  if v_intruso is not null then
    raise exception
      'preflight 0026: sort_order 31/32 ocupado por otro producto (%); no se desplaza nada',
      v_intruso
      using errcode = '22023';
  end if;

  -- ── Cuántos de los cuatro precios están en cada valor ────────────────────
  select count(*) into v_antes from (values
    ('la_fija', 22.00), ('doble_o_nada', 32.00),
    ('hat_trick', 42.00), ('lomito_jackpot', 25.00)
  ) as e(code, price)
  join public.menu_items m on m.code = e.code and m.price = e.price;

  select count(*) into v_despues from (values
    ('la_fija', 25.00), ('doble_o_nada', 35.00),
    ('hat_trick', 45.00), ('lomito_jackpot', 30.00)
  ) as e(code, price)
  join public.menu_items m on m.code = e.code and m.price = e.price;

  select count(*) into v_nuevos
    from public.menu_items where code in (c_pina, c_bbq);
  select count(*) into v_activos
    from public.menu_items where code in (c_pina, c_bbq) and is_active;

  -- ── MÁQUINA DE ESTADOS ───────────────────────────────────────────────────
  --
  --   A/C  ninguna de las dos existe y los cuatro precios están en su valor
  --        anterior. Es tanto el catálogo original como el que deja un rollback
  --        sin pedidos: la acción es idéntica, así que comparten rama.
  --   B    aplicada por completo: no-op EXACTO (ni un UPDATE, porque
  --        `trg_menu_items_updated_at` movería `updated_at` al reescribir el
  --        mismo valor, y entonces reaplicar no sería del todo inocuo).
  --   D    rollback con referencias: las dos existen, inactivas, con su
  --        metadata intacta y los precios viejos restaurados. Se reactivan.
  --
  -- Cualquier otra combinación es un estado que esta migración no sabe
  -- describir, y se aborta antes de escribir.
  if v_nuevos = 1 then
    raise exception
      'preflight 0026: existe solo uno de los dos códigos nuevos; estado inconsistente'
      using errcode = '22023';
  end if;

  if v_nuevos = 2 then
    -- La metadata es contrato, y el NOMBRE forma parte de ella.
    if not exists (
      select 1 from public.menu_items
       where code = c_pina and name = n_pina and category = 'plato'
         and price = p_nueva and sort_order = so_pina
    ) then
      raise exception
        'preflight 0026: % existe con metadata distinta de la esperada', c_pina
        using errcode = '22023';
    end if;

    if not exists (
      select 1 from public.menu_items
       where code = c_bbq and name = n_bbq and category = 'plato'
         and price = p_nueva and sort_order = so_bbq
    ) then
      raise exception
        'preflight 0026: % existe con metadata distinta de la esperada', c_bbq
        using errcode = '22023';
    end if;

    if v_activos = 1 then
      raise exception
        'preflight 0026: una hamburguesa nueva está activa y la otra no; estado inconsistente'
        using errcode = '22023';
    end if;

    if v_activos = 2 and v_despues = 4 then
      v_estado := 'B';
    elsif v_activos = 0 and v_antes = 4 then
      v_estado := 'D';
    else
      raise exception
        'preflight 0026: las hamburguesas nuevas no concuerdan con los cuatro precios (activas=%, viejos=%, nuevos=%)',
        v_activos, v_antes, v_despues
        using errcode = '22023';
    end if;
  else
    if v_antes <> 4 then
      raise exception
        'preflight 0026: algún precio de partida no es el esperado; revisar el catálogo a mano'
        using errcode = '22023';
    end if;
    v_estado := 'A/C';
  end if;

  -- ── APLICACIÓN ───────────────────────────────────────────────────────────
  if v_estado = 'B' then
    raise notice '0026: el catálogo ya está aplicado; no se escribe nada';
  else
    if v_estado = 'A/C' then
      insert into public.menu_items (code, name, category, price, is_active, sort_order)
      values
        (c_pina, n_pina, 'plato', p_nueva, true, so_pina),
        (c_bbq,  n_bbq,  'plato', p_nueva, true, so_bbq);
    else
      -- ESTADO D: vuelven a la carta tal y como estaban; solo cambia el flag.
      update public.menu_items set is_active = true where code in (c_pina, c_bbq);
    end if;

    -- Los cuatro precios, por `code`.
    update public.menu_items set price = 25.00 where code = 'la_fija';
    update public.menu_items set price = 35.00 where code = 'doble_o_nada';
    update public.menu_items set price = 45.00 where code = 'hat_trick';
    update public.menu_items set price = 30.00 where code = 'lomito_jackpot';
  end if;

  -- ── POSTFLIGHT ───────────────────────────────────────────────────────────
  if (select count(*) from (values
        ('la_fija', 25.00), ('doble_o_nada', 35.00),
        ('hat_trick', 45.00), ('lomito_jackpot', 30.00)
      ) as e(code, price)
      join public.menu_items m on m.code = e.code and m.price = e.price) <> 4 then
    raise exception 'postflight 0026: los cuatro precios no quedaron como se pedía'
      using errcode = '22023';
  end if;

  -- Las dos nuevas, con su metadata carácter a carácter y activas.
  if (select count(*) from public.menu_items
       where (code = c_pina and name = n_pina and category = 'plato'
              and price = p_nueva and sort_order = so_pina and is_active)
          or (code = c_bbq and name = n_bbq and category = 'plato'
              and price = p_nueva and sort_order = so_bbq and is_active)) <> 2 then
    raise exception 'postflight 0026: las dos hamburguesas nuevas no quedaron como se pedía'
      using errcode = '22023';
  end if;

  -- Y nadie más comparte sus posiciones.
  if exists (
    select 1 from public.menu_items
     where sort_order in (so_pina, so_bbq) and code not in (c_pina, c_bbq)
  ) then
    raise exception 'postflight 0026: otro producto acabó en sort_order 31/32'
      using errcode = '22023';
  end if;

  -- Ningún producto ajeno cambió en NADA (nombre, categoría, precio, posición
  -- o actividad): la huella del principio tiene que seguir siendo la misma.
  if (select coalesce(md5(string_agg(
               code || '|' || name || '|' || category || '|' || price || '|' ||
               sort_order || '|' || is_active, ',' order by code)), '')
        from public.menu_items
       where code not in ('la_fija', 'doble_o_nada', 'hat_trick', 'lomito_jackpot', c_pina, c_bbq)
     ) is distinct from v_ajenos then
    raise exception 'postflight 0026: cambió algún producto fuera del alcance'
      using errcode = '22023';
  end if;

  -- Y ningún producto preexistente se movió de posición.
  if (select coalesce(md5(string_agg(code || '|' || sort_order, ',' order by code)), '')
        from public.menu_items
       where code not in (c_pina, c_bbq)
     ) is distinct from v_orden then
    raise exception 'postflight 0026: se alteró el sort_order de algún producto existente'
      using errcode = '22023';
  end if;

  -- Y los pedidos siguen exactamente donde estaban.
  if (select count(*) from public.orders) <> v_pedidos
     or (select count(*) from public.order_items) <> v_items then
    raise exception 'postflight 0026: cambió el número de pedidos o de líneas'
      using errcode = '22023';
  end if;
end;
$mig$;

commit;
