-- ============================================================================
-- La Fija Orders — RPC transaccionales de intentos de pago (0022)
--
-- Fase 5D.9J. NO modifica 0017, 0018, 0019, 0020 ni 0021.
--
-- ── Por qué hacen falta RPC y no bastan las llamadas del cliente ────────────
--
-- El repositorio de 0017 documenta, con razón para lo que hacía entonces, que
-- «cada paso del claim es UNA sentencia, y una sentencia en Postgres ya es
-- atómica». Eso deja de alcanzar en cuanto una decisión necesita LEER el estado
-- vivo de un pedido y ESCRIBIR en función de lo leído.
--
-- Supabase habla PostgREST por HTTP: cada llamada del cliente es su propia
-- transacción y suelta sus bloqueos al terminar. Un `SELECT ... FOR UPDATE`
-- desde JavaScript sería un candado que se abre solo antes de usarse. Entre la
-- lectura y la escritura cabe otra petición entera.
--
-- Así que el reparto de autoridad es:
--
--     TypeScript decide IDENTIDAD    (política, ventanas, puro y testeable)
--     SQL decide VIVEZA bajo lock    (¿hay episodio abierto? ¿ya está pagado?)
--
-- Es el mismo principio de los dos relojes que gobierna toda la fase: el tiempo
-- de evento decide la asociación, el estado operativo decide la liveness.
--
-- ── security invoker, no definer ────────────────────────────────────────────
--
-- Las tres corren con los privilegios de quien llama. `service_role` ya tiene
-- lo que necesitan y nada más; `definer` regalaría autoridad sin motivo.
-- ============================================================================

begin;


-- ════════════════════════════════════════════════════════════════════════════
-- 1 · route_and_claim_payment_proof
--
-- El claim del comprobante y la resolución de su episodio, en UNA transacción.
--
-- ── EL PROBLEMA DE LOS INTENTOS HUÉRFANOS, Y CÓMO SE CIERRA ────────────────
--
-- Si esta función creara el intento y después el INSERT del comprobante
-- perdiera el UNIQUE de `source_message_id` —una reentrega del mismo WAMID—, un
-- manejo ingenuo dejaría el intento creado y sin dueño: una tarea de pago
-- fantasma en el mostrador.
--
-- «Está dentro de la misma función» NO es prueba de nada. Lo que lo garantiza
-- es una propiedad concreta de PL/pgSQL: **un bloque BEGIN…EXCEPTION abre una
-- SUBTRANSACCIÓN**, y cuando su handler se dispara, TODO lo hecho dentro del
-- bloque se deshace hasta el savepoint. No parte: todo.
--
-- Por eso la estructura de abajo es exactamente esta, y no otra:
--
--     begin                          ← SUBTRANSACCIÓN EXTERNA
--       begin                        ← subtransacción interna
--         insert payment_attempts    (puede chocar con uq_..._live)
--       exception when unique_violation then
--         releer el intento vivo     ← la carrera se resuelve uniéndose
--       end;
--
--       insert payment_proofs        (puede chocar con el UNIQUE del WAMID)
--     exception when unique_violation then
--       v_conflicto := true;         ← DESHACE LOS DOS INSERT, no solo el
--     end;                             segundo
--
-- El bloque interno existe para que el choque del índice vivo NUNCA llegue al
-- handler externo: si llegara, se confundiría con un conflicto de WAMID y se
-- reportaría una reentrega que no ocurrió.
--
-- Y el orden importa igual: el intento se resuelve ANTES del INSERT del
-- comprobante para que la fila nazca con `attempt_id` puesto. Si naciera sin
-- él, el puente de compatibilidad de 0020 se dispararía y le crearía un
-- SEGUNDO intento en paralelo.
--
-- ── El lock por teléfono ───────────────────────────────────────────────────
--
-- `pg_advisory_xact_lock` sobre el teléfono serializa todo el routing de un
-- mismo cliente. Hace atómicas dos cosas que si no lo serían: la detección de
-- duplicados por sha y la decisión de avisar de un pago tardío. Se suelta solo
-- al terminar la transacción; no hay nada que liberar a mano.
-- ════════════════════════════════════════════════════════════════════════════

create function public.route_and_claim_payment_proof(
  p_source_message_id text,
  p_customer_phone    text,
  p_context_message_id text,
  p_order_id          uuid,
  p_match_method      text,
  p_candidate_count   integer,
  p_routing_exception text,
  p_duplicate_of_id   uuid,
  p_opened_as         text,
  p_content_type      text,
  p_media_id          text,
  p_media_sha256      text,
  p_media_mime_type   text,
  p_media_byte_size   bigint,
  p_media_filename    text,
  p_received_at       timestamptz,
  p_claimed_at        timestamptz,
  p_late_notice_window_seconds integer
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_proof_id      uuid;
  v_attempt_id    uuid;
  v_vivo_id       uuid;
  v_vivo_status   text;
  v_match_method  text := p_match_method;
  v_exception     text := p_routing_exception;
  v_attempt_nuevo boolean := false;
  v_conflicto     boolean := false;
  v_notify_late   boolean := false;
  -- ¿Este request ABRIO un episodio tardio? Distinto de `v_notify_late`, que
  -- es del otro caso tardio: aquel no tiene episodio y este si.
  v_late_attempt  boolean := false;
  -- Escalares y no `record`: un `SELECT INTO` sin filas deja un record sin
  -- estructura asignada y leerle un campo aborta. Con escalares, «no hubo fila»
  -- es NULL y se puede preguntar.
  v_ex_id         uuid;
  v_ex_attempt    uuid;
  v_ex_method     text;
  v_ex_exception  text;
  -- Lo que la captura necesita justo después, devuelto por el mismo RETURNING
  -- para no gastar otra ida y vuelta sobre una fila que ya es nuestra.
  v_created_at    timestamptz;
  v_attempt_count integer;
  v_max_attempts  integer;
begin
  -- Todo el routing de este teléfono, en fila india.
  perform pg_advisory_xact_lock(hashtext(p_customer_phone));

  -- ── Pre-chequeo del WAMID ────────────────────────────────────────────────
  --
  -- No es la barrera —la barrera es el UNIQUE, y el bloque de abajo la maneja—
  -- pero evita el caso común de la reentrega sin tocar nada. La barrera de
  -- verdad sigue siendo necesaria para las carreras.
  select id, attempt_id, match_method, routing_exception
    into v_ex_id, v_ex_attempt, v_ex_method, v_ex_exception
    from public.payment_proofs
   where source_message_id = p_source_message_id;

  if v_ex_id is not null then
    return jsonb_build_object(
      'outcome',           'already_claimed',
      'proof_id',          v_ex_id,
      'attempt_id',        v_ex_attempt,
      'match_method',      v_ex_method,
      'routing_exception', v_ex_exception,
      'attempt_created',   false,
      'notify_late',       false,
      -- Una reentrega del mismo WAMID no abre nada, asi que nunca avisa. La
      -- idempotencia del aviso tardio no necesita regla propia: es la del
      -- UNIQUE de `source_message_id`, que ya estaba.
      'late_attempt_opened', false
    );
  end if;

  -- ── ¿Aviso de pago tardío? ───────────────────────────────────────────────
  --
  -- Se decide AQUÍ, bajo el lock del teléfono, y no en TypeScript: si dos
  -- archivos tardíos llegaran a la vez, los dos leerían «no hay ninguno antes»
  -- y los dos avisarían. El lock hace que solo uno pueda decidir que sí.
  --
  -- El ENVÍO ocurre fuera de esta transacción a propósito. Un mensaje que no
  -- sale no puede revertir evidencia ya guardada: el archivo queda igual en la
  -- bandeja de excepciones, que es la garantía que importa.
  if v_exception = 'expired_target' then
    v_notify_late := not exists (
      select 1
      from public.payment_proofs
      where customer_phone     = p_customer_phone
        and routing_exception  = 'expired_target'
        and received_at       >= p_received_at
                                 - make_interval(secs => greatest(p_late_notice_window_seconds, 0))
        and received_at       <= p_received_at
    );
  end if;

  -- ══ SUBTRANSACCIÓN EXTERNA · intento + comprobante, o ninguno de los dos ══
  begin

    if p_order_id is not null and v_exception is null then

      -- ── El episodio vivo del pedido, bloqueado ──────────────────────────
      select a.id, a.review_status
        into v_vivo_id, v_vivo_status
        from public.payment_attempts a
       where a.order_id = p_order_id
         and a.review_status in ('pending_review', 'accepted')
       for update;

      -- ══ EL ORDEN DE ESTAS RAMAS ES PARTE DEL CONTRATO ══════════════════
      --
      -- El DUPLICADO va PRIMERO, y ponerlo detrás era un bug con consecuencias
      -- graves. Con la degradación delante, un duplicado de un pago ya aceptado
      -- salía de aquí con `match_method = 'duplicate'` y `attempt_id = NULL` —
      -- una combinación que `payment_proofs_match_coherence` prohíbe. El INSERT
      -- reventaba con un `check_violation`, que NO es `unique_violation` y por
      -- tanto atravesaba el handler: la RPC lanzaba, el comprobante no se
      -- guardaba y el webhook reintentaba el evento hasta agotarlo.
      --
      -- O sea: un cliente reenviando su propio comprobante después de que le
      -- confirmaran el pago perdía la evidencia y provocaba una tormenta de
      -- reintentos. Lo encontró el eval de concurrencia contra Postgres real;
      -- ningún test estático podía verlo, porque el SQL «decía» lo correcto.
      --
      -- Y la regla congelada es justamente que el duplicado gane:
      --
      --     mismo SHA de un proof ya accepted  →  duplicate del attempt
      --     accepted  →  SIN nueva tarea
      --
      -- Heredar el episodio aceptado no abre ninguna vía de cobro: no crea
      -- intento, no cambia ningún estado, y deja el archivo colgando de la
      -- misma tarea que ya se decidió. Es la misma prueba otra vez, y se
      -- conserva como evidencia.
      if p_duplicate_of_id is not null then
        -- Duplicado exacto de un archivo ya adjudicado: hereda SU episodio,
        -- sea cual sea su estado. TypeScript solo produce `duplicate` cuando el
        -- original TIENE episodio, así que el `raise` de abajo es una
        -- incoherencia de datos, no un caso normal.
        select attempt_id into v_attempt_id
          from public.payment_proofs where id = p_duplicate_of_id;

        if v_attempt_id is null then
          raise exception
            'route_and_claim_payment_proof: el original % no tiene episodio; no se puede heredar.',
            p_duplicate_of_id;
        end if;

      elsif v_vivo_id is not null and v_vivo_status = 'accepted' then
        -- ── DEGRADACIÓN ────────────────────────────────────────────────────
        --
        -- TypeScript decidió con la foto que tenía; entre aquella lectura y
        -- este lock alguien puede haber aceptado el pago. Un pedido pagado no
        -- admite un intento normal más, así que la decisión se degrada: se
        -- conserva el archivo, se conserva su identidad y se dice por qué no
        -- hay tarea.
        --
        -- Solo llega aquí un archivo NUEVO. Uno repetido ya salió por la rama
        -- de arriba, y esa diferencia es la que importa: un archivo distinto
        -- sobre un pedido pagado es un caso que alguien tiene que mirar; el
        -- mismo archivo otra vez, no.
        v_exception  := 'payment_already_accepted';
        v_attempt_id := null;

      elsif v_vivo_id is not null then
        -- Hay episodio ABIERTO: este archivo se une, no abre otro. El método
        -- pasa a decir eso mismo — no eligió pedido, heredó episodio.
        v_attempt_id   := v_vivo_id;
        v_match_method := 'attached';

      else
        -- No hay episodio vivo: se abre uno.
        --
        -- El bloque interno acota el choque del índice vivo para que NUNCA se
        -- confunda con un conflicto de WAMID en el handler externo.
        begin
          insert into public.payment_attempts
            (order_id, customer_phone, opened_at, opened_as, review_status)
          values
            (p_order_id, p_customer_phone, p_received_at,
             coalesce(p_opened_as, 'normal'), 'pending_review')
          returning id into v_attempt_id;

          v_attempt_nuevo := true;
          -- ── EL HECHO QUE DECIDE EL AVISO TARDIO CON EPISODIO ────────────
          --
          -- Se fija AQUI, en la unica rama que inserta, y por tanto bajo el
          -- lock: solo una transaccion puede llegar a esta linea por episodio.
          -- Las otras salidas —duplicado, `attached`, la reentrada por
          -- `unique_violation`, la degradacion— lo dejan en `false` sin tener
          -- que acordarse de nada, porque el default ya es `false`.
          --
          -- Una VENTANA temporal habria sido lo natural (es lo que hace
          -- `notify_late`), pero aqui es peor: el episodio es un hecho
          -- transaccional exacto y preguntarle al reloj seria cambiar una
          -- verdad por una estimacion. Tres archivos del mismo pago abren UN
          -- episodio, y ese uno avisa una vez.
          v_late_attempt  := (coalesce(p_opened_as, 'normal') = 'late');

        exception when unique_violation then
          -- Otra transacción abrió el episodio entre el SELECT y este INSERT.
          -- Se relee y se une: perder esta carrera es exactamente lo correcto.
          select a.id, a.review_status
            into v_vivo_id, v_vivo_status
            from public.payment_attempts a
           where a.order_id = p_order_id
             and a.review_status in ('pending_review', 'accepted');

          if v_vivo_id is null then
            raise exception
              'route_and_claim_payment_proof: el indice vivo rechazo el intento del pedido % pero no hay ninguno vivo que leer.',
              p_order_id;
          end if;

          if v_vivo_status = 'accepted' then
            v_exception  := 'payment_already_accepted';
            v_attempt_id := null;
          else
            v_attempt_id   := v_vivo_id;
            v_match_method := 'attached';
          end if;
        end;
      end if;
    end if;

    -- Una excepción de routing NUNCA lleva episodio. Si la degradación de
    -- arriba se activó, esto lo hace explícito antes de escribir.
    if v_exception is not null then
      v_attempt_id := null;
    end if;

    -- ── EL CLAIM ────────────────────────────────────────────────────────────
    -- Nace ya con `attempt_id`: el puente de 0020 no debe verla nunca.
    insert into public.payment_proofs (
      source_message_id, customer_phone, context_message_id,
      order_id, match_method, candidate_count,
      attempt_id, duplicate_of_id, routing_exception,
      content_type, media_id, media_sha256, media_mime_type,
      media_byte_size, media_filename,
      capture_status, capture_claimed_at, received_at
    ) values (
      p_source_message_id, p_customer_phone, p_context_message_id,
      p_order_id, v_match_method, p_candidate_count,
      v_attempt_id, p_duplicate_of_id, v_exception,
      p_content_type, p_media_id, p_media_sha256, p_media_mime_type,
      p_media_byte_size, p_media_filename,
      'capturing', p_claimed_at, p_received_at
    )
    returning id, created_at, capture_attempt_count, capture_max_attempts
         into v_proof_id, v_created_at, v_attempt_count, v_max_attempts;

  exception when unique_violation then
    -- Solo puede venir del UNIQUE de `source_message_id`: el del índice vivo ya
    -- se manejó dentro. La subtransacción deshace el INSERT del comprobante Y
    -- el del intento si lo hubo. No queda nada huérfano.
    v_conflicto := true;
  end;

  if v_conflicto then
    select id, attempt_id, match_method, routing_exception
      into v_ex_id, v_ex_attempt, v_ex_method, v_ex_exception
      from public.payment_proofs
     where source_message_id = p_source_message_id;

    return jsonb_build_object(
      'outcome',           'already_claimed',
      'proof_id',          v_ex_id,
      'attempt_id',        v_ex_attempt,
      'match_method',      v_ex_method,
      'routing_exception', v_ex_exception,
      'attempt_created',   false,
      'notify_late',       false,
      -- Una reentrega del mismo WAMID no abre nada, asi que nunca avisa. La
      -- idempotencia del aviso tardio no necesita regla propia: es la del
      -- UNIQUE de `source_message_id`, que ya estaba.
      'late_attempt_opened', false
    );
  end if;

  return jsonb_build_object(
    'outcome',           'claimed',
    'proof_id',          v_proof_id,
    'attempt_id',        v_attempt_id,
    'match_method',      v_match_method,
    'routing_exception', v_exception,
    'attempt_created',   v_attempt_nuevo,
    'notify_late',       v_notify_late,
    'late_attempt_opened', v_late_attempt,
    'created_at',        v_created_at,
    'capture_attempt_count', v_attempt_count,
    'capture_max_attempts',  v_max_attempts
  );
end $$;


-- ════════════════════════════════════════════════════════════════════════════
-- 2 · decide_payment_attempt
--
-- La decisión humana, como compare-and-swap sobre el EPISODIO.
--
-- Mantiene intacta la regla de 5D.9H: **los efectos cuelgan de GANAR el CAS**,
-- nunca del estado final. Quien recibe `won = true` es quien manda el mensaje;
-- una repetición devuelve `repeated` y no vuelve a mandar nada.
--
-- Devuelve el teléfono de LA FILA QUE ESTE CAS GANÓ, por el mismo motivo que en
-- 5D.8: leerlo aparte abriría una ventana en la que el destinatario podría no
-- ser el de la decisión que se acaba de tomar.
--
-- Sobre el 23505: al pasar de `pending_review` a `accepted` la fila permanece
-- dentro del predicado de `uq_payment_attempts_live` con la misma clave, así
-- que el índice no puede rechazarla. Se captura igualmente y se devuelve
-- tipado: un invariante que hoy demuestro imposible no debe convertirse mañana
-- en un 500 si alguien cambia el índice.
-- ════════════════════════════════════════════════════════════════════════════

create function public.decide_payment_attempt(
  p_attempt_id  uuid,
  p_decision    text,
  p_reviewed_at timestamptz
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_phone   text;
  v_order   uuid;
  v_actual  text;
  v_fecha   timestamptz;
begin
  if p_decision not in ('accepted', 'rejected') then
    raise exception 'decide_payment_attempt: decision invalida %', p_decision;
  end if;

  begin
    update public.payment_attempts
       set review_status = p_decision,
           reviewed_at   = p_reviewed_at
     where id            = p_attempt_id
       and review_status = 'pending_review'
    returning customer_phone, order_id into v_phone, v_order;
  exception when unique_violation then
    return jsonb_build_object('outcome', 'already_settled', 'attempt_id', p_attempt_id);
  end;

  if v_phone is not null then
    return jsonb_build_object(
      'outcome',        'won',
      'attempt_id',     p_attempt_id,
      'customer_phone', v_phone,
      'order_id',       v_order,
      'review_status',  p_decision,
      'reviewed_at',    p_reviewed_at
    );
  end if;

  -- El CAS no tocó nada. Se lee UNA vez para poder decir por qué.
  select review_status, reviewed_at, order_id
    into v_actual, v_fecha, v_order
    from public.payment_attempts
   where id = p_attempt_id;

  if v_actual is null then
    return jsonb_build_object('outcome', 'not_found', 'attempt_id', p_attempt_id);
  end if;

  if v_actual = p_decision then
    -- Mismo desenlace: es un doble clic, no un conflicto. Lleva el instante
    -- REAL de la decisión, nunca el de ahora.
    return jsonb_build_object(
      'outcome',       'repeated',
      'attempt_id',    p_attempt_id,
      'order_id',      v_order,
      'review_status', v_actual,
      'reviewed_at',   v_fecha
    );
  end if;

  return jsonb_build_object(
    'outcome',       'conflict',
    'attempt_id',    p_attempt_id,
    'order_id',      v_order,
    'review_status', v_actual,
    'reviewed_at',   v_fecha
  );
end $$;


-- ════════════════════════════════════════════════════════════════════════════
-- 3 · assign_payment_proof_to_order_v2
--
-- Asignación manual, ahora consciente de los episodios.
--
-- 0019 NO se modifica ni se borra: durante el corte sigue siendo la que puede
-- llamar el código viejo, y el puente de 0020 repara lo que deje. Esta es la
-- que usa el panel nuevo.
--
-- Lo que 0019 no podía hacer y esta sí:
--
--   · crear o reutilizar el episodio, respetando el índice vivo;
--   · negarse a asignar a un pedido que YA tiene un pago aceptado;
--   · devolver el resultado tipado en vez de un 23505 crudo.
--
-- Lo que conserva de 0019, sin cambiarlo:
--
--   · la MISMA ventana estructural, calculada por quien llama y pasada como
--     parámetro. No se ensancha «porque es manual»;
--   · no envía ningún WhatsApp. Asignar no es confirmar.
-- ════════════════════════════════════════════════════════════════════════════

create function public.assign_payment_proof_to_order_v2(
  p_proof_id           uuid,
  p_order_id           uuid,
  p_confirmation_from  timestamptz,
  p_confirmation_to    timestamptz
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_phone        text;
  v_received     timestamptz;
  v_order_actual uuid;
  v_attempt_prev uuid;
  v_review       text;
  v_exception    text;
  v_vivo_id      uuid;
  v_vivo_status  text;
  v_attempt_id   uuid;
begin
  select customer_phone, received_at, order_id, attempt_id, review_status, routing_exception
    into v_phone, v_received, v_order_actual, v_attempt_prev, v_review, v_exception
    from public.payment_proofs
   where id = p_proof_id
   for update;

  if v_phone is null then
    return jsonb_build_object('outcome', 'not_found');
  end if;

  -- ── Qué significa «ya adjudicado», exactamente ──────────────────────────
  --
  -- ADJUDICADO = TIENE EPISODIO. Ese, y solo ese, es el hecho que impide
  -- reasignar: un comprobante con `attempt_id` ya cuelga de una tarea de cobro,
  -- y moverlo sería reescribir una adjudicación.
  --
  -- `order_id` NO basta como criterio, y creerlo era un bug. Una excepción de
  -- routing puede llevar pedido y NO llevar episodio —es justo el caso de
  -- `reply_to_qr` + `payment_already_accepted`: el cliente citó el QR, así que
  -- sabemos de qué pedido habla, pero deliberadamente no se abrió tarea—. Con
  -- el guard viejo, los comprobantes que MÁS necesitan a una persona eran
  -- precisamente los que ninguna persona podía tocar.
  --
  -- En una excepción, `order_id` es la señal que se registró, no una decisión.
  -- `routing_exception` dice literalmente «esto no se adjudicó». Quien asigna a
  -- mano no está corrigiendo una adjudicación: está tomando la primera.
  if v_attempt_prev is not null then
    return jsonb_build_object('outcome', 'already_assigned', 'order_id', v_order_actual);
  end if;

  -- Pedido sin episodio y sin excepción: una fila legacy a medio reparar por el
  -- puente de 0020, o una incoherencia. No se toca. Tras 0023 este estado es
  -- imposible por CHECK (`payment_proofs_adjudication_complete`); la guarda se
  -- queda porque durante el corte todavía no lo es.
  if v_order_actual is not null and v_exception is null then
    return jsonb_build_object('outcome', 'already_assigned', 'order_id', v_order_actual);
  end if;

  -- El pedido tiene que seguir siendo un destino plausible para ESTE
  -- comprobante: mismo teléfono, pago por QR y confirmación dentro de la
  -- ventana que calculó quien llama.
  perform 1
    from public.orders o
    join public.order_notifications n
      on n.order_id = o.id
     and n.notification_type = 'confirmation'
     and n.status = 'sent'
     and n.sent_at is not null
   where o.id             = p_order_id
     and o.payment_method = 'qr'
     -- Igualdad DIRECTA, exactamente como 0019. No se normaliza aquí: no
     -- existe una función de normalización en la base, y añadir una segunda
     -- interpretación del teléfono en SQL abriría la puerta a que el candidato
     -- que ofrece el panel y el que acepta la RPC no fueran el mismo conjunto.
     and o.customer_phone = v_phone
     and n.sent_at between p_confirmation_from and p_confirmation_to;

  if not found then
    return jsonb_build_object('outcome', 'not_a_candidate', 'order_id', p_order_id);
  end if;

  -- ── El episodio vivo, bloqueado ──────────────────────────────────────────
  select a.id, a.review_status
    into v_vivo_id, v_vivo_status
    from public.payment_attempts a
   where a.order_id = p_order_id
     and a.review_status in ('pending_review', 'accepted')
   for update;

  if v_vivo_id is not null and v_vivo_status = 'accepted' then
    -- La protección más fuerte del sistema, también contra una persona con
    -- prisa: un pedido pagado no admite una segunda vía de cobro.
    return jsonb_build_object('outcome', 'already_settled', 'order_id', p_order_id);
  end if;

  if v_vivo_id is not null then
    v_attempt_id := v_vivo_id;
  else
    begin
      insert into public.payment_attempts
        (order_id, customer_phone, opened_at, opened_as, review_status)
      values
        (p_order_id, v_phone, v_received, 'normal', 'pending_review')
      returning id into v_attempt_id;
    exception when unique_violation then
      return jsonb_build_object('outcome', 'already_settled', 'order_id', p_order_id);
    end;
  end if;

  -- El estado de routing se LIMPIA por completo: con `attempt_id` puesto, dejar
  -- `routing_exception` violaría `payment_proofs_exception_coherence`, que ata
  -- «hay excepción» con «no hay episodio». Y `match_method = 'manual'` es lo que
  -- deja `payment_proofs_match_coherence` satisfecha con `order_id` presente sin
  -- imponer ningún `candidate_count`.
  --
  -- `duplicate_of_id` NO se toca: ninguna excepción lo lleva puesto, y si lo
  -- llevara sería un hecho histórico sobre el archivo, no sobre su adjudicación.
  update public.payment_proofs
     set order_id          = p_order_id,
         attempt_id        = v_attempt_id,
         match_method      = 'manual',
         routing_exception = null
   where id = p_proof_id;

  return jsonb_build_object(
    'outcome',    'assigned',
    'proof_id',   p_proof_id,
    'order_id',   p_order_id,
    'attempt_id', v_attempt_id
  );
end $$;


-- ── Privilegios ─────────────────────────────────────────────────────────────
--
-- ══ REVOCAR DE `public` NO BASTA EN SUPABASE ═══════════════════════════════
--
-- Postgres concede EXECUTE a PUBLIC por defecto en cada función nueva. Eso es
-- cierto y no es todo: Supabase añade encima un DEFAULT ACL que concede EXECUTE
-- **nominalmente** a `anon`, `authenticated` y `service_role` sobre las
-- funciones nuevas de `public`.
--
-- Son dos entradas distintas de la ACL. `revoke ... from public` borra la
-- implícita y deja las nominales, así que `anon` y `authenticated` se quedaban
-- con EXECUTE sobre las tres RPC de dinero. Se comprobó sobre Production.
--
-- El daño real estaba acotado —las tres son `security invoker` y 0017/0020
-- revocan las tablas a esos roles, así que la llamada habría muerto en el
-- primer acceso— pero era la última línea de defensa haciendo todo el trabajo,
-- y esta capa tiene que sostenerse sola.
--
-- 0019 ya nombraba los tres roles. Estas migraciones decían «igual que 0019» y
-- no lo copiaron; ahora sí.

revoke all on function public.route_and_claim_payment_proof(
  text, text, text, uuid, text, integer, text, uuid, text, text, text, text,
  text, bigint, text, timestamptz, timestamptz, integer)
  from public, anon, authenticated;
grant execute on function public.route_and_claim_payment_proof(
  text, text, text, uuid, text, integer, text, uuid, text, text, text, text,
  text, bigint, text, timestamptz, timestamptz, integer) to service_role;

revoke all on function public.decide_payment_attempt(uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.decide_payment_attempt(uuid, text, timestamptz) to service_role;

revoke all on function public.assign_payment_proof_to_order_v2(
  uuid, uuid, timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.assign_payment_proof_to_order_v2(
  uuid, uuid, timestamptz, timestamptz) to service_role;

commit;
