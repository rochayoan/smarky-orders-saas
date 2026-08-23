-- ============================================================================
-- La Fija Orders — Asignación manual de comprobantes ambiguos (0019)
--
-- Fase 5D.9I. NO modifica 0017 ni 0018: solo AMPLÍA dos CHECK y añade una
-- función. Cero columnas nuevas, cero backfill, cero borrado.
--
-- ── El caso real que lo motiva ──────────────────────────────────────────────
--
-- El cliente recibe el QR, se lo REENVÍA a otra persona, esa persona paga y le
-- devuelve el comprobante, y el cliente nos lo reenvía a nosotros. Al reenviar
-- se pierde `context.id`, así que no hay respuesta explícita al QR. Si además
-- tenía dos pedidos QR abiertos, la asociación no puede elegir —correctamente—
-- y el comprobante queda `ambiguous` con `order_id NULL`.
--
-- Hasta hoy eso era un callejón sin salida: el archivo quedaba visible en la
-- bandeja «Comprobantes sin asignar» y nadie podía hacer nada con él. Esta
-- migración abre la ÚNICA salida: que una persona autenticada diga a cuál de
-- sus propios pedidos candidatos pertenece.
--
-- ── Lo que esta migración NO hace ───────────────────────────────────────────
--
-- No confirma el pago. Tras asignar, `review_status` sigue `pending_review` y
-- hace falta la misma decisión humana de 5D.8. Asignar responde «de qué pedido
-- es»; confirmar responde «este pago es bueno». Son dos preguntas distintas y
-- las contesta dos veces una persona.
--
-- Tampoco toca `orders.status`, ni manda mensajes, ni borra nada.
-- ============================================================================

begin;


-- ── A · El dominio admite un cuarto valor ───────────────────────────────────
--
-- `manual` = una persona autenticada adjudicó este comprobante. Se distingue de
-- los otros tres a propósito: `reply_to_qr` y `single_open_qr_order` los dedujo
-- el sistema, `ambiguous` es la ausencia de deducción, y `manual` es un juicio
-- humano. Reusar `single_open_qr_order` habría sido más barato y habría borrado
-- para siempre la diferencia entre «el sistema lo supo» y «alguien lo decidió».

alter table public.payment_proofs
  drop constraint payment_proofs_match_method_check;

alter table public.payment_proofs
  add constraint payment_proofs_match_method_check
    check (match_method in ('reply_to_qr', 'single_open_qr_order', 'ambiguous', 'manual'));


-- ── B · La coherencia, ampliada con la rama `manual` ────────────────────────
--
-- El `candidate_count >= 2` de la rama nueva NO es decorativo: dice que un
-- `manual` solo puede NACER de un `ambiguous`, porque solo `ambiguous` exige
-- dos o más candidatos. Sin esa condición, la asignación manual sería una
-- puerta trasera para adjudicar a mano cualquier comprobante, incluido uno que
-- el sistema ya había resuelto solo.
--
-- Y `candidate_count` se CONSERVA con su valor original. Reescribirlo a 1
-- borraría exactamente el dato que explica por qué hizo falta una persona.

alter table public.payment_proofs
  drop constraint payment_proofs_match_coherence;

alter table public.payment_proofs
  add constraint payment_proofs_match_coherence check (
    (
      match_method in ('reply_to_qr', 'single_open_qr_order')
      and order_id is not null
      and candidate_count >= 1
    )
    or (
      match_method = 'ambiguous'
      and order_id is null
      and candidate_count >= 2
    )
    or (
      match_method = 'manual'
      and order_id is not null
      and candidate_count >= 2
    )
  );


-- ── C · La asignación, en UNA transacción ───────────────────────────────────
--
-- Por qué una función y no un `.update()` desde PostgREST:
--
-- La pregunta «¿sigue siendo este pedido un candidato válido?» necesita mirar
-- `orders`, `order_notifications` y `payment_proofs` a la vez. PostgREST no
-- puede expresar eso dentro del WHERE de un UPDATE, así que el código tendría
-- que leer primero y escribir después — y entre esas dos operaciones el pedido
-- puede ser cancelado, o recibir un comprobante aceptado. Ese hueco es
-- exactamente lo que esta función cierra: el `for update` fija la fila y la
-- validación ocurre en la misma transacción que la escritura.
--
-- ── La ventana temporal NO está aquí, y es deliberado ───────────────────────
--
-- 0017 dejó escrito que la política (cuántas horas dura la coincidencia
-- estructural) vive en TypeScript, para poder cambiarla en un commit sin
-- migración. Escribir «24 horas» en este cuerpo la duplicaría en dos sitios que
-- se desincronizarían en silencio.
--
-- Por eso los límites ENTRAN COMO PARÁMETROS. La función aporta atomicidad y
-- estructura; TypeScript sigue siendo la única fuente de la política. Quien
-- llama calcula los límites con la MISMA función que usó la captura, a partir
-- de `received_at` del propio comprobante — nunca de `now()`, porque la
-- asociación se decide con el reloj del evento y la lista de candidatos de un
-- comprobante no puede cambiar sola con el paso de las horas.
--
-- Los parámetros no vienen del navegador: los calcula el servidor.

create function public.assign_payment_proof_to_order(
  p_proof_id          uuid,
  p_order_id          uuid,
  p_confirmation_from timestamptz,
  p_confirmation_to   timestamptz
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_proof   record;
  v_number  text;
  v_ok      boolean;
begin
  if p_proof_id is null or p_order_id is null then
    raise exception 'proof_id and order_id required' using errcode = '22023';
  end if;
  if p_confirmation_from is null or p_confirmation_to is null then
    raise exception 'confirmation bounds required' using errcode = '22023';
  end if;
  if p_confirmation_from > p_confirmation_to then
    raise exception 'confirmation bounds inverted' using errcode = '22023';
  end if;

  -- Fija la fila ANTES de mirar nada. Dos operadores que pulsen a la vez se
  -- serializan aquí: el segundo no lee el estado viejo, espera y ve el nuevo.
  select id, order_id, match_method, review_status, customer_phone
    into v_proof
  from public.payment_proofs
  where id = p_proof_id
  for update;

  if not found then
    return jsonb_build_object('assigned', false, 'reason', 'not_found');
  end if;

  -- ── Idempotencia ──────────────────────────────────────────────────────────
  -- Ya asignado a ESTE mismo pedido: la petición pedía un estado que ya es
  -- cierto. No es un error y no se vuelve a escribir.
  if v_proof.match_method = 'manual' and v_proof.order_id = p_order_id then
    select order_number into v_number from public.orders where id = p_order_id;
    return jsonb_build_object(
      'assigned', false, 'reason', 'repeated',
      'order_id', p_order_id, 'order_number', v_number
    );
  end if;

  -- ── Conflicto ─────────────────────────────────────────────────────────────
  -- Ya tiene pedido, y es OTRO. Nunca last-write-wins: se devuelve el pedido
  -- que de verdad quedó, para que la pantalla muestre lo que pasó y no lo que
  -- esta persona intentó.
  if v_proof.order_id is not null then
    select order_number into v_number from public.orders where id = v_proof.order_id;
    return jsonb_build_object(
      'assigned', false, 'reason', 'conflict',
      'order_id', v_proof.order_id, 'order_number', v_number
    );
  end if;

  -- Sin pedido pero tampoco ambiguo, o ya decidido: estado que esta operación
  -- no sabe interpretar. Se rechaza en vez de forzarlo.
  if v_proof.match_method <> 'ambiguous' or v_proof.review_status <> 'pending_review' then
    return jsonb_build_object('assigned', false, 'reason', 'conflict');
  end if;

  -- ── ¿Sigue siendo candidato el pedido elegido? ────────────────────────────
  --
  -- Misma política estructural que la captura, evaluada AHORA contra la base.
  -- El navegador propuso este `order_id`; aquí se demuestra. Un pedido que
  -- entretanto fue cancelado, entregado, o que ya tiene un pago aceptado, deja
  -- de ser candidato y la asignación se rechaza: fail-closed.
  select exists (
    select 1
      from public.orders o
      join public.order_notifications n on n.order_id = o.id
     where o.id                = p_order_id
       and o.payment_method    = 'qr'
       and o.customer_phone    = v_proof.customer_phone
       and o.status not in ('cancelled', 'delivered')
       and n.notification_type = 'confirmation'
       and n.status            = 'sent'
       and n.sent_at is not null
       and n.sent_at >= p_confirmation_from
       and n.sent_at <= p_confirmation_to
       and not exists (
         select 1
           from public.payment_proofs a
          where a.order_id      = o.id
            and a.review_status = 'accepted'
       )
  ) into v_ok;

  if not v_ok then
    return jsonb_build_object('assigned', false, 'reason', 'not_candidate');
  end if;

  -- ── La escritura ──────────────────────────────────────────────────────────
  --
  -- Solo dos columnas. `review_status` y `reviewed_at` NO se tocan: asignar no
  -- es confirmar, y `payment_proofs_review_coherence` de 0017 garantiza que
  -- `reviewed_at` sigue null mientras el estado sea `pending_review`.
  -- `candidate_count` tampoco: conserva cuántos candidatos hubo.
  -- Los bloques capture_*, analysis_* y storage_* quedan intactos.
  update public.payment_proofs
     set order_id     = p_order_id,
         match_method = 'manual'
   where id            = p_proof_id
     and order_id      is null
     and match_method  = 'ambiguous'
     and review_status = 'pending_review';

  if not found then
    -- Inalcanzable con el `for update` de arriba, pero si alguna vez lo fuera
    -- preferimos decir «no se pudo» a devolver un éxito que no ocurrió.
    return jsonb_build_object('assigned', false, 'reason', 'conflict');
  end if;

  select order_number into v_number from public.orders where id = p_order_id;
  return jsonb_build_object(
    'assigned', true,
    'order_id', p_order_id,
    'order_number', v_number
  );
end;
$$;


-- ── Privilegios de la función ───────────────────────────────────────────────
-- Mismo criterio que 0004/0005: revoke explícito antes del grant. `security
-- invoker` y no `definer`: quien la ejecuta es `service_role`, que ya tiene el
-- `update` de 0017. Un `definer` regalaría a cualquier futuro rol la capacidad
-- de escribir en `payment_proofs` a través de esta puerta.

revoke all on function public.assign_payment_proof_to_order(uuid, uuid, timestamptz, timestamptz) from public;
revoke all on function public.assign_payment_proof_to_order(uuid, uuid, timestamptz, timestamptz) from anon;
revoke all on function public.assign_payment_proof_to_order(uuid, uuid, timestamptz, timestamptz) from authenticated;
grant execute on function public.assign_payment_proof_to_order(uuid, uuid, timestamptz, timestamptz) to service_role;

commit;
