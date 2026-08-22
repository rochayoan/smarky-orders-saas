-- ============================================================================
-- SMOKE 6D.2F.5D.7 — verificación de la migración 0018 (SELECT-ONLY)
--
-- Se ejecuta en el SQL Editor de Supabase Production DESPUÉS de aplicar
-- 0018_payment_proof_analysis_processing_index.sql.
--
-- ESTRICTAMENTE DE LECTURA. No hay INSERT, UPDATE, DELETE, ALTER, CREATE,
-- DROP, GRANT, REVOKE ni llamada a función que escriba. Se puede ejecutar las
-- veces que haga falta sin cambiar absolutamente nada.
--
-- Devuelve UNA fila con un veredicto por columna. Todas deben salir `true`.
-- ============================================================================

with

-- ── 1 · el índice existe, en la tabla y el esquema correctos ────────────────
idx as (
  select
    i.indexrelid,
    i.indisunique,
    i.indisvalid,
    i.indnatts,
    pg_get_indexdef(i.indexrelid) as definicion
  from pg_index i
  join pg_class c on c.oid = i.indexrelid
  join pg_namespace n on n.oid = c.relnamespace
  join pg_class t on t.oid = i.indrelid
  join pg_namespace tn on tn.oid = t.relnamespace
  where n.nspname  = 'public'
    and c.relname  = 'ix_payment_proofs_analysis_processing'
    and tn.nspname = 'public'
    and t.relname  = 'payment_proofs'
),

-- ── 2 · la columna indexada es EXACTAMENTE analysis_claimed_at ──────────────
cols as (
  select array_agg(a.attname order by k.ord) as columnas
  from idx
  join pg_index i on i.indexrelid = idx.indexrelid
  cross join lateral unnest(i.indkey) with ordinality as k(attnum, ord)
  join pg_attribute a
    on a.attrelid = i.indrelid
   and a.attnum   = k.attnum
),

-- ── 3 · los índices de análisis de 0017 SIGUEN estando ──────────────────────
--        0018 es aditiva: no puede haber quitado ni tocado nada.
previos as (
  select count(*) as n
  from pg_class c
  join pg_namespace ns on ns.oid = c.relnamespace
  where ns.nspname = 'public'
    and c.relkind  = 'i'
    and c.relname in (
      'ix_payment_proofs_analysis_pending',
      'ix_payment_proofs_analysis_retry',
      'ix_payment_proofs_capture_in_flight',
      'ix_payment_proofs_order',
      'ix_payment_proofs_unassigned',
      'ix_payment_proofs_customer'
    )
),

-- ── 4 · privilegios intactos: service_role sigue SIN delete ─────────────────
privs as (
  select
    bool_or(privilege_type = 'SELECT') as tiene_select,
    bool_or(privilege_type = 'INSERT') as tiene_insert,
    bool_or(privilege_type = 'UPDATE') as tiene_update,
    bool_or(privilege_type = 'DELETE') as tiene_delete
  from information_schema.role_table_grants
  where table_schema = 'public'
    and table_name   = 'payment_proofs'
    and grantee      = 'service_role'
),

-- ── 5 · RLS sigue activa y sin políticas ────────────────────────────────────
rls as (
  select
    (select relrowsecurity
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = 'payment_proofs') as activada,
    (select count(*)
       from pg_policies
      where schemaname = 'public' and tablename = 'payment_proofs')  as politicas
),

-- ── 6 · el número de columnas de la tabla no cambió (48 en 0017) ────────────
forma as (
  select count(*) as columnas
  from information_schema.columns
  where table_schema = 'public' and table_name = 'payment_proofs'
),

-- ── 7 · el estado real de los datos. 0018 no toca ninguna fila ──────────────
datos as (
  select
    count(*)                                                as filas,
    count(*) filter (where analysis_status = 'processing')  as en_proceso,
    count(*) filter (where analysis_status = 'blocked')     as bloqueados,
    count(*) filter (where analysis_status = 'pending')     as pendientes
  from public.payment_proofs
)

select
  -- El índice existe.
  (select count(*) from idx) = 1                                as idx_existe,
  -- Es válido y NO es único: varias filas pueden estar en vuelo a la vez.
  (select indisvalid from idx)                                  as idx_valido,
  (select not indisunique from idx)                             as idx_no_unico,
  -- Una sola columna, y es la que la consulta del worker va a filtrar.
  (select indnatts from idx) = 1                                as idx_una_columna,
  (select columnas from cols) = array['analysis_claimed_at']::name[]
                                                                as idx_columna_correcta,
  -- El predicado parcial es EXACTAMENTE el previsto. Si alguien lo escribiera
  -- de otra forma, el índice existiría y la consulta no lo usaría.
  (select definicion from idx) like '%WHERE (analysis_status = ''processing''::text)%'
                                                                as idx_predicado_correcto,
  -- 0018 es aditiva: los seis índices de 0017 siguen ahí.
  (select n from previos) = 6                                   as indices_0017_intactos,
  -- Privilegios sin cambios, y sobre todo: sigue sin DELETE.
  (select tiene_select from privs)                              as priv_select,
  (select tiene_insert from privs)                              as priv_insert,
  (select tiene_update from privs)                              as priv_update,
  (select not coalesce(tiene_delete, false) from privs)         as priv_sin_delete,
  -- RLS activa y sin políticas, igual que la dejó 0017.
  (select activada from rls)                                    as rls_activa,
  (select politicas from rls) = 0                               as rls_sin_politicas,
  -- La forma de la tabla no cambió.
  (select columnas from forma) = 48                             as tabla_48_columnas,
  -- Y el estado de los datos, para dejar constancia de que no se movió nada.
  (select filas from datos)                                     as filas_payment_proofs,
  (select en_proceso from datos)                                as analisis_en_proceso,
  (select bloqueados from datos)                                as analisis_bloqueados,
  (select pendientes from datos)                                as analisis_pendientes;


-- ── Comprobación aparte: el planificador USA el índice ──────────────────────
--
-- `EXPLAIN` no ejecuta la consulta ni la modifica: solo pide el plan. Con la
-- tabla vacía Postgres puede preferir un Seq Scan por tamaño —eso NO es un
-- fallo—, así que este bloque es informativo. Cuando haya volumen, debería
-- aparecer `Index Scan using ix_payment_proofs_analysis_processing`.
--
-- Descomentar para verlo:
--
-- explain
-- select id
--   from public.payment_proofs
--  where analysis_status = 'processing'
--    and analysis_claimed_at <= now() - interval '90 seconds';
