-- ============================================================================
-- Smarky Orders SaaS — Hardening de Supabase (0028_supabase_hardening)
--
-- Fase 2A.1. Cierra cuatro huecos detectados INSPECCIONANDO LA BASE REAL
-- (`pg_proc.proconfig`, `pg_proc.proacl`, `pg_indexes`) tras aplicar 0001–0027.
-- No es una lista teórica: cada punto sale de un dato observado.
--
-- NO ejecutar automáticamente. Aplicar manualmente después de 0027
-- (ver docs/SETUP.md). Postgres / Supabase.
--
-- ── Lo que esta migración NO hace ───────────────────────────────────────────
--
-- No cambia el comportamiento de los pedidos ni del tenant core. No crea ni
-- borra tablas, columnas, constraints ni RPC. No reescribe el CUERPO de ninguna
-- función. No toca datos. Es exclusivamente privilegios, `search_path` y un
-- índice.
--
-- ── Por qué ALTER FUNCTION y no CREATE OR REPLACE ───────────────────────────
--
-- `ALTER FUNCTION ... SET search_path` añade la configuración y deja el cuerpo
-- EXACTAMENTE como está. `CREATE OR REPLACE` obligaría a transcribir el cuerpo
-- aquí, y una transcripción es una copia que puede divergir de 0001 sin que
-- nadie se entere. Además conserva el OID sin discusión, que es lo que hace que
-- los 14 triggers que dependen de `set_updated_at()` sigan apuntando a la misma
-- función.
--
-- Es la mínima modificación compatible: una cláusula, cero riesgo de deriva.
-- ============================================================================

begin;

-- ============================================================================
-- 1. search_path fijo en public.set_updated_at()
--
-- ESTADO OBSERVADO ANTES:  proconfig = NULL  → search_path MUTABLE
--   language plpgsql · SECURITY INVOKER · returns trigger
--   cuerpo: `new.updated_at = now(); return new;`
--
-- Con `proconfig` nulo, la función resuelve nombres con el `search_path` de
-- QUIEN la dispara. Hoy no es explotable —es SECURITY INVOKER y su cuerpo no
-- referencia ningún objeto de esquema, solo `now()`— pero deja la función
-- marcada como mutable para cualquier auditoría, y basta con que alguien le
-- añada mañana una referencia a una tabla para que sí lo sea.
--
-- POR QUÉ `public, pg_temp` Y NO `''` NI `public` A SECAS:
--
-- Para ESTA función `''` bastaría (su cuerpo no toca ningún objeto de esquema,
-- solo `now()`). Se usa el mismo valor que en `next_order_number()` de abajo,
-- que sí lo necesita: una sola convención en el proyecto vale más que dos
-- valores distintos que haya que explicar cada vez.
--
-- El orden efectivo que queda es:
--
--     pg_catalog  →  public  →  pg_temp
--
-- `pg_catalog` NO se nombra a propósito: Postgres lo busca IMPLÍCITAMENTE y
-- PRIMERO mientras no aparezca en otra posición del path. Nombrarlo lo SACARÍA
-- de esa prioridad implícita, que es justo lo que protege a `now()`, `lpad()` y
-- `nextval()` de ser sombradas.
--
-- `pg_temp` SÍ se nombra, y va AL FINAL. Ver la explicación completa en el
-- bloque 2: es el detalle que de verdad cierra el hueco.
-- ============================================================================

alter function public.set_updated_at()
  set search_path = public, pg_temp;


-- ============================================================================
-- 2. search_path fijo en public.next_order_number()
--
-- ESTADO OBSERVADO ANTES:  proconfig = NULL  → search_path MUTABLE
--   language sql · SECURITY INVOKER · volatile · returns text
--   cuerpo: `select 'ORD-' || lpad(nextval('order_number_seq')::text, 6, '0');`
--
-- ══ AQUÍ `search_path = ''` ROMPERÍA LOS PEDIDOS ═══════════════════════════
--
-- El cuerpo nombra la secuencia SIN CUALIFICAR: `nextval('order_number_seq')`.
-- Con el path vacío, `order_number_seq` no resolvería y la función lanzaría en
-- CADA inserción de pedido —`orders.order_number` la tiene como DEFAULT—. O
-- sea: el hardening «más estricto» habría dejado el sistema sin poder crear
-- pedidos. El path tiene que incluir `public`.
--
-- ══ Y `public` A SECAS TAMPOCO BASTA: POR QUÉ `pg_temp` VA EXPLÍCITO ═══════
--
-- Aquí hay DOS resoluciones distintas en la misma línea, y solo una está
-- cubierta por la prioridad implícita de `pg_catalog`:
--
--   `nextval(...)`        es una FUNCIÓN de `pg_catalog`. Como `pg_catalog` se
--                         busca implícitamente y primero, no se puede sombrear.
--
--   `'order_number_seq'`  NO es una función: es una SECUENCIA, o sea una
--                         RELACIÓN. Y para relaciones, cuando `pg_temp` no
--                         aparece en el `search_path`, Postgres lo busca
--                         IMPLÍCITAMENTE Y PRIMERO — por delante de `public`.
--
-- Consecuencia con `search_path = public` a secas: quien pueda crear objetos
-- temporales en su sesión puede declarar una secuencia `order_number_seq` en
-- `pg_temp` y CAPTURAR la referencia. A partir de ahí `next_order_number()`
-- —que es el DEFAULT de `orders.order_number`— devuelve números de la secuencia
-- del atacante en vez de la real.
--
-- Nombrar `pg_temp` explícitamente AL FINAL lo mueve de «primero por omisión» a
-- «último por decisión», y deja el orden efectivo seguro:
--
--     pg_catalog  →  public  →  pg_temp
--
-- Es la recomendación estándar de PostgreSQL para funciones que se endurecen, y
-- se consigue sin reescribir el cuerpo de nada.
-- ============================================================================

alter function public.next_order_number()
  set search_path = public, pg_temp;


-- ============================================================================
-- 3. public.rls_auto_enable() — revocar el EXECUTE que no hace falta
--
-- ══ ESTA FUNCIÓN NO ES NUESTRA ═════════════════════════════════════════════
--
-- No la crea ninguna migración de 0001–0027: la instala la plataforma Supabase.
-- Respalda el event trigger `ensure_rls` (evento `ddl_command_end`, owner
-- `postgres`, habilitado), que activa RLS automáticamente en las tablas nuevas.
--
-- Por eso aquí NO se hace `create or replace`, ni `drop`, ni se le cambia el
-- `search_path`: tocar el cuerpo de un objeto gestionado por el proveedor es
-- pedir que la próxima actualización de plataforma choque con nosotros.
--
-- ESTADO OBSERVADO ANTES:
--   prosecdef = true          → SECURITY DEFINER, se ejecuta como `postgres`
--   proconfig = {search_path=pg_catalog}   → YA está fijado. Nada que hacer.
--   proacl    = =X/postgres | postgres=X | anon=X | authenticated=X | service_role=X
--
-- Lo único que sobra es el EXECUTE.
--
-- ══ POR QUÉ SE REVOCA TAMBIÉN DE `public`, Y NO SOLO DE anon/authenticated ══
--
-- Porque si no, la revocación sería DECORATIVA. `=X/postgres` significa que el
-- pseudo-rol PUBLIC tiene EXECUTE, y PUBLIC incluye a todo el mundo: quitárselo
-- a `anon` y a `authenticated` mientras PUBLIC lo conserva los deja exactamente
-- igual de capaces. El orden importa poco; la presencia de las tres, mucho.
--
-- ══ POR QUÉ ESTO NO ROMPE EL EVENT TRIGGER ═════════════════════════════════
--
-- Dos razones independientes, y basta con una:
--
--   1. Un event trigger lo dispara el MOTOR al terminar un comando DDL. No
--      pasa por una comprobación de EXECUTE contra el usuario de la sesión, del
--      mismo modo que un trigger de fila no la pasa. El `grant` nunca fue lo
--      que lo hacía funcionar.
--
--   2. La función devuelve `event_trigger`. Postgres RECHAZA invocar desde SQL
--      una función que devuelva ese tipo, igual que con `trigger`. El EXECUTE
--      concedido no era una puerta entreabierta: era una puerta pintada en la
--      pared. Se quita porque una auditoría no puede distinguirla de una real,
--      no porque hoy deje pasar a alguien.
--
-- Es el mismo razonamiento que 0014 dejó escrito para su función de trigger.
--
-- ══ POR QUÉ VA GUARDADO EN UN BLOQUE `do` ══════════════════════════════════
--
-- Un `revoke` sobre una función inexistente ABORTA la transacción entera. Como
-- este objeto lo gestiona la plataforma y no nosotros, no podemos garantizar
-- que exista en toda versión de Supabase ni en un proyecto futuro. Que falte
-- significa «no hay nada que endurecer», no «la migración falla».
--
-- Con NUESTROS objetos el criterio es el contrario —fallar alto—; aquí no,
-- porque la ausencia no es una incoherencia nuestra.
--
-- `service_role` conserva su EXECUTE: es el rol del backend, tampoco puede
-- invocarla por el tipo de retorno, y retirárselo excede lo que esta fase
-- pretende. Se deja anotado por si una fase posterior quiere cerrarlo también.
-- ============================================================================

do $$
begin
  if exists (
    select 1
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname = 'rls_auto_enable'
      and pg_get_function_identity_arguments(p.oid) = ''
  ) then
    revoke all on function public.rls_auto_enable() from public;
    revoke all on function public.rls_auto_enable() from anon;
    revoke all on function public.rls_auto_enable() from authenticated;
    raise notice '0028: EXECUTE de rls_auto_enable() revocado de public, anon y authenticated';
  else
    raise notice '0028: public.rls_auto_enable() no existe en esta base; nada que revocar';
  end if;
end $$;


-- ============================================================================
-- 4. Índice de respaldo de la FK compuesta de whatsapp_connections
--
-- ESTADO OBSERVADO ANTES — los tres únicos índices de la tabla:
--   whatsapp_connections_pkey                  (id)
--   uq_whatsapp_connections_phone_number_id    (phone_number_id) WHERE NOT NULL
--   ix_whatsapp_connections_tenant             (tenant_id, status)
--
-- NINGUNO sirve para `(tenant_id, location_id)`.
--
-- ══ EL HUECO QUE TAPA ══════════════════════════════════════════════════════
--
-- Postgres indexa automáticamente el lado REFERENCIADO de una clave foránea
-- (es su clave única), pero NUNCA el lado que referencia. `whatsapp_connections`
-- es el lado que referencia en:
--
--     constraint whatsapp_connections_location_fk
--       foreign key (tenant_id, location_id) → locations (tenant_id, id)
--
-- Con `on delete restrict`, cada borrado o actualización de clave en
-- `locations` obliga al motor a comprobar si queda alguna conexión que la
-- referencie. Sin índice esa comprobación es un recorrido SECUENCIAL de
-- `whatsapp_connections` por cada fila de `locations` tocada.
--
-- Hoy las dos tablas están vacías y no se nota. Es exactamente el momento de
-- crearlo: cuesta cero y evita tener que diagnosticarlo cuando ya haya tenants.
--
-- Sirve además a la consulta natural «¿qué números tiene esta sucursal?», que
-- `ix_whatsapp_connections_tenant (tenant_id, status)` tampoco puede resolver.
--
-- ══ POR QUÉ NO ES PARCIAL ══════════════════════════════════════════════════
--
-- Un `where location_id is not null` lo haría algo más pequeño, y el planner
-- podría usarlo igual (la condición `location_id = $2` de la comprobación de FK
-- implica NOT NULL). Se descarta a propósito: las filas con `location_id` nulo
-- son pocas —conexiones aún sin sucursal— así que el ahorro es marginal, y en
-- un índice cuyo trabajo principal es respaldar una FK vale más la
-- previsibilidad total que unos kilobytes.
--
-- ══ POR QUÉ SIN `if not exists` ════════════════════════════════════════════
--
-- La inspección previa a escribir esta migración listó los índices REALES de la
-- tabla y confirmó que solo hay tres —`pkey`, el único de `phone_number_id` y
-- `(tenant_id, status)`—. Este nombre está libre.
--
-- Siendo eso un hecho comprobado, `if not exists` no aportaría idempotencia:
-- aportaría SILENCIO. Si el nombre apareciera ocupado al aplicar, sería porque
-- alguien creó otro índice con él —posiblemente sobre otras columnas—, y esa es
-- justo la situación en la que no queremos continuar como si nada: el índice
-- que creemos tener no sería el que hay, y la FK seguiría sin respaldo real.
--
-- Con `create index` a secas, esa colisión levanta 42P07 y la transacción
-- entera revierte. Preferimos enterarnos.
--
-- Precio de la decisión, explícito: 0028 deja de poder reaplicarse tal cual.
-- Es coherente con el resto del proyecto —las migraciones son de sentido único
-- y se aplican una vez— y con 0026, que prefiere abortar antes que adivinar.
-- ============================================================================

create index ix_whatsapp_connections_location
  on public.whatsapp_connections (tenant_id, location_id);

commit;
