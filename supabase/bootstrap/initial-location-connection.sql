-- ============================================================================
-- Smarky Orders SaaS — Sede inicial + conexión de WhatsApp (Fase 2C.0)
--
-- Da de alta las DOS filas que le faltan al resolver de 2C.1 para poder
-- responder la única pregunta que sabe hacer:
--
--     phone_number_id  →  whatsapp_connections  →  TenantContext
--
-- Hoy esa consulta no encuentra nada, porque `whatsapp_connections` está
-- vacía. Este script la puebla con la conexión real de La Fija.
--
-- Estado sobre el que se diseñó (leído, no supuesto):
--   30 migraciones · última 0030
--   tenants = 1  (slug `la-fija`, status `active`)
--   locations = 0 · whatsapp_connections = 0
--
-- ── POR QUÉ ESTE ARCHIVO NO ES UNA MIGRACIÓN ────────────────────────────────
--
-- Mismo criterio que `initial-tenant.sql`: `supabase/migrations/` describe el
-- ESQUEMA; esto son DATOS DE NEGOCIO —la sede de un restaurante concreto y su
-- número de WhatsApp—. Si viviera ahí, cada entorno nuevo nacería con la sede
-- de La Fija dentro, y el segundo restaurante exigiría otra migración. No
-- consume número de migración: 0031 sigue libre.
--
-- ── LOS DOS VALORES NO ESTÁN EN EL ARCHIVO, Y ES DELIBERADO ─────────────────
--
-- `__LOCATION_NAME__` y `__KAPSO_PHONE_NUMBER_ID__` son marcadores. Se
-- sustituyen JUSTO ANTES de aplicar, sobre una copia fuera del repositorio.
--
-- El `phone_number_id` no es un secreto —no autoriza nada por sí solo— pero sí
-- es el identificador operativo de un canal concreto de Production. Versionarlo
-- lo dejaría para siempre en la historia de git y ataría este archivo a un
-- despliegue. El nombre de la sede tampoco se inventa: lo da el propietario.
--
-- La guarda de abajo ABORTA si el archivo llega a la base sin sustituir, así
-- que el marcador no puede colarse a una fila por descuido.
--
-- ── CÓMO SE EJECUTA ─────────────────────────────────────────────────────────
--
-- Manualmente, UNA sola vez por entorno, después de 0030:
--
--   1. copiar este archivo fuera del repo;
--   2. sustituir TODAS las apariciones de los dos marcadores (también las de
--      estos comentarios) por los valores reales; una comilla simple en el
--      nombre se escribe doble (`''`);
--   3. comprobar que la copia ya no contiene ninguno de los dos marcadores
--      (no buscar `__` a secas: el comentario de la guarda contiene `%__%`);
--   4. aplicar la copia;
--   5. borrar la copia.
--
-- No es idempotente a propósito: ver el bloque de guardas.
-- ============================================================================

begin;

-- ============================================================================
-- 1. GUARDAS — el estado real tiene que ser EXACTAMENTE el previsto
--
-- ══ POR QUÉ NO HAY `on conflict do nothing` ════════════════════════════════
--
-- No daría idempotencia, daría SILENCIO. Si al ejecutarlo ya existiera una
-- conexión, querríamos enterarnos —significa que alguien más la creó, que este
-- script ya corrió, o que estamos apuntando al entorno equivocado—, y las tres
-- cosas piden una persona mirando, no una sentencia que no hace nada y devuelve
-- éxito. Mismo criterio que `initial-tenant.sql` y que 0028.
--
-- ══ POR QUÉ SE COMPRUEBA TANTO ═════════════════════════════════════════════
--
-- Este script escribe en Production con `service_role`, que salta RLS. La única
-- barrera entre «crear la conexión correcta» y «escribir en la base equivocada»
-- es esta lista.
--
-- Y hay un riesgo peor que escribir en la base equivocada: escribir el
-- `phone_number_id` equivocado. Ese valor es lo que decide DE QUÉ NEGOCIO es
-- cada mensaje entrante. Una conexión mal dada de alta no da un error: enruta
-- los pedidos de un restaurante al otro, en silencio y para siempre.
-- ============================================================================

do $$
declare
  v_migraciones integer;
  v_ultima      text;
  v_tenants     integer;
  v_tenant_id   uuid;
  v_status      text;
  v_locations   integer;
  v_wa          integer;
  v_dup         integer;
  v_nombre      text := '__LOCATION_NAME__';
  v_phone       text := '__KAPSO_PHONE_NUMBER_ID__';
begin
  -- ── los marcadores TIENEN que haberse sustituido ───────────────────────
  --
  -- Se comprueba antes que nada: si el archivo llegó crudo, no queremos ni
  -- mirar el resto. `%__%` cubre los dos marcadores y cualquier otro que se
  -- añada en el futuro sin acordarse de esta guarda.
  if v_nombre like '%\_\_%' or v_phone like '%\_\_%' then
    raise exception 'bootstrap abortado: el archivo conserva marcadores sin sustituir (nombre=%, phone=****%)',
      v_nombre, right(v_phone, 4);
  end if;

  -- ── los dos valores tienen que ser utilizables ─────────────────────────
  --
  -- `btrim(...) = ''` es exactamente lo que rechazan `locations_name_not_empty`
  -- y `whatsapp_connections_phone_number_id_not_empty`. Se comprueba aquí para
  -- fallar con un mensaje que explique el problema, no con una violación de
  -- CHECK. El `phone_number_id` NO se convierte a número: es un identificador
  -- del proveedor, y pasarlo por un cast perdería ceros a la izquierda.
  if v_nombre is null or btrim(v_nombre) = '' then
    raise exception 'bootstrap abortado: el nombre de la sede esta vacio';
  end if;

  if v_phone is null or btrim(v_phone) = '' then
    raise exception 'bootstrap abortado: el phone_number_id esta vacio';
  end if;

  -- ── historia de migraciones ────────────────────────────────────────────
  select count(*), max(version) into v_migraciones, v_ultima
    from supabase_migrations.schema_migrations;

  if v_migraciones <> 30 or v_ultima <> '0030' then
    raise exception 'bootstrap abortado: se esperaban 30 migraciones con ultima 0030; hay % con ultima %',
      v_migraciones, coalesce(v_ultima, '(ninguna)');
  end if;

  -- ── el tenant tiene que existir, ser uno solo, y estar activo ──────────
  --
  -- Se resuelve POR SLUG, nunca por «el unico tenant» ni por «el primero»: el
  -- dia que haya dos restaurantes, «el primero» eligiria uno al azar.
  select count(*) into v_tenants from public.tenants where slug = 'la-fija';

  if v_tenants <> 1 then
    raise exception 'bootstrap abortado: se esperaba exactamente 1 tenant con slug la-fija; hay %', v_tenants;
  end if;

  select t.id, t.status into strict v_tenant_id, v_status
    from public.tenants t where t.slug = 'la-fija';

  if v_status <> 'active' then
    raise exception 'bootstrap abortado: el tenant la-fija esta en estado %, no active', v_status;
  end if;

  -- ── la sede y la conexión tienen que ser las PRIMERAS ──────────────────
  select count(*) into v_locations from public.locations;
  select count(*) into v_wa        from public.whatsapp_connections;

  if v_locations <> 0 then
    raise exception 'bootstrap abortado: ya existen % location(s); este script crea la PRIMERA', v_locations;
  end if;

  if v_wa <> 0 then
    raise exception 'bootstrap abortado: ya existen % whatsapp_connection(s); este script crea la PRIMERA', v_wa;
  end if;

  -- ── el canal no puede estar ya dado de alta ────────────────────────────
  --
  -- Redundante con `v_wa = 0` hoy, y aun asi se comprueba: es la condicion que
  -- seguira siendo cierta cuando este script se reutilice para el SEGUNDO
  -- restaurante, y `uq_whatsapp_connections_phone_number_id` la convertiria en
  -- un 23505 que no explica nada.
  select count(*) into v_dup
    from public.whatsapp_connections where phone_number_id = v_phone;

  if v_dup <> 0 then
    raise exception 'bootstrap abortado: el phone_number_id ****% ya esta dado de alta en % conexion(es)',
      right(v_phone, 4), v_dup;
  end if;

  raise notice 'bootstrap: estado verificado, tenant % listo para recibir su sede y su canal', v_tenant_id;
end $$;


-- ============================================================================
-- 2. LAS DOS ÚNICAS FILAS QUE ESTE SCRIPT ESCRIBE
--
-- Una sola sentencia con CTE, y no dos `insert` sueltos, por una razón concreta:
-- `returning` devuelve la fila RECIÉN creada, así que la conexión queda colgada
-- de ESA sede y no de «la sede primaria que hubiera». Con las guardas de arriba
-- las dos formas coinciden hoy; con datos previos no coincidirían, y la versión
-- de dos sentencias fallaría en silencio hacia la fila equivocada.
--
-- Sin `id` literal en ninguna de las dos: los genera `gen_random_uuid()`. Un
-- UUID escrito aquí ataría el archivo a una base concreta.
--
-- `is_primary` y los dos `status` van explícitos aunque tengan default: lo que
-- un bootstrap escribe debe leerse en el propio script, no deducirse del
-- esquema. `status = 'connected'` es deliberado —no `pending`—: el resolver de
-- 2C.1 exige `connected` + tenant `active`, y esta conexión representa un canal
-- que YA recibe tráfico real por Kapso.
--
-- `provider_customer_id` y `display_phone_number` se quedan NULL. El esquema
-- los admite y no hay evidencia de sus valores; inventarlos sería peor que no
-- tenerlos, y `display_phone_number` es presentación, nunca identidad.
-- ============================================================================

with sede as (
  insert into public.locations (tenant_id, name, is_primary, status)
  select t.id, '__LOCATION_NAME__', true, 'active'
    from public.tenants t
   where t.slug = 'la-fija'
  returning id, tenant_id
)
insert into public.whatsapp_connections
  (tenant_id, location_id, provider, phone_number_id, status)
select sede.tenant_id, sede.id, 'kapso', '__KAPSO_PHONE_NUMBER_ID__', 'connected'
  from sede;


-- ============================================================================
-- 3. ASSERTS — dentro de la MISMA transacción, antes del commit
--
-- Un assert después del `commit` sería un informe. Aquí es una barrera: si algo
-- no cuadra, la transacción entera revierte y las dos filas nunca existieron.
--
-- Se comprueba tanto lo que el script DEBÍA hacer como lo que NO debía tocar.
-- ============================================================================

do $$
declare
  v_locations   integer;
  v_wa          integer;
  v_tenant_id   uuid;
  v_loc_id      uuid;
  v_loc_tenant  uuid;
  v_loc_nombre  text;
  v_loc_primary boolean;
  v_loc_status  text;
  v_wa_tenant   uuid;
  v_wa_loc      uuid;
  v_wa_provider text;
  v_wa_phone    text;
  v_wa_status   text;
  v_wa_cust     text;
  v_wa_display  text;
  v_tenants     integer;
  v_migraciones integer;
  v_dominio     bigint;
  v_esperado    text := '__KAPSO_PHONE_NUMBER_ID__';
begin
  select count(*) into v_locations from public.locations;
  select count(*) into v_wa        from public.whatsapp_connections;

  if v_locations <> 1 or v_wa <> 1 then
    raise exception 'assert fallido: se esperaba 1 location y 1 connection; hay % y %', v_locations, v_wa;
  end if;

  select t.id into strict v_tenant_id from public.tenants t where t.slug = 'la-fija';

  -- ── la sede ────────────────────────────────────────────────────────────
  select l.id, l.tenant_id, l.name, l.is_primary, l.status
    into strict v_loc_id, v_loc_tenant, v_loc_nombre, v_loc_primary, v_loc_status
    from public.locations l;

  if v_loc_tenant <> v_tenant_id then
    raise exception 'assert fallido: la sede quedo colgada del tenant % en vez de %', v_loc_tenant, v_tenant_id;
  end if;

  if v_loc_primary is distinct from true or v_loc_status <> 'active' then
    raise exception 'assert fallido: la sede quedo (is_primary=%, status=%)', v_loc_primary, v_loc_status;
  end if;

  if btrim(v_loc_nombre) = '' or v_loc_nombre like '%\_\_%' then
    raise exception 'assert fallido: el nombre de la sede quedo como %', v_loc_nombre;
  end if;

  -- ── la conexión ────────────────────────────────────────────────────────
  select w.tenant_id, w.location_id, w.provider, w.phone_number_id, w.status,
         w.provider_customer_id, w.display_phone_number
    into strict v_wa_tenant, v_wa_loc, v_wa_provider, v_wa_phone, v_wa_status,
         v_wa_cust, v_wa_display
    from public.whatsapp_connections w;

  if v_wa_tenant <> v_tenant_id then
    raise exception 'assert fallido: la conexion quedo colgada del tenant % en vez de %', v_wa_tenant, v_tenant_id;
  end if;

  -- Lo que hace que el canal sea del MISMO negocio que la sede.
  if v_wa_loc is distinct from v_loc_id then
    raise exception 'assert fallido: la conexion apunta a la sede % en vez de la recien creada %', v_wa_loc, v_loc_id;
  end if;

  if v_wa_provider <> 'kapso' then
    raise exception 'assert fallido: provider quedo como %', v_wa_provider;
  end if;

  -- El valor EXACTO, no «alguno no vacío»: si el canal no es el que se pidió,
  -- el resolver mandaría los mensajes de este negocio a otro sitio.
  if v_wa_phone is distinct from v_esperado then
    raise exception 'assert fallido: el phone_number_id guardado (****%) no es el solicitado (****%)',
      right(coalesce(v_wa_phone, ''), 4), right(v_esperado, 4);
  end if;

  -- El resolver de 2C.1 exige exactamente esto para dar por bueno un canal.
  if v_wa_status <> 'connected' then
    raise exception 'assert fallido: la conexion quedo en estado %, y el resolver solo admite connected', v_wa_status;
  end if;

  -- No se inventó ninguno de los dos datos que no constan.
  if v_wa_cust is not null or v_wa_display is not null then
    raise exception 'assert fallido: se rellenaron campos sin evidencia (provider_customer_id=%, display_phone_number=%)',
      coalesce(v_wa_cust, '(null)'), coalesce(v_wa_display, '(null)');
  end if;

  -- ── nada más se movió ──────────────────────────────────────────────────
  select count(*) into v_tenants from public.tenants;

  if v_tenants <> 1 then
    raise exception 'assert fallido: tenants paso de 1 a %', v_tenants;
  end if;

  select count(*) into v_migraciones from supabase_migrations.schema_migrations;

  if v_migraciones <> 30 then
    raise exception 'assert fallido: la historia de migraciones paso de 30 a %', v_migraciones;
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

  raise notice 'bootstrap: sede % y canal ****% creados y verificados; nada mas cambio',
    v_loc_id, right(v_wa_phone, 4);
end $$;

commit;
