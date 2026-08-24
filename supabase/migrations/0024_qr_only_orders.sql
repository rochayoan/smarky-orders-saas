-- ============================================================================
-- 0024_qr_only_orders.sql — Fase 5D.9N
--
-- QR OBLIGATORIO PARA TODO PEDIDO NUEVO (delivery y pickup).
--
-- Regla: a partir de aquí, ninguna fila nueva de public.orders puede nacer con
-- payment_method distinto de 'qr'. Los pedidos históricos con 'cash' o NULL
-- siguen siendo LEGIBLES y ACTUALIZABLES sin excepción.
--
-- == Por qué DOS piezas y no una ============================================
--
-- 1. TRIGGER trg_orders_require_qr (before insert on orders)
--
--    Es la red universal. Cubre las tres RPC de creación y cualquier INSERT
--    directo futuro:
--
--      create_order_web     (0003) — no tiene p_payment_method: inserta NULL
--      create_order_web_v2  (0008) — acepta 'cash'
--      create_order_web_v3  (0009) — acepta 'cash'
--
--    v1 y v2 siguen existiendo y con EXECUTE para service_role. No se tocan sus
--    definiciones: el trigger las neutraliza sin reescribir código legacy.
--
--    BEFORE INSERT y NO "before insert or update". La diferencia es el requisito
--    entero: un pedido histórico con 'cash' tiene que poder cambiar de estado
--    (aceptado, entregado, cancelado) durante toda su vida. Un CHECK sobre la
--    columna —aunque fuese NOT VALID— se evalúa en CADA UPDATE y rompería
--    exactamente eso, en silencio, el día que alguien tocara un pedido viejo.
--    Por eso aquí NO hay CHECK.
--
--    payment_method solo se escribe en el INSERT (ninguna función ni consulta lo
--    actualiza), así que vigilar el INSERT cubre la columna por completo.
--
-- 2. REDEFINICIÓN de create_order_web_v3 (la vía viva)
--
--    El trigger por sí solo llegaría TARDE. orders.order_number tiene DEFAULT
--    next_order_number(), que consume nextval('order_number_seq'), y los DEFAULT
--    se evalúan al construir la tupla, ANTES de que corran los triggers BEFORE.
--    Las secuencias no se deshacen al hacer rollback: cada intento con 'cash'
--    quemaría un número de pedido de forma permanente.
--
--    Rechazar en la VALIDACIÓN 1b de v3 evita ese consumo y además da un error
--    con el mismo errcode 22023 que las otras 22 validaciones de la función, que
--    la capa de errores de la aplicación ya sabe traducir.
--
-- == Cuerpo EFECTIVO, no el archivo 0009 ====================================
--
-- El cuerpo que sigue NO se copió de 0009 a ciegas. Se extrajo del catálogo con
-- pg_get_functiondef() sobre una base con la cadena COMPLETA 0001→0023 aplicada,
-- y se comparó línea a línea con 0009:
--
--   select pg_get_functiondef(p.oid)
--     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--    where n.nspname = 'public' and p.proname = 'create_order_web_v3';
--
-- Resultado: IDÉNTICO byte a byte. 0012 y 0013 nombran create_order_web solo en
-- sus comentarios de cabecera; ninguna migración posterior a 0009 redefine v3,
-- ni altera sus grants, ni cambia el DEFAULT de order_number. No hay
-- correcciones posteriores que preservar porque no existe ninguna.
--
-- ÚNICO cambio respecto de esa definición efectiva: la VALIDACIÓN 1b. Todo lo
-- demás —las 22 validaciones restantes, los dos bloqueos (FOR UPDATE de la
-- sesión, FOR SHARE de los productos), la rama idempotente por
-- checkout_fingerprint con P1003, la derivación de delivery_pricing/
-- delivery_quote_status para delivery dinámico, los cálculos monetarios y la
-- forma del jsonb devuelto— se conserva literalmente.
--
-- == ACL ====================================================================
--
-- create_order_web_v3: se repiten los REVOKE/GRANT de 0009 aunque
-- "create or replace" conserve los privilegios. Que el archivo sea
-- autocontenido es lo que permite auditarlo sin abrir otra migración.
--
-- orders_require_qr_on_insert: SIN EXECUTE para nadie —ni PUBLIC, ni anon, ni
-- authenticated, ni service_role—. PostgreSQL comprueba EXECUTE sobre la función
-- de un trigger al CREAR EL TRIGGER, no al dispararlo, así que revocarlo después
-- no le quita nada al trigger y sí cierra la posibilidad de invocarla suelta.
-- El REVOKE es explícito y no se confía en el default: Supabase concede EXECUTE
-- nominalmente a anon/authenticated/service_role sobre cada función nueva de
-- public mediante ALTER DEFAULT PRIVILEGES.
--
-- == Orden de despliegue ====================================================
--
-- Al revés de la convención del proyecto, y a propósito: primero el DEPLOY del
-- código, después esta migración.
--
--   migración primero + UI vieja → un cliente elige Efectivo y recibe un error
--                                  duro. Rotura real de cara al cliente.
--   deploy primero + base vieja  → la UI solo manda 'qr'; la base todavía
--                                  aceptaría 'cash' pero ya nadie lo envía.
--
-- El código nuevo no depende de ningún objeto nuevo: solo deja de mandar 'cash'.
-- La migración solo restringe. La dependencia va al revés de lo habitual.
--
-- Aplicar MANUALMENTE desde el SQL Editor de Supabase, tras 0001..0023.
-- Nunca "db push", nunca "migration repair".
-- NO modifica 0001–0023.
--
-- El rollback completo está al final del archivo.
-- ============================================================================

begin;

-- ============================================================================
-- 1. Guardián universal del INSERT.
-- ============================================================================

create or replace function public.orders_require_qr_on_insert()
returns trigger
language plpgsql
security invoker
set search_path = public
as $guard$
begin
  -- "is distinct from" cubre a la vez NULL (create_order_web v1) y 'cash'
  -- (v2, v3 antiguas, INSERT directo) sin necesitar dos ramas.
  --
  -- No se interpola new.payment_method en el mensaje: por esta vía puede llegar
  -- texto arbitrario de un INSERT directo, y el mensaje acaba en los registros.
  if new.payment_method is distinct from 'qr' then
    raise exception 'payment_method must be qr for new orders'
      using errcode = '22023';
  end if;

  return new;
end;
$guard$;

-- Sin EXECUTE para nadie. El trigger sigue disparando igual (ver cabecera).
revoke all on function public.orders_require_qr_on_insert() from public;
revoke all on function public.orders_require_qr_on_insert() from anon;
revoke all on function public.orders_require_qr_on_insert() from authenticated;
revoke all on function public.orders_require_qr_on_insert() from service_role;

drop trigger if exists trg_orders_require_qr on public.orders;

create trigger trg_orders_require_qr
  before insert on public.orders
  for each row
  execute function public.orders_require_qr_on_insert();

-- ============================================================================
-- 2. create_order_web_v3 — definición EFECTIVA con la VALIDACIÓN 1b endurecida.
--    Firma, volatilidad, security invoker y search_path idénticos a 0009.
-- ============================================================================

create or replace function public.create_order_web_v3(
  p_menu_session_id uuid,
  p_customer_name text,
  p_delivery_type text,
  p_notes text,
  p_items_json jsonb,
  p_checkout_fingerprint text,
  p_payment_method text
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_session record;
  v_existing_order record;
  v_element record;
  v_item record;
  v_menu_item record;
  v_order_id uuid;
  v_order_number text;
  v_customer_phone text;
  v_subtotal numeric;
  v_total numeric;
  v_line_count int;
  v_code_count int;
  v_unique_codes int;
  v_code_text text;
  v_quantity_num numeric;
  v_customer_name_clean text;
  v_notes_clean text;
  v_initial_status text;
  v_confirmed_at timestamptz;
  v_delivery_pricing text;
  v_delivery_quote_status text;
begin
  -- VALIDACIÓN 1: Parámetros no nulos.
  if p_menu_session_id is null then
    raise exception 'menu_session_id required' using errcode = '22023';
  end if;

  if p_customer_name is null then
    raise exception 'customer_name required' using errcode = '22023';
  end if;

  if p_delivery_type is null then
    raise exception 'delivery_type required' using errcode = '22023';
  end if;

  if p_checkout_fingerprint is null then
    raise exception 'checkout_fingerprint required' using errcode = '22023';
  end if;

  -- VALIDACIÓN 1b (6D.1 → 5D.9N): método de pago obligatorio.
  --
  -- Desde 5D.9N el único método admitido al CREAR es 'qr'. 'cash' y NULL se
  -- rechazan AQUÍ, en la primera tanda de validaciones, antes de tocar
  -- menu_sessions y —lo que importa— antes de que el INSERT evalúe el DEFAULT
  -- next_order_number(): las secuencias NO se deshacen con el rollback, así que
  -- un rechazo tardío quemaría un número de pedido en cada intento.
  --
  -- "is distinct from" cubre NULL y valor incorrecto en una sola condición.
  if p_payment_method is distinct from 'qr' then
    raise exception 'payment_method must be qr' using errcode = '22023';
  end if;

  -- VALIDACIÓN 2: p_items_json es un array de 1 a 20 líneas.
  if p_items_json is null or jsonb_typeof(p_items_json) <> 'array' then
    raise exception 'items must be a json array' using errcode = '22023';
  end if;

  v_line_count := jsonb_array_length(p_items_json);

  if v_line_count < 1 or v_line_count > 20 then
    raise exception 'items must have 1-20 elements' using errcode = '22023';
  end if;

  -- VALIDACIÓN 3: customer_name normalizado (btrim, 1-100 caracteres).
  v_customer_name_clean := btrim(p_customer_name);

  if v_customer_name_clean is null
     or v_customer_name_clean = ''
     or length(v_customer_name_clean) > 100 then
    raise exception 'customer_name must be 1-100 characters' using errcode = '22023';
  end if;

  -- VALIDACIÓN 4: delivery_type.
  if p_delivery_type not in ('delivery', 'pickup') then
    raise exception 'delivery_type must be delivery or pickup' using errcode = '22023';
  end if;

  -- VALIDACIÓN 5: notes normalizadas (nullif + btrim, máximo 500 caracteres).
  v_notes_clean := nullif(btrim(p_notes), '');

  if v_notes_clean is not null and length(v_notes_clean) > 500 then
    raise exception 'notes must be max 500 characters' using errcode = '22023';
  end if;

  -- VALIDACIÓN 6: checkout_fingerprint es SHA-256 hexadecimal (64 caracteres).
  if p_checkout_fingerprint !~ '^[0-9a-f]{64}$' then
    raise exception 'checkout_fingerprint must be 64 hex characters'
      using errcode = '22023';
  end if;

  -- VALIDACIÓN 7: Estructura de cada elemento del carrito.
  for v_element in
    select value
    from jsonb_array_elements(p_items_json) as t(value)
  loop
    if jsonb_typeof(v_element.value) <> 'object' then
      raise exception 'each item must be a json object' using errcode = '22023';
    end if;

    if jsonb_typeof(v_element.value -> 'code') is distinct from 'string' then
      raise exception 'each item requires a string code' using errcode = '22023';
    end if;

    if jsonb_typeof(v_element.value -> 'quantity') is distinct from 'number' then
      raise exception 'each item requires a numeric quantity' using errcode = '22023';
    end if;

    v_code_text := btrim(v_element.value ->> 'code');

    if v_code_text is null or v_code_text = '' then
      raise exception 'product code cannot be empty' using errcode = '22023';
    end if;

    v_quantity_num := (v_element.value ->> 'quantity')::numeric;

    if v_quantity_num is null or v_quantity_num <> trunc(v_quantity_num) then
      raise exception 'quantity must be an integer' using errcode = '22023';
    end if;

    if v_quantity_num < 1 or v_quantity_num > 10 then
      raise exception 'quantity must be 1-10' using errcode = '22023';
    end if;
  end loop;

  -- VALIDACIÓN 8: Códigos sin duplicados (comparados ya normalizados con btrim).
  select count(*), count(distinct btrim(item ->> 'code'))
  into v_code_count, v_unique_codes
  from jsonb_array_elements(p_items_json) as item;

  if v_code_count <> v_unique_codes then
    raise exception 'duplicate product codes' using errcode = '22023';
  end if;

  -- BLOQUEO 1: Sesión con FOR UPDATE.
  select id, customer_phone, phone_number_id, expires_at
  into v_session
  from public.menu_sessions
  where id = p_menu_session_id
  for update;

  if not found then
    raise exception 'session not found' using errcode = 'P1001';
  end if;

  -- VALIDACIÓN 9: Sesión vigente (revalidada dentro de la transacción).
  if v_session.expires_at <= now() then
    raise exception 'session expired' using errcode = 'P1001';
  end if;

  -- El teléfono sale de la sesión, nunca del request.
  v_customer_phone := v_session.customer_phone;

  -- BÚSQUEDA: Pedido existente para esta sesión (una sola consulta).
  select
    id,
    order_number,
    customer_name,
    delivery_type,
    status,
    subtotal_amount,
    delivery_amount,
    total_amount,
    payment_method,
    delivery_pricing,
    delivery_quote_status,
    delivery_distance_meters,
    checkout_fingerprint,
    created_at
  into v_existing_order
  from public.orders
  where menu_session_id = p_menu_session_id
  limit 1;

  -- REINTENTO vs. REUTILIZACIÓN DE SESIÓN.
  if found then
    if v_existing_order.checkout_fingerprint is distinct from p_checkout_fingerprint then
      raise exception 'session already used with a different cart' using errcode = 'P1003';
    end if;

    -- Reintento legítimo: mismo carrito, mismo pedido.
    return jsonb_build_object(
      'order_id', v_existing_order.id,
      'order_number', v_existing_order.order_number,
      'customer_name', v_existing_order.customer_name,
      'delivery_type', v_existing_order.delivery_type,
      'status', v_existing_order.status,
      'subtotal_amount', v_existing_order.subtotal_amount,
      'delivery_amount', v_existing_order.delivery_amount,
      'total_amount', v_existing_order.total_amount,
      'payment_method', v_existing_order.payment_method,
      'delivery_pricing', v_existing_order.delivery_pricing,
      'delivery_quote_status', v_existing_order.delivery_quote_status,
      'delivery_distance_meters', v_existing_order.delivery_distance_meters,
      'created_at', v_existing_order.created_at,
      'created', false
    );
  end if;

  -- BLOQUEO 2: Productos con FOR SHARE, en orden determinista por code.
  for v_item in
    select btrim(t.code) as code, t.quantity as quantity
    from jsonb_to_recordset(p_items_json)
      as t(code text, quantity integer)
    order by btrim(t.code) asc
  loop
    if v_item.code is null or v_item.code = '' then
      raise exception 'product code cannot be empty' using errcode = '22023';
    end if;

    if v_item.quantity is null then
      raise exception 'quantity required' using errcode = '22023';
    end if;

    if v_item.quantity < 1 or v_item.quantity > 10 then
      raise exception 'quantity must be 1-10' using errcode = '22023';
    end if;

    select *
    into v_menu_item
    from public.menu_items
    where code = v_item.code
      and is_active = true
    for share;

    if not found then
      raise exception 'product not found or inactive: %', v_item.code
        using errcode = 'P1002';
    end if;
  end loop;

  -- CÁLCULO: Subtotal desde public.menu_items (nunca del request).
  select coalesce(
    sum(((item ->> 'quantity')::integer) * m.price),
    0
  )
  into v_subtotal
  from jsonb_array_elements(p_items_json) as item
  join public.menu_items m
    on m.code = btrim(item ->> 'code')
   and m.is_active = true;

  if v_subtotal <= 0 then
    raise exception 'order total must be positive' using errcode = '22023';
  end if;

  -- El costo de envío se define fuera de la web en esta fase (0 hasta cotizar).
  v_total := v_subtotal;

  -- ESTADO INICIAL según delivery_type (SIN CAMBIOS respecto a v2).
  if p_delivery_type = 'pickup' then
    v_initial_status := 'confirmed';
    v_confirmed_at := now();
  else
    v_initial_status := 'awaiting_location';
    v_confirmed_at := null;
  end if;

  -- 6D.2B: el SERVIDOR deriva el modo de pricing (el cliente no lo envía).
  if p_delivery_type = 'delivery' then
    v_delivery_pricing := 'dynamic';
    v_delivery_quote_status := 'pending';
  else
    v_delivery_pricing := null;
    v_delivery_quote_status := null;
  end if;

  -- INSERCIÓN 1: public.orders (con payment_method + campos de pricing dinámico).
  insert into public.orders (
    menu_session_id,
    checkout_fingerprint,
    customer_phone,
    customer_name,
    delivery_type,
    notes,
    status,
    subtotal_amount,
    delivery_amount,
    total_amount,
    payment_method,
    delivery_pricing,
    delivery_quote_status,
    confirmed_at,
    flow_token,
    source_message_id,
    raw_flow_response,
    location_request_message_id
  ) values (
    p_menu_session_id,
    p_checkout_fingerprint,
    v_customer_phone,
    v_customer_name_clean,
    p_delivery_type,
    v_notes_clean,
    v_initial_status,
    v_subtotal,
    0,
    v_total,
    p_payment_method,
    v_delivery_pricing,
    v_delivery_quote_status,
    v_confirmed_at,
    null,
    null,
    null,
    null
  )
  returning id, order_number
  into v_order_id, v_order_number;

  -- INSERCIÓN 2: public.order_items (snapshots).
  insert into public.order_items (
    order_id,
    menu_item_id,
    product_code,
    product_name_snapshot,
    unit_price_snapshot,
    quantity,
    subtotal
  )
  select
    v_order_id,
    m.id,
    m.code,
    m.name,
    m.price,
    (item ->> 'quantity')::integer,
    m.price * ((item ->> 'quantity')::integer)
  from jsonb_array_elements(p_items_json) as item
  join public.menu_items m
    on m.code = btrim(item ->> 'code')
   and m.is_active = true;

  -- RESPUESTA: pedido nuevo (created = true). delivery_distance_meters es NULL
  -- hasta que apply_delivery_quote lo escriba (delivery dinámico).
  return jsonb_build_object(
    'order_id', v_order_id,
    'order_number', v_order_number,
    'customer_name', v_customer_name_clean,
    'delivery_type', p_delivery_type,
    'status', v_initial_status,
    'subtotal_amount', v_subtotal,
    'delivery_amount', 0,
    'total_amount', v_total,
    'payment_method', p_payment_method,
    'delivery_pricing', v_delivery_pricing,
    'delivery_quote_status', v_delivery_quote_status,
    'delivery_distance_meters', null,
    'created_at', (select created_at from public.orders where id = v_order_id),
    'created', true
  );

end;
$$;

-- ============================================================================
-- 3. Permisos de v3 — repetidos íntegros desde 0009 (ver cabecera).
--    create_order_web y create_order_web_v2 NO se tocan: el trigger las cubre.
-- ============================================================================

revoke all on function public.create_order_web_v3(uuid, text, text, text, jsonb, text, text)
  from public;
revoke all on function public.create_order_web_v3(uuid, text, text, text, jsonb, text, text)
  from anon;
revoke all on function public.create_order_web_v3(uuid, text, text, text, jsonb, text, text)
  from authenticated;
grant execute on function public.create_order_web_v3(uuid, text, text, text, jsonb, text, text)
  to service_role;

commit;

-- ============================================================================
-- ROLLBACK DE 0024
--
-- ORDEN OBLIGATORIO: primero la base, y SOLO DESPUÉS el revert del commit de
-- código. Al revés queda una UI que vuelve a ofrecer Efectivo contra una base
-- que todavía lo rechaza.
--
-- El cuerpo de v3 que restaura el bloque es la definición EFECTIVA PRE-0024,
-- la que devolvía pg_get_functiondef() sobre la cadena 0001→0023 (idéntica byte
-- a byte a 0009, comprobado). Se deja aquí completa a propósito: un rollback no
-- es momento de reconstruir 345 líneas desde otro archivo.
--
-- Los grants no hace falta reponerlos: "create or replace" los conserva. Se
-- repiten igualmente para que el bloque sea autosuficiente.
--
-- Para ejecutarlo: copiar el contenido del bloque y lanzarlo tal cual.
-- ============================================================================

/*
begin;

drop trigger if exists trg_orders_require_qr on public.orders;
drop function if exists public.orders_require_qr_on_insert();

create or replace function public.create_order_web_v3(
  p_menu_session_id uuid,
  p_customer_name text,
  p_delivery_type text,
  p_notes text,
  p_items_json jsonb,
  p_checkout_fingerprint text,
  p_payment_method text
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_session record;
  v_existing_order record;
  v_element record;
  v_item record;
  v_menu_item record;
  v_order_id uuid;
  v_order_number text;
  v_customer_phone text;
  v_subtotal numeric;
  v_total numeric;
  v_line_count int;
  v_code_count int;
  v_unique_codes int;
  v_code_text text;
  v_quantity_num numeric;
  v_customer_name_clean text;
  v_notes_clean text;
  v_initial_status text;
  v_confirmed_at timestamptz;
  v_delivery_pricing text;
  v_delivery_quote_status text;
begin
  -- VALIDACIÓN 1: Parámetros no nulos.
  if p_menu_session_id is null then
    raise exception 'menu_session_id required' using errcode = '22023';
  end if;

  if p_customer_name is null then
    raise exception 'customer_name required' using errcode = '22023';
  end if;

  if p_delivery_type is null then
    raise exception 'delivery_type required' using errcode = '22023';
  end if;

  if p_checkout_fingerprint is null then
    raise exception 'checkout_fingerprint required' using errcode = '22023';
  end if;

  -- VALIDACIÓN 1b (6D.1): método de pago obligatorio y válido.
  if p_payment_method is null or p_payment_method not in ('cash', 'qr') then
    raise exception 'payment_method must be cash or qr' using errcode = '22023';
  end if;

  -- VALIDACIÓN 2: p_items_json es un array de 1 a 20 líneas.
  if p_items_json is null or jsonb_typeof(p_items_json) <> 'array' then
    raise exception 'items must be a json array' using errcode = '22023';
  end if;

  v_line_count := jsonb_array_length(p_items_json);

  if v_line_count < 1 or v_line_count > 20 then
    raise exception 'items must have 1-20 elements' using errcode = '22023';
  end if;

  -- VALIDACIÓN 3: customer_name normalizado (btrim, 1-100 caracteres).
  v_customer_name_clean := btrim(p_customer_name);

  if v_customer_name_clean is null
     or v_customer_name_clean = ''
     or length(v_customer_name_clean) > 100 then
    raise exception 'customer_name must be 1-100 characters' using errcode = '22023';
  end if;

  -- VALIDACIÓN 4: delivery_type.
  if p_delivery_type not in ('delivery', 'pickup') then
    raise exception 'delivery_type must be delivery or pickup' using errcode = '22023';
  end if;

  -- VALIDACIÓN 5: notes normalizadas (nullif + btrim, máximo 500 caracteres).
  v_notes_clean := nullif(btrim(p_notes), '');

  if v_notes_clean is not null and length(v_notes_clean) > 500 then
    raise exception 'notes must be max 500 characters' using errcode = '22023';
  end if;

  -- VALIDACIÓN 6: checkout_fingerprint es SHA-256 hexadecimal (64 caracteres).
  if p_checkout_fingerprint !~ '^[0-9a-f]{64}$' then
    raise exception 'checkout_fingerprint must be 64 hex characters'
      using errcode = '22023';
  end if;

  -- VALIDACIÓN 7: Estructura de cada elemento del carrito.
  for v_element in
    select value
    from jsonb_array_elements(p_items_json) as t(value)
  loop
    if jsonb_typeof(v_element.value) <> 'object' then
      raise exception 'each item must be a json object' using errcode = '22023';
    end if;

    if jsonb_typeof(v_element.value -> 'code') is distinct from 'string' then
      raise exception 'each item requires a string code' using errcode = '22023';
    end if;

    if jsonb_typeof(v_element.value -> 'quantity') is distinct from 'number' then
      raise exception 'each item requires a numeric quantity' using errcode = '22023';
    end if;

    v_code_text := btrim(v_element.value ->> 'code');

    if v_code_text is null or v_code_text = '' then
      raise exception 'product code cannot be empty' using errcode = '22023';
    end if;

    v_quantity_num := (v_element.value ->> 'quantity')::numeric;

    if v_quantity_num is null or v_quantity_num <> trunc(v_quantity_num) then
      raise exception 'quantity must be an integer' using errcode = '22023';
    end if;

    if v_quantity_num < 1 or v_quantity_num > 10 then
      raise exception 'quantity must be 1-10' using errcode = '22023';
    end if;
  end loop;

  -- VALIDACIÓN 8: Códigos sin duplicados (comparados ya normalizados con btrim).
  select count(*), count(distinct btrim(item ->> 'code'))
  into v_code_count, v_unique_codes
  from jsonb_array_elements(p_items_json) as item;

  if v_code_count <> v_unique_codes then
    raise exception 'duplicate product codes' using errcode = '22023';
  end if;

  -- BLOQUEO 1: Sesión con FOR UPDATE.
  select id, customer_phone, phone_number_id, expires_at
  into v_session
  from public.menu_sessions
  where id = p_menu_session_id
  for update;

  if not found then
    raise exception 'session not found' using errcode = 'P1001';
  end if;

  -- VALIDACIÓN 9: Sesión vigente (revalidada dentro de la transacción).
  if v_session.expires_at <= now() then
    raise exception 'session expired' using errcode = 'P1001';
  end if;

  -- El teléfono sale de la sesión, nunca del request.
  v_customer_phone := v_session.customer_phone;

  -- BÚSQUEDA: Pedido existente para esta sesión (una sola consulta).
  select
    id,
    order_number,
    customer_name,
    delivery_type,
    status,
    subtotal_amount,
    delivery_amount,
    total_amount,
    payment_method,
    delivery_pricing,
    delivery_quote_status,
    delivery_distance_meters,
    checkout_fingerprint,
    created_at
  into v_existing_order
  from public.orders
  where menu_session_id = p_menu_session_id
  limit 1;

  -- REINTENTO vs. REUTILIZACIÓN DE SESIÓN.
  if found then
    if v_existing_order.checkout_fingerprint is distinct from p_checkout_fingerprint then
      raise exception 'session already used with a different cart' using errcode = 'P1003';
    end if;

    -- Reintento legítimo: mismo carrito, mismo pedido.
    return jsonb_build_object(
      'order_id', v_existing_order.id,
      'order_number', v_existing_order.order_number,
      'customer_name', v_existing_order.customer_name,
      'delivery_type', v_existing_order.delivery_type,
      'status', v_existing_order.status,
      'subtotal_amount', v_existing_order.subtotal_amount,
      'delivery_amount', v_existing_order.delivery_amount,
      'total_amount', v_existing_order.total_amount,
      'payment_method', v_existing_order.payment_method,
      'delivery_pricing', v_existing_order.delivery_pricing,
      'delivery_quote_status', v_existing_order.delivery_quote_status,
      'delivery_distance_meters', v_existing_order.delivery_distance_meters,
      'created_at', v_existing_order.created_at,
      'created', false
    );
  end if;

  -- BLOQUEO 2: Productos con FOR SHARE, en orden determinista por code.
  for v_item in
    select btrim(t.code) as code, t.quantity as quantity
    from jsonb_to_recordset(p_items_json)
      as t(code text, quantity integer)
    order by btrim(t.code) asc
  loop
    if v_item.code is null or v_item.code = '' then
      raise exception 'product code cannot be empty' using errcode = '22023';
    end if;

    if v_item.quantity is null then
      raise exception 'quantity required' using errcode = '22023';
    end if;

    if v_item.quantity < 1 or v_item.quantity > 10 then
      raise exception 'quantity must be 1-10' using errcode = '22023';
    end if;

    select *
    into v_menu_item
    from public.menu_items
    where code = v_item.code
      and is_active = true
    for share;

    if not found then
      raise exception 'product not found or inactive: %', v_item.code
        using errcode = 'P1002';
    end if;
  end loop;

  -- CÁLCULO: Subtotal desde public.menu_items (nunca del request).
  select coalesce(
    sum(((item ->> 'quantity')::integer) * m.price),
    0
  )
  into v_subtotal
  from jsonb_array_elements(p_items_json) as item
  join public.menu_items m
    on m.code = btrim(item ->> 'code')
   and m.is_active = true;

  if v_subtotal <= 0 then
    raise exception 'order total must be positive' using errcode = '22023';
  end if;

  -- El costo de envío se define fuera de la web en esta fase (0 hasta cotizar).
  v_total := v_subtotal;

  -- ESTADO INICIAL según delivery_type (SIN CAMBIOS respecto a v2).
  if p_delivery_type = 'pickup' then
    v_initial_status := 'confirmed';
    v_confirmed_at := now();
  else
    v_initial_status := 'awaiting_location';
    v_confirmed_at := null;
  end if;

  -- 6D.2B: el SERVIDOR deriva el modo de pricing (el cliente no lo envía).
  if p_delivery_type = 'delivery' then
    v_delivery_pricing := 'dynamic';
    v_delivery_quote_status := 'pending';
  else
    v_delivery_pricing := null;
    v_delivery_quote_status := null;
  end if;

  -- INSERCIÓN 1: public.orders (con payment_method + campos de pricing dinámico).
  insert into public.orders (
    menu_session_id,
    checkout_fingerprint,
    customer_phone,
    customer_name,
    delivery_type,
    notes,
    status,
    subtotal_amount,
    delivery_amount,
    total_amount,
    payment_method,
    delivery_pricing,
    delivery_quote_status,
    confirmed_at,
    flow_token,
    source_message_id,
    raw_flow_response,
    location_request_message_id
  ) values (
    p_menu_session_id,
    p_checkout_fingerprint,
    v_customer_phone,
    v_customer_name_clean,
    p_delivery_type,
    v_notes_clean,
    v_initial_status,
    v_subtotal,
    0,
    v_total,
    p_payment_method,
    v_delivery_pricing,
    v_delivery_quote_status,
    v_confirmed_at,
    null,
    null,
    null,
    null
  )
  returning id, order_number
  into v_order_id, v_order_number;

  -- INSERCIÓN 2: public.order_items (snapshots).
  insert into public.order_items (
    order_id,
    menu_item_id,
    product_code,
    product_name_snapshot,
    unit_price_snapshot,
    quantity,
    subtotal
  )
  select
    v_order_id,
    m.id,
    m.code,
    m.name,
    m.price,
    (item ->> 'quantity')::integer,
    m.price * ((item ->> 'quantity')::integer)
  from jsonb_array_elements(p_items_json) as item
  join public.menu_items m
    on m.code = btrim(item ->> 'code')
   and m.is_active = true;

  -- RESPUESTA: pedido nuevo (created = true). delivery_distance_meters es NULL
  -- hasta que apply_delivery_quote lo escriba (delivery dinámico).
  return jsonb_build_object(
    'order_id', v_order_id,
    'order_number', v_order_number,
    'customer_name', v_customer_name_clean,
    'delivery_type', p_delivery_type,
    'status', v_initial_status,
    'subtotal_amount', v_subtotal,
    'delivery_amount', 0,
    'total_amount', v_total,
    'payment_method', p_payment_method,
    'delivery_pricing', v_delivery_pricing,
    'delivery_quote_status', v_delivery_quote_status,
    'delivery_distance_meters', null,
    'created_at', (select created_at from public.orders where id = v_order_id),
    'created', true
  );

end;
$$;

revoke all on function public.create_order_web_v3(uuid, text, text, text, jsonb, text, text)
  from public;
revoke all on function public.create_order_web_v3(uuid, text, text, text, jsonb, text, text)
  from anon;
revoke all on function public.create_order_web_v3(uuid, text, text, text, jsonb, text, text)
  from authenticated;
grant execute on function public.create_order_web_v3(uuid, text, text, text, jsonb, text, text)
  to service_role;

commit;
*/
