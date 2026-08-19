-- ============================================================================
-- SMOKE REMOTO 0017 — payment_proofs (Fase 6D.2F.5D.1)
--
-- Proyecto: Supabase de La Fija.
-- Ejecutar INMEDIATAMENTE DESPUÉS de aplicar 0017 a mano en el SQL Editor.
--
-- ESTRICTAMENTE READ-ONLY: solo SELECT sobre catálogos del sistema y un
-- `count(*)` sobre la tabla nueva. NO inserta, NO actualiza, NO borra, NO crea
-- datos de prueba y no toca ninguna otra tabla.
--
-- Qué se comprueba:
--   A. la tabla existe y tiene las 48 columnas
--   B. tipos, nullability y defaults de las columnas principales
--   C. los defaults críticos: capture_status='capturing', analysis_status='blocked'
--   D. UNIQUE sobre source_message_id
--   E. las 53 constraints declaradas (52 CHECK + 1 UNIQUE) + PK + FK
--   F. los 6 índices `ix_payment_proofs_*` (más pkey y el único = 8)
--   G. RLS habilitado y CERO políticas
--   H. privilegios: service_role SELECT/INSERT/UPDATE y NO DELETE;
--      anon y authenticated sin nada
--   I. la FK a orders es ON DELETE RESTRICT
--   J. el trigger de updated_at
--   K. la tabla está vacía
--
-- El bloque del VEREDICTO va el ÚLTIMO a propósito: el editor de Supabase solo
-- muestra el resultado de la última sentencia.
-- ============================================================================


-- ── A. La tabla existe, y con cuántas columnas ──────────────────────────────
select
  'A · tabla'                       as check_name,
  c.relname                         as tabla,
  c.relkind                         as tipo_relacion,
  c.relrowsecurity                  as rls_habilitado,
  c.relforcerowsecurity             as rls_forzado,
  (select count(*)
     from pg_attribute a
    where a.attrelid = c.oid
      and a.attnum > 0
      and not a.attisdropped)       as columnas
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relname = 'payment_proofs';


-- ── B. Todas las columnas: tipo, nullability y default ──────────────────────
-- Se listan enteras a propósito: es la comparación contra el archivo de la
-- migración, y una columna de menos aquí es una aplicación parcial.
select
  'B · columnas'      as check_name,
  a.attnum            as pos,
  a.attname           as columna,
  format_type(a.atttypid, a.atttypmod) as tipo,
  a.attnotnull        as not_null,
  pg_get_expr(d.adbin, d.adrelid)      as valor_por_defecto
from pg_attribute a
join pg_class c      on c.oid = a.attrelid
join pg_namespace n  on n.oid = c.relnamespace
left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
where n.nspname = 'public'
  and c.relname = 'payment_proofs'
  and a.attnum > 0
  and not a.attisdropped
order by a.attnum;


-- ── C. Los defaults que definen el arranque de una fila ─────────────────────
--
-- Los dos primeros son el corazón del diseño de durabilidad:
--   capture_status='capturing' → hay claim, NO hay archivo todavía
--   analysis_status='blocked'  → no hay bytes que analizar
--
-- Si alguno saliera distinto, el worker de análisis podría descubrir filas sin
-- archivo y la captura dejaría de ser distinguible del éxito.
select
  'C · defaults'                    as check_name,
  a.attname                         as columna,
  pg_get_expr(d.adbin, d.adrelid)   as valor_por_defecto,
  case a.attname
    when 'capture_status'         then strpos(pg_get_expr(d.adbin, d.adrelid), 'capturing')      > 0
    when 'analysis_status'        then strpos(pg_get_expr(d.adbin, d.adrelid), 'blocked')        > 0
    when 'review_status'          then strpos(pg_get_expr(d.adbin, d.adrelid), 'pending_review') > 0
    when 'capture_attempt_count'  then pg_get_expr(d.adbin, d.adrelid) = '1'
    when 'capture_max_attempts'   then pg_get_expr(d.adbin, d.adrelid) = '3'
    when 'analysis_attempt_count' then pg_get_expr(d.adbin, d.adrelid) = '0'
    when 'analysis_max_attempts'  then pg_get_expr(d.adbin, d.adrelid) = '3'
    when 'candidate_count'        then pg_get_expr(d.adbin, d.adrelid) = '0'
  end                               as correcto
from pg_attribute a
join pg_class c      on c.oid = a.attrelid
join pg_namespace n  on n.oid = c.relnamespace
left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
where n.nspname = 'public'
  and c.relname = 'payment_proofs'
  and a.attname in ('capture_status', 'analysis_status', 'review_status',
                    'capture_attempt_count', 'capture_max_attempts',
                    'analysis_attempt_count', 'analysis_max_attempts',
                    'candidate_count')
order by a.attname;


-- ── D + E. Constraints, con su definición ───────────────────────────────────
--
-- `contype` se muestra para poder contarlas por clase sin depender de la
-- versión de Postgres: en versiones nuevas los NOT NULL también aparecen en
-- este catálogo, y contar filas a bulto daría un número distinto según el
-- servidor. Filtrando por tipo, el número es estable.
--
--   c = check   u = unique   p = primary key   f = foreign key
select
  'D+E · constraints'                as check_name,
  con.contype                        as tipo,
  con.conname                        as nombre,
  pg_get_constraintdef(con.oid)      as definicion
from pg_constraint con
join pg_class c     on c.oid = con.conrelid
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relname = 'payment_proofs'
  and con.contype in ('c', 'u', 'p', 'f')
order by con.contype, con.conname;


-- ── E bis. Conteo por clase ─────────────────────────────────────────────────
-- Esperado: 52 check · 1 unique · 1 primary key · 1 foreign key.
select
  'E bis · conteo'                                              as check_name,
  count(*) filter (where con.contype = 'c') as checks,
  count(*) filter (where con.contype = 'u') as uniques,
  count(*) filter (where con.contype = 'p') as primary_keys,
  count(*) filter (where con.contype = 'f') as foreign_keys
from pg_constraint con
join pg_class c     on c.oid = con.conrelid
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relname = 'payment_proofs';


-- ── F. Índices ──────────────────────────────────────────────────────────────
-- Esperado: los 6 `ix_payment_proofs_*` más `payment_proofs_pkey` y
-- `payment_proofs_source_message_id_unique` = 8 en total.
select
  'F · indices'  as check_name,
  indexname      as nombre,
  indexdef       as definicion
from pg_indexes
where schemaname = 'public'
  and tablename  = 'payment_proofs'
order by indexname;


-- ── G. RLS habilitado y sin políticas ───────────────────────────────────────
-- Sin políticas, PostgREST no deja pasar a nadie: el backend entra con
-- `service_role`, que las omite por diseño.
select
  'G · rls'                             as check_name,
  c.relrowsecurity                      as rls_habilitado,
  (select count(*)
     from pg_policies p
    where p.schemaname = 'public'
      and p.tablename  = 'payment_proofs') as politicas
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relname = 'payment_proofs';


-- ── H. Privilegios EFECTIVOS por rol ────────────────────────────────────────
--
-- `has_table_privilege` y no `role_table_grants` a propósito: responde a la
-- pregunta real —"este rol, ¿puede?"— incluyendo lo heredado por PUBLIC o por
-- pertenencia a otro rol. Leer solo los GRANT explícitos podría dar por cerrado
-- un acceso que llega por otra vía.
--
-- Esperado:
--   anon           false / false / false / false
--   authenticated  false / false / false / false
--   service_role   true  / true  / true  / FALSE  ← sin DELETE, deliberado
select
  'H · privilegios'                                                as check_name,
  r.rolname                                                        as rol,
  has_table_privilege(r.rolname, 'public.payment_proofs', 'SELECT') as puede_select,
  has_table_privilege(r.rolname, 'public.payment_proofs', 'INSERT') as puede_insert,
  has_table_privilege(r.rolname, 'public.payment_proofs', 'UPDATE') as puede_update,
  has_table_privilege(r.rolname, 'public.payment_proofs', 'DELETE') as puede_delete
from pg_roles r
where r.rolname in ('anon', 'authenticated', 'service_role')
order by r.rolname;


-- ── I. La FK a orders es ON DELETE RESTRICT ─────────────────────────────────
--
-- `confdeltype`: r = restrict · c = cascade · n = set null · a = no action.
-- Tiene que ser 'r': un comprobante es evidencia, y borrar un pedido no puede
-- llevársela por delante. Un 'n' (set null) además rompería `match_coherence`.
select
  'I · fk'                        as check_name,
  con.conname                     as nombre,
  con.confdeltype                 as on_delete,
  (con.confdeltype = 'r')         as es_restrict,
  cf.relname                      as tabla_referenciada,
  pg_get_constraintdef(con.oid)   as definicion
from pg_constraint con
join pg_class c      on c.oid  = con.conrelid
join pg_namespace n  on n.oid  = c.relnamespace
join pg_class cf     on cf.oid = con.confrelid
where n.nspname = 'public'
  and c.relname = 'payment_proofs'
  and con.contype = 'f';


-- ── J. Trigger de updated_at ────────────────────────────────────────────────
-- Reutiliza `public.set_updated_at()` de 0001; la migración NO la redefine.
select
  'J · trigger'                       as check_name,
  t.tgname                            as nombre,
  not t.tgisinternal                  as es_de_usuario,
  pg_get_triggerdef(t.oid)            as definicion
from pg_trigger t
join pg_class c     on c.oid = t.tgrelid
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relname = 'payment_proofs'
  and not t.tgisinternal;


-- ── K. La tabla está vacía ──────────────────────────────────────────────────
-- La migración no hace seed ni backfill. Cualquier fila aquí significaría que
-- alguien escribió en Production, y nada debería haberlo hecho todavía.
select
  'K · filas' as check_name,
  count(*)    as filas
from public.payment_proofs;


-- ── VEREDICTO ───────────────────────────────────────────────────────────────
--
-- Todo lo anterior, reducido a una línea. Va el ÚLTIMO porque el editor de
-- Supabase solo muestra el resultado de la última sentencia.
--
-- PASS = `smoke_0017_ok` en true. Cualquier false: mirar la columna que lo
-- delata y volver al bloque correspondiente.
with tabla as (
  select c.oid, c.relrowsecurity
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relname = 'payment_proofs'
),
cols as (
  select count(*) as n
  from pg_attribute a, tabla t
  where a.attrelid = t.oid and a.attnum > 0 and not a.attisdropped
),
cons as (
  select
    count(*) filter (where con.contype = 'c') as checks,
    count(*) filter (where con.contype = 'u') as uniques,
    count(*) filter (where con.contype = 'p') as pks,
    count(*) filter (where con.contype = 'f') as fks
  from pg_constraint con, tabla t
  where con.conrelid = t.oid
),
idx as (
  select
    count(*) filter (where indexname like 'ix|_payment|_proofs|_%' escape '|') as propios,
    count(*)                                                                   as todos
  from pg_indexes
  where schemaname = 'public' and tablename = 'payment_proofs'
),
def as (
  select
    coalesce(max(case when a.attname = 'capture_status'
             then (strpos(pg_get_expr(d.adbin, d.adrelid), 'capturing') > 0)::int end), 0) as cap,
    coalesce(max(case when a.attname = 'analysis_status'
             then (strpos(pg_get_expr(d.adbin, d.adrelid), 'blocked')   > 0)::int end), 0) as ana
  from pg_attribute a
  left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  where a.attrelid = (select oid from tabla)
    and a.attnum > 0
    and not a.attisdropped
),
fk as (
  select coalesce(bool_and(con.confdeltype = 'r'), false) as restrict_ok, count(*) as n
  from pg_constraint con, tabla t
  where con.conrelid = t.oid and con.contype = 'f'
),
unico as (
  select count(*) as n
  from pg_constraint con, tabla t
  where con.conrelid = t.oid
    and con.contype = 'u'
    and pg_get_constraintdef(con.oid) like 'UNIQUE%source_message_id%'
),
trg as (
  select count(*) as n
  from pg_trigger tg, tabla t
  where tg.tgrelid = t.oid and not tg.tgisinternal
),
pol as (
  select count(*) as n from pg_policies
  where schemaname = 'public' and tablename = 'payment_proofs'
),
priv as (
  select
    coalesce(bool_or(r.rolname = 'service_role'
      and has_table_privilege(r.rolname, 'public.payment_proofs', 'SELECT')
      and has_table_privilege(r.rolname, 'public.payment_proofs', 'INSERT')
      and has_table_privilege(r.rolname, 'public.payment_proofs', 'UPDATE')
      and not has_table_privilege(r.rolname, 'public.payment_proofs', 'DELETE')), false) as service_ok,
    coalesce(bool_or(r.rolname in ('anon', 'authenticated')
      and (has_table_privilege(r.rolname, 'public.payment_proofs', 'SELECT')
        or has_table_privilege(r.rolname, 'public.payment_proofs', 'INSERT')
        or has_table_privilege(r.rolname, 'public.payment_proofs', 'UPDATE')
        or has_table_privilege(r.rolname, 'public.payment_proofs', 'DELETE'))), false) as publico_abierto
  from pg_roles r
  where r.rolname in ('anon', 'authenticated', 'service_role')
),
filas as (
  select count(*) as n from public.payment_proofs
)
select
  'VEREDICTO 0017'                     as check_name,
  (select n from cols)                 as columnas,
  (select checks  from cons)           as checks,
  (select uniques from cons)           as uniques,
  (select pks     from cons)           as primary_keys,
  (select fks     from cons)           as foreign_keys,
  (select propios from idx)            as indices_propios,
  (select todos   from idx)            as indices_totales,
  (select relrowsecurity from tabla)   as rls,
  (select n from pol)                  as politicas,
  (select n from trg)                  as triggers,
  (select restrict_ok from fk)         as fk_restrict,
  (select n from unico)                as unique_source_message_id,
  (select cap from def)                as default_capturing,
  (select ana from def)                as default_blocked,
  (select service_ok      from priv)   as service_role_ok,
  (select publico_abierto from priv)   as publico_abierto,
  (select n from filas)                as filas,

  -- El veredicto.
  (
    (select n from cols)                 = 48
    and (select checks  from cons)       = 52
    and (select uniques from cons)       = 1
    and (select pks     from cons)       = 1
    and (select fks     from cons)       = 1
    and (select propios from idx)        = 6
    and (select todos   from idx)        = 8
    and (select relrowsecurity from tabla)
    and (select n from pol)              = 0
    and (select n from trg)              = 1
    and (select restrict_ok from fk)
    and (select n from fk)               = 1
    and (select n from unico)            = 1
    and (select cap from def)            = 1
    and (select ana from def)            = 1
    and (select service_ok from priv)
    and not (select publico_abierto from priv)
    and (select n from filas)            = 0
  ) as smoke_0017_ok;
