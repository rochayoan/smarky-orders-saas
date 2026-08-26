-- ============================================================================
-- 0025_delivery_tariff_v2_and_manual_quote.sql — Subfase B
--
-- TARIFA DE DELIVERY v2 (16 bandas) Y COTIZACIÓN MANUAL POR ENCIMA DE 16 km.
--
-- == Migración ADITIVA. Su efecto observable inmediato es CERO ===============
--
-- Nada de lo que existe cambia de comportamiento al aplicar este archivo:
--
--   · apply_delivery_quote        (0009) — intacta, byte a byte
--   · mark_delivery_quote_result  (0011) — intacta, byte a byte
--
-- Se añaden TRES funciones nuevas que NADIE llama todavía. El código desplegado
-- sigue hablando con las v1 y sigue cotizando con la tarifa vieja. El cutover
-- ocurre en la Subfase C, cuando se despliegue el código que usa las v2.
--
-- == Por qué versionadas y no reescritas =====================================
--
-- El primer plan proponía reescribir `apply_delivery_quote` con un guard que
-- aceptara la tarifa vieja Y la nueva durante el cutover. Era un error, y de
-- los caros: en 16 001–18 000 m el código viejo NO llama a
-- `mark_delivery_quote_result` —llama a `apply_delivery_quote`, porque para él
-- esa distancia cotiza bien—. Con un guard de doble aceptación había dos
-- desenlaces y los dos malos:
--
--   · si aceptaba la tarifa vieja  → cotizaba automáticamente a 17 km y mandaba
--                                    el QR, que es justo lo que la regla nueva
--                                    prohíbe;
--   · si la rechazaba              → el pedido caía en 'failed', no en
--                                    'pending_manual', sin aviso ni alerta.
--
-- Versionar elimina la ventana entera: cada deployment habla con SU pareja de
-- RPC y NINGUNA función sostiene jamás dos contratos monetarios a la vez.
--
-- Consecuencia aceptada y documentada: entre esta migración y el deploy de la
-- Subfase C, un pedido a 17 km se cotiza con la tarifa vieja. Eso no es una
-- inconsistencia — es el contrato anterior, vigente hasta el flip del alias.
--
-- == La tarifa v2 es una TABLA, no una fórmula ===============================
--
-- Los saltos son irregulares: +2 hasta la banda 6, luego +3, +3, +2, +2 y +3
-- en adelante. Cualquier fórmula sería una aproximación, y una aproximación
-- sobre dinero es un error con retraso. Va como array de 16 posiciones, aquí y
-- en `src/lib/delivery/fee.ts`, y esta RPC es la defensa final: si el importe
-- que llega no coincide EXACTAMENTE con la banda, se rechaza.
--
-- == Lo que 'pending_manual' NO es ===========================================
--
-- No es 'out_of_coverage'. Aquel significa «no repartimos ahí, escríbenos» y es
-- terminal. 'pending_manual' significa «sí repartimos, pero el precio lo pone
-- una persona»: el pedido sigue vivo, el cliente recibe un aviso distinto y
-- alguien va a cotizarlo desde el panel.
--
-- Tampoco es una cotización: NO escribe `delivery_amount`. Un delivery en Bs 0
-- sería un total incorrecto esperando a que alguien pague por él.
--
-- Y no habilita el QR. Eso no hay que programarlo: `claim_order_notification`
-- (0013) ya deniega la confirmación con 'quote_not_applied' mientras
-- `delivery_quote_status` no sea 'quoted'. La puerta ya existía.
--
-- ============================================================================
-- ROLLBACK — documental, NO ejecutable. Revisar antes de usar.
-- ============================================================================
/*
  Este archivo es ADITIVO: no destruye nada, así que revertirlo NO es urgente y
  NO hace falta para deshacer la Subfase C. Revertir el deployment basta —el
  código vuelve a llamar a las v1, que nunca se tocaron—. Las v2 quedan
  huérfanas y sin consumidores: inertes, no dañinas.

  Ejecutar lo siguiente dentro de UNA transacción, y solo si se decide retirar
  0025 por completo. Los marcadores NO son decorativos: la prueba de rollback
  extrae literalmente lo que hay entre ellos y lo EJECUTA, así que este bloque
  no puede quedarse obsoleto sin que algo se ponga en rojo.

  [[ROLLBACK-SQL]]
    drop function if exists public.apply_manual_delivery_quote(uuid, numeric);
    drop function if exists public.mark_delivery_quote_result_v2(uuid, text, integer);
    drop function if exists public.apply_delivery_quote_v2(uuid, integer, numeric);

    alter table public.orders
      drop constraint orders_delivery_quote_status_check;
    alter table public.orders
      add constraint orders_delivery_quote_status_check check (
        delivery_quote_status is null
        or delivery_quote_status in ('pending', 'quoted', 'failed', 'out_of_coverage')
      );
  [[/ROLLBACK-SQL]]

  ANTES de restaurar el CHECK anterior hay que comprobar que no queda ninguna
  fila en 'pending_manual', o el ALTER fallará al validar:

    select id, order_number, delivery_distance_meters
    from public.orders
    where delivery_quote_status = 'pending_manual';

  Esas filas son pedidos REALES esperando precio. Se resuelven cotizándolos —no
  borrándolos ni cambiándoles el estado a mano—. Este rollback NO toca pedidos y
  NO borra datos: si hay trabajo pendiente, se detiene y lo dice.
*/
-- ============================================================================

begin;

-- ============================================================================
-- 1. El CHECK de delivery_quote_status: se SUSTITUYE conservando su nombre.
--
-- No se añade un segundo CHECK equivalente: dos constraints diciendo cosas
-- parecidas sobre la misma columna es la forma más fiable de que dentro de un
-- año nadie sepa cuál manda.
--
-- El nombre está verificado contra el catálogo de una base construida desde
-- 0001–0024, no adivinado: 0009 lo declaró en línea dentro de `add column`, así
-- que lo generó Postgres. Aun así, el bloque de abajo NO se fía del literal y
-- comprueba tres cosas antes de dejar que el ALTER corra.
--
-- Sin SQL dinámico: el DO solo VERIFICA y lanza; los ALTER van fuera, con el
-- nombre escrito a la vista. Todo dentro de la misma transacción, así que un
-- fallo de la verificación no deja nada a medias.
-- ============================================================================

do $$
declare
  v_total integer;
  v_def   text;
begin
  select count(*) into v_total
  from pg_constraint con
  where con.conrelid = 'public.orders'::regclass
    and con.contype = 'c'
    and pg_get_constraintdef(con.oid) like '%delivery_quote_status%';

  -- Cero: el esquema no es el que esta migración espera.
  -- Más de uno: nadie adivina cuál sustituir. En los dos casos se aborta.
  if v_total <> 1 then
    raise exception
      '0025: se esperaba exactamente 1 CHECK sobre delivery_quote_status y hay %', v_total
      using errcode = '42P10';
  end if;

  select pg_get_constraintdef(con.oid) into v_def
  from pg_constraint con
  where con.conrelid = 'public.orders'::regclass
    and con.contype = 'c'
    and con.conname = 'orders_delivery_quote_status_check';

  if v_def is null then
    raise exception '0025: no existe el constraint orders_delivery_quote_status_check'
      using errcode = '42704';
  end if;

  -- Y que sea EL esperado, no otro CHECK de la misma tabla que mencione la
  -- columna de pasada. Se comprueba por los cuatro valores del contrato previo
  -- y NO por la sintaxis: Postgres normaliza `in (...)` a `= ANY (ARRAY[...])`,
  -- así que buscar el texto original nunca casaría.
  if v_def not like '%pending%'
     or v_def not like '%quoted%'
     or v_def not like '%failed%'
     or v_def not like '%out_of_coverage%' then
    raise exception
      '0025: orders_delivery_quote_status_check no tiene la forma esperada'
      using errcode = '42P10';
  end if;
end $$;

alter table public.orders
  drop constraint orders_delivery_quote_status_check;

alter table public.orders
  add constraint orders_delivery_quote_status_check check (
    delivery_quote_status is null
    or delivery_quote_status in (
      'pending',
      'quoted',
      'failed',
      'out_of_coverage',
      'pending_manual'
    )
  );

-- ============================================================================
-- 2. apply_delivery_quote_v2 — cotización automática con la TARIFA v2.
--
-- Gemela de `apply_delivery_quote` (0009) y con su MISMO sobre JSON, sus mismas
-- guardas y su misma idempotencia. Cambian exactamente dos cosas:
--
--   · el tarifario: 16 bandas de 1 km, importes irregulares;
--   · el techo automático: 16 000 m en vez de 18 000.
--
-- Por encima de 16 000 m NO cotiza y NO rechaza el pedido: lanza, y el flujo
-- server-side llama entonces a `mark_delivery_quote_result_v2` con
-- 'pending_manual'. La distancia real se conserva ahí.
-- ============================================================================

create function public.apply_delivery_quote_v2(
  p_order_id uuid,
  p_distance_meters integer,
  p_delivery_amount numeric
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  -- LA TARIFA. Índice = banda de 1 km; Postgres indexa arrays desde 1.
  --   banda 1 → 0–1000 m … banda 16 → 15 001–16 000 m
  -- MANTENER SINCRONIZADO con src/lib/delivery/fee.ts.
  v_tarifa constant numeric[] := array[
    10, 12, 14, 16, 18, 20, 23, 26,
    28, 30, 33, 36, 39, 42, 45, 48
  ];
  v_banda    integer;
  v_expected numeric;
  v_order    record;
  v_total    numeric;
begin
  -- ── Validación de entrada, idéntica a la v1 ───────────────────────────────
  if p_order_id is null then
    raise exception 'order_id required' using errcode = '22023';
  end if;
  if p_distance_meters is null or p_distance_meters < 0 then
    raise exception 'distance_meters must be a non-negative integer' using errcode = '22023';
  end if;
  if p_delivery_amount is null or p_delivery_amount < 0 then
    raise exception 'delivery_amount must be non-negative' using errcode = '22023';
  end if;

  -- ── Techo automático ──────────────────────────────────────────────────────
  --
  -- El pedido NO se rechaza: lo que se rechaza es cotizarlo AQUÍ. Quien llama
  -- pasa entonces por mark_delivery_quote_result_v2('pending_manual').
  if p_distance_meters > 16000 then
    raise exception 'distance requires manual quote (> 16000 m)' using errcode = '22023';
  end if;

  -- ── MONEY GUARD — la tarifa por TABLA, con aritmética entera ──────────────
  --
  -- ceil(m / 1000) por división entera. `greatest(1, …)` cubre el 0, que cae en
  -- la primera banda igual que cualquier distancia hasta 1000 m.
  v_banda := greatest(1, (p_distance_meters + 999) / 1000);
  v_expected := v_tarifa[v_banda];

  if v_expected is null then
    -- Inalcanzable con el techo de arriba; queda como red por si alguien lo
    -- toca sin mirar. Nunca se cotiza «lo que salga».
    raise exception 'no tariff band for % m', p_distance_meters using errcode = '22023';
  end if;

  if p_delivery_amount <> v_expected then
    raise exception 'delivery_amount % does not match tariff % for % m',
      p_delivery_amount, v_expected, p_distance_meters using errcode = '22023';
  end if;

  -- ── BLOQUEO: serializa ejecuciones concurrentes ───────────────────────────
  select
    id, order_number, delivery_type, status,
    delivery_pricing, delivery_quote_status,
    subtotal_amount, delivery_amount, total_amount,
    delivery_distance_meters, confirmed_at
  into v_order
  from public.orders
  where id = p_order_id
  for update;

  if not found then
    raise exception 'order not found' using errcode = 'P1001';
  end if;

  if v_order.delivery_type <> 'delivery' then
    raise exception 'order is not delivery' using errcode = '22023';
  end if;
  if v_order.delivery_pricing is distinct from 'dynamic' then
    raise exception 'order is not dynamic pricing' using errcode = '22023';
  end if;

  -- ── IDEMPOTENCIA: cotización ya cerrada ───────────────────────────────────
  if v_order.delivery_quote_status = 'quoted' then
    if v_order.delivery_distance_meters = p_distance_meters
       and v_order.delivery_amount = p_delivery_amount then
      return jsonb_build_object(
        'result', 'already_applied',
        'order_id', v_order.id,
        'order_number', v_order.order_number,
        'delivery_distance_meters', v_order.delivery_distance_meters,
        'delivery_amount', v_order.delivery_amount,
        'total_amount', v_order.total_amount,
        'status', v_order.status,
        'delivery_quote_status', v_order.delivery_quote_status
      );
    end if;
    return jsonb_build_object(
      'result', 'conflict',
      'order_id', v_order.id,
      'order_number', v_order.order_number,
      'delivery_distance_meters', v_order.delivery_distance_meters,
      'delivery_amount', v_order.delivery_amount,
      'total_amount', v_order.total_amount,
      'status', v_order.status,
      'delivery_quote_status', v_order.delivery_quote_status
    );
  end if;

  -- ── APLICAR ───────────────────────────────────────────────────────────────
  --
  -- 'pending_manual' NO entra aquí a propósito: un pedido que espera precio
  -- humano no vuelve a la vía automática por una recotización.
  if v_order.status <> 'awaiting_location'
     or v_order.delivery_quote_status is null
     or v_order.delivery_quote_status not in ('pending', 'failed') then
    raise exception 'order not in a quotable state (status=%, quote=%)',
      v_order.status, v_order.delivery_quote_status using errcode = '22023';
  end if;

  v_total := v_order.subtotal_amount + p_delivery_amount;

  update public.orders
     set delivery_distance_meters = p_distance_meters,
         delivery_amount          = p_delivery_amount,
         total_amount             = v_total,
         delivery_quote_status    = 'quoted',
         status                   = 'confirmed',
         confirmed_at             = coalesce(confirmed_at, now())
   where id = v_order.id;

  return jsonb_build_object(
    'result', 'applied',
    'order_id', v_order.id,
    'order_number', v_order.order_number,
    'delivery_distance_meters', p_distance_meters,
    'delivery_amount', p_delivery_amount,
    'total_amount', v_total,
    'status', 'confirmed',
    'delivery_quote_status', 'quoted'
  );
end;
$$;

-- ============================================================================
-- 3. mark_delivery_quote_result_v2 — añade el destino 'pending_manual'.
--
-- Gemela de la v1 (0011), con su mismo sobre JSON de cinco claves y su mismo
-- orden de guardas —incluida la corrección de 0011: 'quoted' devuelve conflict
-- ANTES de exigir awaiting_location—.
--
-- == El techo de 16 000 m manda sobre el DESENLACE, no solo sobre la tarifa ==
--
-- Por encima de 16 000 m el único destino admitido es 'pending_manual'. Ni
-- 'failed' ni 'out_of_coverage': la regla comercial dice que ahí SÍ se reparte
-- y que el precio lo pone una persona, y eso no depende de que el proceso de
-- cotización haya ido bien o mal.
--
-- == 'out_of_coverage' NO es alcanzable desde esta RPC ========================
--
-- La v1 lo concedía por distancia (> 18 000 m). Bajo la regla v2 ese criterio
-- desaparece: «fuera de cobertura por lejanía» es exactamente lo que la
-- cotización manual sustituye, así que conceder el estado por distancia sería
-- contradecir la regla desde la propia base.
--
-- Y la distancia era el ÚNICO criterio que esta RPC podía aplicar. Un
-- 'out_of_coverage' legítimo exige una señal real de ruteo —que no hay camino,
-- no que esté lejos— y esa señal no existe todavía: no se inventa aquí. Hasta
-- que exista, la v2 rechaza el valor con mensaje propio.
--
-- Lo que se conserva por compatibilidad, intacto: el valor en el CHECK, las dos
-- RPC v1 que sí lo escriben, y los pedidos históricos que ya lo llevan. Esta
-- RPC sigue RECONOCIÉNDOLO como estado almacenado —devuelve conflict ante un
-- pedido que ya lo tiene—; lo que pierde es la capacidad de ESCRIBIRLO.
-- ============================================================================

create function public.mark_delivery_quote_result_v2(
  p_order_id uuid,
  p_status text,
  p_distance_meters integer
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_order record;
  v_new_distance integer;
  v_result text;
begin
  if p_order_id is null then
    raise exception 'order_id required' using errcode = '22023';
  end if;
  -- ── out_of_coverage: rechazo propio, ANTES de cualquier otra guarda ───────
  --
  -- Mensaje distinto del genérico a propósito: quien lo reciba tiene que saber
  -- que el valor no es inválido, sino INALCANZABLE desde la v2 mientras no haya
  -- señal de ruteo. Ver la nota de la cabecera.
  if p_status = 'out_of_coverage' then
    raise exception
      'out_of_coverage is not reachable in v2: it needs a routing signal independent of distance'
      using errcode = '22023';
  end if;

  if p_status is null or p_status not in ('failed', 'pending_manual') then
    raise exception 'status must be failed or pending_manual'
      using errcode = '22023';
  end if;
  if p_distance_meters is not null and p_distance_meters < 0 then
    raise exception 'distance_meters must be non-negative' using errcode = '22023';
  end if;

  -- ── Por encima del techo automático, SOLO pending_manual ──────────────────
  --
  -- Cierra el desenlace entero, no solo la tarifa: una distancia > 16 000 m no
  -- puede terminar en 'failed' por muy mal que haya ido la cotización. El
  -- pedido no se rechaza ni se cancela — queda esperando precio humano.
  if p_distance_meters is not null
     and p_distance_meters > 16000
     and p_status <> 'pending_manual' then
    raise exception
      'distance_meters > 16000 admits only pending_manual (got %)', p_status
      using errcode = '22023';
  end if;

  -- pending_manual: exige la distancia REAL y que supere el techo automático.
  -- Sin distancia no hay nada que cotizar a mano, y por debajo de 16 000 la
  -- tarifa la pone la tabla, no una persona.
  if p_status = 'pending_manual' then
    if p_distance_meters is null then
      raise exception 'pending_manual requires distance_meters' using errcode = '22023';
    end if;
    if p_distance_meters <= 16000 then
      raise exception 'pending_manual requires distance_meters > 16000' using errcode = '22023';
    end if;
  end if;

  select
    id, order_number, delivery_type, status,
    delivery_pricing, delivery_quote_status, delivery_distance_meters
  into v_order
  from public.orders
  where id = p_order_id
  for update;

  if not found then
    raise exception 'order not found' using errcode = 'P1001';
  end if;

  if v_order.delivery_type <> 'delivery' then
    raise exception 'order is not delivery' using errcode = '22023';
  end if;
  if v_order.delivery_pricing is distinct from 'dynamic' then
    raise exception 'order is not dynamic pricing' using errcode = '22023';
  end if;

  -- Una cotización EXITOSA no se pisa nunca, y se comprueba antes de exigir
  -- awaiting_location (corrección de 0011: un 'quoted' ya está en 'confirmed').
  if v_order.delivery_quote_status = 'quoted' then
    return jsonb_build_object(
      'result', 'conflict',
      'order_id', v_order.id,
      'order_number', v_order.order_number,
      'delivery_quote_status', v_order.delivery_quote_status,
      'delivery_distance_meters', v_order.delivery_distance_meters
    );
  end if;

  if v_order.status <> 'awaiting_location' then
    raise exception 'order is not awaiting_location (status=%)', v_order.status
      using errcode = '22023';
  end if;

  -- ── Destino: pending_manual ───────────────────────────────────────────────
  if p_status = 'pending_manual' then
    if v_order.delivery_quote_status = 'pending_manual' then
      -- Idempotente si la distancia coincide. Es lo que impide que un webhook
      -- repetido mande un segundo WhatsApp y una segunda alerta: quien llama
      -- solo avisa cuando el resultado es 'applied'.
      if v_order.delivery_distance_meters is not distinct from p_distance_meters then
        v_result := 'already_applied';
      else
        return jsonb_build_object(
          'result', 'conflict',
          'order_id', v_order.id,
          'order_number', v_order.order_number,
          'delivery_quote_status', v_order.delivery_quote_status,
          'delivery_distance_meters', v_order.delivery_distance_meters
        );
      end if;
    elsif v_order.delivery_quote_status = 'out_of_coverage' then
      -- Terminal: no se reinterpreta como pendiente de cotizar.
      return jsonb_build_object(
        'result', 'conflict',
        'order_id', v_order.id,
        'order_number', v_order.order_number,
        'delivery_quote_status', v_order.delivery_quote_status,
        'delivery_distance_meters', v_order.delivery_distance_meters
      );
    else
      -- pending | failed → pending_manual: escribe la distancia real y NO
      -- toca delivery_amount. Un delivery en Bs 0 no es una cotización.
      v_result := 'applied';
    end if;

    if v_result = 'applied' then
      update public.orders
         set delivery_quote_status    = 'pending_manual',
             delivery_distance_meters = p_distance_meters
       where id = v_order.id;
    end if;

    return jsonb_build_object(
      'result', v_result,
      'order_id', v_order.id,
      'order_number', v_order.order_number,
      'delivery_quote_status', 'pending_manual',
      'delivery_distance_meters', p_distance_meters
    );
  end if;

  -- No hay rama de ESCRITURA para 'out_of_coverage': el valor se rechaza arriba
  -- y nunca llega hasta aquí. Como estado ALMACENADO sigue reconociéndose —la
  -- guarda de 'failed', justo debajo, devuelve conflict ante un pedido que ya lo
  -- tiene—, que es lo que conserva la compatibilidad con los pedidos históricos.

  -- ── Destino: failed ───────────────────────────────────────────────────────
  -- Ni out_of_coverage ni pending_manual retroceden a 'failed'.
  if v_order.delivery_quote_status in ('out_of_coverage', 'pending_manual') then
    return jsonb_build_object(
      'result', 'conflict',
      'order_id', v_order.id,
      'order_number', v_order.order_number,
      'delivery_quote_status', v_order.delivery_quote_status,
      'delivery_distance_meters', v_order.delivery_distance_meters
    );
  end if;

  -- Conservador con la distancia: nunca se borra.
  if v_order.delivery_distance_meters is null then
    v_new_distance := p_distance_meters;
  else
    v_new_distance := v_order.delivery_distance_meters;
  end if;

  if v_order.delivery_quote_status = 'failed'
     and v_new_distance is not distinct from v_order.delivery_distance_meters then
    v_result := 'already_applied';
  else
    v_result := 'applied';
    update public.orders
       set delivery_quote_status    = 'failed',
           delivery_distance_meters = v_new_distance
     where id = v_order.id;
  end if;

  return jsonb_build_object(
    'result', v_result,
    'order_id', v_order.id,
    'order_number', v_order.order_number,
    'delivery_quote_status', 'failed',
    'delivery_distance_meters', v_new_distance
  );
end;
$$;

-- ============================================================================
-- 4. apply_manual_delivery_quote — el precio lo pone una persona.
--
-- Cierra el ciclo que abre 'pending_manual'. Devuelve el MISMO sobre de ocho
-- claves que `apply_delivery_quote_v2`, y eso no es simetría decorativa: la
-- Subfase C tiene que poder REANUDAR el envío del QR cuando el proceso muere
-- entre el commit de esta RPC y el despacho. En ese caso el segundo intento
-- recibe 'already_applied', y necesita `order_number`, `delivery_amount`,
-- `total_amount` y `status` para continuar sin volver a preguntar nada.
--
-- El QR no se envía desde aquí. Lo habilita el estado: 'quoted' abre la puerta
-- de `claim_order_notification` (0013), y el unique(order_id,'confirmation') de
-- `order_notifications` garantiza que salga exactamente uno por muchas veces
-- que se reanude.
--
-- == Por qué el límite de dos decimales se comprueba AQUÍ ====================
--
-- `orders.delivery_amount` es numeric(10,2), y numeric(p,s) NO rechaza un tercer
-- decimal: lo REDONDEA en silencio. Un 12.005 entraría como 12.01 sin error y
-- sin rastro. La columna no puede hacer cumplir esta regla, así que la hace
-- cumplir la función — y también TypeScript, antes de llegar.
-- ============================================================================

create function public.apply_manual_delivery_quote(
  p_order_id uuid,
  p_delivery_amount numeric
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  -- Techo aprobado por el negocio. Un delivery por encima de esto no es una
  -- tarifa: es un error de tecleo con forma de cobro.
  c_max_amount constant numeric := 500;
  v_order record;
  v_total numeric;
begin
  if p_order_id is null then
    raise exception 'order_id required' using errcode = '22023';
  end if;
  if p_delivery_amount is null then
    raise exception 'delivery_amount required' using errcode = '22023';
  end if;

  -- NaN e infinitos, ANTES que cualquier comparación de rango.
  --
  -- No es defensa teórica: en Postgres `'NaN'::numeric > 0` es VERDADERO —NaN
  -- ordena por encima de todo—, así que un NaN pasaría el «monto positivo» y
  -- llegaría a la columna. Con numeric sí funciona la igualdad (`'NaN' = 'NaN'`
  -- es cierto, al contrario que en punto flotante IEEE), y por eso se puede
  -- comprobar así.
  if p_delivery_amount = 'NaN'::numeric then
    raise exception 'delivery_amount must be a finite number' using errcode = '22023';
  end if;
  if p_delivery_amount = 'Infinity'::numeric
     or p_delivery_amount = '-Infinity'::numeric then
    raise exception 'delivery_amount must be a finite number' using errcode = '22023';
  end if;

  if p_delivery_amount <= 0 then
    raise exception 'delivery_amount must be greater than zero' using errcode = '22023';
  end if;
  if p_delivery_amount > c_max_amount then
    raise exception 'delivery_amount exceeds the maximum of %', c_max_amount
      using errcode = '22023';
  end if;

  -- Dos decimales como MUCHO. Ver la nota de la cabecera: sin esto, la columna
  -- redondearía el tercero y nadie se enteraría.
  if p_delivery_amount <> round(p_delivery_amount, 2) then
    raise exception 'delivery_amount must have at most 2 decimals' using errcode = '22023';
  end if;

  -- ── BLOQUEO: serializa a dos operadores pulsando a la vez ─────────────────
  select
    id, order_number, delivery_type, status,
    delivery_pricing, delivery_quote_status,
    subtotal_amount, delivery_amount, total_amount,
    delivery_distance_meters, confirmed_at
  into v_order
  from public.orders
  where id = p_order_id
  for update;

  if not found then
    raise exception 'order not found' using errcode = 'P1001';
  end if;

  if v_order.delivery_type <> 'delivery' then
    raise exception 'order is not delivery' using errcode = '22023';
  end if;
  if v_order.delivery_pricing is distinct from 'dynamic' then
    raise exception 'order is not dynamic pricing' using errcode = '22023';
  end if;

  -- La cotización manual existe SOLO por encima del techo automático. Por
  -- debajo, el precio lo pone la tabla y una persona no puede sobrescribirlo.
  if v_order.delivery_distance_meters is null
     or v_order.delivery_distance_meters <= 16000 then
    raise exception 'manual quote requires distance_meters > 16000 (actual=%)',
      coalesce(v_order.delivery_distance_meters::text, 'null') using errcode = '22023';
  end if;

  -- ── IDEMPOTENCIA, antes de exigir awaiting_location ───────────────────────
  --
  -- Mismo orden que la corrección de 0011, y aquí es la clave de la
  -- recuperación: un pedido ya cotizado a mano está en 'confirmed', y el
  -- segundo intento tras un corte tiene que recibir 'already_applied' con datos
  -- completos, no una excepción.
  if v_order.delivery_quote_status = 'quoted' then
    if v_order.delivery_amount = p_delivery_amount then
      return jsonb_build_object(
        'result', 'already_applied',
        'order_id', v_order.id,
        'order_number', v_order.order_number,
        'delivery_distance_meters', v_order.delivery_distance_meters,
        'delivery_amount', v_order.delivery_amount,
        'total_amount', v_order.total_amount,
        'status', v_order.status,
        'delivery_quote_status', v_order.delivery_quote_status
      );
    end if;
    -- Otro monto sobre una tarifa ya aplicada: NUNCA se sobrescribe.
    return jsonb_build_object(
      'result', 'conflict',
      'order_id', v_order.id,
      'order_number', v_order.order_number,
      'delivery_distance_meters', v_order.delivery_distance_meters,
      'delivery_amount', v_order.delivery_amount,
      'total_amount', v_order.total_amount,
      'status', v_order.status,
      'delivery_quote_status', v_order.delivery_quote_status
    );
  end if;

  -- ── Estado exigido: pending_manual y esperando ubicación ──────────────────
  --
  -- Fallo CERRADO y sin escritura parcial: cualquier otro estado lanza, y como
  -- no se ha escrito nada todavía, la transacción no deja rastro.
  if v_order.delivery_quote_status is distinct from 'pending_manual' then
    raise exception 'order is not pending_manual (quote=%)',
      coalesce(v_order.delivery_quote_status, 'null') using errcode = '22023';
  end if;
  if v_order.status <> 'awaiting_location' then
    raise exception 'order is not awaiting_location (status=%)', v_order.status
      using errcode = '22023';
  end if;

  -- ── APLICAR: la MISMA transición que la cotización automática ─────────────
  -- El total lo recalcula la BASE desde el subtotal. Nunca llega de fuera.
  v_total := v_order.subtotal_amount + p_delivery_amount;

  update public.orders
     set delivery_amount       = p_delivery_amount,
         total_amount          = v_total,
         delivery_quote_status = 'quoted',
         status                = 'confirmed',
         confirmed_at          = coalesce(confirmed_at, now())
   where id = v_order.id;

  return jsonb_build_object(
    'result', 'applied',
    'order_id', v_order.id,
    'order_number', v_order.order_number,
    'delivery_distance_meters', v_order.delivery_distance_meters,
    'delivery_amount', p_delivery_amount,
    'total_amount', v_total,
    'status', 'confirmed',
    'delivery_quote_status', 'quoted'
  );
end;
$$;

-- ============================================================================
-- 5. Permisos — exclusivamente service_role, igual que las RPC vigentes.
--
-- Los tres `revoke` no son redundantes en Supabase: el proyecto concede EXECUTE
-- NOMINALMENTE a anon y authenticated sobre cada función nueva de `public`, así
-- que revocar solo de PUBLIC dejaría a esos dos roles con privilegio propio.
-- ============================================================================

revoke all on function public.apply_delivery_quote_v2(uuid, integer, numeric) from public;
revoke all on function public.apply_delivery_quote_v2(uuid, integer, numeric) from anon;
revoke all on function public.apply_delivery_quote_v2(uuid, integer, numeric) from authenticated;
grant execute on function public.apply_delivery_quote_v2(uuid, integer, numeric) to service_role;

revoke all on function public.mark_delivery_quote_result_v2(uuid, text, integer) from public;
revoke all on function public.mark_delivery_quote_result_v2(uuid, text, integer) from anon;
revoke all on function public.mark_delivery_quote_result_v2(uuid, text, integer) from authenticated;
grant execute on function public.mark_delivery_quote_result_v2(uuid, text, integer) to service_role;

revoke all on function public.apply_manual_delivery_quote(uuid, numeric) from public;
revoke all on function public.apply_manual_delivery_quote(uuid, numeric) from anon;
revoke all on function public.apply_manual_delivery_quote(uuid, numeric) from authenticated;
grant execute on function public.apply_manual_delivery_quote(uuid, numeric) to service_role;

commit;
