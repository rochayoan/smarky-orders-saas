-- ============================================================================
-- Smarky Orders SaaS — módulo de canal WhatsApp multiproveedor
-- (20261205100300_whatsapp_channel)
--
-- Fase 6 (adelantada para el App Review de Meta, F2 del plan de Meta Cloud API).
--
-- Hace del canal una pieza INDEPENDIENTE DEL PROVEEDOR:
--
--     tenants ── whatsapp_connections (provider = kapso | meta_cloud)
--                        │
--                        └── whatsapp_conversations ── whatsapp_messages
--
-- ── DÓNDE SE APLICA ─────────────────────────────────────────────────────────
--
-- HOY: solo en el SANDBOX de Meta Cloud API (`sandbox/meta-cloud/`), detrás de
-- `20261205100000` (set_updated_at), `20261205100100` (copia literal de 0027) y
-- `20261205100200` (la clave de 0030).
--
-- MAÑANA: se PROMUEVE a Production copiándolo a `supabase/migrations/` con el
-- SIGUIENTE número libre, y solo DESPUÉS de aplicar el bootstrap 2C.0, cuyas
-- guardas exigen exactamente 30 migraciones con la última 0030. Mientras viva
-- aquí no consume número de Production ni toca su historial: no puede
-- interferir con 2C.0.
--
-- Está escrito para ser válido en los dos sitios: solo depende de `tenants`,
-- `whatsapp_connections` (0027), `whatsapp_connections_tenant_id_unique` (0030)
-- y `set_updated_at()`. No referencia NINGUNA tabla del motor comercial.
--
-- ── LO QUE ESTA MIGRACIÓN NO HACE ──────────────────────────────────────────
--
-- No toca pedidos, pagos, sesiones, el agente ni el inbox de Kapso. No crea
-- policies. No inserta datos. No guarda NINGUNA credencial: solo una
-- REFERENCIA a ella (ver `credential_ref`).
--
-- ── AISLAMIENTO POR TENANT DESDE EL PRIMER DÍA ─────────────────────────────
--
-- A diferencia de las 13 tablas de 0029, estas nacen vacías y sin ruta de
-- escritura heredada, así que `tenant_id` es NOT NULL desde el principio y las
-- FKs compuestas se comprueban SIEMPRE. Un mensaje no puede colgar de una
-- conversación de otro tenant, ni de una conversación de otro canal del mismo
-- tenant: la base lo hace irrepresentable.
-- ============================================================================

begin;

-- ============================================================================
-- 1. whatsapp_connections — de «solo Kapso» a multiproveedor
-- ============================================================================

-- ══ PROVEEDORES ═════════════════════════════════════════════════════════════
--
-- `meta_cloud` = WhatsApp Cloud API directa (Graph API, app propia de Meta).
-- La lista vive en el CHECK y en `src/lib/channel/providers.ts`; un test exige
-- que coincidan.
alter table public.whatsapp_connections
  drop constraint whatsapp_connections_provider_check;

alter table public.whatsapp_connections
  add constraint whatsapp_connections_provider_check
  check (provider in ('kapso', 'meta_cloud'));

-- ══ SIN PROVEEDOR POR DEFECTO ═══════════════════════════════════════════════
--
-- 0027 nació con `default 'kapso'` cuando solo había uno. Con dos, un default
-- es exactamente «caer a un proveedor por defecto», que el plan prohíbe: una
-- conexión tiene que DECIR por cuál va. Ningún INSERT existente depende del
-- default: el bootstrap 2C.0 escribe `provider` explícito y el runtime no
-- inserta conexiones.
alter table public.whatsapp_connections
  alter column provider drop default;

-- ══ WABA ═══════════════════════════════════════════════════════════════════
--
-- WhatsApp Business Account: la cuenta de Meta de la que cuelga el número. Las
-- plantillas viven ahí (`/{waba_id}/message_templates`). Identificador, no
-- credencial. Nullable: Kapso no lo necesita y una conexión `pending` aún no lo
-- conoce.
alter table public.whatsapp_connections
  add column waba_id text;

alter table public.whatsapp_connections
  add constraint whatsapp_connections_waba_id_not_empty
  check (waba_id is null or btrim(waba_id) <> '');

-- ══ REFERENCIA A LA CREDENCIAL — NUNCA LA CREDENCIAL ═══════════════════════
--
-- 0027 dejó escrito que aquí no entra ningún secreto: «aquí quedará, como
-- mucho, una REFERENCIA a él». Esto es esa referencia.
--
--   env:META_SYSTEM_USER_TOKEN   variable de entorno del deployment (MVP)
--   vault:<nombre>               almacén de secretos (Embedded Signup, después)
--
-- El CHECK limita `env:` a nombres con prefijo de PROVEEDOR (`META_`, `KAPSO_`).
-- Es una barrera de base, no solo de código: una fila manipulada no puede
-- apuntar a `env:SUPABASE_SERVICE_ROLE_KEY` y conseguir que el transporte envíe
-- esa clave como Bearer a la Graph API. El resolver de código aplica además su
-- propia lista blanca (defensa en profundidad).
alter table public.whatsapp_connections
  add column credential_ref text;

alter table public.whatsapp_connections
  add constraint whatsapp_connections_credential_ref_format
  check (
    credential_ref is null
    or credential_ref ~ '^env:(META|KAPSO)_[A-Z0-9_]{1,64}$'
    or credential_ref ~ '^vault:[a-z0-9][a-z0-9_.-]{0,127}$'
  );

-- ══ UNA CONEXIÓN META «CONECTADA» TIENE QUE PODER OPERAR ═══════════════════
--
-- `connected` es lo que el resolver de 2C.1 exige para dar por bueno un canal.
-- Para Meta eso significa: número, WABA y credencial. Sin cualquiera de los
-- tres, la conexión resolvería un tenant y fallaría al primer envío. Se exige
-- en la base para que ese estado no sea representable. Kapso no queda afectado.
alter table public.whatsapp_connections
  add constraint whatsapp_connections_meta_cloud_operable
  check (
    provider <> 'meta_cloud'
    or status <> 'connected'
    or (phone_number_id is not null and waba_id is not null and credential_ref is not null)
  );


-- ============================================================================
-- 2. whatsapp_conversations — un contacto en UN canal de UN tenant
-- ============================================================================

create table public.whatsapp_conversations (
  id                     uuid        primary key default gen_random_uuid(),

  tenant_id              uuid        not null
                           references public.tenants (id) on delete restrict,

  whatsapp_connection_id uuid        not null,

  -- `wa_id` del contacto tal como lo entrega el proveedor: solo dígitos, con
  -- código de país. Identidad dentro del canal, no global.
  contact_wa_id          text        not null,

  -- Nombre de perfil que declara el contacto. Presentación, nunca identidad.
  contact_name           text,

  -- Último mensaje ENTRANTE: abre la ventana de 24 h de atención al cliente,
  -- fuera de la cual Meta solo admite plantillas.
  last_inbound_at        timestamptz,
  last_message_at        timestamptz,

  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),

  -- El canal tiene que ser del MISMO tenant. MATCH SIMPLE con dos NOT NULL:
  -- se comprueba siempre.
  constraint whatsapp_conversations_connection_fk
    foreign key (tenant_id, whatsapp_connection_id)
    references public.whatsapp_connections (tenant_id, id)
    on delete restrict,

  -- Un contacto, una conversación POR CANAL. El mismo teléfono escribiendo a
  -- dos restaurantes son dos conversaciones que no se ven entre sí.
  constraint whatsapp_conversations_contact_unique
    unique (whatsapp_connection_id, contact_wa_id),

  -- Clave referenciable de TRES columnas para `whatsapp_messages`: ata el
  -- mensaje a la conversación, a su tenant y a su canal en una sola FK.
  constraint whatsapp_conversations_tenant_connection_key
    unique (tenant_id, id, whatsapp_connection_id),

  constraint whatsapp_conversations_contact_wa_id_format
    check (contact_wa_id ~ '^[0-9]{6,20}$'),

  constraint whatsapp_conversations_contact_name_not_empty
    check (contact_name is null or btrim(contact_name) <> ''),

  -- El último entrante no puede ser posterior al último mensaje.
  constraint whatsapp_conversations_inbound_not_after_last
    check (
      last_inbound_at is null
      or (last_message_at is not null and last_inbound_at <= last_message_at)
    )
);

-- Bandeja: conversaciones de un tenant, la más reciente primero.
create index ix_whatsapp_conversations_tenant_recent
  on public.whatsapp_conversations (tenant_id, last_message_at desc nulls last);

create trigger trg_whatsapp_conversations_updated_at
  before update on public.whatsapp_conversations
  for each row execute function public.set_updated_at();


-- ============================================================================
-- 3. whatsapp_messages — historial entrante y saliente
-- ============================================================================

create table public.whatsapp_messages (
  id                     uuid        primary key default gen_random_uuid(),

  tenant_id              uuid        not null
                           references public.tenants (id) on delete restrict,

  whatsapp_connection_id uuid        not null,
  conversation_id        uuid        not null,

  -- HECHO HISTÓRICO: proveedor por el que pasó ESTE mensaje. No se deriva de
  -- la conexión porque una conexión puede migrar de Kapso a Meta (misma fila);
  -- el mensaje de ayer sigue habiendo pasado por Kapso.
  provider               text        not null,

  direction              text        not null,

  -- WAMID. Nullable SOLO en salientes todavía no aceptados por el proveedor
  -- (`pending`): el registro se crea ANTES del envío para que un reintento no
  -- duplique, y el WAMID se completa al aceptarse.
  provider_message_id    text,

  message_type           text        not null,
  body                   text,

  template_name          text,
  template_language      text,

  status                 text        not null,
  status_updated_at      timestamptz,

  error_code             text,
  error_title            text,

  -- Cuerpo normalizado del proveedor, para diagnóstico. Sin cabeceras ni firmas.
  payload                jsonb,

  -- Cuándo ocurrió según el proveedor (no cuándo lo grabamos).
  message_timestamp      timestamptz not null,

  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),

  -- Una sola FK ata conversación + tenant + canal. Un mensaje no puede colgar
  -- de una conversación de otro tenant ni de otro canal.
  constraint whatsapp_messages_conversation_fk
    foreign key (tenant_id, conversation_id, whatsapp_connection_id)
    references public.whatsapp_conversations (tenant_id, id, whatsapp_connection_id)
    on delete restrict,

  constraint whatsapp_messages_provider_check
    check (provider in ('kapso', 'meta_cloud')),

  constraint whatsapp_messages_direction_check
    check (direction in ('inbound', 'outbound')),

  constraint whatsapp_messages_type_check
    check (message_type in (
      'text', 'template', 'image', 'audio', 'video', 'document', 'sticker',
      'location', 'contacts', 'interactive', 'button', 'reaction', 'unsupported'
    )),

  constraint whatsapp_messages_status_check
    check (status in ('pending', 'sent', 'delivered', 'read', 'failed', 'received')),

  -- `received` es el estado de TODO entrante y de ningún saliente.
  constraint whatsapp_messages_status_direction_coherence
    check ((direction = 'inbound') = (status = 'received')),

  constraint whatsapp_messages_provider_message_id_not_empty
    check (provider_message_id is null or btrim(provider_message_id) <> ''),

  -- Un entrante siempre trae WAMID: sin él no hay deduplicación posible.
  constraint whatsapp_messages_inbound_has_provider_id
    check (direction <> 'inbound' or provider_message_id is not null),

  -- Un saliente ya aceptado por el proveedor tiene WAMID.
  constraint whatsapp_messages_accepted_has_provider_id
    check (status not in ('sent', 'delivered', 'read') or provider_message_id is not null),

  -- Los campos de plantilla existen si y solo si el mensaje es una plantilla.
  constraint whatsapp_messages_template_coherence
    check (
      (template_name is null) = (template_language is null)
      and (message_type = 'template') = (template_name is not null)
    ),

  constraint whatsapp_messages_template_name_format
    check (template_name is null or template_name ~ '^[a-z0-9_]{1,512}$'),

  constraint whatsapp_messages_body_not_empty
    check (body is null or btrim(body) <> ''),

  -- Error solo en mensajes fallidos.
  constraint whatsapp_messages_error_only_when_failed
    check (status = 'failed' or (error_code is null and error_title is null)),

  constraint whatsapp_messages_payload_object
    check (payload is null or jsonb_typeof(payload) = 'object')
);

-- DEDUPLICACIÓN: un WAMID, una fila POR CANAL. Parcial porque los salientes
-- `pending` aún no lo tienen. Por canal y no global: un evento duplicado o
-- forjado en otro tenant no puede chocar con —ni revelar— uno de este.
create unique index uq_whatsapp_messages_connection_provider_message
  on public.whatsapp_messages (whatsapp_connection_id, provider_message_id)
  where provider_message_id is not null;

-- Hilo de una conversación, en orden.
create index ix_whatsapp_messages_conversation_timeline
  on public.whatsapp_messages (tenant_id, conversation_id, message_timestamp desc);

create trigger trg_whatsapp_messages_updated_at
  before update on public.whatsapp_messages
  for each row execute function public.set_updated_at();


-- ============================================================================
-- 4. RLS y permisos — mismo patrón que 0014 y 0027
--
-- RLS sin políticas: `anon` y `authenticated` cerrados. Se revoca PRIMERO de
-- `service_role` porque los privilegios por defecto del esquema `public`
-- conceden ALL; sin ese revoke, el grant estrecho no restringiría nada.
-- Sin DELETE: el historial de mensajes es evidencia de lo que se dijo.
-- ============================================================================

alter table public.whatsapp_conversations enable row level security;
alter table public.whatsapp_messages      enable row level security;

revoke all on table public.whatsapp_conversations from public;
revoke all on table public.whatsapp_conversations from anon;
revoke all on table public.whatsapp_conversations from authenticated;
revoke all on table public.whatsapp_conversations from service_role;
grant select, insert, update on table public.whatsapp_conversations to service_role;

revoke all on table public.whatsapp_messages from public;
revoke all on table public.whatsapp_messages from anon;
revoke all on table public.whatsapp_messages from authenticated;
revoke all on table public.whatsapp_messages from service_role;
grant select, insert, update on table public.whatsapp_messages to service_role;

commit;
