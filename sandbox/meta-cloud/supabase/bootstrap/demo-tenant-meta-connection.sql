-- ============================================================================
-- SANDBOX Meta Cloud API — tenant demo + sede + conexión meta_cloud
--
-- SOLO SANDBOX. Crea las TRES filas que el App Review necesita: un tenant de
-- demostración, su sede y su conexión de WhatsApp Cloud API directa.
--
--     smarky-demo → sede demo → whatsapp_connections (provider = meta_cloud)
--
-- ── ESTE SCRIPT SE NIEGA A CORRER EN PRODUCTION ─────────────────────────────
--
-- La primera guarda comprueba que la base NO tiene el motor comercial
-- (`public.orders`) ni el tenant `la-fija`. Si alguien lo pega en el SQL Editor
-- del proyecto equivocado, aborta antes de leer nada más. No depende de que la
-- persona acierte de proyecto.
--
-- ── MARCADORES ──────────────────────────────────────────────────────────────
--
-- `__META_PHONE_NUMBER_ID__` y `__META_WABA_ID__` se sustituyen en una COPIA
-- fuera del repositorio, justo antes de aplicar (mismo procedimiento que 2C.0).
-- Son identificadores de Meta, no secretos, pero atan el archivo a una cuenta.
--
-- La credencial NO aparece: la conexión guarda la referencia
-- `env:META_SYSTEM_USER_TOKEN`, y el token vive solo en las variables de
-- entorno del deployment del sandbox.
--
-- ── CÓMO SE EJECUTA ─────────────────────────────────────────────────────────
--
-- Una vez, en el proyecto Supabase del SANDBOX, después de las 6 migraciones
-- de `sandbox/meta-cloud/supabase/migrations/`:
--
--   1. copiar este archivo fuera del repo;
--   2. sustituir TODAS las apariciones de los dos marcadores;
--   3. comprobar que la copia no contiene ninguno de los dos marcadores;
--   4. aplicar la copia; 5. borrarla.
--
-- No idempotente a propósito: si ya existe un tenant, aborta.
-- ============================================================================

begin;

-- ============================================================================
-- 1. GUARDAS
-- ============================================================================

do $$
declare
  v_phone       text := '__META_PHONE_NUMBER_ID__';
  v_waba        text := '__META_WABA_ID__';
  v_migraciones integer;
  v_ultima      text;
  v_n           integer;
begin
  -- ── esto tiene que ser el SANDBOX, no Production ─────────────────────────
  if to_regclass('public.orders') is not null
     or to_regclass('public.payment_proofs') is not null
     or to_regclass('public.menu_items') is not null then
    raise exception 'bootstrap sandbox abortado: la base tiene el motor comercial (orders/payment_proofs/menu_items); esto NO es el sandbox de Meta';
  end if;

  if exists (select 1 from public.tenants where slug = 'la-fija') then
    raise exception 'bootstrap sandbox abortado: existe el tenant la-fija; esto NO es el sandbox de Meta';
  end if;

  -- ── marcadores sustituidos y con forma de id de Meta ─────────────────────
  if v_phone like '%\_\_%' or v_waba like '%\_\_%' then
    raise exception 'bootstrap sandbox abortado: el archivo conserva marcadores sin sustituir';
  end if;

  -- Ids de Meta: solo dígitos. Texto, sin cast numérico (ceros a la izquierda).
  if v_phone !~ '^[0-9]{5,32}$' then
    raise exception 'bootstrap sandbox abortado: phone_number_id con formato inesperado (****%)', right(v_phone, 4);
  end if;

  if v_waba !~ '^[0-9]{5,32}$' then
    raise exception 'bootstrap sandbox abortado: waba_id con formato inesperado (****%)', right(v_waba, 4);
  end if;

  -- ── historia de migraciones: exactamente la del sandbox ─────────────────
  select count(*), max(version) into v_migraciones, v_ultima
    from supabase_migrations.schema_migrations;

  if v_migraciones <> 6 or v_ultima <> '20261205100500' then
    raise exception 'bootstrap sandbox abortado: se esperaban 6 migraciones con ultima 20261205100500; hay % con ultima %',
      v_migraciones, coalesce(v_ultima, '(ninguna)');
  end if;

  -- ── base vacía: estas son las PRIMERAS filas ─────────────────────────────
  select (select count(*) from public.tenants)
       + (select count(*) from public.locations)
       + (select count(*) from public.whatsapp_connections)
       + (select count(*) from public.whatsapp_conversations)
       + (select count(*) from public.whatsapp_messages)
       + (select count(*) from public.whatsapp_pending_statuses)
    into v_n;

  if v_n <> 0 then
    raise exception 'bootstrap sandbox abortado: la base ya tiene % fila(s) en el eje tenant/canal', v_n;
  end if;

  raise notice 'bootstrap sandbox: estado verificado';
end $$;


-- ============================================================================
-- 2. LAS TRES FILAS — una sola sentencia encadenada con `returning`
-- ============================================================================

with tenant as (
  insert into public.tenants (slug, name, status)
  values ('smarky-demo', 'Smarky Demo', 'active')
  returning id
),
sede as (
  insert into public.locations (tenant_id, name, is_primary, status)
  select tenant.id, 'Sede demo', true, 'active'
    from tenant
  returning id, tenant_id
)
insert into public.whatsapp_connections
  (tenant_id, location_id, provider, phone_number_id, waba_id, credential_ref, status)
select sede.tenant_id, sede.id, 'meta_cloud', '__META_PHONE_NUMBER_ID__', '__META_WABA_ID__',
       'env:META_SYSTEM_USER_TOKEN', 'connected'
  from sede;


-- ============================================================================
-- 3. ASSERTS — antes del commit
-- ============================================================================

do $$
declare
  v_tenant   uuid;
  v_conn     record;
  v_esperado text := '__META_PHONE_NUMBER_ID__';
begin
  select id into strict v_tenant from public.tenants where slug = 'smarky-demo';

  if (select count(*) from public.tenants) <> 1
     or (select count(*) from public.locations) <> 1
     or (select count(*) from public.whatsapp_connections) <> 1 then
    raise exception 'assert fallido: se esperaba exactamente 1 tenant, 1 sede y 1 conexion';
  end if;

  select w.tenant_id, w.provider, w.phone_number_id, w.status, w.credential_ref, w.location_id
    into strict v_conn
    from public.whatsapp_connections w;

  if v_conn.tenant_id <> v_tenant then
    raise exception 'assert fallido: la conexion no cuelga del tenant demo';
  end if;

  if v_conn.provider <> 'meta_cloud' or v_conn.status <> 'connected' then
    raise exception 'assert fallido: conexion (provider=%, status=%)', v_conn.provider, v_conn.status;
  end if;

  if v_conn.phone_number_id is distinct from v_esperado then
    raise exception 'assert fallido: phone_number_id guardado (****%) distinto del solicitado (****%)',
      right(coalesce(v_conn.phone_number_id, ''), 4), right(v_esperado, 4);
  end if;

  if v_conn.credential_ref is distinct from 'env:META_SYSTEM_USER_TOKEN' then
    raise exception 'assert fallido: credential_ref inesperada';
  end if;

  if v_conn.location_id is null then
    raise exception 'assert fallido: la conexion quedo sin sede';
  end if;

  raise notice 'bootstrap sandbox: tenant %, canal meta_cloud ****% creados', v_tenant, right(v_esperado, 4);
end $$;

commit;
