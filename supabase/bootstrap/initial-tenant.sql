-- ============================================================================
-- Smarky Orders SaaS — Bootstrap del tenant inicial (Fase 2A.2A)
--
-- Da de alta el PRIMER tenant de la plataforma: La Fija. Es el dato que le
-- falta a la Fase 2B para poder backfillear `tenant_id` en las tablas de
-- dominio resolviendo el tenant por un slug estable.
--
-- ── POR QUÉ ESTE ARCHIVO NO ES UNA MIGRACIÓN ────────────────────────────────
--
-- `supabase/migrations/` describe el ESQUEMA. Esto son DATOS DE NEGOCIO: la
-- identidad de un restaurante concreto. Si viviera ahí, cada entorno nuevo
-- —dev, staging, el de un desarrollador que acaba de entrar— nacería con «La
-- Fija» dentro, y el segundo restaurante exigiría otra migración, y el tercero
-- otra. La historia de migraciones dejaría de describir el esquema para
-- convertirse en un registro de clientes.
--
-- Por eso vive fuera, versionado igual pero aplicado a mano una sola vez por
-- entorno, y NO consume número de migración: `0029` sigue libre para la
-- migración de `tenant_id` en dominio.
--
-- ── ALCANCE DELIBERADAMENTE REDUCIDO ────────────────────────────────────────
--
-- Crea el tenant y NADA MÁS. No crea `locations` ni `whatsapp_connections`
-- porque los dos datos que harían falta —el nombre de la sucursal y el
-- `phone_number_id` de Kapso— no constan en el repositorio ni en la base. El
-- esquema no los necesita para que el tenant exista, y Fase 2B tampoco: le
-- basta con que la fila de `tenants` esté ahí.
--
-- Inventar cualquiera de los dos sería peor que no tenerlos: un nombre de
-- sucursal falso se queda para siempre, y un `phone_number_id` equivocado
-- enrutaría los mensajes de un restaurante al otro.
--
-- ── CÓMO SE EJECUTA ─────────────────────────────────────────────────────────
--
-- Manualmente, UNA sola vez por entorno, después de 0028 y antes de 0029.
-- No es idempotente a propósito: ver el bloque de guardas.
-- ============================================================================

begin;

-- ============================================================================
-- 1. GUARDAS — el estado real tiene que ser EXACTAMENTE el previsto
--
-- ══ POR QUÉ NO HAY `on conflict do nothing` ════════════════════════════════
--
-- La tentación es hacerlo reejecutable. Se descarta: `on conflict do nothing`
-- no da idempotencia aquí, da SILENCIO. Si al ejecutarlo ya existiera un
-- tenant, querríamos enterarnos —significa que alguien más lo creó, o que este
-- script ya corrió, o que estamos apuntando al entorno equivocado—, y las tres
-- cosas piden una persona mirando, no una sentencia que no hace nada y
-- devuelve éxito.
--
-- Es el mismo criterio con el que 0028 dejó su índice sin `if not exists` y
-- con el que 0026 aborta en vez de adivinar: en este proyecto, un estado
-- inesperado se grita.
--
-- ══ POR QUÉ SE COMPRUEBA TANTO ═════════════════════════════════════════════
--
-- Este script escribe en Production con `service_role`, que salta RLS. La
-- única barrera real entre «crear el tenant correcto» y «escribir en la base
-- equivocada» es esta lista. Cada condición identifica al entorno: una base
-- SaaS recién bootstrapeada tiene 28 migraciones, once productos del seed de
-- La Fija y cero de todo lo demás. Si una sola no cuadra, no es esta base.
-- ============================================================================

do $$
declare
  v_migraciones   integer;
  v_ultima        text;
  v_tenants       integer;
  v_locations     integer;
  v_wa            integer;
  v_memberships   integer;
  v_profiles      integer;
  v_users         integer;
  v_menu          integer;
  v_menu_activos  integer;
  v_menu_tenant   integer;
  v_huella        text;
  v_dominio       bigint;
  v_seq_llamada   boolean;
  v_seq_valor     bigint;
begin
  -- ── historia de migraciones ────────────────────────────────────────────
  select count(*), max(version) into v_migraciones, v_ultima
    from supabase_migrations.schema_migrations;

  if v_migraciones <> 28 or v_ultima <> '0028' then
    raise exception 'bootstrap abortado: se esperaban 28 migraciones con ultima 0028; hay % con ultima %',
      v_migraciones, coalesce(v_ultima, '(ninguna)');
  end if;

  if exists (select 1 from supabase_migrations.schema_migrations where version = '0029') then
    raise exception 'bootstrap abortado: 0029 ya esta aplicada; este script va ANTES de la migracion de dominio';
  end if;

  -- ── el tenant core tiene que estar virgen ──────────────────────────────
  select count(*) into v_tenants     from public.tenants;
  select count(*) into v_locations   from public.locations;
  select count(*) into v_wa          from public.whatsapp_connections;
  select count(*) into v_memberships from public.memberships;
  select count(*) into v_profiles    from public.profiles;
  select count(*) into v_users       from auth.users;

  if v_tenants <> 0 then
    raise exception 'bootstrap abortado: ya existen % tenant(s); este script solo crea el PRIMERO', v_tenants;
  end if;

  if v_locations <> 0 or v_wa <> 0 or v_memberships <> 0 or v_profiles <> 0 or v_users <> 0 then
    raise exception 'bootstrap abortado: el tenant core no esta vacio (locations=%, whatsapp_connections=%, memberships=%, profiles=%, auth.users=%)',
      v_locations, v_wa, v_memberships, v_profiles, v_users;
  end if;

  -- ── el catálogo tiene que ser el de La Fija ────────────────────────────
  --
  -- Once productos, los once activos, y la huella exacta de
  -- (code, precio, categoria). Es lo que identifica que esta base es la que
  -- creemos: cualquier otro restaurante tendria otra huella.
  select count(*), count(*) filter (where is_active) into v_menu, v_menu_activos
    from public.menu_items;

  if v_menu <> 11 or v_menu_activos <> 11 then
    raise exception 'bootstrap abortado: se esperaban 11 menu_items activos; hay % (% activos)',
      v_menu, v_menu_activos;
  end if;

  select md5(string_agg(code || '#' || price::text || '#' || category, '|' order by code collate "C"))
    into v_huella
    from public.menu_items;

  if v_huella is distinct from '6a5ca96410186e95bc94f0684254b7bf' then
    raise exception 'bootstrap abortado: el catalogo no es el esperado (huella % en vez de 6a5ca96410186e95bc94f0684254b7bf)',
      coalesce(v_huella, '(vacio)');
  end if;

  -- ── `menu_items` todavía NO puede tener `tenant_id` ────────────────────
  --
  -- Si la tuviera, 0029 ya habria corrido y este script llegaria tarde: el
  -- backfill se habria hecho sin tenant, o con otro.
  select count(*) into v_menu_tenant
    from pg_attribute a
   where a.attrelid = to_regclass('public.menu_items')
     and a.attname = 'tenant_id' and a.attnum > 0 and not a.attisdropped;

  if v_menu_tenant <> 0 then
    raise exception 'bootstrap abortado: menu_items ya tiene columna tenant_id; 0029 ya se aplico';
  end if;

  -- ── cero tráfico: esta base nunca ha atendido a un cliente ─────────────
  select (select count(*) from public.orders)               + (select count(*) from public.order_items)
       + (select count(*) from public.order_notifications)  + (select count(*) from public.webhook_events)
       + (select count(*) from public.menu_sessions)        + (select count(*) from public.payment_proofs)
       + (select count(*) from public.payment_attempts)     + (select count(*) from public.agent_conversations)
       + (select count(*) from public.agent_messages)       + (select count(*) from public.agent_runs)
       + (select count(*) from public.agent_control_events) + (select count(*) from public.menu_send_deliveries)
    into v_dominio;

  if v_dominio <> 0 then
    raise exception 'bootstrap abortado: hay % fila(s) en tablas de dominio; esta base ya tiene datos', v_dominio;
  end if;

  -- La prueba mas dura de todas: `nextval` sobre esta secuencia no se ha
  -- llamado JAMAS. No es «cero pedidos ahora mismo», es «cero pedidos nunca»,
  -- que ningun borrado posterior podria falsear.
  select is_called, last_value into v_seq_llamada, v_seq_valor from public.order_number_seq;

  if v_seq_llamada is distinct from false or v_seq_valor is distinct from 1 then
    raise exception 'bootstrap abortado: order_number_seq ya se uso (is_called=%, last_value=%); esta base emitio pedidos',
      v_seq_llamada, v_seq_valor;
  end if;

  raise notice 'bootstrap: estado verificado, la base esta virgen y es la esperada';
end $$;


-- ============================================================================
-- 2. EL ÚNICO DATO QUE ESTE SCRIPT ESCRIBE
--
-- Sin `id`: lo genera el default `gen_random_uuid()` de la tabla. Un UUID
-- literal aqui ataria este archivo a una base concreta y volveria imposible
-- reproducir el bootstrap en otro entorno sin editarlo.
--
-- `status` va explicito aunque su default sea 'active': lo que un script de
-- bootstrap escribe debe leerse en el propio script, no deducirse del esquema.
--
-- El slug es la IDENTIDAD ESTABLE. Es lo que 0029 usara para resolver el
-- tenant con `into strict`, y por eso importa que sea corto, en minusculas y
-- que nunca cambie: `tenants_slug_unique` lo garantiza unico y
-- `tenants_slug_format` que respete el formato.
-- ============================================================================

insert into public.tenants (slug, name, status)
values ('la-fija', 'La Fija', 'active');


-- ============================================================================
-- 3. ASSERTS — dentro de la MISMA transacción, antes del commit
--
-- Un assert despues del `commit` seria un informe. Aqui es una barrera: si
-- algo no cuadra, la transaccion entera revierte y la fila nunca existio.
--
-- Se comprueba tanto lo que el script DEBIA hacer (el tenant, exacto) como lo
-- que NO debia tocar (todo lo demas, igual que antes).
-- ============================================================================

do $$
declare
  v_tenants     integer;
  v_slug        text;
  v_name        text;
  v_status      text;
  v_locations   integer;
  v_wa          integer;
  v_memberships integer;
  v_profiles    integer;
  v_users       integer;
  v_menu        integer;
  v_dominio     bigint;
  v_seq_llamada boolean;
  v_migraciones integer;
begin
  select count(*) into v_tenants from public.tenants;

  if v_tenants <> 1 then
    raise exception 'assert fallido: se esperaba 1 tenant, hay %', v_tenants;
  end if;

  -- Se resuelve POR SLUG, no por «la unica fila»: es exactamente como lo hara
  -- 0029, asi que si el slug no resolviera, queremos saberlo ahora.
  select t.slug, t.name, t.status into strict v_slug, v_name, v_status
    from public.tenants t where t.slug = 'la-fija';

  if v_slug <> 'la-fija' or v_name <> 'La Fija' or v_status <> 'active' then
    raise exception 'assert fallido: el tenant quedo como (slug=%, name=%, status=%)',
      v_slug, v_name, v_status;
  end if;

  -- ── nada mas se movio ──────────────────────────────────────────────────
  select count(*) into v_locations   from public.locations;
  select count(*) into v_wa          from public.whatsapp_connections;
  select count(*) into v_memberships from public.memberships;
  select count(*) into v_profiles    from public.profiles;
  select count(*) into v_users       from auth.users;

  if v_locations <> 0 or v_wa <> 0 or v_memberships <> 0 or v_profiles <> 0 or v_users <> 0 then
    raise exception 'assert fallido: el bootstrap toco mas de lo debido (locations=%, whatsapp_connections=%, memberships=%, profiles=%, auth.users=%)',
      v_locations, v_wa, v_memberships, v_profiles, v_users;
  end if;

  select count(*) into v_menu from public.menu_items;

  if v_menu <> 11 then
    raise exception 'assert fallido: menu_items paso de 11 a %', v_menu;
  end if;

  select (select count(*) from public.orders)               + (select count(*) from public.order_items)
       + (select count(*) from public.order_notifications)  + (select count(*) from public.webhook_events)
       + (select count(*) from public.menu_sessions)        + (select count(*) from public.payment_proofs)
       + (select count(*) from public.payment_attempts)     + (select count(*) from public.agent_conversations)
       + (select count(*) from public.agent_messages)       + (select count(*) from public.agent_runs)
       + (select count(*) from public.agent_control_events) + (select count(*) from public.menu_send_deliveries)
    into v_dominio;

  if v_dominio <> 0 then
    raise exception 'assert fallido: aparecieron % fila(s) de dominio', v_dominio;
  end if;

  select is_called into v_seq_llamada from public.order_number_seq;

  if v_seq_llamada is distinct from false then
    raise exception 'assert fallido: order_number_seq se consumio durante el bootstrap';
  end if;

  select count(*) into v_migraciones from supabase_migrations.schema_migrations;

  if v_migraciones <> 28 then
    raise exception 'assert fallido: la historia de migraciones paso de 28 a %', v_migraciones;
  end if;

  raise notice 'bootstrap: tenant % creado y verificado; nada mas cambio', v_slug;
end $$;

commit;
