-- ============================================================================
-- PREFLIGHT 6D.2F.5D.9J — Datos reales antes de diseñar el backfill de
-- `payment_attempts`  (§12, §16)
--
-- Proyecto: dkjjiqejjjtxmngfxpoe (Supabase de La Fija).
--
-- ESTRICTAMENTE READ-ONLY: solo SELECT. Ni un INSERT, UPDATE, DELETE, ALTER,
-- CREATE, GRANT, REVOKE ni llamada a RPC. No cambia absolutamente nada.
--
-- ── Para qué existe ─────────────────────────────────────────────────────────
--
-- El modelo propuesto lleva DOS índices únicos parciales:
--
--     unique (order_id) where review_status = 'pending_review'   ← invariante 1
--     unique (order_id) where review_status = 'accepted'         ← invariante 2
--
-- «como mucho un intento ABIERTO por pedido» y «como mucho un pago ACEPTADO por
-- pedido». Si hoy existiera un pedido con DOS comprobantes en `pending_review`,
-- o con DOS en `accepted`, un backfill ingenuo de «un intento por comprobante»
-- violaría el índice correspondiente y la migración abortaría.
--
-- Esos son los dos datos que deciden el diseño del backfill, y no se pueden
-- adivinar: hay que mirarlos. Los bloques 4 y 4-bis son las preguntas
-- centrales; el resto es contexto para entender qué se está agrupando.
--
-- ── EJECUTADO EL 23-08-2026 ────────────────────────────────────────────────
--
-- Los bloques 1..10 se ejecutaron y dieron `backfill_trivial = true`. El bloque
-- 4-BIS es POSTERIOR: nació al añadir el invariante 2 (unique sobre `accepted`),
-- que en la primera versión de este preflight no existía. Se puede ejecutar
-- SUELTO, sin volver a correr el resto.
-- ============================================================================


-- ── 1. Volumen total ────────────────────────────────────────────────────────
select
  'total'                                                           as check_name,
  count(*)                                                          as filas,
  count(*) filter (where order_id is not null)                      as con_pedido,
  count(*) filter (where order_id is null)                          as sin_pedido,
  count(distinct order_id)                                          as pedidos_distintos,
  count(distinct customer_phone)                                    as telefonos_distintos,
  min(received_at)                                                  as primero,
  max(received_at)                                                  as ultimo
from public.payment_proofs;


-- ── 2. Reparto por review_status ────────────────────────────────────────────
select
  'por_review_status'                                               as check_name,
  review_status,
  count(*)                                                          as filas,
  count(*) filter (where order_id is not null)                      as con_pedido,
  count(*) filter (where order_id is null)                          as sin_pedido
from public.payment_proofs
group by review_status
order by review_status;


-- ── 3. Reparto por match_method ─────────────────────────────────────────────
select
  'por_match_method'                                                as check_name,
  match_method,
  count(*)                                                          as filas,
  count(*) filter (where review_status = 'pending_review')          as pendientes,
  count(*) filter (where review_status = 'accepted')                as aceptados,
  count(*) filter (where review_status = 'rejected')                as rechazados
from public.payment_proofs
group by match_method
order by match_method;


-- ── 4. ◄── PREGUNTA CENTRAL 1 · invariante «un intento abierto» ─────────────
--
-- ¿Cuántos pedidos tienen MÁS DE UN comprobante en `pending_review`?
--
--   0  → «un intento por comprobante» es válido y el backfill es trivial.
--   >0 → hay que AGRUPAR esos comprobantes en un solo intento, y hay que
--        decidir con qué criterio (ver bloque 5).
select
  'pedidos_con_varios_pendientes'                                   as check_name,
  count(*)                                                          as pedidos_afectados,
  coalesce(sum(pendientes), 0)                                      as filas_implicadas,
  coalesce(max(pendientes), 0)                                      as maximo_en_un_pedido
from (
  select order_id, count(*) as pendientes
  from public.payment_proofs
  where order_id is not null
    and review_status = 'pending_review'
  group by order_id
  having count(*) > 1
) t;

-- El detalle, si los hay. Sin teléfono ni storage key.
select
  'detalle_varios_pendientes'                                       as check_name,
  order_id,
  count(*)                                                          as pendientes,
  min(received_at)                                                  as primero,
  max(received_at)                                                  as ultimo,
  count(distinct media_sha256)                                      as shas_distintos,
  array_agg(distinct match_method)                                  as metodos
from public.payment_proofs
where order_id is not null
  and review_status = 'pending_review'
group by order_id
having count(*) > 1
order by count(*) desc;


-- ── 4-BIS. ◄── PREGUNTA CENTRAL 2 · invariante «un pago aceptado» ───────────
--
-- BLOQUE NUEVO. Se puede ejecutar SUELTO.
--
-- ¿Cuántos pedidos tienen MÁS DE UN comprobante en `accepted`?
--
--   0  → `uq_payment_attempts_settled` se puede crear y 0020 pasa.
--   >0 → 0020 ABORTARÁ con un mensaje explícito. Hay dos pagos aceptados para
--        un mismo pedido y alguien tiene que decidir cuál es el episodio real
--        ANTES de migrar. No lo decide el backfill.
--
-- Toda la migración va en una transacción, así que un aborto no deja nada a
-- medias: se corrige el dato y se vuelve a aplicar entera.
select
  'pedidos_con_varios_aceptados'                                    as check_name,
  count(*)                                                          as pedidos_afectados,   -- 0
  coalesce(sum(aceptados), 0)                                       as filas_implicadas,
  coalesce(max(aceptados), 0)                                       as maximo_en_un_pedido
from (
  select order_id, count(*) as aceptados
  from public.payment_proofs
  where order_id is not null
    and review_status = 'accepted'
  group by order_id
  having count(*) > 1
) t;

-- El detalle, si los hay. Sin teléfono ni sha completo.
select
  'detalle_varios_aceptados'                                        as check_name,
  order_id,
  count(*)                                                          as aceptados,
  count(distinct media_sha256)                                      as shas_distintos,
  min(reviewed_at)                                                  as primera_decision,
  max(reviewed_at)                                                  as ultima_decision,
  array_agg(distinct match_method)                                  as metodos
from public.payment_proofs
where order_id is not null
  and review_status = 'accepted'
group by order_id
having count(*) > 1
order by count(*) desc;


-- ── 5. Cualquier pedido con varios comprobantes, sea cual sea su estado ─────
-- Contexto para los bloques 4 y 4-bis: cuántos pedidos han recibido más de un
-- archivo a lo largo de su vida, y si esos archivos eran el MISMO (sha
-- repetido).
select
  'pedidos_con_varios_proofs'                                       as check_name,
  count(*)                                                          as pedidos,
  coalesce(sum(n), 0)                                               as filas,
  coalesce(max(n), 0)                                               as maximo
from (
  select order_id, count(*) as n
  from public.payment_proofs
  where order_id is not null
  group by order_id
  having count(*) > 1
) t;

select
  'detalle_varios_proofs'                                           as check_name,
  order_id,
  count(*)                                                          as archivos,
  count(distinct media_sha256)                                      as shas_distintos,
  count(*) filter (where review_status = 'pending_review')          as pendientes,
  count(*) filter (where review_status = 'accepted')                as aceptados,
  count(*) filter (where review_status = 'rejected')                as rechazados,
  min(received_at)                                                  as primero,
  max(received_at)                                                  as ultimo
from public.payment_proofs
where order_id is not null
group by order_id
having count(*) > 1
order by count(*) desc;


-- ── 6. Duplicados exactos por teléfono ──────────────────────────────────────
--
-- Mismo `customer_phone` + mismo `media_sha256` en filas distintas: la señal
-- que el routing nuevo usará. Interesa saber si ya ocurre y si los duplicados
-- cayeron en pedidos DISTINTOS —que es justo el fallo que hay que evitar—.
select
  'duplicados_sha'                                                  as check_name,
  count(*)                                                          as grupos,
  coalesce(sum(n), 0)                                               as filas,
  count(*) filter (where pedidos_distintos > 1)                     as grupos_en_varios_pedidos
from (
  select customer_phone, media_sha256,
         count(*)                        as n,
         count(distinct order_id)        as pedidos_distintos
  from public.payment_proofs
  where media_sha256 is not null
  group by customer_phone, media_sha256
  having count(*) > 1
) t;

-- Detalle SIN teléfono ni sha completo: solo qué pasó.
select
  'detalle_duplicados_sha'                                          as check_name,
  left(media_sha256, 8)                                             as sha_prefijo,
  count(*)                                                          as archivos,
  count(distinct order_id)                                          as pedidos_distintos,
  array_agg(distinct review_status)                                 as estados,
  min(received_at)                                                  as primero,
  max(received_at)                                                  as ultimo
from public.payment_proofs
where media_sha256 is not null
group by customer_phone, media_sha256
having count(*) > 1
order by count(*) desc;


-- ── 7. Comprobantes sin pedido ──────────────────────────────────────────────
-- Los que hoy viven en la bandeja. El backfill NO les crea intento: sin pedido
-- no hay a qué pagar. Se quedan como están y siguen resolviéndose a mano.
select
  'sin_pedido'                                                      as check_name,
  match_method,
  review_status,
  count(*)                                                          as filas,
  min(candidate_count)                                              as candidatos_min,
  max(candidate_count)                                              as candidatos_max
from public.payment_proofs
where order_id is null
group by match_method, review_status
order by match_method, review_status;


-- ── 8. Coherencia de la revisión ────────────────────────────────────────────
-- Debe salir 0 en las dos columnas: lo garantiza
-- `payment_proofs_review_coherence`. Se comprueba porque el backfill va a
-- copiar `review_status` y `reviewed_at` a la tabla nueva, y copiar un dato
-- incoherente lo propagaría.
select
  'coherencia_review'                                               as check_name,
  count(*) filter (where review_status = 'pending_review' and reviewed_at is not null)
                                                                    as pendiente_con_fecha,
  count(*) filter (where review_status <> 'pending_review' and reviewed_at is null)
                                                                    as decidido_sin_fecha
from public.payment_proofs;


-- ── 9. Pedidos referenciados que ya no existen ──────────────────────────────
-- `payment_attempts.order_id` llevará FK. Si algún `order_id` de
-- `payment_proofs` no tuviera pedido, el backfill fallaría. La FK de 0017 ya
-- lo impide; esto lo confirma antes de contar con ello.
select
  'order_id_huerfanos'                                              as check_name,
  count(*)                                                          as deben_ser_cero
from public.payment_proofs p
where p.order_id is not null
  and not exists (select 1 from public.orders o where o.id = p.order_id);


-- ── 10. VEREDICTO DE VIABILIDAD ─────────────────────────────────────────────
--
-- `backfill_trivial = true`  → un intento por comprobante; migración simple.
-- `backfill_trivial = false` → hace falta agrupar o resolver un pago doble; ver
--                              bloques 4 y 4-bis y decidir criterio ANTES de
--                              aplicar 0020.
select
  'PREFLIGHT_9J'                                                    as check_name,
  (select count(*) from public.payment_proofs)                      as proofs_totales,
  (select count(*) from public.payment_proofs where order_id is not null)
                                                                    as proofs_con_pedido,
  (
    select count(*) from (
      select order_id from public.payment_proofs
      where order_id is not null and review_status = 'pending_review'
      group by order_id having count(*) > 1
    ) t
  )                                                                 as pedidos_con_varios_pendientes,
  (
    select count(*) from (
      select order_id from public.payment_proofs
      where order_id is not null and review_status = 'accepted'
      group by order_id having count(*) > 1
    ) t
  )                                                                 as pedidos_con_varios_aceptados,
  (
    select count(*) from public.payment_proofs
    where review_status = 'pending_review' and reviewed_at is not null
       or review_status <> 'pending_review' and reviewed_at is null
  )                                                                 as filas_incoherentes,
  (
    select count(*) from public.payment_proofs p
    where p.order_id is not null
      and not exists (select 1 from public.orders o where o.id = p.order_id)
  )                                                                 as huerfanos,
  (
    (
      select count(*) from (
        select order_id from public.payment_proofs
        where order_id is not null and review_status = 'pending_review'
        group by order_id having count(*) > 1
      ) t
    ) = 0
    and (
      select count(*) from (
        select order_id from public.payment_proofs
        where order_id is not null and review_status = 'accepted'
        group by order_id having count(*) > 1
      ) t
    ) = 0
    and (
      select count(*) from public.payment_proofs
      where review_status = 'pending_review' and reviewed_at is not null
         or review_status <> 'pending_review' and reviewed_at is null
    ) = 0
    and (
      select count(*) from public.payment_proofs p
      where p.order_id is not null
        and not exists (select 1 from public.orders o where o.id = p.order_id)
    ) = 0
  )                                                                 as backfill_trivial;
