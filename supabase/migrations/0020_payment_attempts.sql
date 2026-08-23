-- ============================================================================
-- La Fija Orders — Intentos de pago (0020_payment_attempts)
--
-- Fase 5D.9J. NO modifica 0017, 0018 ni 0019.
--
-- ── Qué problema resuelve ───────────────────────────────────────────────────
--
-- Hoy `review_status` vive en `payment_proofs`, o sea POR ARCHIVO. Cuando un
-- cliente manda tres archivos del mismo pago —una foto, un PDF, una captura—
-- el mostrador ve TRES tareas y nada impide aceptar una y rechazar otra.
--
-- La revisión no es una propiedad del archivo. Es una propiedad del EPISODIO
-- DE PAGO: llegó dinero (o eso dice el cliente), alguien lo mira una vez y
-- decide una vez. Esta tabla es ese episodio.
--
--     orders            qué pidió el cliente
--       ↓ 1:N
--     payment_attempts  UN episodio de pago · UNA decisión humana
--       ↓ 1:N
--     payment_proofs    UN archivo recibido · evidencia, nunca se borra
--
-- Un pedido puede tener VARIOS intentos a lo largo del tiempo: rechazado,
-- rechazado, aceptado. Por eso el intento no es ni el pedido ni el archivo.
--
-- ── Lo que esta migración NO hace ───────────────────────────────────────────
--
-- No borra ni una fila. No cambia ningún `review_status` existente. No toca
-- `orders`. Todo lo que añade es compatible con el código VIEJO, que seguirá
-- corriendo entre esta migración y el deploy.
--
-- ── Datos reales contra los que se diseñó (preflights de agosto 2026) ───────
--
--   5 comprobantes · 4 con pedido · 1 sin pedido
--   3 accepted · 2 pending_review (1 con pedido, 1 sin)
--   0 pedidos con más de un pendiente
--   0 pedidos con más de un aceptado
--   0 pedidos con aceptado Y pendiente a la vez  → max_vivos_en_un_pedido = 1
--   1 grupo de sha repetido en el mismo teléfono (2 filas)
--
-- Resultado esperado: 4 intentos, 4 comprobantes enlazados, 1 sin enlazar.
-- ============================================================================

begin;


-- ── 1. La tabla ─────────────────────────────────────────────────────────────

create table public.payment_attempts (
  id             uuid primary key default gen_random_uuid(),

  order_id       uuid not null references public.orders (id) on delete restrict,

  -- Mismo formato que `payment_proofs.customer_phone`: dígitos normalizados.
  -- Se DUPLICA aquí a propósito, en vez de leerlo del pedido: es el teléfono
  -- desde el que llegó el pago, y podría dejar de coincidir con el del pedido
  -- si algún día se editara. Son dos hechos distintos.
  --
  -- NO entra en la FK compuesta del bloque 3: ver el razonamiento allí.
  customer_phone text not null,

  -- TIEMPO DE EVENTO del primer archivo del intento. Nunca `now()`: si el
  -- worker reprocesa un webhook diez minutos después, el intento tiene que
  -- seguir habiendo empezado cuando llegó el mensaje.
  opened_at      timestamptz not null,

  -- ¿LLEGÓ DENTRO DE PLAZO?  `late` = la confirmación con el QR se envió hace
  -- más que la ventana de asociación automática, pero la identidad del pedido
  -- se conoce igualmente (respuesta explícita al QR).
  --
  -- SE CALCULA SOLO CON DOS DATOS:
  --
  --     received_at - confirmation.sent_at > QR_AUTO_MATCH_WINDOW  →  'late'
  --
  -- y con NADA más. En particular NO depende de que el pedido tenga intentos
  -- rechazados anteriores: un `rejected` responde «¿puede volver a intentarlo?»
  -- —sí— pero no responde «¿sigue dentro de plazo?». Rechazar un comprobante no
  -- reenvía el QR ni reinicia su reloj.
  --
  -- OJO: esto NO es `match_method`. `match_method` dice CÓMO se supo de qué
  -- pedido es; esto dice SI llegó dentro de plazo. Un comprobante puede tener
  -- identidad perfecta y llegar tarde, y las dos cosas son ciertas a la vez.
  --
  -- El VALOR de la ventana no está aquí, a propósito: igual que
  -- `QR_MATCH_WINDOW_MS` en 0017, es política y vive en TypeScript, donde se
  -- cambia en un commit sin migración y sin reescribir el pasado.
  opened_as      text not null default 'normal',

  -- LA AUTORIDAD HUMANA, y desde el deploy la ÚNICA activa. Lo mismo que 0017
  -- decía de `payment_proofs.review_status`: solo lo escribe una acción
  -- autenticada del dashboard. Nunca la IA.
  review_status  text not null default 'pending_review',
  reviewed_at    timestamptz,

  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),

  constraint payment_attempts_customer_phone_format
    check (customer_phone ~ '^[0-9]{8,15}$'),

  constraint payment_attempts_opened_as_check
    check (opened_as in ('normal', 'late')),

  constraint payment_attempts_review_status_check
    check (review_status in ('pending_review', 'accepted', 'rejected')),

  -- Igual que en 0017: el estado y su fecha son el mismo hecho contado dos
  -- veces, y no pueden discrepar.
  constraint payment_attempts_review_coherence
    check ((review_status = 'pending_review') = (reviewed_at is null)),

  -- Objetivo de la FK compuesta de `payment_proofs`. `id` ya es PK, así que
  -- esto no añade unicidad; añade la CLAVE REFERENCIABLE de dos columnas que
  -- permite atar un comprobante a la vez a su intento y a su pedido.
  constraint payment_attempts_id_order_unique
    unique (id, order_id)
);


-- ── 2. Columnas nuevas en payment_proofs ────────────────────────────────────
--
-- Las tres son NULLABLE y sin default: el código viejo sigue insertando sin
-- enterarse, que es lo que permite aplicar esta migración ANTES del deploy.

alter table public.payment_proofs
  -- A qué episodio pertenece este archivo. `null` = a ninguno: o es anterior a
  -- esta migración y no tenía pedido, o es una excepción de routing.
  add column attempt_id uuid,

  -- Este archivo es BYTE A BYTE el mismo que otro que ya recibimos, del mismo
  -- teléfono. WhatsApp manda `sha256` en el propio webhook, así que esto se
  -- sabe sin descargar nada.
  --
  -- NO es una clave de deduplicación destructiva: la fila duplicada existe, se
  -- conserva y guarda su propio WAMID. Cada mensaje recibido es evidencia. Lo
  -- único que cambia es que no abre una segunda tarea ni consume otro pedido.
  add column duplicate_of_id uuid references public.payment_proofs (id) on delete restrict,

  -- POR QUÉ ESTE ARCHIVO NO TIENE EPISODIO DE PAGO.
  --
  -- Ojo con la pregunta exacta: NO es «no sabemos de quién es». Es «no abre ni
  -- se une a ningún intento». Son dos hechos distintos y a menudo solo se da el
  -- segundo — el cliente puede haber señalado su pedido con toda claridad y aun
  -- así no haber nada que abrir.
  --
  -- ── EL DOMINIO NO ES UNA LISTA DE CASOS: ES LA LISTA DE FILTROS ───────────
  --
  -- `esCandidatoEstructural` (association.ts) descarta un pedido por exactamente
  -- tres motivos propios del pedido. Cada valor nombra UNO de esos filtros, y
  -- por eso ninguno es un cajón de sastre:
  --
  --   payment_already_accepted   `order.hasAcceptedProof`
  --                              El pedido ya tiene un pago que aceptó una
  --                              persona. Cerrado para intentos normales.
  --
  --   closed_order               `order.status in ('cancelled','delivered')`
  --                              El pedido ya no espera pago. Alguien pagó algo
  --                              que se canceló o se entregó, y eso hay que
  --                              mirarlo, no perderlo.
  --
  --   expired_target             fuera de la ventana de asociación automática
  --                              (4 h) pero dentro de la de descubrimiento
  --                              (24 h). Había un QR y su plazo venció.
  --
  -- Y uno que no viene de un filtro sino de una contradicción:
  --
  --   signal_conflict            el sha dice un pedido y la respuesta explícita
  --                              dice otro. Dos señales fuertes incompatibles;
  --                              elegir una sería inventarse cuál.
  --
  -- `late` NO está aquí: eso es plazo, y vive en `payment_attempts.opened_as`.
  add column routing_exception text;

alter table public.payment_proofs
  add constraint payment_proofs_routing_exception_check
    check (routing_exception is null
           or routing_exception in ('signal_conflict',
                                    'expired_target',
                                    'payment_already_accepted',
                                    'closed_order')),

  -- LO QUE UNA EXCEPCIÓN GARANTIZA, Y LO QUE NO.
  --
  -- Garantiza que el archivo no abre ni se une a ningún episodio: `attempt_id`
  -- nulo. Como las tareas del mostrador se leen de `payment_attempts`, eso es
  -- exactamente «esto no genera una tarea normal».
  --
  -- NO dice nada sobre `order_id`, y es deliberado. Un mismo motivo aparece con
  -- identidad y sin ella:
  --
  --   · el cliente responde al QR de ORD-A, que ya está pagado
  --       → `reply_to_qr` · order_id = ORD-A · payment_already_accepted
  --
  --   · el cliente manda un archivo suelto y su único pedido en ventana ya está
  --     pagado
  --       → `unresolved`  · order_id = null  · payment_already_accepted
  --
  -- Quien responde «¿sabemos de quién es?» es `match_method`, a través de
  -- `payment_proofs_match_coherence` (0021). Esta constraint responde
  -- «¿genera tarea?». Mezclarlas obligaría a tirar la identidad del primer caso
  -- para poder registrar el motivo, o a inventarse una en el segundo.
  add constraint payment_proofs_exception_coherence
    check (routing_exception is null or attempt_id is null),

  -- Un archivo no puede ser duplicado de sí mismo.
  add constraint payment_proofs_duplicate_not_self
    check (duplicate_of_id is null or duplicate_of_id <> id);


-- ── 3. INTEGRIDAD proof ↔ attempt ↔ order ───────────────────────────────────
--
-- Sin esto, nada del esquema impide que un comprobante de ORD-A cuelgue de un
-- intento de ORD-B: sería imputar el pago de un pedido a otro, el fallo exacto
-- que toda la fase persigue, dependiendo solo de que el RPC no se equivoque.
--
-- ── Por qué MATCH SIMPLE (el default) y no MATCH FULL ──────────────────────
--
-- MATCH SIMPLE: si CUALQUIERA de las dos columnas es NULL, la FK no comprueba.
--
--   ambos nulos                      duplicado histórico          → pasa   ✓
--   attempt nulo + order puesto      excepción CON identidad      → pasa   ✓
--   ambos puestos                    fila normal                  → COMPRUEBA ✓
--   attempt puesto + order nulo      imposible en el dominio      → pasa   ✗
--
-- MATCH FULL exigiría todo-o-nada y prohibiría la segunda fila — justamente la
-- de `reply_to_qr` + `payment_already_accepted`, que existe a propósito.
--
-- El cuarto caso lo tapa el CHECK de abajo, que cuesta nada.
--
-- ── Por qué customer_phone NO entra ────────────────────────────────────────
--
-- Añadiría garantizar que los dos teléfonos coinciden. Pero el routing ya
-- filtra todos los candidatos por `orders.customer_phone` en SQL, y un intento
-- solo es alcanzable a través de su pedido: sería una tercera cerradura en una
-- puerta con dos. A cambio metería en integridad referencial un campo que esta
-- misma migración documenta como snapshot que PUEDE divergir, y una
-- renormalización futura de teléfonos empezaría a rechazar INSERTs legítimos.

alter table public.payment_proofs
  add constraint payment_proofs_attempt_order_fk
    foreign key (attempt_id, order_id)
    references public.payment_attempts (id, order_id)
    on delete restrict,

  -- El hueco que MATCH SIMPLE deja abierto: un comprobante con episodio pero
  -- sin pedido. El episodio SIEMPRE pertenece a un pedido.
  add constraint payment_proofs_attempt_needs_order
    check (attempt_id is null or order_id is not null);


-- ── 4. BACKFILL · un intento por comprobante con pedido ─────────────────────
--
-- Los preflights demostraron que ningún pedido tiene más de un comprobante
-- vivo, así que la correspondencia es 1:1 y no hay que agrupar.
--
-- Se hace con un bucle explícito y no con un INSERT…SELECT + JOIN a propósito.
-- Correlacionar las filas insertadas con las de origen exigiría una clave de
-- unión, y las candidatas —`(order_id, received_at)`— no están garantizadas
-- como únicas: un pedido SÍ puede tener dos comprobantes si uno ya está
-- decidido. Un JOIN ambiguo enlazaría el archivo al intento equivocado en
-- silencio. Con cuatro filas, la claridad vale infinitamente más que la
-- elegancia.
--
-- `opened_as` es 'normal' para todo lo histórico: la clasificación de tardíos
-- no existía cuando estos comprobantes llegaron, y aplicarla retroactivamente
-- sería inventar un juicio que nadie hizo.

do $$
declare
  r record;
  v_attempt uuid;
  v_creados integer := 0;
begin
  for r in
    select id, order_id, customer_phone, received_at, review_status, reviewed_at
    from public.payment_proofs
    where order_id is not null
    order by received_at, id
  loop
    insert into public.payment_attempts
      (order_id, customer_phone, opened_at, opened_as, review_status, reviewed_at)
    values
      (r.order_id, r.customer_phone, r.received_at, 'normal', r.review_status, r.reviewed_at)
    returning id into v_attempt;

    update public.payment_proofs
       set attempt_id = v_attempt
     where id = r.id;

    v_creados := v_creados + 1;
  end loop;

  raise notice 'payment_attempts creados por backfill: %', v_creados;
end $$;


-- ── 5. BACKFILL · el duplicado histórico ────────────────────────────────────
--
-- El preflight encontró exactamente un grupo: el mismo comprobante llegó otra
-- vez unos minutos DESPUÉS de que el original quedara `accepted`, y el sistema
-- viejo abrió una tarea `ambiguous` con él. Es un ejemplo real y perfecto del
-- escenario que 5D.9J viene a arreglar.
--
-- Se enlaza por DATOS, sin un solo UUID escrito a mano: mismo teléfono, mismo
-- sha, el anterior tiene pedido y el posterior no. Si mañana hubiera más
-- grupos, la misma sentencia los resolvería igual.
--
-- El `order by … limit 1` dentro de la subconsulta hace la elección
-- determinista aunque hubiera varios originales: gana el más reciente ANTERIOR
-- al duplicado, y `id` desempata. Sin eso, un empate elegiría al azar y dos
-- ejecuciones podrían diferir.
--
-- NO se le crea intento, NO se le toca `order_id` y NO se le toca
-- `review_status`: su `pending_review` queda como constancia de lo que hizo el
-- sistema viejo. Bajo el código nuevo deja de ser una tarea porque las tareas
-- se leen de `payment_attempts`, y este archivo no tiene ninguno.

update public.payment_proofs dup
   set duplicate_of_id = (
     select o.id
     from public.payment_proofs o
     where o.customer_phone = dup.customer_phone
       and o.media_sha256   = dup.media_sha256
       and o.order_id is not null
       and o.received_at < dup.received_at
     order by o.received_at desc, o.id
     limit 1
   )
 where dup.order_id is null
   and dup.media_sha256 is not null
   and exists (
     select 1
     from public.payment_proofs o
     where o.customer_phone = dup.customer_phone
       and o.media_sha256   = dup.media_sha256
       and o.order_id is not null
       and o.received_at < dup.received_at
   );


-- ── 6. GUARDA · fallar con un mensaje que se entienda ───────────────────────
--
-- El índice único de abajo es la defensa de verdad. Pero si el histórico lo
-- violara, el error de Postgres sería «duplicate key value violates unique
-- constraint», sin decir QUÉ pedido ni POR QUÉ, y el diagnóstico empezaría de
-- cero.
--
-- Esto se adelanta y nombra el problema. No añade ninguna garantía —la da el
-- índice— y por eso mismo no puede sustituirlo: entre este SELECT y el CREATE
-- INDEX no hay nadie escribiendo, pero en producción normal sí lo habrá, y una
-- comprobación previa nunca es una barrera de concurrencia.
--
-- Toda la migración va en una transacción: si esto aborta, no queda nada hecho.

do $$
declare
  v_pedido uuid;
  v_n      integer;
begin
  select order_id, count(*) into v_pedido, v_n
  from public.payment_attempts
  where review_status in ('pending_review', 'accepted')
  group by order_id
  having count(*) > 1
  limit 1;

  if found then
    raise exception
      '0020 abortada: el pedido % tendria % intentos VIVOS tras el backfill (abiertos o aceptados). Un pedido admite como mucho uno; decidir cual es el episodio real antes de aplicar.',
      v_pedido, v_n;
  end if;
end $$;


-- ── 7. Índices ──────────────────────────────────────────────────────────────
--
-- El único va DESPUÉS del backfill a propósito. Creado antes, validaría fila a
-- fila; creado ahora, valida el resultado ENTERO de una vez y falla con la
-- tabla delante. Los preflights dicen que no puede pasar; esto lo convierte en
-- una garantía en vez de una expectativa.

-- ══ EL INVARIANTE VIVO ═════════════════════════════════════════════════════
--
-- Como mucho UN episodio VIVO por pedido, donde vivo = abierto o aceptado.
--
-- Es la regla de negocio «un pago aceptado cierra el pedido» escrita como
-- invariante de base en vez de como promesa del código. Dos índices parciales
-- separados —uno para `pending_review`, otro para `accepted`— dejarían pasar
-- justo lo que la regla prohíbe:
--
--     ORD-A · intento 1 accepted · intento 2 pending_review
--
-- Este los subsume a los dos y además tapa ese hueco.
--
-- Verificado contra Production antes de congelarlo:
-- `pedidos_aceptado_y_pendiente = 0`, `max_vivos_en_un_pedido = 1`.
--
-- Propiedades que lo hacen seguro:
--
--   · `pending_review → accepted` sobre la MISMA fila no lo toca: los dos
--     valores están DENTRO del predicado y `order_id` no cambia, así que la
--     entrada de índice permanece. No hay salto entre índices ni instante
--     intermedio.
--
--   · `rejected` queda FUERA: un pedido acumula todos los intentos rechazados
--     que haga falta y el reintento sigue funcionando igual. Rechazar libera el
--     hueco; aceptar lo ocupa para siempre.
--
--   · 5D.8 §1 fijó que las transiciones son solo `pending_review → accepted |
--     rejected`, sin marcha atrás. Un `accepted` nunca libera su hueco, así que
--     esto no puede volverse un cerrojo transitorio.
--
--   · Si algún día el negocio necesitara DOS pagos aceptados para un mismo
--     pedido —un pago partido— habría que revisar esta migración. Es una
--     virtud: obliga a tener la conversación en vez de dejar que ocurra.
--
-- Un segundo intento vivo levanta 23505. El código debe traducirlo a un
-- resultado tipado, nunca a un 500.
create unique index uq_payment_attempts_live
  on public.payment_attempts (order_id)
  where review_status in ('pending_review', 'accepted');

-- Historial de intentos de un pedido, para el panel.
create index ix_payment_attempts_order
  on public.payment_attempts (order_id, opened_at desc);

-- Bandeja de pendientes y búsqueda por cliente.
create index ix_payment_attempts_phone
  on public.payment_attempts (customer_phone, opened_at desc);

-- Los archivos de un episodio.
create index ix_payment_proofs_attempt
  on public.payment_proofs (attempt_id)
  where attempt_id is not null;

-- LA BANDEJA DE EXCEPCIONES. Diminuto por construcción —solo lo que no se pudo
-- adjudicar— y es la consulta que impide que una excepción financiera quede
-- invisible. Sin este índice la lista sería un recorrido secuencial de todo el
-- histórico de comprobantes, una vez por carga del panel.
create index ix_payment_proofs_exception
  on public.payment_proofs (received_at desc)
  where routing_exception is not null;

-- La consulta del routing por duplicado exacto, y también la supresión
-- anti-spam del aviso tardío. Acotada al MISMO teléfono: una coincidencia de
-- sha entre clientes distintos adjudicaría el pago de uno al pedido de otro.
create index ix_payment_proofs_sha
  on public.payment_proofs (customer_phone, media_sha256)
  where media_sha256 is not null;


-- ── 8. updated_at automático ────────────────────────────────────────────────
-- Trigger genérico de 0001. Sin `drop trigger if exists`: la tabla acaba de
-- crearse en esta misma transacción, así que no puede existir. Si existiera,
-- querríamos enterarnos.
create trigger set_payment_attempts_updated_at
  before update on public.payment_attempts
  for each row execute function public.set_updated_at();


-- ── 9. PUENTE DE COMPATIBILIDAD · TEMPORAL, lo retira 0023 ──────────────────
--
-- El problema que resuelve: entre esta migración y el deploy —y durante el
-- drenaje posterior, porque una ejecución de Vercel puede haber empezado antes
-- del corte— el código VIEJO sigue escribiendo en `payment_proofs` sin saber
-- que `payment_attempts` existe. Dejaría comprobantes con pedido y sin
-- episodio, y decisiones humanas que el panel nuevo no vería.
--
-- La alternativa era una ventana de mantenimiento devolviendo 503, que se paga
-- en clientes sin respuesta. Esto no cuesta nada y no pierde nada.
--
-- ── NO es dual-write ────────────────────────────────────────────────────────
--
-- Es un traductor que solo entiende el dialecto antiguo, y se autodesactiva:
-- el código nuevo escribe `attempt_id` en el propio INSERT, y sus filas de
-- excepción llevan `routing_exception`. Ninguna cumple las condiciones de
-- disparo. No hay dos escrituras de la misma verdad conviviendo.
--
-- La condición `routing_exception is null` NO es cosmética: sin ella, una fila
-- `reply_to_qr` + `order_id` + `payment_already_accepted` —que lleva pedido y
-- no lleva intento A PROPÓSITO— dispararía el puente y se le crearía un
-- intento. Habría convertido la excepción en la tarea que la excepción existe
-- para no crear.

-- ══ La función de reconciliación ═══════════════════════════════════════════
--
-- UNA sola implementación del algoritmo, usada por los tres triggers de abajo
-- y también por el catch-up de 0023. Que el puente y la reparación final sean
-- el mismo código es lo que hace que 0023 pueda ser un no-op comprobable.
--
-- Devuelve los tres valores que hay que escribir en el comprobante; NO toca
-- `payment_proofs`, porque en un trigger BEFORE quien escribe es NEW.
create function public.reconcile_legacy_payment_proof(
  p_proof_id       uuid,
  p_order_id       uuid,
  p_customer_phone text,
  p_received_at    timestamptz,
  p_media_sha256   text,
  p_review_status  text,
  p_reviewed_at    timestamptz,
  out o_attempt_id      uuid,
  out o_duplicate_of_id uuid,
  out o_routing_exception text
)
language plpgsql
security invoker
set search_path = public
as $$
declare
  -- Escalares y no `record` a propósito: un `SELECT INTO` que no encuentra fila
  -- deja un record sin estructura asignada, y leerle un campo aborta. Con
  -- escalares, «no hubo fila» es simplemente NULL y se puede preguntar.
  v_original_id      uuid;
  v_original_order   uuid;
  v_original_attempt uuid;
  v_vivo_id          uuid;
  v_vivo_status      text;
begin
  o_attempt_id        := null;
  o_duplicate_of_id   := null;
  o_routing_exception := null;

  if p_order_id is null then
    return;
  end if;

  -- ── 1. ¿Es byte a byte un archivo que ya recibimos de este teléfono? ──────
  --
  -- Se mira ANTES que nada: un duplicado no abre episodio, hereda el del
  -- original. Solo cuentan originales que YA tienen episodio; uno sin resolver
  -- no puede prestar lo que no tiene.
  if p_media_sha256 is not null then
    select o.id, o.order_id, o.attempt_id
      into v_original_id, v_original_order, v_original_attempt
      from public.payment_proofs o
     where o.customer_phone = p_customer_phone
       and o.media_sha256   = p_media_sha256
       and o.attempt_id is not null
       and o.id <> p_proof_id
       and o.received_at <= p_received_at
     order by o.received_at desc, o.id
     limit 1;

    if v_original_id is not null then
      -- El mismo archivo adjudicado a DOS pedidos distintos. No es un caso
      -- normal de la ventana: es una contradicción que nadie puede resolver
      -- automáticamente sin arriesgarse a imputar mal un pago.
      if v_original_order is distinct from p_order_id then
        raise exception
          'reconcile_legacy_payment_proof: el comprobante % comparte media_sha256 con % pero apuntan a pedidos distintos (% vs %). Resolver a mano.',
          p_proof_id, v_original_id, p_order_id, v_original_order;
      end if;

      o_attempt_id      := v_original_attempt;
      o_duplicate_of_id := v_original_id;
      return;
    end if;
  end if;

  -- ── 2. El episodio VIVO del pedido, bloqueado ────────────────────────────
  --
  -- `for update` serializa contra cualquier otra transacción que esté decidiendo
  -- o creando para este mismo pedido. El índice único garantiza que hay como
  -- mucho una fila que bloquear.
  select a.id, a.review_status
    into v_vivo_id, v_vivo_status
    from public.payment_attempts a
   where a.order_id = p_order_id
     and a.review_status in ('pending_review', 'accepted')
   for update;

  -- ── 3. ¿El código viejo ya DECIDIÓ este comprobante? ─────────────────────

  if p_review_status = 'rejected' then
    -- Un rechazado nunca ocupa el hueco vivo, así que nunca puede conflictuar.
    insert into public.payment_attempts
      (order_id, customer_phone, opened_at, opened_as, review_status, reviewed_at)
    values
      (p_order_id, p_customer_phone, p_received_at, 'normal', 'rejected',
       coalesce(p_reviewed_at, now()))
    returning id into o_attempt_id;
    return;
  end if;

  if p_review_status = 'accepted' then
    if v_vivo_id is not null and v_vivo_status = 'pending_review' then
      -- Caso NORMAL de la ventana: el mostrador miró los archivos del pedido y
      -- aceptó uno. Se adjunta a ese episodio y se cierra con la decisión real
      -- de la persona. No se inventa nada: la decisión existió.
      update public.payment_attempts
         set review_status = 'accepted',
             reviewed_at   = coalesce(p_reviewed_at, now())
       where id = v_vivo_id;
      o_attempt_id := v_vivo_id;
      return;
    end if;

    if v_vivo_id is not null then
      raise exception
        'reconcile_legacy_payment_proof: el pedido % ya tiene un pago ACEPTADO y el comprobante % tambien consta aceptado. Dos pagos aceptados para un pedido: resolver a mano.',
        p_order_id, p_proof_id;
    end if;

    insert into public.payment_attempts
      (order_id, customer_phone, opened_at, opened_as, review_status, reviewed_at)
    values
      (p_order_id, p_customer_phone, p_received_at, 'normal', 'accepted',
       coalesce(p_reviewed_at, now()))
    returning id into o_attempt_id;
    return;
  end if;

  -- ── 4. Comprobante todavía PENDIENTE ─────────────────────────────────────

  if v_vivo_id is not null and v_vivo_status = 'pending_review' then
    o_attempt_id := v_vivo_id;
    return;
  end if;

  if v_vivo_id is not null then
    -- El pedido ya está pagado. No se abre una segunda vía de cobro: se
    -- conserva el archivo, se conserva su identidad y se dice por qué no hay
    -- tarea.
    o_routing_exception := 'payment_already_accepted';
    return;
  end if;

  insert into public.payment_attempts
    (order_id, customer_phone, opened_at, opened_as, review_status)
  values
    (p_order_id, p_customer_phone, p_received_at, 'normal', 'pending_review')
  returning id into o_attempt_id;
end $$;


-- ══ Trigger A · comprobantes NUEVOS del código viejo ═══════════════════════
create function public.bridge_legacy_proof_insert()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
declare
  v record;
begin
  select * into v from public.reconcile_legacy_payment_proof(
    new.id, new.order_id, new.customer_phone, new.received_at,
    new.media_sha256, new.review_status, new.reviewed_at
  );

  new.attempt_id        := v.o_attempt_id;
  new.duplicate_of_id   := coalesce(new.duplicate_of_id, v.o_duplicate_of_id);
  new.routing_exception := v.o_routing_exception;
  return new;
end $$;

create trigger trg_bridge_legacy_proof_insert
  before insert on public.payment_proofs
  for each row
  when (new.order_id is not null
        and new.attempt_id is null
        and new.routing_exception is null)
  execute function public.bridge_legacy_proof_insert();


-- ══ Trigger B · la asignación manual VIEJA (RPC de 0019) ═══════════════════
--
-- 0019 hace un UPDATE sobre una fila que ya existe, así que el trigger A no la
-- ve. Sin esto, una asignación manual durante la ventana dejaría un comprobante
-- con pedido, sin tarea y sin motivo: invisible.
create trigger trg_bridge_legacy_proof_assign
  before update of order_id on public.payment_proofs
  for each row
  when (new.order_id is not null
        and new.attempt_id is null
        and new.routing_exception is null
        and old.order_id is distinct from new.order_id)
  execute function public.bridge_legacy_proof_insert();


-- ══ Trigger C · decisiones del panel VIEJO ═════════════════════════════════
--
-- El panel viejo hace CAS sobre `payment_proofs.review_status`. Se propaga al
-- episodio SOLO si sigue abierto: si ya está decidido, no se pisa la decisión
-- de nadie y la divergencia la reporta 0023. Un trigger que abortara aquí
-- rompería el panel viejo por un dato que sabemos reparar.
create function public.bridge_legacy_proof_review()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  if new.attempt_id is null or new.review_status = 'pending_review' then
    return null;
  end if;

  update public.payment_attempts
     set review_status = new.review_status,
         reviewed_at   = coalesce(new.reviewed_at, now())
   where id = new.attempt_id
     and review_status = 'pending_review';

  return null;
end $$;

create trigger trg_bridge_legacy_proof_review
  after update of review_status on public.payment_proofs
  for each row
  when (old.review_status is distinct from new.review_status)
  execute function public.bridge_legacy_proof_review();


-- ── 10. RLS y privilegios ───────────────────────────────────────────────────
-- Idéntico criterio que 0017: sin políticas —nadie llega por PostgREST— y
-- revoke explícito antes del grant, porque los roles de Supabase traen
-- privilegios por defecto sobre tablas nuevas.
--
-- SIN `delete`, igual que `payment_proofs`. Un intento de pago es el registro
-- de que alguien dijo haber pagado y de qué decidió una persona. Eso no se
-- borra de paso.

alter table public.payment_attempts enable row level security;

revoke all on table public.payment_attempts from public;
revoke all on table public.payment_attempts from anon;
revoke all on table public.payment_attempts from authenticated;
revoke all on table public.payment_attempts from service_role;
grant select, insert, update on table public.payment_attempts to service_role;

-- Las funciones del puente las invocan los triggers con los privilegios de
-- quien escribe (`security invoker`), así que no hace falta concederlas a nadie.
--
-- ══ REVOCAR DE `public` NO BASTA EN SUPABASE ═══════════════════════════════
--
-- Postgres concede EXECUTE a PUBLIC por defecto en cada función nueva, y hasta
-- aquí el razonamiento era que revocar PUBLIC lo cerraba todo. En Supabase es
-- FALSO, y quedó demostrado sobre Production: el proyecto trae un DEFAULT ACL
-- que concede EXECUTE **nominalmente** a `anon`, `authenticated` y
-- `service_role` sobre las funciones nuevas del schema `public`.
--
-- Un grant nominal y el grant implícito de PUBLIC son dos entradas distintas de
-- la ACL. `revoke ... from public` borra la segunda y deja la primera intacta,
-- así que `anon` y `authenticated` conservaban EXECUTE.
--
-- Por eso se nombran los tres explícitamente. Es lo que 0019 ya hacía bien y
-- estas migraciones no copiaron.
revoke all on function public.reconcile_legacy_payment_proof(
  uuid, uuid, text, timestamptz, text, text, timestamptz)
  from public, anon, authenticated;
revoke all on function public.bridge_legacy_proof_insert()
  from public, anon, authenticated;
revoke all on function public.bridge_legacy_proof_review()
  from public, anon, authenticated;

commit;
