-- ============================================================================
-- POST-CHECK 6D.2F.5D.9J — 0020 + 0021 aplicadas
--
-- Proyecto: dkjjiqejjjtxmngfxpoe (Supabase de La Fija).
--
-- ESTRICTAMENTE READ-ONLY: solo SELECT. Sin INSERT, UPDATE, DELETE, ALTER,
-- CREATE, DROP, GRANT, REVOKE, CALL, DO, TRUNCATE ni COPY. Sin RPC.
--
-- Se ejecuta DESPUÉS de aplicar 0020 y 0021, y ANTES del deploy del código.
-- Si `todo_ok` del bloque 11 no sale true: NO push, NO deploy.
--
-- ── Cifras esperadas, derivadas del preflight del 23-08-2026 ───────────────
--
--   payment_proofs                    5   (sin cambios: no se creó ni borró nada)
--   payment_attempts                  4
--   proofs con attempt_id             4
--   proofs sin attempt_id             1
--   attempts pending_review           1
--   attempts accepted                 3
--   attempts rejected                 0
--   proofs con duplicate_of_id        1
--   proofs con routing_exception      0
--   pedidos con >1 intento ABIERTO    0
--   pedidos con >1 intento ACEPTADO   0
--
-- `routing_exception` sale 0 porque las excepciones las escribe el código
-- nuevo, que todavía no está desplegado. Aparecerán DESPUÉS del deploy.
--
-- El duplicado histórico —el mismo comprobante recibido otra vez unos minutos
-- después de que el original quedara aceptado— debe quedar con
-- `duplicate_of_id` apuntando al original y `attempt_id` nulo: evidencia
-- conservada, pero ya no una tarea.
--
-- ── DOS CHECKS SON VÁLIDOS SOLO EN ESTE INSTANTE ───────────────────────────
--
-- `n_enlace_malo` y `duplicados_sin_tarea` describen el estado exacto que deja
-- el backfill, no invariantes perpetuos. En cuanto el código nuevo corra:
--
--   · un `duplicate` nuevo SÍ tendrá `order_id` y `attempt_id` —hereda el
--     episodio del archivo idéntico— a diferencia del histórico, que se quedó
--     sin adjudicar y así se conserva;
--   · un `payment_already_accepted` con respuesta al QR tendrá `order_id` SIN
--     `attempt_id`.
--
-- Las dos cosas harán que estos dos checks dejen de dar cero, y estará bien.
-- Este smoke se ejecuta una vez, en la ventana entre migración y deploy.
-- ============================================================================


-- ── 1. Estructura de payment_attempts ───────────────────────────────────────
select
  'attempts_columnas'                                               as check_name,
  column_name, data_type, is_nullable, column_default
from information_schema.columns
where table_schema = 'public' and table_name = 'payment_attempts'
order by ordinal_position;

select
  'attempts_constraints'                                            as check_name,
  con.conname, con.contype, pg_get_constraintdef(con.oid)           as definition
from pg_constraint con
join pg_class rel    on rel.oid = con.conrelid
join pg_namespace ns on ns.oid = rel.relnamespace
where ns.nspname = 'public' and rel.relname = 'payment_attempts'
order by con.contype, con.conname;

-- Los DOS índices únicos parciales tienen que estar aquí:
--   uq_payment_attempts_open      → un episodio ABIERTO por pedido
--   uq_payment_attempts_settled   → un pago ACEPTADO por pedido
select
  'attempts_indices'                                                as check_name,
  indexname, indexdef
from pg_indexes
where schemaname = 'public' and tablename = 'payment_attempts'
order by indexname;


-- ── 2. Columnas, constraints e índices nuevos en payment_proofs ─────────────
select
  'proofs_columnas_nuevas'                                          as check_name,
  column_name, data_type, is_nullable
from information_schema.columns
where table_schema = 'public' and table_name = 'payment_proofs'
  and column_name in ('attempt_id', 'duplicate_of_id', 'routing_exception')
order by column_name;

-- El dominio de match_method y las coherencias, para leerlas enteras.
--
-- Revisar a ojo tres cosas concretas:
--
--   · `payment_proofs_match_coherence`: la rama `reply_to_qr` NO debe llevar
--     ninguna condición sobre `candidate_count` —ese número es una constante en
--     esa rama, no un conteo— y `single_open_qr_order` debe pedir EXACTAMENTE
--     `candidate_count = 1`.
--   · `payment_proofs_exception_coherence`: SOLO `attempt_id is null`. Nada
--     sobre `order_id`: una excepción impide la tarea, no la identidad.
--   · `payment_proofs_unresolved_coherence`: una IMPLICACIÓN
--     (`match_method <> 'unresolved' or routing_exception is not null`), nunca
--     un bicondicional.
select
  'proofs_constraints_9j'                                           as check_name,
  con.conname, pg_get_constraintdef(con.oid)                        as definition
from pg_constraint con
join pg_class rel    on rel.oid = con.conrelid
join pg_namespace ns on ns.oid = rel.relnamespace
where ns.nspname = 'public' and rel.relname = 'payment_proofs'
  and con.conname in (
    'payment_proofs_match_method_check',
    'payment_proofs_match_coherence',
    'payment_proofs_routing_exception_check',
    'payment_proofs_exception_coherence',
    'payment_proofs_unresolved_coherence',
    'payment_proofs_duplicate_not_self'
  )
order by con.conname;

-- Los tres índices que añade 0020 sobre payment_proofs. `ix_payment_proofs_exception`
-- es el que sostiene la bandeja de excepciones: sin él, una excepción
-- financiera se paga con un recorrido secuencial del histórico entero.
select
  'proofs_indices_9j'                                               as check_name,
  indexname, indexdef
from pg_indexes
where schemaname = 'public' and tablename = 'payment_proofs'
  and indexname in ('ix_payment_proofs_attempt',
                    'ix_payment_proofs_exception',
                    'ix_payment_proofs_sha')
order by indexname;


-- ── 3. Recuento del backfill ────────────────────────────────────────────────
select
  'recuento'                                                        as check_name,
  (select count(*) from public.payment_proofs)                      as proofs,          -- 5
  (select count(*) from public.payment_attempts)                    as attempts,        -- 4
  (select count(*) from public.payment_proofs where attempt_id is not null)
                                                                    as proofs_con_attempt,   -- 4
  (select count(*) from public.payment_proofs where attempt_id is null)
                                                                    as proofs_sin_attempt,   -- 1
  (select count(*) from public.payment_proofs where duplicate_of_id is not null)
                                                                    as proofs_duplicados,    -- 1
  (select count(*) from public.payment_proofs where routing_exception is not null)
                                                                    as proofs_excepcion;     -- 0


-- ── 4. Estado de los intentos ───────────────────────────────────────────────
select
  'attempts_por_estado'                                             as check_name,
  review_status,
  opened_as,
  count(*)                                                          as intentos,
  count(*) filter (where reviewed_at is not null)                   as con_fecha
from public.payment_attempts
group by review_status, opened_as
order by review_status, opened_as;


-- ── 5. Los métodos históricos siguen siendo válidos ─────────────────────────
--
-- 0021 endureció `single_open_qr_order` a `candidate_count = 1`. Si alguna fila
-- histórica lo violara, el ALTER habría fallado — pero conviene VER el reparto,
-- no solo confiar en que no explotó.
--
-- Esperado (preflight): reply_to_qr 3 · ambiguous 1 · manual 1 ·
-- single_open_qr_order 0. Los tres métodos nuevos y `unresolved`, a cero: los
-- escribe el código que todavía no está desplegado.
select
  'proofs_por_match_method'                                         as check_name,
  match_method,
  count(*)                                                          as filas,
  min(candidate_count)                                              as cc_min,
  max(candidate_count)                                              as cc_max,
  count(*) filter (where order_id is not null)                      as con_pedido,
  count(*) filter (where attempt_id is not null)                    as con_intento
from public.payment_proofs
group by match_method
order by match_method;


-- ── 6. El backfill preservó exactamente lo que decidió una persona ──────────
--
-- Cada comprobante con pedido debe tener un intento que repita SU estado y SU
-- fecha. Si el backfill hubiera perdido o cambiado una decisión, aquí sale.
select
  'backfill_fidelidad'                                              as check_name,
  count(*)                                                          as proofs_con_pedido,
  count(*) filter (where a.id is null)                              as sin_intento,        -- 0
  count(*) filter (where a.review_status is distinct from p.review_status)
                                                                    as estado_distinto,    -- 0
  count(*) filter (where a.reviewed_at is distinct from p.reviewed_at)
                                                                    as fecha_distinta,     -- 0
  count(*) filter (where a.order_id is distinct from p.order_id)
                                                                    as pedido_distinto,    -- 0
  count(*) filter (where a.opened_at is distinct from p.received_at)
                                                                    as apertura_distinta,  -- 0
  count(*) filter (where a.customer_phone is distinct from p.customer_phone)
                                                                    as telefono_distinto   -- 0
from public.payment_proofs p
left join public.payment_attempts a on a.id = p.attempt_id
where p.order_id is not null;


-- ── 7. El duplicado histórico ───────────────────────────────────────────────
--
-- Sin teléfono completo ni sha completo: solo la forma del vínculo.
select
  'duplicado_historico'                                             as check_name,
  left(dup.id::text, 8)                                             as duplicado,
  left(orig.id::text, 8)                                            as original,
  dup.attempt_id is null                                            as dup_sin_intento,     -- true
  dup.order_id is null                                              as dup_sin_pedido,      -- true
  dup.review_status                                                 as dup_review_historico,
  orig.attempt_id is not null                                       as orig_con_intento,    -- true
  orig.review_status                                                as orig_review_historico,
  (dup.media_sha256 = orig.media_sha256)                            as mismo_sha,           -- true
  (dup.customer_phone = orig.customer_phone)                        as mismo_telefono,      -- true
  (dup.received_at > orig.received_at)                              as duplicado_posterior  -- true
from public.payment_proofs dup
join public.payment_proofs orig on orig.id = dup.duplicate_of_id
order by dup.received_at;


-- ── 8. Un pedido, un pago aceptado ──────────────────────────────────────────
--
-- El invariante que protege contra cobrar dos veces. `uq_payment_attempts_settled`
-- lo impone; esto verifica que el histórico ya lo cumplía —si no, 0020 habría
-- abortado— y deja el detalle a la vista.
select
  'pagos_por_pedido'                                                as check_name,
  count(*)                                                          as pedidos_con_intentos,
  count(*) filter (where aceptados > 1)                             as con_varios_aceptados,  -- 0
  count(*) filter (where abiertos  > 1)                             as con_varios_abiertos,   -- 0
  coalesce(max(aceptados), 0)                                       as max_aceptados,         -- 1
  coalesce(max(abiertos), 0)                                        as max_abiertos           -- 1
from (
  select
    order_id,
    count(*) filter (where review_status = 'accepted')       as aceptados,
    count(*) filter (where review_status = 'pending_review') as abiertos
  from public.payment_attempts
  group by order_id
) t;


-- ── 9. Invariantes que no pueden romperse ───────────────────────────────────
select
  'invariantes'                                                     as check_name,
  -- Ningún intento apunta a un pedido inexistente.
  (
    select count(*) from public.payment_attempts a
    where not exists (select 1 from public.orders o where o.id = a.order_id)
  )                                                                 as attempts_huerfanos,           -- 0
  -- Ningún proof apunta a un intento inexistente.
  (
    select count(*) from public.payment_proofs p
    where p.attempt_id is not null
      and not exists (select 1 from public.payment_attempts a where a.id = p.attempt_id)
  )                                                                 as proofs_huerfanos,             -- 0
  -- Estado y fecha nunca discrepan.
  (
    select count(*) from public.payment_attempts
    where (review_status = 'pending_review') <> (reviewed_at is null)
  )                                                                 as attempts_incoherentes,        -- 0
  -- Una excepción de routing nunca genera tarea. Sobre `order_id` no dice nada:
  -- una excepción con respuesta al QR conserva la identidad, y debe poder.
  (
    select count(*) from public.payment_proofs
    where routing_exception is not null and attempt_id is not null
  )                                                                 as excepciones_con_tarea,        -- 0
  -- Un `unresolved` sin motivo sería un archivo perdido sin explicación.
  (
    select count(*) from public.payment_proofs
    where match_method = 'unresolved' and routing_exception is null
  )                                                                 as unresolved_sin_motivo,        -- 0
  -- Nadie es duplicado de sí mismo.
  (
    select count(*) from public.payment_proofs where duplicate_of_id = id
  )                                                                 as autoduplicados,               -- 0
  -- Punto en el tiempo, no invariante: así queda el backfill, antes del deploy.
  (
    select count(*) from public.payment_proofs
    where (order_id is not null) <> (attempt_id is not null)
  )                                                                 as enlace_distinto_del_backfill; -- 0


-- ── 10. RLS y privilegios de payment_attempts ───────────────────────────────
-- Mismo criterio que 0017: RLS activa, cero políticas, y service_role con
-- select/insert/update pero SIN delete.
select
  'attempts_seguridad'                                              as check_name,
  rel.relrowsecurity                                                as rls_activa,     -- true
  (select count(*) from pg_policies
    where schemaname = 'public' and tablename = 'payment_attempts') as politicas,       -- 0
  has_table_privilege('service_role', 'public.payment_attempts', 'SELECT') as puede_select,
  has_table_privilege('service_role', 'public.payment_attempts', 'INSERT') as puede_insert,
  has_table_privilege('service_role', 'public.payment_attempts', 'UPDATE') as puede_update,
  has_table_privilege('service_role', 'public.payment_attempts', 'DELETE') as puede_delete  -- FALSE
from pg_class rel
join pg_namespace ns on ns.oid = rel.relnamespace
where ns.nspname = 'public' and rel.relname = 'payment_attempts';


-- ── 11. VEREDICTO ───────────────────────────────────────────────────────────
--
-- Cada check sale como columna propia para poder ver CUÁL falló. `todo_ok` es
-- la conjunción de todas. Los `coalesce(..., false)` convierten la ausencia de
-- prueba en fallo, nunca en silencio.
with c as (
  select
    (select count(*) from public.payment_proofs)                                   as n_proofs,
    (select count(*) from public.payment_attempts)                                 as n_attempts,
    (select count(*) from public.payment_proofs where attempt_id is not null)      as n_con_attempt,
    (select count(*) from public.payment_proofs where attempt_id is null)          as n_sin_attempt,
    (select count(*) from public.payment_attempts where review_status = 'pending_review') as n_pending,
    (select count(*) from public.payment_attempts where review_status = 'accepted')       as n_accepted,
    (select count(*) from public.payment_attempts where review_status = 'rejected')       as n_rejected,
    (select count(*) from public.payment_proofs where duplicate_of_id is not null) as n_duplicados,
    (select count(*) from public.payment_proofs where routing_exception is not null) as n_excepciones,
    (
      select count(*) from (
        select order_id from public.payment_attempts
        where review_status = 'pending_review'
        group by order_id having count(*) > 1
      ) t
    )                                                                              as n_varios_abiertos,
    (
      select count(*) from (
        select order_id from public.payment_attempts
        where review_status = 'accepted'
        group by order_id having count(*) > 1
      ) t
    )                                                                              as n_varios_aceptados,
    (
      select count(*) from public.payment_proofs p
      where p.order_id is not null
        and (
          p.attempt_id is null
          or not exists (
            select 1 from public.payment_attempts a
            where a.id = p.attempt_id
              and a.order_id       = p.order_id
              and a.customer_phone = p.customer_phone
              and a.opened_at      = p.received_at
              and a.review_status  = p.review_status
              and a.reviewed_at is not distinct from p.reviewed_at
          )
        )
    )                                                                              as n_infieles,
    (
      select count(*) from public.payment_attempts a
      where not exists (select 1 from public.orders o where o.id = a.order_id)
    )                                                                              as n_huerfanos,
    (
      select count(*) from public.payment_attempts
      where (review_status = 'pending_review') <> (reviewed_at is null)
    )                                                                              as n_incoherentes,
    (
      select count(*) from public.payment_proofs
      where (routing_exception is not null and attempt_id is not null)
         or (match_method = 'unresolved' and routing_exception is null)
    )                                                                              as n_excepciones_malas,
    (
      select count(*) from public.payment_proofs
      where (order_id is not null) <> (attempt_id is not null)
    )                                                                              as n_enlace_malo,
    (
      select count(*) from public.payment_proofs
      where match_method not in ('reply_to_qr', 'ambiguous', 'manual')
    )                                                                              as n_metodos_inesperados,
    (
      select coalesce(bool_and(dup.attempt_id is null and dup.order_id is null), true)
      from public.payment_proofs dup where dup.duplicate_of_id is not null
    )                                                                              as duplicados_sin_tarea,
    (
      select count(*) from pg_indexes
      where schemaname = 'public' and tablename = 'payment_attempts'
        and indexname in ('uq_payment_attempts_open', 'uq_payment_attempts_settled')
    )                                                                              as n_unicos_parciales,
    (
      select count(*) from pg_indexes
      where schemaname = 'public' and tablename = 'payment_proofs'
        and indexname in ('ix_payment_proofs_attempt',
                          'ix_payment_proofs_exception',
                          'ix_payment_proofs_sha')
    )                                                                              as n_indices_proofs,
    coalesce((
      select rel.relrowsecurity from pg_class rel
      join pg_namespace ns on ns.oid = rel.relnamespace
      where ns.nspname = 'public' and rel.relname = 'payment_attempts'
    ), false)                                                                      as rls,
    (select count(*) from pg_policies
      where schemaname = 'public' and tablename = 'payment_attempts')              as politicas
)
select
  'VEREDICTO_9J'            as check_name,
  n_proofs, n_attempts, n_con_attempt, n_sin_attempt,
  n_pending, n_accepted, n_rejected, n_duplicados, n_excepciones,
  n_varios_abiertos, n_varios_aceptados, n_infieles, n_huerfanos, n_incoherentes,
  n_excepciones_malas, n_enlace_malo, n_metodos_inesperados,
  duplicados_sin_tarea, n_unicos_parciales, n_indices_proofs,
  (
    n_proofs            = 5
    and n_attempts      = 4
    and n_con_attempt   = 4
    and n_sin_attempt   = 1
    and n_pending       = 1
    and n_accepted      = 3
    and n_rejected      = 0
    and n_duplicados    = 1
    and n_excepciones   = 0
    and n_varios_abiertos     = 0
    and n_varios_aceptados    = 0
    and n_infieles            = 0
    and n_huerfanos           = 0
    and n_incoherentes        = 0
    and n_excepciones_malas   = 0
    and n_enlace_malo         = 0
    and n_metodos_inesperados = 0
    and duplicados_sin_tarea
    and n_unicos_parciales = 2
    and n_indices_proofs   = 3
    and rls
    and politicas = 0
    and has_table_privilege('service_role', 'public.payment_attempts', 'SELECT')
    and has_table_privilege('service_role', 'public.payment_attempts', 'INSERT')
    and has_table_privilege('service_role', 'public.payment_attempts', 'UPDATE')
    and not has_table_privilege('service_role', 'public.payment_attempts', 'DELETE')
  )                         as todo_ok
from c;
