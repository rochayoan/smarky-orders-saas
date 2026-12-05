-- ============================================================================
-- Smarky Orders SaaS — Tenant Core (0027_tenant_core)
--
-- Fase 2A. Crea el EJE TENANT, y nada más:
--
--     auth.users ──┬── profiles
--                  └── memberships ──┐
--                                    ├── tenants ──┬── locations ──┐
--                                                  └── whatsapp_connections
--
-- NO ejecutar automáticamente. Aplicar manualmente después de 0026
-- (ver docs/SETUP.md). Postgres / Supabase.
--
-- ── Lo que esta migración NO hace, y es deliberado ──────────────────────────
--
-- No toca NINGUNA tabla de 0001–0026. No añade `tenant_id` a `orders`, ni a
-- `menu_items`, ni a `payment_proofs`, ni a nada del motor actual. No cambia
-- ninguna clave única existente. No crea políticas. No inserta un solo dato.
--
-- El eje EXISTE al terminar 0027, pero todavía no MANDA: ningún camino del
-- runtime lo lee. Esa separación es intencionada. Poder crear el modelo sin
-- tocar el motor es lo que permite revisarlo mientras ningún pedido real
-- depende de él; conectarlo es trabajo de las fases siguientes.
--
-- ── Primera migración que referencia auth.users ─────────────────────────────
--
-- 0001–0026 viven enteras en `public`. `profiles` y `memberships` son las
-- primeras que se apoyan en el esquema `auth` de Supabase, así que esta
-- migración exige que Supabase Auth esté presente en el proyecto. No se crea ni
-- se modifica NADA dentro de `auth`: solo se referencia.
--
-- ── La ley que este esquema prepara ─────────────────────────────────────────
--
--   Dashboard:  auth.uid() → memberships → tenant
--   Webhook:    evento verificado → phone_number_id → whatsapp_connections → tenant
--   Checkout:   menu session → tenant
--
-- Un `tenant_id` que llegue desde fuera NUNCA es autoridad. Este archivo no
-- implementa la resolución: construye las filas de las que tendrá que salir.
--
-- ── Política de borrado, explicada una vez ──────────────────────────────────
--
--   auth.users → profiles, memberships     ON DELETE CASCADE
--       Borrar una cuenta se lleva lo que es SUYO. Un perfil o una membresía
--       de un usuario inexistente no es un dato: es basura referencial.
--
--   tenants → memberships                  ON DELETE CASCADE
--       Una membresía es una fila de unión. Sin tenant no significa nada.
--
--   tenants → locations, whatsapp_connections   ON DELETE RESTRICT
--       Aquí NO. Una sucursal y, sobre todo, una conexión de WhatsApp son
--       vínculos con el mundo exterior: un número real, un customer de Kapso.
--       Que un `delete from tenants` se los lleve en silencio es exactamente
--       el accidente que no queremos. Borrar un tenant con número conectado
--       tiene que ser un acto deliberado y en dos pasos.
--
-- Mismo criterio que `payment_proofs.order_id` en 0017: lo que es evidencia o
-- vínculo externo se protege con RESTRICT; lo que es detalle, cascadea.
-- ============================================================================

begin;

-- ============================================================================
-- 1. public.tenants — el negocio
--
-- La fila de la que cuelga todo lo demás. `slug` es su nombre público y será lo
-- que resuelva el menú (`orders.smarky.ai/<slug>`), así que se valida su forma
-- aquí y no en TypeScript: un slug imposible no puede llegar a existir.
-- ============================================================================

create table if not exists public.tenants (
  id          uuid        primary key default gen_random_uuid(),

  -- Identidad PÚBLICA. Forma de etiqueta DNS: minúsculas ASCII, dígitos y
  -- guiones, de 1 a 63 caracteres, sin guion inicial ni final.
  --
  -- El tope de 63 no es arbitrario: es el largo máximo de una etiqueta DNS, y
  -- el slug acabará en una URL —hoy en la ruta, quizá mañana en un subdominio—.
  -- Elegir ahora el límite más estrecho de los dos evita tener que estrecharlo
  -- después, cuando ya haya slugs vivos que no quepan.
  slug        text        not null,

  -- Nombre COMERCIAL, tal y como lo escribe el negocio. Sin normalizar: aquí sí
  -- caben mayúsculas, acentos y espacios.
  name        text        not null,

  -- `suspended` corta el acceso sin borrar nada. Es la palanca de la plataforma
  -- —impago, abuso— y por eso vive en el tenant y no en la membresía.
  status      text        not null default 'active',

  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),

  constraint tenants_slug_unique
    unique (slug),

  constraint tenants_slug_format
    check (slug ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'),

  constraint tenants_name_not_empty
    check (btrim(name) <> ''),

  constraint tenants_status_check
    check (status in ('active', 'suspended'))
);

drop trigger if exists trg_tenants_updated_at on public.tenants;
create trigger trg_tenants_updated_at
  before update on public.tenants
  for each row execute function public.set_updated_at();


-- ============================================================================
-- 2. public.profiles — la persona
--
-- Extensión de `auth.users`, no su sustituto. El correo, la contraseña y el
-- estado de verificación viven en `auth` y NO se copian aquí: duplicarlos sería
-- crear una segunda verdad sobre la identidad.
--
-- `user_id` es la PK y a la vez la FK. No hay `id` propio: un perfil no existe
-- sin su usuario, así que darle una identidad separada solo permitiría que
-- ambas divergieran.
-- ============================================================================

create table if not exists public.profiles (
  user_id      uuid        primary key
                 references auth.users (id) on delete cascade,

  -- Nullable a propósito: alguien puede autenticarse antes de decidir cómo
  -- quiere que le llamemos. Lo que no se admite es una cadena en blanco
  -- disfrazada de nombre.
  display_name text,

  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),

  constraint profiles_display_name_not_empty
    check (display_name is null or btrim(display_name) <> '')
);

drop trigger if exists trg_profiles_updated_at on public.profiles;
create trigger trg_profiles_updated_at
  before update on public.profiles
  for each row execute function public.set_updated_at();


-- ============================================================================
-- 3. public.memberships — quién puede entrar a qué negocio
--
-- ES LA TABLA DE AUTORIZACIÓN. De aquí saldrá la resolución del dashboard:
--
--     auth.uid() → memberships → tenant autorizado
--
-- Que una persona administre varios restaurantes desde una cuenta es
-- exactamente esto: varias filas con el mismo `user_id` y distinto `tenant_id`.
-- No hace falta nada más para soportarlo.
--
-- `platform_admin` NO es un rol de esta tabla. Un administrador de Smarky no es
-- miembro de ningún restaurante, y colarlo aquí obligaría a inventarle una
-- membresía falsa en cada tenant. Ese plano es separado y llega más adelante.
-- ============================================================================

create table if not exists public.memberships (
  id         uuid        primary key default gen_random_uuid(),

  user_id    uuid        not null
               references auth.users (id) on delete cascade,

  tenant_id  uuid        not null
               references public.tenants (id) on delete cascade,

  -- Dos roles y ninguno más en esta fase:
  --   owner  configura el negocio (menú, precios, delivery, QR, WhatsApp)
  --   staff  opera (pedidos, comprobantes) sin tocar configuración sensible
  role       text        not null,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  -- Una persona tiene UN rol en un negocio. Dos filas con roles distintos harían
  -- que «¿qué puede hacer?» dependiera del orden de lectura.
  constraint memberships_user_tenant_unique
    unique (user_id, tenant_id),

  constraint memberships_role_check
    check (role in ('owner', 'staff'))
);

-- El UNIQUE de arriba ya indexa por `user_id` (es su prefijo), que es el lookup
-- del login. Este cubre el contrario —«¿quiénes son los miembros de este
-- negocio?»— que el otro índice no puede resolver.
create index if not exists ix_memberships_tenant
  on public.memberships (tenant_id, role);

drop trigger if exists trg_memberships_updated_at on public.memberships;
create trigger trg_memberships_updated_at
  before update on public.memberships
  for each row execute function public.set_updated_at();


-- ============================================================================
-- 4. public.locations — la sucursal
--
-- El MVP presentará una sola, pero el modelo admite varias desde el principio:
-- añadirla después habría obligado a reescribir las claves de todo lo que
-- cuelga de una sucursal.
--
-- Aquí vivirán más adelante las coordenadas de origen del delivery, hoy
-- cableadas en `RESTAURANT_LAT` / `RESTAURANT_LNG`. Esta migración NO las añade:
-- moverlas es Fase 5, y hacerlo ahora las dejaría muertas o duplicadas.
-- ============================================================================

create table if not exists public.locations (
  id         uuid        primary key default gen_random_uuid(),

  tenant_id  uuid        not null
               references public.tenants (id) on delete restrict,

  name       text        not null,

  -- La sucursal por defecto del negocio. Ver el índice parcial de abajo: es una
  -- restricción real, no una convención.
  is_primary boolean     not null default false,

  status     text        not null default 'active',

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  -- ── LA CLAVE REFERENCIABLE COMPUESTA ──────────────────────────────────────
  --
  -- `id` ya es PK, así que esto NO añade unicidad: añade la clave de DOS
  -- columnas a la que puede apuntar una FK compuesta. Es lo que permite que
  -- `whatsapp_connections` ate su sucursal Y su tenant en la misma restricción,
  -- de modo que la base —y no la buena fe del código— impida que una conexión
  -- del tenant A apunte a una sucursal del tenant B.
  --
  -- Mismo patrón que `payment_attempts_id_order_unique` en 0020.
  constraint locations_tenant_id_unique
    unique (tenant_id, id),

  constraint locations_name_not_empty
    check (btrim(name) <> ''),

  constraint locations_status_check
    check (status in ('active', 'inactive'))
);

-- ══ COMO MUCHO UNA PRIMARIA ACTIVA POR TENANT ══════════════════════════════
--
-- La regla escrita como invariante de base, no como promesa del código.
--
-- El predicado lleva las DOS condiciones a propósito. Solo `is_primary` dejaría
-- que desactivar la primaria bloqueara el hueco para siempre: una sucursal
-- `inactive` seguiría ocupándolo y nombrar otra sería imposible sin editar la
-- vieja. Con `status = 'active'` dentro, desactivar libera el hueco y promover
-- otra funciona sin ceremonias.
--
-- CERO primarias también es válido: un tenant recién creado todavía no tiene
-- sucursales. El índice acota el máximo, nunca exige un mínimo.
create unique index if not exists uq_locations_primary_active
  on public.locations (tenant_id)
  where is_primary and status = 'active';

drop trigger if exists trg_locations_updated_at on public.locations;
create trigger trg_locations_updated_at
  before update on public.locations
  for each row execute function public.set_updated_at();


-- ============================================================================
-- 5. public.whatsapp_connections — el número del negocio
--
-- LA TABLA QUE HACE POSIBLE LA RESOLUCIÓN DEL WEBHOOK:
--
--     evento verificado → phone_number_id → whatsapp_connections → tenant_id
--
-- Hoy `KAPSO_PHONE_NUMBER_ID` es una variable de entorno única para toda la
-- instalación y el webhook nunca resuelve tenant. Esta tabla es el destino de
-- ese dato. 0027 la crea vacía: NADIE la lee todavía.
--
-- ══ AQUÍ NO ENTRA NINGÚN SECRETO ═══════════════════════════════════════════
--
-- Ni la clave de API de Kapso, ni el secreto del webhook, ni un token de acceso,
-- ni nada que sirva para autenticarse contra el proveedor. Esta tabla guarda
-- IDENTIFICADORES —qué número es, de quién y en qué estado—, no credenciales.
--
-- Mismo criterio que `payment_proofs` en 0017, que guarda la object key pero
-- jamás una URL firmada: un identificador se puede leer en un log o en un
-- volcado sin consecuencias; una credencial, no.
--
-- Cuando cada conexión necesite su propio secreto de webhook, ese dato irá a un
-- almacén de secretos y aquí quedará, como mucho, una REFERENCIA a él. Ponerlo
-- en una columna ahora convertiría un backup de la base en un compromiso total.
-- ============================================================================

create table if not exists public.whatsapp_connections (
  id                   uuid        primary key default gen_random_uuid(),

  tenant_id            uuid        not null
                         references public.tenants (id) on delete restrict,

  -- Nullable: una conexión puede existir antes de asignarse a una sucursal (el
  -- onboarding empieza en el tenant, no en la sucursal).
  location_id          uuid,

  -- Dominio de UN valor. No es un adorno para el futuro: nombrar al proveedor
  -- desde el principio evita que `phone_number_id` se lea como «el id de Meta»
  -- cuando en realidad es «el id que usa el proveedor de turno».
  provider             text        not null default 'kapso',

  -- Id del customer en el proveedor. Nullable: no existe hasta que el
  -- onboarding avanza.
  provider_customer_id text,

  -- ══ LA CLAVE DE RESOLUCIÓN INVERSA ══════════════════════════════════════
  --
  -- Nullable porque una conexión `pending` todavía no tiene número. Y ÚNICO
  -- GLOBAL —no por tenant— porque el espacio de nombres no es nuestro: lo
  -- define Meta. Dos tenants no pueden compartir número, y si alguna vez
  -- llegara un duplicado, tiene que fallar aquí y no repartir los mensajes de
  -- un negocio entre dos.
  --
  -- Es exactamente lo que hace posible ir del evento al tenant.
  phone_number_id      text,

  -- El número tal y como se le enseña a una persona (+591 ...). Presentación,
  -- nunca identidad: para resolver se usa `phone_number_id`.
  display_phone_number text,

  status               text        not null default 'pending',

  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),

  -- ── FK COMPUESTA: la sucursal tiene que ser DEL MISMO TENANT ──────────────
  --
  -- Sin ella, un bug del código podría colgar la conexión del tenant A de una
  -- sucursal del tenant B y la base no diría nada. Con ella, ese estado no es
  -- representable.
  --
  -- Semántica MATCH SIMPLE (la de por defecto, y la correcta aquí): si CUALQUIER
  -- columna de la clave es NULL, la restricción no se comprueba. Como
  -- `location_id` es nullable y `tenant_id` no, eso significa exactamente
  -- «conexión sin sucursal asignada = permitida; con sucursal = tiene que ser
  -- del mismo tenant». MATCH FULL exigiría que ambas fueran NULL o ninguna, y
  -- con `tenant_id NOT NULL` haría imposible el caso sin sucursal.
  constraint whatsapp_connections_location_fk
    foreign key (tenant_id, location_id)
    references public.locations (tenant_id, id)
    on delete restrict,

  constraint whatsapp_connections_provider_check
    check (provider in ('kapso')),

  constraint whatsapp_connections_provider_customer_id_not_empty
    check (provider_customer_id is null or btrim(provider_customer_id) <> ''),

  constraint whatsapp_connections_phone_number_id_not_empty
    check (phone_number_id is null or btrim(phone_number_id) <> ''),

  constraint whatsapp_connections_display_phone_number_not_empty
    check (display_phone_number is null or btrim(display_phone_number) <> ''),

  constraint whatsapp_connections_status_check
    check (status in ('pending', 'connected', 'disconnected', 'failed'))
);

-- Unicidad GLOBAL del número, solo cuando existe. Parcial —y no un UNIQUE a
-- secas— por el mismo motivo que `orders_flow_token_unique` (0001) y
-- `uq_agent_messages_provider_message_id` (0014): varias conexiones `pending`
-- conviven con `phone_number_id` nulo y no deben chocar entre sí.
create unique index if not exists uq_whatsapp_connections_phone_number_id
  on public.whatsapp_connections (phone_number_id)
  where phone_number_id is not null;

-- «¿Qué números tiene este negocio?». La FK compuesta indexa por
-- `(tenant_id, location_id)`, cuyo prefijo ya es `tenant_id`… pero solo si
-- Postgres crea ese índice, y las FK NO lo crean solas. Este es explícito.
create index if not exists ix_whatsapp_connections_tenant
  on public.whatsapp_connections (tenant_id, status);

drop trigger if exists trg_whatsapp_connections_updated_at on public.whatsapp_connections;
create trigger trg_whatsapp_connections_updated_at
  before update on public.whatsapp_connections
  for each row execute function public.set_updated_at();


-- ============================================================================
-- 6. Row Level Security
--
-- RLS habilitado en las cinco tablas SIN políticas, igual que en 0001 y 0014:
-- `anon` y `authenticated` quedan cerrados por completo. Hoy solo entra el
-- backend con `service_role`, que omite RLS.
--
-- Las políticas reales llegan cuando exista `auth.uid()` de verdad en el
-- dashboard. Escribirlas ahora, sin nadie autenticado contra estas tablas,
-- sería congelar un contrato que no se puede probar.
-- ============================================================================

alter table public.tenants               enable row level security;
alter table public.profiles              enable row level security;
alter table public.memberships           enable row level security;
alter table public.locations             enable row level security;
alter table public.whatsapp_connections  enable row level security;


-- ============================================================================
-- 7. Permisos
--
-- Se revoca PRIMERO de `service_role`, además de public/anon/authenticated, por
-- el mismo motivo que en 0014: los privilegios por defecto del esquema `public`
-- de Supabase conceden ALL sobre las tablas nuevas, así que sin ese revoke un
-- GRANT más estrecho no restringiría absolutamente nada.
--
-- Ninguna tabla concede DELETE, siguiendo 0014. En esta fase nada borra
-- tenants, perfiles, membresías, sucursales ni conexiones, y una capacidad
-- destructiva que nadie usa no debe quedar concedida «por si acaso». Revocar
-- una membresía o retirar un número son operaciones que llegan con su fase, y
-- ahí se decidirá si son un DELETE o un cambio de estado.
--
-- Los borrados en CASCADE de `auth.users` los ejecuta el motor con privilegios
-- del propietario de la tabla, así que no necesitan este grant.
-- ============================================================================

revoke all on table public.tenants from public;
revoke all on table public.tenants from anon;
revoke all on table public.tenants from authenticated;
revoke all on table public.tenants from service_role;
grant select, insert, update on table public.tenants to service_role;

revoke all on table public.profiles from public;
revoke all on table public.profiles from anon;
revoke all on table public.profiles from authenticated;
revoke all on table public.profiles from service_role;
grant select, insert, update on table public.profiles to service_role;

revoke all on table public.memberships from public;
revoke all on table public.memberships from anon;
revoke all on table public.memberships from authenticated;
revoke all on table public.memberships from service_role;
grant select, insert, update on table public.memberships to service_role;

revoke all on table public.locations from public;
revoke all on table public.locations from anon;
revoke all on table public.locations from authenticated;
revoke all on table public.locations from service_role;
grant select, insert, update on table public.locations to service_role;

revoke all on table public.whatsapp_connections from public;
revoke all on table public.whatsapp_connections from anon;
revoke all on table public.whatsapp_connections from authenticated;
revoke all on table public.whatsapp_connections from service_role;
grant select, insert, update on table public.whatsapp_connections to service_role;

commit;
