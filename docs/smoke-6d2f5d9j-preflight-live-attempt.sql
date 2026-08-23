-- ============================================================================
-- PREFLIGHT 6D.2F.5D.9J — ¿Puede imponerse UN SOLO episodio VIVO por pedido?
--
-- Proyecto: dkjjiqejjjtxmngfxpoe (Supabase de La Fija).
--
-- ESTRICTAMENTE READ-ONLY: solo SELECT. Ni un INSERT, UPDATE, DELETE, ALTER,
-- CREATE, DROP, GRANT, REVOKE, CALL, DO ni RPC. No cambia absolutamente nada.
--
-- ── La pregunta ─────────────────────────────────────────────────────────────
--
-- Se está evaluando sustituir los dos índices parciales
--
--     unique (order_id) where review_status = 'pending_review'
--     unique (order_id) where review_status = 'accepted'
--
-- por UNO SOLO, estrictamente más fuerte:
--
--     unique (order_id) where review_status in ('pending_review', 'accepted')
--
-- «Un pedido puede acumular N intentos RECHAZADOS, pero como mucho UNO vivo —
-- abierto o aceptado.» Es la regla de negocio «accepted cierra el pedido»
-- escrita como invariante de base en vez de como promesa del código.
--
-- Los dos índices separados dejan un hueco que esa regla prohíbe:
--
--     ORD-A  ·  intento 1 accepted  ·  intento 2 pending_review
--
-- Ninguno de los dos lo impide. El combinado sí.
--
-- ── Por qué hay que mirarlo ANTES ───────────────────────────────────────────
--
-- El backfill de 0020 crea un intento por comprobante con pedido, copiando su
-- `review_status`. Si hoy existiera un pedido con un comprobante `accepted` Y
-- otro `pending_review`, el backfill produciría exactamente el par prohibido y
-- el índice combinado haría ABORTAR la migración.
--
-- Ese caso NO lo cubre ninguno de los dos preflights anteriores:
--
--   · `pedidos_con_varios_pendientes`  mira pending contra pending
--   · `pedidos_con_varios_aceptados`   mira accepted contra accepted
--   · ESTE                             mira accepted contra pending  ← nuevo
--
--   0  → el índice combinado es viable y 0020 pasa.
--   >0 → hay un pedido con un pago aceptado y además una tarea abierta. Eso es
--        una decisión pendiente que el negocio tiene que resolver a mano ANTES
--        de migrar; no lo puede decidir un backfill.
--
-- NO se ejecuta todavía. Se entrega para revisión.
-- ============================================================================


-- ── 1. LA PREGUNTA CENTRAL ──────────────────────────────────────────────────
--
-- Pedidos con al menos un comprobante `accepted` Y al menos uno `pending_review`.
select
  'pedidos_con_aceptado_y_pendiente'                                as check_name,
  count(*)                                                          as pedidos_afectados,   -- 0
  coalesce(sum(aceptados), 0)                                       as filas_aceptadas,
  coalesce(sum(pendientes), 0)                                      as filas_pendientes
from (
  select
    order_id,
    count(*) filter (where review_status = 'accepted')       as aceptados,
    count(*) filter (where review_status = 'pending_review') as pendientes
  from public.payment_proofs
  where order_id is not null
  group by order_id
  having count(*) filter (where review_status = 'accepted')       > 0
     and count(*) filter (where review_status = 'pending_review') > 0
) t;


-- ── 2. El detalle, si lo hubiera ────────────────────────────────────────────
--
-- Sin teléfono, sin sha completo y sin storage key: solo lo justo para decidir
-- cuál de los dos comprobantes es el episodio real.
select
  'detalle_aceptado_y_pendiente'                                    as check_name,
  order_id,
  count(*)                                                          as archivos,
  count(*) filter (where review_status = 'accepted')                as aceptados,
  count(*) filter (where review_status = 'pending_review')          as pendientes,
  count(distinct media_sha256)                                      as shas_distintos,
  array_agg(distinct match_method)                                  as metodos,
  min(received_at)                                                  as primero,
  max(received_at)                                                  as ultimo,
  max(reviewed_at)                                                  as ultima_decision
from public.payment_proofs
where order_id is not null
group by order_id
having count(*) filter (where review_status = 'accepted')       > 0
   and count(*) filter (where review_status = 'pending_review') > 0
order by count(*) desc;


-- ── 3. Foto completa del reparto vivo por pedido ────────────────────────────
--
-- Contexto: cómo se distribuyen HOY los estados dentro de cada pedido. La
-- columna `vivos` es la que contaría el índice combinado; ningún pedido debe
-- pasar de 1.
select
  'reparto_por_pedido'                                              as check_name,
  vivos,
  count(*)                                                          as pedidos
from (
  select
    order_id,
    count(*) filter (where review_status in ('pending_review', 'accepted')) as vivos
  from public.payment_proofs
  where order_id is not null
  group by order_id
) t
group by vivos
order by vivos;


-- ── 4. VEREDICTO ────────────────────────────────────────────────────────────
--
-- `combinado_viable = true`  → se puede sustituir por el índice único combinado.
-- `combinado_viable = false` → resolver a mano el pedido del bloque 2 ANTES de
--                              aplicar 0020. No lo arregla el backfill.
select
  'PREFLIGHT_9J_VIVO'                                               as check_name,
  (
    select count(*) from (
      select order_id
      from public.payment_proofs
      where order_id is not null
      group by order_id
      having count(*) filter (where review_status = 'accepted')       > 0
         and count(*) filter (where review_status = 'pending_review') > 0
    ) t
  )                                                                 as pedidos_aceptado_y_pendiente,
  (
    select coalesce(max(vivos), 0) from (
      select count(*) filter (where review_status in ('pending_review', 'accepted')) as vivos
      from public.payment_proofs
      where order_id is not null
      group by order_id
    ) t
  )                                                                 as max_vivos_en_un_pedido,
  (
    (
      select count(*) from (
        select order_id
        from public.payment_proofs
        where order_id is not null
        group by order_id
        having count(*) filter (where review_status = 'accepted')       > 0
           and count(*) filter (where review_status = 'pending_review') > 0
      ) t
    ) = 0
    and (
      select coalesce(max(vivos), 0) from (
        select count(*) filter (where review_status in ('pending_review', 'accepted')) as vivos
        from public.payment_proofs
        where order_id is not null
        group by order_id
      ) t
    ) <= 1
  )                                                                 as combinado_viable;
