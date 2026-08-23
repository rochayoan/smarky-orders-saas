-- ============================================================================
-- POST-CHECK 6D.2F.5D.9I — Asignación manual de comprobantes ambiguos (5D.9I §16)
--
-- Proyecto: dkjjiqejjjtxmngfxpoe (Supabase de La Fija).
--
-- ESTRICTAMENTE READ-ONLY: solo SELECT sobre catálogos y un COUNT sobre datos.
-- NO inserta filas de prueba. NO ejecuta la RPC.
--
-- Se ejecuta DESPUÉS de aplicar 0019 y ANTES de hacer push del código.
-- Si el veredicto final (bloque 10) no sale true: NO push, NO deploy.
-- ============================================================================


-- ── 1. Dominio de match_method: debe incluir 'manual' ───────────────────────
select
  'match_method_domain'                                             as check_name,
  con.conname,
  pg_get_constraintdef(con.oid)                                     as definition,
  pg_get_constraintdef(con.oid) like '%manual%'                     as tiene_manual
from pg_constraint con
join pg_class rel    on rel.oid = con.conrelid
join pg_namespace ns on ns.oid = rel.relnamespace
where ns.nspname = 'public'
  and rel.relname = 'payment_proofs'
  and con.conname = 'payment_proofs_match_method_check';


-- ── 2. match_coherence: la rama `manual` exige pedido y candidate_count >= 2 ─
--
-- Se imprime la definición entera para verla, y además se comprueban por
-- separado los tres hechos que la rama nueva tiene que afirmar.
select
  'match_coherence'                                                 as check_name,
  pg_get_constraintdef(con.oid)                                     as definition,
  pg_get_constraintdef(con.oid) like '%manual%'                     as menciona_manual,
  -- Las tres ramas siguen presentes.
  pg_get_constraintdef(con.oid) like '%reply_to_qr%'                as conserva_reply,
  pg_get_constraintdef(con.oid) like '%single_open_qr_order%'       as conserva_single,
  pg_get_constraintdef(con.oid) like '%ambiguous%'                  as conserva_ambiguous,
  -- El umbral de 2 sigue escrito (lo comparten `ambiguous` y `manual`).
  pg_get_constraintdef(con.oid) like '%candidate_count >= 2%'       as exige_dos
from pg_constraint con
join pg_class rel    on rel.oid = con.conrelid
join pg_namespace ns on ns.oid = rel.relnamespace
where ns.nspname = 'public'
  and rel.relname = 'payment_proofs'
  and con.conname = 'payment_proofs_match_coherence';


-- ── 3. El resto de constraints de 0017, INTACTAS ────────────────────────────
--
-- 0019 solo debía tocar dos. Cualquier otra que falte o cambie es un problema.
select
  'constraints_all'                                                 as check_name,
  con.conname,
  con.contype,
  pg_get_constraintdef(con.oid)                                     as definition
from pg_constraint con
join pg_class rel    on rel.oid = con.conrelid
join pg_namespace ns on ns.oid = rel.relnamespace
where ns.nspname = 'public'
  and rel.relname = 'payment_proofs'
order by con.contype, con.conname;


-- ── 4. Las constraints críticas de 0017 siguen existiendo ───────────────────
select
  'constraints_criticas'                                            as check_name,
  esperada,
  exists (
    select 1
    from pg_constraint con
    join pg_class rel    on rel.oid = con.conrelid
    join pg_namespace ns on ns.oid = rel.relnamespace
    where ns.nspname = 'public'
      and rel.relname = 'payment_proofs'
      and con.conname = esperada
  )                                                                 as presente
from unnest(array[
  'payment_proofs_review_status_check',
  'payment_proofs_review_coherence',
  'payment_proofs_customer_phone_format',
  'payment_proofs_candidate_count_check',
  'payment_proofs_capture_status_check',
  'payment_proofs_capture_storage_coherence',
  'payment_proofs_analysis_status_check',
  'payment_proofs_content_type_check'
]) as esperada;


-- ── 5. La RPC existe, con la firma exacta ───────────────────────────────────
select
  'rpc'                                                             as check_name,
  p.proname,
  pg_get_function_identity_arguments(p.oid)                         as argumentos,
  pg_get_function_result(p.oid)                                     as retorno,
  l.lanname                                                         as lenguaje,
  p.prosecdef                                                       as es_security_definer,  -- debe ser false
  p.proconfig                                                       as config                -- debe traer search_path=public
from pg_proc p
join pg_namespace ns on ns.oid = p.pronamespace
join pg_language  l  on l.oid  = p.prolang
where ns.nspname = 'public'
  and p.proname  = 'assign_payment_proof_to_order';


-- ── 6. Privilegios de la RPC: SOLO service_role ─────────────────────────────
--
-- Se listan los grants reales. Se espera exactamente una fila: service_role.
select
  'rpc_grants'                                                      as check_name,
  r.rolname                                                         as rol,
  has_function_privilege(r.rolname, p.oid, 'EXECUTE')               as puede_ejecutar
from pg_proc p
join pg_namespace ns on ns.oid = p.pronamespace
cross join (
  select rolname from pg_roles
  where rolname in ('anon', 'authenticated', 'service_role', 'public')
) r
where ns.nspname = 'public'
  and p.proname  = 'assign_payment_proof_to_order'
order by r.rolname;

-- Y explícitamente para PUBLIC, que no es un rol de pg_roles.
select
  'rpc_grant_public'                                                as check_name,
  has_function_privilege('public', p.oid, 'EXECUTE')                as public_puede_ejecutar  -- debe ser false
from pg_proc p
join pg_namespace ns on ns.oid = p.pronamespace
where ns.nspname = 'public'
  and p.proname  = 'assign_payment_proof_to_order';


-- ── 7. RLS sigue activa en payment_proofs ───────────────────────────────────
select
  'rls'                                                             as check_name,
  rel.relrowsecurity                                                as rls_activa,       -- debe ser true
  (select count(*) from pg_policies
    where schemaname = 'public' and tablename = 'payment_proofs')   as politicas          -- debe ser 0
from pg_class rel
join pg_namespace ns on ns.oid = rel.relnamespace
where ns.nspname = 'public'
  and rel.relname = 'payment_proofs';


-- ── 8. service_role sigue SIN delete ────────────────────────────────────────
--
-- 0017 concedió select/insert/update y nada más. Un comprobante es evidencia:
-- la fila no se borra.
select
  'tabla_grants'                                                    as check_name,
  has_table_privilege('service_role', 'public.payment_proofs', 'SELECT') as puede_select, -- true
  has_table_privilege('service_role', 'public.payment_proofs', 'INSERT') as puede_insert, -- true
  has_table_privilege('service_role', 'public.payment_proofs', 'UPDATE') as puede_update, -- true
  has_table_privilege('service_role', 'public.payment_proofs', 'DELETE') as puede_delete; -- FALSE


-- ── 9. Las filas existentes siguen siendo coherentes ────────────────────────
--
-- El `add constraint` ya revalidó la tabla —si algo no cuadrara, la migración
-- habría fallado—, pero esto lo deja por escrito y muestra el reparto real.
select
  'filas'                                                           as check_name,
  match_method,
  count(*)                                                          as filas,
  count(*) filter (where order_id is not null)                      as con_pedido,
  count(*) filter (where order_id is null)                          as sin_pedido,
  min(candidate_count)                                              as candidatos_min
from public.payment_proofs
group by match_method
order by match_method;

-- Ninguna fila puede violar la coherencia nueva.
select
  'filas_incoherentes'                                              as check_name,
  count(*)                                                          as deben_ser_cero
from public.payment_proofs
where not (
  (match_method in ('reply_to_qr', 'single_open_qr_order') and order_id is not null and candidate_count >= 1)
  or (match_method = 'ambiguous' and order_id is null  and candidate_count >= 2)
  or (match_method = 'manual'    and order_id is not null and candidate_count >= 2)
);


-- ── 10. VEREDICTO ───────────────────────────────────────────────────────────
--
-- Una sola fila, un solo booleano. Si no sale true: NO push, NO deploy.
with c as (
  select
    (select pg_get_constraintdef(con.oid)
       from pg_constraint con
       join pg_class rel    on rel.oid = con.conrelid
       join pg_namespace ns on ns.oid = rel.relnamespace
      where ns.nspname = 'public' and rel.relname = 'payment_proofs'
        and con.conname = 'payment_proofs_match_method_check')      as dominio,
    (select pg_get_constraintdef(con.oid)
       from pg_constraint con
       join pg_class rel    on rel.oid = con.conrelid
       join pg_namespace ns on ns.oid = rel.relnamespace
      where ns.nspname = 'public' and rel.relname = 'payment_proofs'
        and con.conname = 'payment_proofs_match_coherence')         as coherencia,
    (select p.oid from pg_proc p
       join pg_namespace ns on ns.oid = p.pronamespace
      where ns.nspname = 'public' and p.proname = 'assign_payment_proof_to_order') as fn,
    (select rel.relrowsecurity from pg_class rel
       join pg_namespace ns on ns.oid = rel.relnamespace
      where ns.nspname = 'public' and rel.relname = 'payment_proofs') as rls,
    (select count(*) from public.payment_proofs
      where not (
        (match_method in ('reply_to_qr','single_open_qr_order') and order_id is not null and candidate_count >= 1)
        or (match_method = 'ambiguous' and order_id is null     and candidate_count >= 2)
        or (match_method = 'manual'    and order_id is not null and candidate_count >= 2)
      ))                                                            as malas
)
select
  'VEREDICTO_0019'                                                  as check_name,
  (
    c.dominio    like '%manual%'
    and c.coherencia like '%manual%'
    and c.coherencia like '%ambiguous%'
    and c.fn is not null
    and (select not prosecdef from pg_proc where oid = c.fn)
    and (select proconfig::text like '%search_path=public%' from pg_proc where oid = c.fn)
    and has_function_privilege('service_role', c.fn, 'EXECUTE')
    and not has_function_privilege('anon', c.fn, 'EXECUTE')
    and not has_function_privilege('authenticated', c.fn, 'EXECUTE')
    and c.rls
    and has_table_privilege('service_role', 'public.payment_proofs', 'UPDATE')
    and not has_table_privilege('service_role', 'public.payment_proofs', 'DELETE')
    and c.malas = 0
  )                                                                 as todo_ok
from c;
