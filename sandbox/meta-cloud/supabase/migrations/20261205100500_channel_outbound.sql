-- ============================================================================
-- Smarky Orders SaaS — envío por el canal WhatsApp (20261205100500_channel_outbound)
--
-- F4 del plan de Meta Cloud API. Hoy solo SANDBOX; se promueve a Production
-- junto con las dos anteriores del canal, después de 2C.0.
--
-- ── UN ENVÍO SON TRES PASOS, Y SOLO EL DEL MEDIO HACE RED ───────────────────
--
--   1. channel_begin_outbound     tenant + conexión + proveedor, ventana de
--                                 24 h y clave de idempotencia; deja el
--                                 saliente registrado como `pending`
--   2. (TypeScript) Graph API     POST /{phone_number_id}/messages
--   3. channel_mark_outbound_sent    → `sent` + WAMID, y aplica los estados
--      channel_mark_outbound_failed    que llegaron antes; o → `failed`
--
-- El saliente existe en la base ANTES de salir: si el proceso muere entre 2 y
-- 3, queda `pending` y visible, nunca un mensaje enviado sin rastro.
--
-- ── A LO SUMO UNA VEZ ───────────────────────────────────────────────────────
--
-- La Graph API no tiene clave de idempotencia. Reintentar un POST cuya
-- respuesta se perdió puede mandar dos veces el mismo mensaje al cliente. Por
-- eso no se reintenta nunca automáticamente, y `client_request_id` hace que
-- repetir la MISMA petición (doble clic, reintento del navegador) devuelva el
-- saliente ya registrado en vez de enviar otro.
--
-- ── ESTADOS QUE LLEGAN ANTES QUE EL WAMID ───────────────────────────────────
--
-- Meta puede entregar el webhook `sent` antes de que el paso 3 haya guardado
-- el WAMID. En F3 ese estado se confirmaba como `unknown_message` y se perdía.
-- Ahora se guarda en `whatsapp_pending_statuses` y `mark_outbound_sent` lo
-- aplica al registrar el WAMID.
--
-- La carrera «el estado mira, no encuentra el mensaje; el paso 3 lo escribe y
-- mira el buffer, que aún está vacío» se cierra con un advisory lock
-- transaccional por (conexión, WAMID) que toman LAS DOS funciones. Una espera
-- a la otra, y en READ COMMITTED cada sentencia posterior ve lo que la otra
-- confirmó: o el estado encuentra el mensaje, o el paso 3 encuentra el estado.
--
-- ── VENTANA DE 24 HORAS ─────────────────────────────────────────────────────
--
-- Un mensaje libre (texto) solo se puede enviar si el cliente escribió en las
-- últimas 24 h. Las plantillas no tienen esa restricción. La comprobación se
-- hace aquí, con el reloj de la base y el `last_inbound_at` que escribió F3,
-- en la misma transacción que registra el saliente.
-- ============================================================================

begin;

-- ============================================================================
-- 1. Idempotencia de la petición de envío
-- ============================================================================

alter table public.whatsapp_messages
  add column client_request_id uuid;

alter table public.whatsapp_messages
  add constraint whatsapp_messages_client_request_outbound
  check (client_request_id is null or direction = 'outbound');

create unique index uq_whatsapp_messages_connection_client_request
  on public.whatsapp_messages (whatsapp_connection_id, client_request_id)
  where client_request_id is not null;


-- ============================================================================
-- 2. Buffer de estados que llegaron antes que su saliente
-- ============================================================================

create table public.whatsapp_pending_statuses (
  id                     uuid        primary key default gen_random_uuid(),
  tenant_id              uuid        not null references public.tenants (id),
  whatsapp_connection_id uuid        not null,
  provider_message_id    text        not null,
  status                 text        not null,
  status_timestamp       timestamptz not null,
  error_code             text,
  error_title            text,
  received_at            timestamptz not null default now(),
  consumed_at            timestamptz,

  -- El estado cuelga de un canal DEL MISMO tenant.
  constraint whatsapp_pending_statuses_connection_fk
    foreign key (tenant_id, whatsapp_connection_id)
    references public.whatsapp_connections (tenant_id, id),

  constraint whatsapp_pending_statuses_status_check
    check (status in ('sent', 'delivered', 'read', 'failed')),

  constraint whatsapp_pending_statuses_wamid_not_empty
    check (btrim(provider_message_id) <> ''),

  constraint whatsapp_pending_statuses_error_only_failed
    check (status = 'failed' or (error_code is null and error_title is null)),

  -- El mismo estado del mismo WAMID, una vez: los reenvíos de Meta no apilan.
  constraint whatsapp_pending_statuses_unique
    unique (whatsapp_connection_id, provider_message_id, status)
);

-- Para la limpieza de lo que nunca se reclamó (estados de mensajes enviados
-- fuera de esta app con el mismo número).
create index ix_whatsapp_pending_statuses_open
  on public.whatsapp_pending_statuses (received_at)
  where consumed_at is null;

alter table public.whatsapp_pending_statuses enable row level security;

revoke all on table public.whatsapp_pending_statuses from public;
revoke all on table public.whatsapp_pending_statuses from anon;
revoke all on table public.whatsapp_pending_statuses from authenticated;
revoke all on table public.whatsapp_pending_statuses from service_role;
grant select, insert, update on table public.whatsapp_pending_statuses to service_role;


-- ============================================================================
-- 3. Reglas puras, en un solo sitio
-- ============================================================================

-- Gemela de `src/lib/channel/status-transitions.ts`.
create function public.channel_status_can_advance(p_current text, p_next text)
returns boolean
language sql
immutable
security invoker
set search_path = public, pg_temp
as $$
  select case p_next
    when 'sent'      then p_current in ('pending')
    when 'delivered' then p_current in ('pending', 'sent')
    when 'read'      then p_current in ('pending', 'sent', 'delivered')
    when 'failed'    then p_current in ('pending', 'sent')
    else false
  end
$$;

-- Gemela de `src/lib/channel/window.ts`.
create function public.channel_window_open(p_last_inbound_at timestamptz, p_now timestamptz)
returns boolean
language sql
immutable
security invoker
set search_path = public, pg_temp
as $$
  select p_last_inbound_at is not null
     and p_last_inbound_at > p_now - interval '24 hours'
$$;

-- Serializa todo lo que toca un WAMID concreto de un canal concreto.
create function public.channel_lock_provider_message(p_connection_id uuid, p_provider_message_id text)
returns void
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  perform pg_advisory_xact_lock(
    hashtextextended(p_connection_id::text || ':wamid:' || p_provider_message_id, 0)
  );
end;
$$;

-- Guarda de PROPIEDAD: la conexión es de este tenant y de este proveedor.
-- No exige `connected`: registrar lo que Meta YA aceptó tiene que funcionar
-- aunque alguien haya desconectado el canal mientras tanto.
create function public.channel_assert_connection_owner(
  p_tenant_id     uuid,
  p_connection_id uuid,
  p_provider      text
)
returns void
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_provider text;
begin
  select w.provider
    into v_provider
    from public.whatsapp_connections w
   where w.id = p_connection_id
     and w.tenant_id = p_tenant_id
     for share of w;

  if not found then
    raise exception using errcode = 'P0001', message = 'channel_connection_not_found';
  end if;

  if v_provider is distinct from p_provider then
    raise exception using errcode = 'P0001', message = 'channel_provider_mismatch';
  end if;
end;
$$;


-- ============================================================================
-- 4. Estados de entrega — redefinida: ya no pierde los que llegan antes
--
-- Devuelve 'applied', 'stale', 'buffered' o 'unknown_message' (el WAMID es de
-- un ENTRANTE: ningún estado se le aplica, y tampoco se guarda).
-- ============================================================================

create or replace function public.channel_apply_delivery_status(
  p_tenant_id           uuid,
  p_connection_id       uuid,
  p_provider            text,
  p_provider_message_id text,
  p_status              text,
  p_status_timestamp    timestamptz,
  p_error_code          text,
  p_error_title         text
)
returns text
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_id        uuid;
  v_direction text;
begin
  perform public.channel_assert_connection(p_tenant_id, p_connection_id, p_provider);

  if p_status is null or p_status not in ('sent', 'delivered', 'read', 'failed') then
    raise exception using errcode = '22023', message = 'channel_invalid_input:status';
  end if;

  if p_provider_message_id is null or btrim(p_provider_message_id) = '' then
    raise exception using errcode = '22023', message = 'channel_invalid_input:provider_message_id';
  end if;

  if p_status_timestamp is null then
    raise exception using errcode = '22023', message = 'channel_invalid_input:status_timestamp';
  end if;

  perform public.channel_lock_provider_message(p_connection_id, p_provider_message_id);

  update public.whatsapp_messages m
     set status            = p_status,
         status_updated_at = p_status_timestamp,
         error_code        = case when p_status = 'failed' then p_error_code  else null end,
         error_title       = case when p_status = 'failed' then p_error_title else null end
   where m.tenant_id = p_tenant_id
     and m.whatsapp_connection_id = p_connection_id
     and m.provider_message_id = p_provider_message_id
     and m.direction = 'outbound'
     and public.channel_status_can_advance(m.status, p_status)
  returning m.id into v_id;

  if v_id is not null then
    return 'applied';
  end if;

  select m.direction
    into v_direction
    from public.whatsapp_messages m
   where m.tenant_id = p_tenant_id
     and m.whatsapp_connection_id = p_connection_id
     and m.provider_message_id = p_provider_message_id;

  if found then
    if v_direction = 'outbound' then
      return 'stale';
    end if;
    return 'unknown_message';
  end if;

  -- Todavía no hay saliente con ese WAMID: se guarda para `mark_outbound_sent`.
  insert into public.whatsapp_pending_statuses
    (tenant_id, whatsapp_connection_id, provider_message_id, status,
     status_timestamp, error_code, error_title)
  values
    (p_tenant_id, p_connection_id, p_provider_message_id, p_status,
     p_status_timestamp,
     case when p_status = 'failed' then p_error_code  else null end,
     case when p_status = 'failed' then p_error_title else null end)
  on conflict (whatsapp_connection_id, provider_message_id, status) do nothing;

  return 'buffered';
end;
$$;


-- ============================================================================
-- 5. Paso 1 — registrar el saliente ANTES de enviarlo
--
-- Devuelve un objeto con `outcome`:
--   created        { message_id, phone_number_id, credential_ref, location_id }
--   existing       { message_id, status, provider_message_id }  (misma clave)
--   window_closed  {}  texto libre fuera de la ventana de 24 h; no escribe
-- ============================================================================

create function public.channel_begin_outbound(
  p_tenant_id         uuid,
  p_connection_id     uuid,
  p_provider          text,
  p_client_request_id uuid,
  p_contact_wa_id     text,
  p_message_type      text,
  p_body              text,
  p_template_name     text,
  p_template_language text,
  p_payload           jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_existing        record;
  v_conn            record;
  v_last_inbound_at timestamptz;
  v_conversation_id uuid;
  v_message_id      uuid;
begin
  perform public.channel_assert_connection(p_tenant_id, p_connection_id, p_provider);

  if p_client_request_id is null then
    raise exception using errcode = '22023', message = 'channel_invalid_input:client_request_id';
  end if;

  if p_message_type is null or p_message_type not in ('text', 'template') then
    raise exception using errcode = '22023', message = 'channel_invalid_input:message_type';
  end if;

  if p_contact_wa_id is null or p_contact_wa_id !~ '^[0-9]{6,20}$' then
    raise exception using errcode = '22023', message = 'channel_invalid_input:contact_wa_id';
  end if;

  -- Dos peticiones con la misma clave: la segunda espera y ve la primera.
  perform pg_advisory_xact_lock(
    hashtextextended(p_connection_id::text || ':request:' || p_client_request_id::text, 0)
  );

  select m.id, m.status, m.provider_message_id
    into v_existing
    from public.whatsapp_messages m
   where m.tenant_id = p_tenant_id
     and m.whatsapp_connection_id = p_connection_id
     and m.client_request_id = p_client_request_id;

  if found then
    return jsonb_build_object(
      'outcome', 'existing',
      'message_id', v_existing.id,
      'status', v_existing.status,
      'provider_message_id', v_existing.provider_message_id
    );
  end if;

  select c.last_inbound_at
    into v_last_inbound_at
    from public.whatsapp_conversations c
   where c.tenant_id = p_tenant_id
     and c.whatsapp_connection_id = p_connection_id
     and c.contact_wa_id = p_contact_wa_id;

  -- Texto libre: solo dentro de la ventana. Plantilla: siempre.
  if p_message_type <> 'template'
     and not public.channel_window_open(v_last_inbound_at, now()) then
    return jsonb_build_object('outcome', 'window_closed');
  end if;

  insert into public.whatsapp_conversations
    (tenant_id, whatsapp_connection_id, contact_wa_id)
  values
    (p_tenant_id, p_connection_id, p_contact_wa_id)
  on conflict (whatsapp_connection_id, contact_wa_id)
  do update set contact_wa_id = excluded.contact_wa_id
  returning id into v_conversation_id;

  insert into public.whatsapp_messages
    (tenant_id, whatsapp_connection_id, conversation_id, provider, direction,
     provider_message_id, message_type, body, template_name, template_language,
     status, payload, message_timestamp, client_request_id)
  values
    (p_tenant_id, p_connection_id, v_conversation_id, p_provider, 'outbound',
     null, p_message_type, p_body, p_template_name, p_template_language,
     'pending', p_payload, now(), p_client_request_id)
  returning id into v_message_id;

  update public.whatsapp_conversations c
     set last_message_at = greatest(coalesce(c.last_message_at, now()), now())
   where c.id = v_conversation_id
     and c.tenant_id = p_tenant_id;

  -- El número y la REFERENCIA a la credencial salen de la conexión, nunca del
  -- llamador ni del entorno.
  select w.phone_number_id, w.credential_ref, w.location_id
    into v_conn
    from public.whatsapp_connections w
   where w.id = p_connection_id
     and w.tenant_id = p_tenant_id;

  return jsonb_build_object(
    'outcome', 'created',
    'message_id', v_message_id,
    'phone_number_id', v_conn.phone_number_id,
    'credential_ref', v_conn.credential_ref,
    'location_id', v_conn.location_id
  );
end;
$$;


-- ============================================================================
-- 6. Paso 3a — Meta aceptó: WAMID + estados que esperaban
--
-- Idempotente: repetirlo con el mismo WAMID devuelve el estado actual.
-- Devuelve el estado final del saliente.
-- ============================================================================

create function public.channel_mark_outbound_sent(
  p_tenant_id           uuid,
  p_connection_id       uuid,
  p_provider            text,
  p_message_id          uuid,
  p_provider_message_id text
)
returns text
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_wamid  text;
  r        record;
begin
  perform public.channel_assert_connection_owner(p_tenant_id, p_connection_id, p_provider);

  if p_provider_message_id is null or btrim(p_provider_message_id) = '' then
    raise exception using errcode = '22023', message = 'channel_invalid_input:provider_message_id';
  end if;

  -- El MISMO lock que `channel_apply_delivery_status`.
  perform public.channel_lock_provider_message(p_connection_id, p_provider_message_id);

  select m.status, m.provider_message_id
    into v_status, v_wamid
    from public.whatsapp_messages m
   where m.id = p_message_id
     and m.tenant_id = p_tenant_id
     and m.whatsapp_connection_id = p_connection_id
     and m.direction = 'outbound'
     for update;

  if not found then
    raise exception using errcode = 'P0001', message = 'channel_outbound_not_found';
  end if;

  if v_wamid is not null then
    if v_wamid = p_provider_message_id then
      return v_status;
    end if;
    raise exception using errcode = 'P0001', message = 'channel_outbound_conflict';
  end if;

  if v_status <> 'pending' then
    raise exception using errcode = 'P0001', message = 'channel_outbound_conflict';
  end if;

  update public.whatsapp_messages m
     set status              = 'sent',
         provider_message_id = p_provider_message_id,
         status_updated_at   = now()
   where m.id = p_message_id;

  -- Los estados que llegaron antes, en orden. Cada uno solo se aplica si hace
  -- avanzar; los demás se consumen igual (ya no significan nada).
  for r in
    select p.id, p.status, p.status_timestamp, p.error_code, p.error_title
      from public.whatsapp_pending_statuses p
     where p.tenant_id = p_tenant_id
       and p.whatsapp_connection_id = p_connection_id
       and p.provider_message_id = p_provider_message_id
       and p.consumed_at is null
     order by p.status_timestamp,
              case p.status when 'sent' then 1 when 'delivered' then 2 when 'read' then 3 else 4 end
       for update
  loop
    update public.whatsapp_messages m
       set status            = r.status,
           status_updated_at = r.status_timestamp,
           error_code        = case when r.status = 'failed' then r.error_code  else null end,
           error_title       = case when r.status = 'failed' then r.error_title else null end
     where m.id = p_message_id
       and public.channel_status_can_advance(m.status, r.status);

    update public.whatsapp_pending_statuses p
       set consumed_at = now()
     where p.id = r.id;
  end loop;

  select m.status into v_status from public.whatsapp_messages m where m.id = p_message_id;
  return v_status;
end;
$$;


-- ============================================================================
-- 7. Paso 3b — Meta rechazó (o nunca salió): `pending` → `failed`
-- ============================================================================

create function public.channel_mark_outbound_failed(
  p_tenant_id     uuid,
  p_connection_id uuid,
  p_provider      text,
  p_message_id    uuid,
  p_error_code    text,
  p_error_title   text
)
returns text
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_status text;
begin
  perform public.channel_assert_connection_owner(p_tenant_id, p_connection_id, p_provider);

  update public.whatsapp_messages m
     set status            = 'failed',
         status_updated_at = now(),
         error_code        = coalesce(nullif(btrim(p_error_code), ''), 'unknown'),
         error_title       = p_error_title
   where m.id = p_message_id
     and m.tenant_id = p_tenant_id
     and m.whatsapp_connection_id = p_connection_id
     and m.direction = 'outbound'
     and m.status = 'pending'
     and m.provider_message_id is null
  returning m.status into v_status;

  if found then
    return v_status;
  end if;

  select m.status
    into v_status
    from public.whatsapp_messages m
   where m.id = p_message_id
     and m.tenant_id = p_tenant_id
     and m.whatsapp_connection_id = p_connection_id
     and m.direction = 'outbound';

  if not found then
    raise exception using errcode = 'P0001', message = 'channel_outbound_not_found';
  end if;

  return v_status;
end;
$$;


-- ============================================================================
-- 8. Permisos: solo service_role ejecuta. `create or replace` conserva los
--    permisos de channel_apply_delivery_status; se reafirman igual.
-- ============================================================================

revoke all on function public.channel_status_can_advance(text, text) from public;
revoke all on function public.channel_status_can_advance(text, text) from anon;
revoke all on function public.channel_status_can_advance(text, text) from authenticated;
grant execute on function public.channel_status_can_advance(text, text) to service_role;

revoke all on function public.channel_window_open(timestamptz, timestamptz) from public;
revoke all on function public.channel_window_open(timestamptz, timestamptz) from anon;
revoke all on function public.channel_window_open(timestamptz, timestamptz) from authenticated;
grant execute on function public.channel_window_open(timestamptz, timestamptz) to service_role;

revoke all on function public.channel_lock_provider_message(uuid, text) from public;
revoke all on function public.channel_lock_provider_message(uuid, text) from anon;
revoke all on function public.channel_lock_provider_message(uuid, text) from authenticated;
grant execute on function public.channel_lock_provider_message(uuid, text) to service_role;

revoke all on function public.channel_assert_connection_owner(uuid, uuid, text) from public;
revoke all on function public.channel_assert_connection_owner(uuid, uuid, text) from anon;
revoke all on function public.channel_assert_connection_owner(uuid, uuid, text) from authenticated;
grant execute on function public.channel_assert_connection_owner(uuid, uuid, text) to service_role;

revoke all on function public.channel_apply_delivery_status(uuid, uuid, text, text, text, timestamptz, text, text) from public;
revoke all on function public.channel_apply_delivery_status(uuid, uuid, text, text, text, timestamptz, text, text) from anon;
revoke all on function public.channel_apply_delivery_status(uuid, uuid, text, text, text, timestamptz, text, text) from authenticated;
grant execute on function public.channel_apply_delivery_status(uuid, uuid, text, text, text, timestamptz, text, text) to service_role;

revoke all on function public.channel_begin_outbound(uuid, uuid, text, uuid, text, text, text, text, text, jsonb) from public;
revoke all on function public.channel_begin_outbound(uuid, uuid, text, uuid, text, text, text, text, text, jsonb) from anon;
revoke all on function public.channel_begin_outbound(uuid, uuid, text, uuid, text, text, text, text, text, jsonb) from authenticated;
grant execute on function public.channel_begin_outbound(uuid, uuid, text, uuid, text, text, text, text, text, jsonb) to service_role;

revoke all on function public.channel_mark_outbound_sent(uuid, uuid, text, uuid, text) from public;
revoke all on function public.channel_mark_outbound_sent(uuid, uuid, text, uuid, text) from anon;
revoke all on function public.channel_mark_outbound_sent(uuid, uuid, text, uuid, text) from authenticated;
grant execute on function public.channel_mark_outbound_sent(uuid, uuid, text, uuid, text) to service_role;

revoke all on function public.channel_mark_outbound_failed(uuid, uuid, text, uuid, text, text) from public;
revoke all on function public.channel_mark_outbound_failed(uuid, uuid, text, uuid, text, text) from anon;
revoke all on function public.channel_mark_outbound_failed(uuid, uuid, text, uuid, text, text) from authenticated;
grant execute on function public.channel_mark_outbound_failed(uuid, uuid, text, uuid, text, text) to service_role;

commit;
