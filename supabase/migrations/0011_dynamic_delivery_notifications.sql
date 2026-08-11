-- ============================================================================
-- 0011_dynamic_delivery_notifications.sql — Fase 6D.2C
--
-- DOMINIO: gates de notificación / recovery para el delivery DINÁMICO.
--
-- Invierte, SOLO para pedidos con delivery_pricing = 'dynamic', el orden entre
-- confirmation y location_request:
--
--   dynamic + awaiting_location + quote IN ('pending','failed')
--       location_request : PERMITIDA (sin exigir confirmation enviada)
--       confirmation     : BLOQUEADA (hasta quoted)
--   dynamic + confirmed + quote = 'quoted'
--       confirmation     : PERMITIDA
--       location_request : innecesaria (ya se envió al crear el pedido)
--   dynamic + out_of_coverage
--       confirmation     : BLOQUEADA
--
-- LEGACY (delivery_pricing IS NULL): comportamiento EXACTO al de 0005. Cubre
-- históricos, create_order_web, create_order_web_v2, WhatsApp Flow y pickup v3.
--
-- Reemplaza por CREATE OR REPLACE, con MISMA firma y MISMO retorno, únicamente:
--   - initialize_order_notifications
--   - claim_order_notification
--   - claim_notification_reconciliation
--   - select_due_notification_orders
--
-- NO toca: mark_*, recover_*, reschedule_*, schedule_*, internal_*,
-- mark_notification_sent_by_webhook, el CHECK de order_notifications ni la lista
-- de notification_type. NO amplía notification_type. NO backfill.
--
-- Aplicar manualmente tras 0001..0010. Atómica: begin; ... commit;.
-- ============================================================================

begin;

-- ============================================================================
-- initialize_order_notifications  (reemplazo 6D.2C)
--
-- Igual firma/retorno que 0005. ÚNICA diferencia: en delivery DINÁMICO la fila
-- de 'confirmation' nace DORMIDA (next_attempt_at = NULL), para que el worker de
-- recovery NO gire sobre una confirmación que aún está bloqueada por la
-- cotización. 'location_request' sí nace programada (next_attempt_at = now()).
-- Legacy/pickup: ambas con next_attempt_at = now(), como hoy.
-- ============================================================================

create or replace function public.initialize_order_notifications(
  p_order_id uuid
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_order record;
  v_types text[];
  v_created text[] := array[]::text[];
  v_type text;
  v_inserted uuid;
  v_next_attempt timestamptz;
begin
  if p_order_id is null then
    raise exception 'order_id required' using errcode = '22023';
  end if;

  select id, delivery_type, status, menu_session_id, delivery_pricing
    into v_order
  from public.orders
  where id = p_order_id
  for update;

  if not found then
    return jsonb_build_object('initialized', false, 'reason', 'order_not_found');
  end if;

  if v_order.menu_session_id is null then
    return jsonb_build_object('initialized', false, 'reason', 'not_web_order');
  end if;

  if v_order.delivery_type = 'pickup' and v_order.status = 'confirmed' then
    v_types := array['confirmation'];
  elsif v_order.delivery_type = 'delivery' and v_order.status = 'awaiting_location' then
    v_types := array['confirmation', 'location_request'];
  else
    return jsonb_build_object(
      'initialized', false, 'reason', 'status_not_initial', 'status', v_order.status
    );
  end if;

  foreach v_type in array v_types loop
    v_inserted := null;

    -- 6D.2C: confirmación dinámica DORMIDA hasta la cotización (evita churn de
    -- recovery). El resto (location_request, pickup, legacy) programa now().
    if v_type = 'confirmation' and v_order.delivery_pricing = 'dynamic' then
      v_next_attempt := null;
    else
      v_next_attempt := now();
    end if;

    insert into public.order_notifications (
      order_id, notification_type, status, next_attempt_at
    )
    values (p_order_id, v_type, 'pending', v_next_attempt)
    on conflict (order_id, notification_type) do nothing
    returning id into v_inserted;

    if v_inserted is not null then
      v_created := array_append(v_created, v_type);
    end if;
  end loop;

  return jsonb_build_object(
    'initialized', true,
    'required_types', to_jsonb(v_types),
    'created_types', to_jsonb(v_created)
  );
end;
$$;

-- ============================================================================
-- claim_order_notification  (reemplazo 6D.2C)               (invariantes I2 + I3)
--
-- Igual firma/retorno que 0005. Añade la discriminación por delivery_pricing:
--   - confirmation en dynamic: BLOQUEADA salvo quote = 'quoted' (quote_not_applied).
--   - location_request en dynamic: NO exige confirmation enviada (va primero).
--   - Todo lo demás (legacy/pickup) queda IDÉNTICO a 0005.
-- ============================================================================

create or replace function public.claim_order_notification(
  p_order_id uuid,
  p_notification_type text,
  p_stale_seconds integer default 120
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_row record;
  v_token uuid;
  v_confirmation_sent boolean;
  v_pricing text;
  v_quote text;
begin
  if p_order_id is null then
    raise exception 'order_id required' using errcode = '22023';
  end if;
  if p_notification_type is null
     or p_notification_type not in ('confirmation', 'location_request') then
    raise exception 'invalid notification_type' using errcode = '22023';
  end if;
  if p_stale_seconds is null or p_stale_seconds < 120 or p_stale_seconds > 3600 then
    raise exception 'p_stale_seconds out of range' using errcode = '22023';
  end if;

  select *
    into v_row
  from public.order_notifications
  where order_id = p_order_id
    and notification_type = p_notification_type
  for update;

  if not found then
    return jsonb_build_object('claimed', false, 'reason', 'not_initialized');
  end if;

  if v_row.terminal_at is not null then
    return jsonb_build_object('claimed', false, 'reason', 'terminal');
  end if;
  if v_row.manual_review_required then
    return jsonb_build_object('claimed', false, 'reason', 'manual_review_required');
  end if;

  -- I3: un 'sending' NUNCA se reenvía. Vencido o no.
  if v_row.status = 'sending' then
    if v_row.claimed_at is not null
       and v_row.claimed_at < now() - make_interval(secs => p_stale_seconds) then
      return jsonb_build_object('claimed', false, 'reason', 'requires_reconciliation');
    end if;
    return jsonb_build_object('claimed', false, 'reason', 'in_flight', 'status', 'sending');
  end if;

  if v_row.status in ('pending_reconciliation', 'reconciling') then
    return jsonb_build_object('claimed', false, 'reason', 'requires_reconciliation');
  end if;

  if v_row.status = 'sent' then
    return jsonb_build_object('claimed', false, 'status', 'sent');
  end if;

  if v_row.status = 'failed'
     and public.is_ambiguous_notification_error(v_row.last_error_code) then
    return jsonb_build_object('claimed', false, 'reason', 'requires_reconciliation');
  end if;

  if v_row.status = 'failed'
     and (v_row.next_attempt_at is null or v_row.next_attempt_at > now()) then
    return jsonb_build_object('claimed', false, 'reason', 'not_scheduled');
  end if;

  if v_row.attempt_count >= v_row.max_attempts then
    return jsonb_build_object('claimed', false, 'reason', 'max_attempts_reached');
  end if;

  -- 6D.2C: modo de pricing del pedido (para invertir el orden en dinámico).
  select o.delivery_pricing, o.delivery_quote_status
    into v_pricing, v_quote
  from public.orders o
  where o.id = p_order_id;

  -- Confirmation en delivery dinámico: bloqueada hasta que la cotización esté
  -- aplicada. Legacy/pickup no entra aquí (v_pricing IS NULL).
  if p_notification_type = 'confirmation'
     and v_pricing = 'dynamic'
     and v_quote is distinct from 'quoted' then
    return jsonb_build_object('claimed', false, 'reason', 'quote_not_applied');
  end if;

  -- Dependencia DB-side de la ubicación.
  if p_notification_type = 'location_request' then
    if v_pricing = 'dynamic' then
      -- 6D.2C: dinámico va PRIMERO; la ubicación no depende de la confirmación.
      null;
    else
      -- Legacy: la solicitud de ubicación nunca se adelanta a la confirmación.
      select exists (
        select 1 from public.order_notifications c
        where c.order_id = p_order_id
          and c.notification_type = 'confirmation'
          and c.status = 'sent'
      ) into v_confirmation_sent;

      if not v_confirmation_sent then
        return jsonb_build_object('claimed', false, 'reason', 'confirmation_not_sent');
      end if;
    end if;
  end if;

  v_token := gen_random_uuid();

  update public.order_notifications
     set status          = 'sending',
         claim_token     = v_token,
         claimed_at      = now(),
         attempt_count   = attempt_count + 1,
         last_attempt_at = now(),
         last_error_code = null,
         next_attempt_at = null,
         updated_at      = now()
   where id = v_row.id;

  return jsonb_build_object(
    'claimed', true,
    'notification_id', v_row.id,
    'claim_token', v_token,
    'attempt_count', v_row.attempt_count + 1
  );
end;
$$;

-- ============================================================================
-- claim_notification_reconciliation  (reemplazo 6D.2C)
--
-- Igual firma/retorno que 0005. Única diferencia: para delivery dinámico, el
-- gate de 'location_request' NO exige la confirmation enviada (misma inversión
-- que en claim_order_notification). Legacy: idéntico a 0005.
-- ============================================================================

create or replace function public.claim_notification_reconciliation(
  p_order_id uuid,
  p_notification_type text,
  p_stale_seconds integer default 300
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_row record;
  v_token uuid;
  v_claimable boolean;
  v_confirmation_sent boolean;
  v_pricing text;
begin
  if p_order_id is null then
    raise exception 'order_id required' using errcode = '22023';
  end if;
  if p_notification_type is null
     or p_notification_type not in ('confirmation', 'location_request') then
    raise exception 'invalid notification_type' using errcode = '22023';
  end if;
  if p_stale_seconds is null or p_stale_seconds < 120 or p_stale_seconds > 3600 then
    raise exception 'p_stale_seconds out of range' using errcode = '22023';
  end if;

  select *
    into v_row
  from public.order_notifications
  where order_id = p_order_id
    and notification_type = p_notification_type
  for update skip locked;

  if not found then
    return jsonb_build_object('claimed', false, 'reason', 'not_available');
  end if;

  if v_row.terminal_at is not null then
    return jsonb_build_object('claimed', false, 'reason', 'terminal');
  end if;
  if v_row.manual_review_required then
    return jsonb_build_object('claimed', false, 'reason', 'manual_review_required');
  end if;

  if v_row.reconciliation_attempt_count >= v_row.max_attempts then
    return jsonb_build_object('claimed', false, 'reason', 'max_attempts_reached');
  end if;

  if p_notification_type = 'location_request' then
    select o.delivery_pricing into v_pricing
    from public.orders o
    where o.id = p_order_id;

    if v_pricing = 'dynamic' then
      -- 6D.2C: dinámico no depende de la confirmación.
      null;
    else
      select exists (
        select 1 from public.order_notifications c
        where c.order_id = p_order_id
          and c.notification_type = 'confirmation'
          and c.status = 'sent'
      ) into v_confirmation_sent;

      if not v_confirmation_sent then
        return jsonb_build_object('claimed', false, 'reason', 'confirmation_not_sent');
      end if;
    end if;
  end if;

  v_claimable :=
       (
         v_row.status = 'pending_reconciliation'
         and v_row.reconciliation_due_at is not null
         and v_row.reconciliation_due_at <= now()
       )
    or (
      v_row.status = 'reconciling'
      and v_row.claimed_at is not null
      and v_row.claimed_at < now() - make_interval(secs => p_stale_seconds)
    );

  if not v_claimable then
    return jsonb_build_object('claimed', false, 'status', v_row.status);
  end if;

  v_token := gen_random_uuid();

  update public.order_notifications
     set status                       = 'reconciling',
         claim_token                  = v_token,
         claimed_at                   = now(),
         reconciliation_attempt_count = reconciliation_attempt_count + 1,
         updated_at                   = now()
   where id = v_row.id;

  return jsonb_build_object(
    'claimed', true,
    'notification_id', v_row.id,
    'order_id', v_row.order_id,
    'notification_type', v_row.notification_type,
    'claim_token', v_token,
    'reconciliation_attempt_count', v_row.reconciliation_attempt_count + 1,
    'max_attempts', v_row.max_attempts
  );
end;
$$;

-- ============================================================================
-- select_due_notification_orders  (reemplazo 6D.2C)
--
-- Igual firma/retorno que 0005. Cambios SOLO para delivery dinámico:
--   1. location_request es descubrible sin exigir la confirmation enviada.
--   2. confirmation dinámica NO quoted: EXCLUIDA (no se descubre prematuramente).
--   3. confirmation dinámica quoted: descubrible aunque next_attempt_at sea NULL
--      (la fila nació dormida; la cotización la "despierta").
-- Legacy: idéntico a 0005.
-- ============================================================================

create or replace function public.select_due_notification_orders(
  p_limit integer default 10
)
returns table (order_id uuid)
language plpgsql
security invoker
set search_path = public
as $$
begin
  if p_limit is null or p_limit < 1 or p_limit > 100 then
    raise exception 'p_limit out of range' using errcode = '22023';
  end if;

  return query
  select distinct n.order_id
  from public.order_notifications n
  where n.terminal_at is null
    and n.manual_review_required = false
    -- 6D.2C: no descubrir la confirmación de un dinámico que aún no cotiza.
    and not (
      n.notification_type = 'confirmation'
      and exists (
        select 1 from public.orders o
        where o.id = n.order_id
          and o.delivery_pricing = 'dynamic'
          and o.delivery_quote_status is distinct from 'quoted'
      )
    )
    and (
      -- Reintento de ENVÍO explícitamente programado y vencido.
      (
        n.status in ('pending', 'failed')
        and n.next_attempt_at is not null
        and n.next_attempt_at <= now()
        and n.attempt_count < n.max_attempts
        and not public.is_ambiguous_notification_error(n.last_error_code)
      )
      or
      -- 6D.2C: confirmación de delivery dinámico YA cotizado. Nació dormida
      -- (next_attempt_at NULL); la cotización aplicada la habilita para envío.
      (
        n.notification_type = 'confirmation'
        and n.status = 'pending'
        and n.attempt_count < n.max_attempts
        and exists (
          select 1 from public.orders o
          where o.id = n.order_id
            and o.delivery_pricing = 'dynamic'
            and o.delivery_quote_status = 'quoted'
            and o.status = 'confirmed'
        )
      )
      or
      -- RECONCILIACIÓN explícitamente programada y vencida.
      (
        n.status = 'pending_reconciliation'
        and n.reconciliation_due_at is not null
        and n.reconciliation_due_at <= now()
        and n.reconciliation_attempt_count < n.max_attempts
      )
      or
      -- RECUPERACIÓN de un 'sending' abandonado (nunca reenvío directo).
      (
        n.status = 'sending'
        and n.claimed_at is not null
        and n.claimed_at < now() - interval '120 seconds'
      )
    )
    and (
      n.notification_type <> 'location_request'
      or exists (
        select 1 from public.order_notifications c
        where c.order_id = n.order_id
          and c.notification_type = 'confirmation'
          and c.status = 'sent'
      )
      -- 6D.2C: en dinámico la ubicación no depende de la confirmación.
      or exists (
        select 1 from public.orders o
        where o.id = n.order_id
          and o.delivery_pricing = 'dynamic'
      )
    )
  order by n.order_id
  limit p_limit;
end;
$$;

-- ============================================================================
-- Permisos — se re-otorgan (idempotente y autocontenido). Solo service_role.
-- ============================================================================

revoke all on function public.initialize_order_notifications(uuid) from public;
revoke all on function public.initialize_order_notifications(uuid) from anon;
revoke all on function public.initialize_order_notifications(uuid) from authenticated;
grant execute on function public.initialize_order_notifications(uuid) to service_role;

revoke all on function public.claim_order_notification(uuid, text, integer) from public;
revoke all on function public.claim_order_notification(uuid, text, integer) from anon;
revoke all on function public.claim_order_notification(uuid, text, integer) from authenticated;
grant execute on function public.claim_order_notification(uuid, text, integer) to service_role;

revoke all on function public.claim_notification_reconciliation(uuid, text, integer) from public;
revoke all on function public.claim_notification_reconciliation(uuid, text, integer) from anon;
revoke all on function public.claim_notification_reconciliation(uuid, text, integer) from authenticated;
grant execute on function public.claim_notification_reconciliation(uuid, text, integer) to service_role;

revoke all on function public.select_due_notification_orders(integer) from public;
revoke all on function public.select_due_notification_orders(integer) from anon;
revoke all on function public.select_due_notification_orders(integer) from authenticated;
grant execute on function public.select_due_notification_orders(integer) to service_role;

commit;
