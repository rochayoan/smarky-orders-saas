-- ============================================================================
-- POST-CHECK 6D.2F.5D.9I — Asignación manual de comprobantes ambiguos (§16)
--
-- Proyecto: dkjjiqejjjtxmngfxpoe (Supabase de La Fija).
--
-- ESTRICTAMENTE READ-ONLY: solo SELECT sobre catálogos y un COUNT sobre datos.
-- NO inserta filas de prueba. NO ejecuta la RPC. NO hace ALTER.
--
-- Se ejecuta DESPUÉS de aplicar 0019 y ANTES de hacer push del código.
-- Si `todo_ok` del bloque 10 no sale true: NO push, NO deploy.
--
-- ── Cómo se comprueban los privilegios ──────────────────────────────────────
--
-- NO se usa `has_function_privilege('public', ...)`: PUBLIC es un pseudo-rol y
-- no existe en `pg_authid`, así que esa llamada aborta con
-- «role "public" does not exist» y tumbaría el smoke entero.
--
-- Se lee el ACL real, `pg_proc.proacl`, con `aclexplode()`. En un aclitem el
-- grantee PUBLIC es el OID 0.
--
-- Y hay una trampa que conviene tener presente: si `proacl` es NULL, NO
-- significa «nadie tiene permisos», significa «rigen los privilegios por
-- defecto», y el defecto de una función es EXECUTE PARA PUBLIC. Como
-- `aclexplode(NULL)` no devuelve filas, un simple `not exists (...)` daría
-- PUBLIC-sin-EXECUTE justo en el caso en que PUBLIC SÍ puede ejecutar. Por eso
-- se exige además `proacl is not null`: es la prueba de que los `revoke` de la
-- migración se aplicaron.
--
-- Los roles concretos se resuelven por subconsulta contra `pg_roles` en vez de
-- por cast a `regrole`, para que un rol ausente devuelva NULL en lugar de
-- abortar. La dirección del fallo es la correcta en ambos sentidos: si faltara
-- `service_role`, «puede ejecutar» sale false y el veredicto bloquea.
--
-- ── Cómo se identifica la función ───────────────────────────────────────────
--
-- NO por el texto de `pg_get_function_identity_arguments()`. Esa función SÍ
-- imprime los nombres de los parámetros —comparte el mismo generador que
-- `pg_get_function_arguments()`, y lo único que omite son los DEFAULT y los
-- argumentos OUT—, así que para una función declarada con parámetros nombrados
-- devuelve:
--
--   p_proof_id uuid, p_order_id uuid,
--   p_confirmation_from timestamp with time zone,
--   p_confirmation_to timestamp with time zone
--
-- y no la lista de tipos pelada. Comparar contra
-- 'uuid, uuid, timestamp with time zone, timestamp with time zone' no encuentra
-- nada aunque la función exista, que es exactamente lo que pasó la primera vez.
--
-- Se identifica por `pronargs` y por los OID de `proargtypes`, comparados
-- elemento a elemento contra `::regtype`. Eso no depende de ningún formateo:
-- son los mismos OID con los que Postgres resuelve las llamadas. `proargtypes`
-- es un `oidvector` y se indexa desde CERO.
--
-- ── Alcance honesto del bloque 2 ────────────────────────────────────────────
--
-- El veredicto comprueba que la definición de `payment_proofs_match_coherence`
-- CONTIENE los valores y el umbral exigidos. La ESTRUCTURA exacta de la rama
-- `manual` (que `order_id IS NOT NULL` y `candidate_count >= 2` cuelguen de
-- ella y no de otra) se verifica estáticamente sobre el fuente de la migración
-- en `src/lib/payment-proof/migration-0019.test.ts`, que corre en los gates.
-- Aquí se imprime la definición completa para poder verla, y se ofrece una
-- comprobación de proximidad como dato informativo, no como bloqueo: hacerla
-- bloqueante ataría el deploy al formateo interno de `pg_get_constraintdef`.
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


-- ── 2. match_coherence: los cuatro valores y el umbral de 2 ─────────────────
select
  'match_coherence'                                                 as check_name,
  pg_get_constraintdef(con.oid)                                     as definition,
  pg_get_constraintdef(con.oid) like '%reply_to_qr%'                as tiene_reply,
  pg_get_constraintdef(con.oid) like '%single_open_qr_order%'       as tiene_single,
  pg_get_constraintdef(con.oid) like '%ambiguous%'                  as tiene_ambiguous,
  pg_get_constraintdef(con.oid) like '%manual%'                     as tiene_manual,
  pg_get_constraintdef(con.oid) like '%candidate_count >= 2%'       as tiene_umbral_2,
  -- INFORMATIVO, no bloqueante: ¿los tres elementos de la rama `manual`
  -- aparecen juntos? Depende del formateo de pg_get_constraintdef.
  pg_get_constraintdef(con.oid)
    ~* 'manual.{0,120}order_id IS NOT NULL.{0,120}candidate_count >= 2'
                                                                    as rama_manual_contigua
from pg_constraint con
join pg_class rel    on rel.oid = con.conrelid
join pg_namespace ns on ns.oid = rel.relnamespace
where ns.nspname = 'public'
  and rel.relname = 'payment_proofs'
  and con.conname = 'payment_proofs_match_coherence';


-- ── 3. Todas las constraints de payment_proofs, para verlas ─────────────────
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
-- 0019 solo debía tocar dos. Ninguna de estas ocho puede haber desaparecido.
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
--
-- `identity_args` se imprime solo para verlo: LLEVA los nombres de los
-- parámetros, así que no sirve para comparar. `tipos_en_orden` es la lista de
-- tipos pelada, derivada de los OID, y es la que debe salir exactamente:
--
--   {uuid, uuid, timestamp with time zone, timestamp with time zone}
select
  'rpc'                                                             as check_name,
  p.proname,
  p.pronargs                                                        as n_argumentos,          -- 4
  pg_get_function_identity_arguments(p.oid)                         as identity_args,         -- CON nombres
  (select array_agg(format_type(t, null) order by ord)
     from unnest(p.proargtypes::oid[]) with ordinality as u(t, ord))
                                                                    as tipos_en_orden,
  format_type(p.prorettype, null)                                   as retorno,               -- jsonb
  l.lanname                                                         as lenguaje,              -- plpgsql
  p.prosecdef                                                       as es_security_definer,   -- false
  p.proconfig                                                       as config,                -- {search_path=public}
  p.proacl                                                          as acl                    -- NO debe ser NULL
from pg_proc p
join pg_namespace ns on ns.oid = p.pronamespace
join pg_language  l  on l.oid  = p.prolang
where ns.nspname = 'public'
  and p.proname  = 'assign_payment_proof_to_order';


-- ── 6. Privilegios de la RPC, leídos del ACL real ───────────────────────────
--
-- Una fila por concedido. PUBLIC aparece como grantee OID 0 y se muestra con
-- su nombre canónico.
--
-- OJO: además de `service_role` aparecerá el PROPIETARIO de la función. En
-- cuanto un ACL deja de ser NULL, Postgres materializa en él los privilegios
-- por defecto del dueño, así que ver `postgres=X/postgres` es lo normal y NO
-- es un permiso de más. Lo que no puede aparecer es EXECUTE para PUBLIC, anon
-- o authenticated.
select
  'rpc_acl'                                                         as check_name,
  coalesce(r.rolname, 'PUBLIC')                                     as beneficiario,
  a.privilege_type,
  a.is_grantable
from pg_proc p
join pg_namespace ns on ns.oid = p.pronamespace
cross join lateral aclexplode(p.proacl) a
left join pg_roles r on r.oid = a.grantee
where ns.nspname = 'public'
  and p.proname  = 'assign_payment_proof_to_order'
order by beneficiario, a.privilege_type;

-- Y el veredicto por rol, sin usar `has_function_privilege('public', ...)`,
-- que abortaría porque PUBLIC no es un rol real.
select
  'rpc_privilegios'                                                 as check_name,
  p.proacl is not null                                              as acl_explicito,     -- true
  exists (select 1 from aclexplode(p.proacl) a
           where a.grantee = 0 and a.privilege_type = 'EXECUTE')    as public_ejecuta,    -- FALSE
  exists (select 1 from aclexplode(p.proacl) a
           where a.grantee = (select oid from pg_roles where rolname = 'anon')
             and a.privilege_type = 'EXECUTE')                      as anon_ejecuta,      -- FALSE
  exists (select 1 from aclexplode(p.proacl) a
           where a.grantee = (select oid from pg_roles where rolname = 'authenticated')
             and a.privilege_type = 'EXECUTE')                      as auth_ejecuta,      -- FALSE
  exists (select 1 from aclexplode(p.proacl) a
           where a.grantee = (select oid from pg_roles where rolname = 'service_role')
             and a.privilege_type = 'EXECUTE')                      as service_ejecuta    -- TRUE
from pg_proc p
join pg_namespace ns on ns.oid = p.pronamespace
where ns.nspname = 'public'
  and p.proname  = 'assign_payment_proof_to_order';


-- ── 7. RLS sigue activa en payment_proofs, y sin políticas ──────────────────
select
  'rls'                                                             as check_name,
  rel.relrowsecurity                                                as rls_activa,       -- true
  (select count(*) from pg_policies
    where schemaname = 'public' and tablename = 'payment_proofs')   as politicas          -- 0
from pg_class rel
join pg_namespace ns on ns.oid = rel.relnamespace
where ns.nspname = 'public'
  and rel.relname = 'payment_proofs';


-- ── 8. service_role: select/insert/update SÍ, delete NO ─────────────────────
-- 0017 concedió tres privilegios y nada más. Un comprobante es evidencia: la
-- fila no se borra.
select
  'tabla_grants'                                                    as check_name,
  has_table_privilege('service_role', 'public.payment_proofs', 'SELECT') as puede_select, -- true
  has_table_privilege('service_role', 'public.payment_proofs', 'INSERT') as puede_insert, -- true
  has_table_privilege('service_role', 'public.payment_proofs', 'UPDATE') as puede_update, -- true
  has_table_privilege('service_role', 'public.payment_proofs', 'DELETE') as puede_delete; -- FALSE


-- ── 9. Las filas existentes siguen siendo coherentes ────────────────────────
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


-- ── 10. VEREDICTO ───────────────────────────────────────────────────────────
--
-- Cada check bloqueante sale como columna propia para poder ver CUÁL falló, y
-- `todo_ok` es la conjunción de todas. Si `todo_ok` no es true: NO push.
--
-- Todos los sub-checks usan `coalesce(..., false)`: si la RPC no existiera, las
-- subconsultas darían NULL y un AND con NULL no es false. Aquí la ausencia de
-- prueba tiene que contar como fallo.
with
fn as (
  -- Identificación por TIPOS, no por texto. `proargtypes` es un `oidvector`
  -- indexado desde CERO, y `::regtype` resuelve cada nombre a su OID: la
  -- comparación es entre identificadores, no entre cadenas formateadas.
  select p.oid, p.prosecdef, p.proconfig, p.proacl, p.proowner,
         p.prorettype, p.prolang
  from pg_proc p
  join pg_namespace ns on ns.oid = p.pronamespace
  where ns.nspname = 'public'
    and p.proname  = 'assign_payment_proof_to_order'
    and p.pronargs = 4
    and p.proargtypes[0] = 'uuid'::regtype
    and p.proargtypes[1] = 'uuid'::regtype
    and p.proargtypes[2] = 'timestamptz'::regtype
    and p.proargtypes[3] = 'timestamptz'::regtype
),
dom as (
  select pg_get_constraintdef(con.oid) as def
  from pg_constraint con
  join pg_class rel    on rel.oid = con.conrelid
  join pg_namespace ns on ns.oid = rel.relnamespace
  where ns.nspname = 'public' and rel.relname = 'payment_proofs'
    and con.conname = 'payment_proofs_match_method_check'
),
coh as (
  select pg_get_constraintdef(con.oid) as def
  from pg_constraint con
  join pg_class rel    on rel.oid = con.conrelid
  join pg_namespace ns on ns.oid = rel.relnamespace
  where ns.nspname = 'public' and rel.relname = 'payment_proofs'
    and con.conname = 'payment_proofs_match_coherence'
),
checks as (
  select
    -- (1) dominio de match_method
    coalesce((select def like '%manual%'               from dom), false) as dominio_manual,
    coalesce((select def like '%reply_to_qr%'          from dom), false) as dominio_reply,
    coalesce((select def like '%single_open_qr_order%' from dom), false) as dominio_single,
    coalesce((select def like '%ambiguous%'            from dom), false) as dominio_ambiguous,

    -- (2) match_coherence: los cuatro valores y el umbral
    coalesce((select def like '%reply_to_qr%'          from coh), false) as coh_reply,
    coalesce((select def like '%single_open_qr_order%' from coh), false) as coh_single,
    coalesce((select def like '%ambiguous%'            from coh), false) as coh_ambiguous,
    coalesce((select def like '%manual%'               from coh), false) as coh_manual,
    coalesce((select def like '%candidate_count >= 2%' from coh), false) as coh_umbral_2,

    -- (3) las ocho constraints críticas de 0017
    (
      select count(*) = 8
      from unnest(array[
        'payment_proofs_review_status_check',
        'payment_proofs_review_coherence',
        'payment_proofs_customer_phone_format',
        'payment_proofs_candidate_count_check',
        'payment_proofs_capture_status_check',
        'payment_proofs_capture_storage_coherence',
        'payment_proofs_analysis_status_check',
        'payment_proofs_content_type_check'
      ]) as esperada
      where exists (
        select 1
        from pg_constraint con
        join pg_class rel    on rel.oid = con.conrelid
        join pg_namespace ns on ns.oid = rel.relnamespace
        where ns.nspname = 'public' and rel.relname = 'payment_proofs'
          and con.conname = esperada
      )
    )                                                                    as constraints_0017,

    -- (4) la RPC: existe con la firma exacta, y solo una
    coalesce((select count(*) = 1 from fn), false)                       as rpc_existe,
    (
      select count(*) = 1
      from pg_proc p
      join pg_namespace ns on ns.oid = p.pronamespace
      where ns.nspname = 'public' and p.proname = 'assign_payment_proof_to_order'
    )                                                                    as rpc_sin_sobrecargas,
    coalesce((select prorettype = 'jsonb'::regtype from fn), false)      as rpc_retorna_jsonb,
    coalesce((select prolang = (select oid from pg_language where lanname = 'plpgsql')
              from fn), false)                                           as rpc_lenguaje_plpgsql,
    coalesce((select not prosecdef from fn), false)                      as rpc_security_invoker,
    -- Tolerante al entrecomillado: Postgres puede guardar `search_path=public`
    -- o `search_path="public"` según la versión, y bloquear el deploy por eso
    -- sería un falso positivo.
    coalesce((
      select exists (select 1 from unnest(proconfig) c where c like 'search_path=%public%')
      from fn
    ), false)                                                            as rpc_search_path,

    -- (5) privilegios de la RPC, por ACL real
    --
    -- OJO al `from fn` del SELECT EXTERIOR de cada uno. Sin él, un `select not
    -- exists (...)` sin FROM devuelve siempre una fila, así que con `fn` vacío
    -- —la función no encontrada— los tres checks negativos salían TRUE: «PUBLIC
    -- no puede ejecutar» se afirmaba porque no había nada que comprobar.
    -- Verdadero por vacuidad, y tranquilizador justo cuando no debe. Con `from
    -- fn` la ausencia de función da NULL, y el `coalesce` la convierte en false.
    coalesce((select proacl is not null from fn), false)                 as rpc_acl_explicito,
    coalesce((select not exists (
      select 1 from aclexplode(fn.proacl) a
      where a.grantee = 0 and a.privilege_type = 'EXECUTE'
    ) from fn), false)                                                   as rpc_public_sin_execute,
    coalesce((select not exists (
      select 1 from aclexplode(fn.proacl) a
      where a.grantee = (select oid from pg_roles where rolname = 'anon')
        and a.privilege_type = 'EXECUTE'
    ) from fn), false)                                                   as rpc_anon_sin_execute,
    coalesce((select not exists (
      select 1 from aclexplode(fn.proacl) a
      where a.grantee = (select oid from pg_roles where rolname = 'authenticated')
        and a.privilege_type = 'EXECUTE'
    ) from fn), false)                                                   as rpc_auth_sin_execute,
    coalesce((select exists (
      select 1 from aclexplode(fn.proacl) a
      where a.grantee = (select oid from pg_roles where rolname = 'service_role')
        and a.privilege_type = 'EXECUTE'
    ) from fn), false)                                                   as rpc_service_execute,
    -- Nadie MÁS que service_role puede ejecutarla. Se excluye al propietario:
    -- en cuanto el ACL deja de ser NULL, Postgres materializa en él los
    -- privilegios por defecto del dueño, y contarlo como permiso de más
    -- bloquearía un despliegue correcto.
    coalesce((select not exists (
      select 1 from aclexplode(fn.proacl) a
      where a.privilege_type = 'EXECUTE'
        and a.grantee is distinct from (select oid from pg_roles where rolname = 'service_role')
        and a.grantee is distinct from fn.proowner
    ) from fn), false)                                                   as rpc_execute_solo_service,

    -- (6) RLS y políticas
    coalesce((
      select rel.relrowsecurity from pg_class rel
      join pg_namespace ns on ns.oid = rel.relnamespace
      where ns.nspname = 'public' and rel.relname = 'payment_proofs'
    ), false)                                                            as rls_activa,
    (select count(*) = 0 from pg_policies
      where schemaname = 'public' and tablename = 'payment_proofs')      as sin_politicas,

    -- (7) privilegios de tabla de service_role
    has_table_privilege('service_role', 'public.payment_proofs', 'SELECT') as tabla_select,
    has_table_privilege('service_role', 'public.payment_proofs', 'INSERT') as tabla_insert,
    has_table_privilege('service_role', 'public.payment_proofs', 'UPDATE') as tabla_update,
    not has_table_privilege('service_role', 'public.payment_proofs', 'DELETE') as tabla_sin_delete,

    -- (8) ninguna fila viola la coherencia nueva
    (
      select count(*) = 0 from public.payment_proofs
      where not (
        (match_method in ('reply_to_qr','single_open_qr_order') and order_id is not null and candidate_count >= 1)
        or (match_method = 'ambiguous' and order_id is null     and candidate_count >= 2)
        or (match_method = 'manual'    and order_id is not null and candidate_count >= 2)
      )
    )                                                                    as filas_coherentes
)
select
  'VEREDICTO_0019'          as check_name,
  dominio_manual, dominio_reply, dominio_single, dominio_ambiguous,
  coh_reply, coh_single, coh_ambiguous, coh_manual, coh_umbral_2,
  constraints_0017,
  rpc_existe, rpc_sin_sobrecargas, rpc_retorna_jsonb, rpc_lenguaje_plpgsql,
  rpc_security_invoker, rpc_search_path,
  rpc_acl_explicito, rpc_public_sin_execute, rpc_anon_sin_execute,
  rpc_auth_sin_execute, rpc_service_execute, rpc_execute_solo_service,
  rls_activa, sin_politicas,
  tabla_select, tabla_insert, tabla_update, tabla_sin_delete,
  filas_coherentes,
  (
    dominio_manual and dominio_reply and dominio_single and dominio_ambiguous
    and coh_reply and coh_single and coh_ambiguous and coh_manual and coh_umbral_2
    and constraints_0017
    and rpc_existe and rpc_sin_sobrecargas and rpc_retorna_jsonb
    and rpc_lenguaje_plpgsql and rpc_security_invoker and rpc_search_path
    and rpc_acl_explicito and rpc_public_sin_execute and rpc_anon_sin_execute
    and rpc_auth_sin_execute and rpc_service_execute and rpc_execute_solo_service
    and rls_activa and sin_politicas
    and tabla_select and tabla_insert and tabla_update and tabla_sin_delete
    and filas_coherentes
  )                         as todo_ok
from checks;
