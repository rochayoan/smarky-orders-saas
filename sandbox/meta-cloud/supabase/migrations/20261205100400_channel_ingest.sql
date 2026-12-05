-- ============================================================================
-- Smarky Orders SaaS — ingesta del canal WhatsApp (20261205100400_channel_ingest)
--
-- F3 del plan de Meta Cloud API. Dos RPC que persisten lo que llega por un
-- webhook YA AUTENTICADO y con el tenant YA RESUELTO:
--
--   channel_record_inbound_message   mensaje entrante → conversación + mensaje
--   channel_apply_delivery_status    estado de un saliente (sent/delivered/read/failed)
--
-- Igual que la migración del canal: hoy solo SANDBOX; se promueve a Production
-- junto con ella, después de 2C.0. No referencia el motor comercial.
--
-- ── POR QUÉ RPC Y NO VARIAS LLAMADAS DESDE TYPESCRIPT ───────────────────────
--
-- Un entrante son TRES escrituras: crear/actualizar la conversación, insertar
-- el mensaje y mover `last_inbound_at`. Hechas por separado, un corte a mitad
-- deja una conversación sin mensaje o una ventana de 24 h abierta por un
-- mensaje que no existe. Dentro de una función, son una sola transacción.
--
-- ── IDEMPOTENCIA: LO QUE HACE SEGURO RESPONDER 500 ─────────────────────────
--
-- El webhook solo responde 200 DESPUÉS de que estas funciones terminen. Si
-- algo falla, responde 500 y Meta REENVÍA el payload entero. Eso solo es seguro
-- porque reprocesar es inocuo:
--
--   · el mensaje se inserta con `on conflict … do nothing` sobre el índice
--     único (whatsapp_connection_id, provider_message_id): el segundo intento
--     devuelve `duplicate` y no toca nada más;
--   · un estado solo AVANZA (sent → delivered → read): repetirlo, o recibirlo
--     fuera de orden, no lo hace retroceder.
--
-- ── EL PROVEEDOR SE COMPRUEBA AQUÍ, EN LA MISMA TRANSACCIÓN ────────────────
--
-- El resolver de 2C.1 devuelve tenant y conexión, no el proveedor. La
-- comprobación «esta conexión es de ESTE proveedor» se hace dentro de la
-- función, con la fila de la conexión bloqueada en modo compartido: no hay
-- hueco entre comprobar y escribir en el que la conexión pueda cambiar de
-- proveedor. Un evento firmado por Meta nunca escribe en una conexión de Kapso.
--
-- ── SECURITY INVOKER ───────────────────────────────────────────────────────
--
-- Se ejecutan con los permisos de quien llama (`service_role`), que ya tiene
-- exactamente select/insert/update sobre estas tablas y nada más. Ninguna
-- función amplía privilegios.
-- ============================================================================

begin;

-- ============================================================================
-- 1. Guarda común: la conexión existe, es de ESTE tenant y de ESTE proveedor,
--    está conectada y su tenant está activo.
-- ============================================================================

create function public.channel_assert_connection(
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
  v_provider      text;
  v_status        text;
  v_tenant_status text;
begin
  -- `for share`: nadie puede cambiar el proveedor ni el estado de la conexión
  -- mientras esta transacción escribe en su nombre.
  select w.provider, w.status, t.status
    into v_provider, v_status, v_tenant_status
    from public.whatsapp_connections w
    join public.tenants t on t.id = w.tenant_id
   where w.id = p_connection_id
     and w.tenant_id = p_tenant_id
     for share of w;

  if not found then
    raise exception using errcode = 'P0001', message = 'channel_connection_not_found';
  end if;

  if v_provider is distinct from p_provider then
    raise exception using errcode = 'P0001', message = 'channel_provider_mismatch';
  end if;

  if v_status <> 'connected' then
    raise exception using errcode = 'P0001', message = 'channel_connection_not_connected';
  end if;

  if v_tenant_status <> 'active' then
    raise exception using errcode = 'P0001', message = 'channel_tenant_not_active';
  end if;
end;
$$;


-- ============================================================================
-- 2. Mensaje ENTRANTE
--
-- Devuelve 'inserted' o 'duplicate'. Cualquier otra cosa es una excepción.
-- ============================================================================

create function public.channel_record_inbound_message(
  p_tenant_id           uuid,
  p_connection_id       uuid,
  p_provider            text,
  p_provider_message_id text,
  p_contact_wa_id       text,
  p_contact_name        text,
  p_message_type        text,
  p_body                text,
  p_payload             jsonb,
  p_message_timestamp   timestamptz
)
returns text
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_conversation_id uuid;
  v_message_id      uuid;
begin
  perform public.channel_assert_connection(p_tenant_id, p_connection_id, p_provider);

  if p_provider_message_id is null or btrim(p_provider_message_id) = '' then
    raise exception using errcode = '22023', message = 'channel_invalid_input:provider_message_id';
  end if;

  if p_message_timestamp is null then
    raise exception using errcode = '22023', message = 'channel_invalid_input:message_timestamp';
  end if;

  -- Camino rápido del REINTENTO: el mensaje ya está. No se toca la
  -- conversación (ni su nombre ni sus marcas de tiempo).
  if exists (
    select 1
      from public.whatsapp_messages m
     where m.whatsapp_connection_id = p_connection_id
       and m.provider_message_id = p_provider_message_id
  ) then
    return 'duplicate';
  end if;

  -- Conversación del contacto EN ESTE CANAL. La conexión ya se comprobó que es
  -- de p_tenant_id, y la FK compuesta impide que la conversación sea de otro.
  insert into public.whatsapp_conversations
    (tenant_id, whatsapp_connection_id, contact_wa_id, contact_name)
  values
    (p_tenant_id, p_connection_id, p_contact_wa_id,
     case when btrim(coalesce(p_contact_name, '')) = '' then null else p_contact_name end)
  on conflict (whatsapp_connection_id, contact_wa_id)
  do update set contact_name = coalesce(excluded.contact_name, public.whatsapp_conversations.contact_name)
  returning id into v_conversation_id;

  -- El índice único parcial es la barrera real contra la carrera de dos
  -- entregas simultáneas del mismo WAMID: la segunda espera a la primera y no
  -- inserta nada.
  insert into public.whatsapp_messages
    (tenant_id, whatsapp_connection_id, conversation_id, provider, direction,
     provider_message_id, message_type, body, status, payload, message_timestamp)
  values
    (p_tenant_id, p_connection_id, v_conversation_id, p_provider, 'inbound',
     p_provider_message_id, p_message_type,
     case when btrim(coalesce(p_body, '')) = '' then null else p_body end,
     'received', p_payload, p_message_timestamp)
  on conflict (whatsapp_connection_id, provider_message_id)
    where provider_message_id is not null
  do nothing
  returning id into v_message_id;

  if v_message_id is null then
    return 'duplicate';
  end if;

  -- Ventana de 24 h. `greatest`: un mensaje que llega tarde no la cierra.
  update public.whatsapp_conversations c
     set last_inbound_at = greatest(coalesce(c.last_inbound_at, p_message_timestamp), p_message_timestamp),
         last_message_at = greatest(coalesce(c.last_message_at, p_message_timestamp), p_message_timestamp)
   where c.id = v_conversation_id
     and c.tenant_id = p_tenant_id;

  return 'inserted';
end;
$$;


-- ============================================================================
-- 3. Estado de un mensaje SALIENTE
--
-- Devuelve 'applied', 'stale' (el mensaje existe pero el estado no lo hace
-- avanzar) o 'unknown_message' (no hay saliente con ese WAMID en ese canal).
--
-- Transiciones permitidas — gemelas de `src/lib/channel/status-transitions.ts`:
--
--   sent       desde pending
--   delivered  desde pending, sent
--   read       desde pending, sent, delivered
--   failed     desde pending, sent
--
-- Nunca retrocede, nunca sale de `failed` ni de `read`, y nunca toca un
-- ENTRANTE.
-- ============================================================================

create function public.channel_apply_delivery_status(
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
  v_id uuid;
begin
  perform public.channel_assert_connection(p_tenant_id, p_connection_id, p_provider);

  if p_status is null or p_status not in ('sent', 'delivered', 'read', 'failed') then
    raise exception using errcode = '22023', message = 'channel_invalid_input:status';
  end if;

  if p_provider_message_id is null or btrim(p_provider_message_id) = '' then
    raise exception using errcode = '22023', message = 'channel_invalid_input:provider_message_id';
  end if;

  update public.whatsapp_messages m
     set status            = p_status,
         status_updated_at = p_status_timestamp,
         error_code        = case when p_status = 'failed' then p_error_code  else null end,
         error_title       = case when p_status = 'failed' then p_error_title else null end
   where m.tenant_id = p_tenant_id
     and m.whatsapp_connection_id = p_connection_id
     and m.provider_message_id = p_provider_message_id
     and m.direction = 'outbound'
     and (
          (p_status = 'sent'      and m.status in ('pending'))
       or (p_status = 'delivered' and m.status in ('pending', 'sent'))
       or (p_status = 'read'      and m.status in ('pending', 'sent', 'delivered'))
       or (p_status = 'failed'    and m.status in ('pending', 'sent'))
     )
  returning m.id into v_id;

  if v_id is not null then
    return 'applied';
  end if;

  if exists (
    select 1
      from public.whatsapp_messages m
     where m.tenant_id = p_tenant_id
       and m.whatsapp_connection_id = p_connection_id
       and m.provider_message_id = p_provider_message_id
       and m.direction = 'outbound'
  ) then
    return 'stale';
  end if;

  return 'unknown_message';
end;
$$;


-- ============================================================================
-- 4. Permisos: solo service_role ejecuta. EXECUTE se concede a PUBLIC por
--    defecto, y Supabase lo concede además a anon/authenticated: se revoca
--    explícitamente de los tres.
-- ============================================================================

revoke all on function public.channel_assert_connection(uuid, uuid, text) from public;
revoke all on function public.channel_assert_connection(uuid, uuid, text) from anon;
revoke all on function public.channel_assert_connection(uuid, uuid, text) from authenticated;
grant execute on function public.channel_assert_connection(uuid, uuid, text) to service_role;

revoke all on function public.channel_record_inbound_message(uuid, uuid, text, text, text, text, text, text, jsonb, timestamptz) from public;
revoke all on function public.channel_record_inbound_message(uuid, uuid, text, text, text, text, text, text, jsonb, timestamptz) from anon;
revoke all on function public.channel_record_inbound_message(uuid, uuid, text, text, text, text, text, text, jsonb, timestamptz) from authenticated;
grant execute on function public.channel_record_inbound_message(uuid, uuid, text, text, text, text, text, text, jsonb, timestamptz) to service_role;

revoke all on function public.channel_apply_delivery_status(uuid, uuid, text, text, text, timestamptz, text, text) from public;
revoke all on function public.channel_apply_delivery_status(uuid, uuid, text, text, text, timestamptz, text, text) from anon;
revoke all on function public.channel_apply_delivery_status(uuid, uuid, text, text, text, timestamptz, text, text) from authenticated;
grant execute on function public.channel_apply_delivery_status(uuid, uuid, text, text, text, timestamptz, text, text) to service_role;

commit;
