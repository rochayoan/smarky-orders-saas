-- ============================================================================
-- Smarky Orders SaaS — tenant_id en las tablas de dominio (0029_domain_tenant_id)
--
-- Fase 2B.1. Añade la columna `tenant_id` a las TRECE tablas de dominio, la
-- rellena, e instala las guardas estructurales que impiden que una fila de un
-- restaurante cuelgue de una fila de otro.
--
-- Estado real sobre el que se diseñó (inspeccionado, no supuesto):
--   1 tenant activo (slug `la-fija`) · menu_items = 11 filas
--   las otras doce tablas de dominio = 0 filas
--   order_number_seq nunca usada · 19 FK, todas validadas · 0 huérfanos
--
-- ── LO QUE ESTA MIGRACIÓN NO HACE ──────────────────────────────────────────
--
-- No toca el runtime, ni una sola de las 43 funciones de `public`, ni ninguna
-- RPC. No cambia ningún UNIQUE natural (eso es 2E). No crea `locations`,
-- `whatsapp_connections`, usuarios ni policies. No pone `NOT NULL` en ninguna
-- columna salvo una. No define NINGÚN `default` de tenant.
--
-- ── POR QUÉ CASI TODO QUEDA NULLABLE ───────────────────────────────────────
--
-- Doce de las trece columnas nacen nullable, y no por prudencia genérica: cada
-- una de esas tablas tiene HOY una ruta de escritura viva que no aporta
-- `tenant_id`. `create_order_web_v3` inserta pedidos, `route_and_claim_payment_proof`
-- inserta comprobantes, el repositorio del agente inserta conversaciones. Poner
-- `NOT NULL` ahora no endurecería nada: rompería la primera escritura. La
-- resolución del tenant en runtime es 2C, y el endurecimiento restante, 2B.2.
--
-- La única excepción es `menu_items`, y por un motivo verificable: NINGÚN
-- código escribe esa tabla. Sus 19 menciones en `src/` son lecturas. Solo la
-- escriben las migraciones. Por eso es la única que puede endurecerse hoy.
--
-- ── POR QUÉ LAS FK COMPUESTAS ESTÁN «INERTES» Y AUN ASÍ ENTRAN ──────────────
--
-- Una FK compuesta usa MATCH SIMPLE: si CUALQUIERA de sus columnas es NULL, no
-- se comprueba. Mientras `tenant_id` sea nullable y esté a NULL, las doce FK
-- de abajo no rechazarán nada. Se instalan igual porque el coste es cero sobre
-- tablas vacías y porque el día que 2B.2 ponga `NOT NULL`, la cerradura ya está
-- puesta: no hay que añadir constraints sobre tablas con datos en producción.
--
-- No se usa MATCH FULL: exigiría que las dos columnas fueran nulas o ninguna, y
-- `order_items.menu_item_id`, `orders.menu_session_id`, `payment_proofs.order_id`
-- y los mensajes del agente son legítimamente nulos hoy.
-- ============================================================================

begin;

-- ============================================================================
-- 1. LA COLUMNA — trece tablas, nullable, SIN default
--
-- ══ POR QUÉ NINGÚN `default` ═══════════════════════════════════════════════
--
-- Un `default '<uuid del tenant legacy>'` haría que la migración pareciera
-- terminada: todas las filas nuevas nacerían con tenant y nadie notaría que el
-- runtime sigue sin resolverlo. El día que entre el segundo restaurante, sus
-- pedidos se escribirían con el tenant del primero, en silencio y sin error.
--
-- Es la peor clase de fallo posible en multitenancy: no se ve hasta que un
-- restaurante lee los pedidos de otro. La columna se queda NULL hasta que
-- alguien la rellene a propósito.
--
-- `tenants`, `profiles`, `memberships`, `locations` y `whatsapp_connections`
-- NO reciben columna: las tres últimas ya la tienen desde 0027, `tenants` es el
-- ancla, y `profiles` es el perfil GLOBAL del usuario de `auth.users` —la
-- pertenencia a un tenant vive en `memberships`, no ahí—.
-- ============================================================================

alter table public.menu_items           add column tenant_id uuid;
alter table public.menu_sessions        add column tenant_id uuid;
alter table public.orders               add column tenant_id uuid;
alter table public.order_items          add column tenant_id uuid;
alter table public.webhook_events       add column tenant_id uuid;
alter table public.order_notifications  add column tenant_id uuid;
alter table public.payment_attempts     add column tenant_id uuid;
alter table public.payment_proofs       add column tenant_id uuid;
alter table public.agent_conversations  add column tenant_id uuid;
alter table public.agent_messages       add column tenant_id uuid;
alter table public.agent_runs           add column tenant_id uuid;
alter table public.agent_control_events add column tenant_id uuid;
alter table public.menu_send_deliveries add column tenant_id uuid;


-- ============================================================================
-- 2. BACKFILL
--
-- ══ CÓMO SE RESUELVE EL TENANT: POR SLUG, NUNCA POR UUID ═══════════════════
--
-- Un UUID literal ataría esta migración a una base concreta. El slug es la
-- identidad estable: `tenants_slug_unique` lo garantiza único y
-- `tenants_slug_format` que respete el formato.
--
-- `into strict` es la red de seguridad: lanza `NO_DATA_FOUND` con cero filas y
-- `TOO_MANY_ROWS` con más de una, y en ambos casos la transacción entera
-- revierte. No hay `limit 1`, ni `min(id)`, ni «el único tenant que haya»: si
-- la identidad no resuelve de forma inequívoca, la migración no continúa.
--
-- ══ POR QUÉ ASIGNAR TODAS LAS FILAS EXISTENTES AL TENANT LEGACY ES CORRECTO ═
--
-- Porque `tenant_id` no existía hasta la sentencia anterior de esta misma
-- transacción. Toda fila presente es, por construcción, PRE-TENANT: se creó
-- cuando el sistema atendía a un solo restaurante. No hay ambigüedad posible.
--
-- Hoy eso son once productos y nada más; las otras doce tablas están vacías y
-- sus `update` tocarán cero filas. Se escriben igual —y se anota el recuento
-- real de cada uno— para que la migración siga siendo correcta si se aplicara
-- a un entorno que sí tuviera datos heredados.
-- ============================================================================

do $$
declare
  v_tenant  uuid;
  v_n       bigint;
  v_pasada  integer;
begin
  select t.id
    into strict v_tenant
    from public.tenants t
   where t.slug = 'la-fija'
     and t.status = 'active';

  raise notice '0029: tenant legacy resuelto por slug la-fija';

  -- ── raíces: el tenant no se deriva de ningún padre ──────────────────────
  update public.menu_items           set tenant_id = v_tenant where tenant_id is null;
  get diagnostics v_n = row_count;  raise notice '0029: menu_items backfilleados: %', v_n;

  update public.menu_sessions        set tenant_id = v_tenant where tenant_id is null;
  get diagnostics v_n = row_count;  raise notice '0029: menu_sessions backfilleadas: %', v_n;

  update public.agent_conversations  set tenant_id = v_tenant where tenant_id is null;
  get diagnostics v_n = row_count;  raise notice '0029: agent_conversations backfilleadas: %', v_n;

  update public.menu_send_deliveries set tenant_id = v_tenant where tenant_id is null;
  get diagnostics v_n = row_count;  raise notice '0029: menu_send_deliveries backfilleadas: %', v_n;

  -- `orders` es raíz aunque tenga `menu_session_id`: esa columna es NULLABLE
  -- —los pedidos de WhatsApp Flow no nacen de una sesión web— así que no
  -- sirve como fuente universal de tenant.
  update public.orders               set tenant_id = v_tenant where tenant_id is null;
  get diagnostics v_n = row_count;  raise notice '0029: orders backfilleados: %', v_n;

  -- ── hijas: el tenant se HEREDA del padre real, no del legacy ────────────
  --
  -- Es la diferencia importante. Una hija nunca debe adivinar: si su padre
  -- tiene tenant, ese es el suyo. Así el backfill sigue siendo correcto en un
  -- entorno donde los padres ya estuvieran repartidos entre varios tenants.
  update public.order_items oi
     set tenant_id = o.tenant_id
    from public.orders o
   where o.id = oi.order_id and oi.tenant_id is null;
  get diagnostics v_n = row_count;  raise notice '0029: order_items heredados de orders: %', v_n;

  update public.order_notifications nt
     set tenant_id = o.tenant_id
    from public.orders o
   where o.id = nt.order_id and nt.tenant_id is null;
  get diagnostics v_n = row_count;  raise notice '0029: order_notifications heredadas de orders: %', v_n;

  update public.payment_attempts pa
     set tenant_id = o.tenant_id
    from public.orders o
   where o.id = pa.order_id and pa.tenant_id is null;
  get diagnostics v_n = row_count;  raise notice '0029: payment_attempts heredados de orders: %', v_n;

  update public.agent_messages am
     set tenant_id = ac.tenant_id
    from public.agent_conversations ac
   where ac.id = am.agent_conversation_id and am.tenant_id is null;
  get diagnostics v_n = row_count;  raise notice '0029: agent_messages heredados de la conversacion: %', v_n;

  update public.agent_runs ar
     set tenant_id = ac.tenant_id
    from public.agent_conversations ac
   where ac.id = ar.agent_conversation_id and ar.tenant_id is null;
  get diagnostics v_n = row_count;  raise notice '0029: agent_runs heredados de la conversacion: %', v_n;

  update public.agent_control_events ace
     set tenant_id = ac.tenant_id
    from public.agent_conversations ac
   where ac.id = ace.agent_conversation_id and ace.tenant_id is null;
  get diagnostics v_n = row_count;  raise notice '0029: agent_control_events heredados de la conversacion: %', v_n;

  -- ── payment_proofs: primero el pedido, y solo si no hay, el legacy ──────
  --
  -- Un comprobante puede llegar SIN pedido —el cliente manda la foto antes de
  -- que se sepa a qué pedido corresponde; `ix_payment_proofs_unassigned` existe
  -- justo para esas filas—. Los que ya tienen pedido heredan de él.
  --
  -- No hace falta una tercera vía por `attempt_id`: el CHECK
  -- `payment_proofs_attempt_needs_order` garantiza que si hay `attempt_id`
  -- entonces hay `order_id`, así que el primer `update` ya los cubre a todos.
  update public.payment_proofs pp
     set tenant_id = o.tenant_id
    from public.orders o
   where o.id = pp.order_id and pp.tenant_id is null;
  get diagnostics v_n = row_count;  raise notice '0029: payment_proofs heredados de orders: %', v_n;

  -- Raíces sin pedido y sin original: no hay de quién heredar, van al legacy.
  update public.payment_proofs set tenant_id = v_tenant
   where tenant_id is null and order_id is null and duplicate_of_id is null;
  get diagnostics v_n = row_count;  raise notice '0029: payment_proofs raiz sin pedido asignados al tenant legacy: %', v_n;

  -- Los DUPLICADOS heredan del comprobante original, nunca del legacy: si el
  -- original pertenece a otro restaurante, el duplicado también. La cadena
  -- puede tener varios eslabones, así que se propaga hasta que no cambie nada.
  --
  -- El límite de pasadas existe porque `duplicate_of_id` no impide un ciclo
  -- (A duplicado de B y B de A). Si lo hubiera, la propagación no converge y
  -- quedan filas sin tenant: el assert de la sección 3 lo detecta y revienta
  -- la transacción entera, en vez de dejar el backfill a medias.
  for v_pasada in 1 .. 16 loop
    update public.payment_proofs pp
       set tenant_id = orig.tenant_id
      from public.payment_proofs orig
     where orig.id = pp.duplicate_of_id
       and pp.tenant_id is null
       and orig.tenant_id is not null;
    get diagnostics v_n = row_count;
    exit when v_n = 0;
    raise notice '0029: payment_proofs duplicados heredados del original (pasada %): %', v_pasada, v_n;
  end loop;

  -- ── `webhook_events` NO se backfillea, y es deliberado ──────────────────
  --
  -- Es el inbox durable: la fila nace ANTES de parsear el payload, que es donde
  -- viaja el `phone_number_id` del que se deduciría el tenant. Rellenarlo aquí
  -- con el tenant legacy sería inventar un dato que el propio diseño dice que
  -- todavía no se conoce. Se queda NULL, y se enriquecerá tras el parseo.
end $$;


-- ============================================================================
-- 3. ASSERTS DEL BACKFILL — antes de endurecer nada
--
-- Van dentro de la MISMA transacción: si algo no cuadra, revierte todo y la
-- columna nunca llegó a existir. Un informe posterior al commit no sirve de
-- nada cuando lo que está mal es a quién pertenecen los datos.
-- ============================================================================

do $$
declare
  v_tenant   uuid;
  v_n        bigint;
  v_distinct bigint;
begin
  select t.id into strict v_tenant
    from public.tenants t where t.slug = 'la-fija' and t.status = 'active';

  -- ── menu_items: la única tabla con datos reales ─────────────────────────
  select count(*) into v_n from public.menu_items;
  if v_n <> 11 then
    raise exception '0029: se esperaban 11 menu_items, hay %', v_n;
  end if;

  select count(*) into v_n from public.menu_items where tenant_id is null;
  if v_n <> 0 then
    raise exception '0029: quedan % menu_items sin tenant_id', v_n;
  end if;

  select count(distinct tenant_id) into v_distinct from public.menu_items;
  select count(*) into v_n from public.menu_items where tenant_id <> v_tenant;
  if v_distinct <> 1 or v_n <> 0 then
    raise exception '0029: menu_items no apunta de forma uniforme al tenant la-fija (distintos=%, ajenos=%)',
      v_distinct, v_n;
  end if;

  -- ── hijas: cero desajuste con su padre ──────────────────────────────────
  --
  -- Se comprueba el desajuste, no la ausencia de NULL: mientras el runtime no
  -- resuelva el tenant, una hija puede nacer sin él. Lo que NUNCA puede pasar
  -- es que lo tenga y sea distinto al de su padre.
  select count(*) into v_n from public.order_items oi
    join public.orders o on o.id = oi.order_id
   where oi.tenant_id is distinct from o.tenant_id and oi.tenant_id is not null;
  if v_n <> 0 then
    raise exception '0029: % order_items con tenant distinto al de su pedido', v_n;
  end if;

  select count(*) into v_n from public.order_notifications nt
    join public.orders o on o.id = nt.order_id
   where nt.tenant_id is distinct from o.tenant_id and nt.tenant_id is not null;
  if v_n <> 0 then
    raise exception '0029: % order_notifications con tenant distinto al de su pedido', v_n;
  end if;

  select count(*) into v_n from public.payment_attempts pa
    join public.orders o on o.id = pa.order_id
   where pa.tenant_id is distinct from o.tenant_id and pa.tenant_id is not null;
  if v_n <> 0 then
    raise exception '0029: % payment_attempts con tenant distinto al de su pedido', v_n;
  end if;

  select count(*) into v_n from public.payment_proofs pp
    join public.orders o on o.id = pp.order_id
   where pp.tenant_id is distinct from o.tenant_id and pp.tenant_id is not null;
  if v_n <> 0 then
    raise exception '0029: % payment_proofs con tenant distinto al de su pedido', v_n;
  end if;

  select count(*) into v_n from public.agent_messages am
    join public.agent_conversations ac on ac.id = am.agent_conversation_id
   where am.tenant_id is distinct from ac.tenant_id and am.tenant_id is not null;
  if v_n <> 0 then
    raise exception '0029: % agent_messages con tenant distinto al de su conversacion', v_n;
  end if;

  select count(*) into v_n from public.agent_runs ar
    join public.agent_conversations ac on ac.id = ar.agent_conversation_id
   where ar.tenant_id is distinct from ac.tenant_id and ar.tenant_id is not null;
  if v_n <> 0 then
    raise exception '0029: % agent_runs con tenant distinto al de su conversacion', v_n;
  end if;

  select count(*) into v_n from public.agent_control_events ace
    join public.agent_conversations ac on ac.id = ace.agent_conversation_id
   where ace.tenant_id is distinct from ac.tenant_id and ace.tenant_id is not null;
  if v_n <> 0 then
    raise exception '0029: % agent_control_events con tenant distinto al de su conversacion', v_n;
  end if;

  select count(*) into v_n from public.orders o
    join public.menu_sessions ms on ms.id = o.menu_session_id
   where o.tenant_id is distinct from ms.tenant_id and o.tenant_id is not null;
  if v_n <> 0 then
    raise exception '0029: % orders con tenant distinto al de su sesion de menu', v_n;
  end if;

  select count(*) into v_n from public.order_items oi
    join public.menu_items mi on mi.id = oi.menu_item_id
   where oi.tenant_id is distinct from mi.tenant_id and oi.tenant_id is not null;
  if v_n <> 0 then
    raise exception '0029: % order_items apuntando a un producto de otro tenant', v_n;
  end if;

  -- ── payment_proofs: ninguno se quedó sin resolver ───────────────────────
  --
  -- Tras el backfill toda fila existente tiene dueño: por su pedido, por ser
  -- raíz sin pedido, o heredado de su original. Si queda alguna a NULL es que
  -- la cadena de duplicados tiene un ciclo. No se deja pasar.
  select count(*) into v_n from public.payment_proofs where tenant_id is null;
  if v_n <> 0 then
    raise exception '0029: % payment_proofs sin tenant_id tras el backfill (ciclo en duplicate_of_id?)', v_n;
  end if;

  -- ── las tres relaciones cross-tenant que cierran las FK de abajo ────────
  --
  -- Se comprueban aquí aunque las FK compuestas comprueben lo mismo: si hay
  -- drift entre este diseño y el apply, queremos este mensaje —que dice qué
  -- relación está mal y cuántas filas— y no un 23503 seco a mitad de un
  -- `alter table`. No se asume que las tablas estén vacías.
  select count(*) into v_n from public.payment_proofs pp
    join public.payment_proofs orig on orig.id = pp.duplicate_of_id
   where pp.tenant_id is distinct from orig.tenant_id
     and pp.tenant_id is not null and orig.tenant_id is not null;
  if v_n <> 0 then
    raise exception '0029: % payment_proofs marcados duplicados de un comprobante de OTRO tenant', v_n;
  end if;

  select count(*) into v_n from public.agent_runs ar
    join public.agent_messages am on am.id = ar.response_message_id
   where ar.tenant_id is distinct from am.tenant_id
     and ar.tenant_id is not null and am.tenant_id is not null;
  if v_n <> 0 then
    raise exception '0029: % agent_runs cuya respuesta es un mensaje de OTRO tenant', v_n;
  end if;

  select count(*) into v_n from public.agent_runs ar
    join public.agent_messages am on am.id = ar.source_agent_message_id
   where ar.tenant_id is distinct from am.tenant_id
     and ar.tenant_id is not null and am.tenant_id is not null;
  if v_n <> 0 then
    raise exception '0029: % agent_runs cuyo mensaje de origen es de OTRO tenant', v_n;
  end if;

  -- ── todo tenant_id escrito apunta a un tenant que existe ────────────────
  --
  -- Redundante con las FK que se añaden justo debajo, y a propósito: si esto
  -- fallara, querríamos el mensaje de esta migración y no un 23503 sin
  -- contexto a mitad de un `alter table`.
  select count(*) into v_n from (
    select tenant_id from public.menu_items          where tenant_id is not null
    union all select tenant_id from public.menu_sessions        where tenant_id is not null
    union all select tenant_id from public.orders               where tenant_id is not null
    union all select tenant_id from public.order_items          where tenant_id is not null
    union all select tenant_id from public.order_notifications  where tenant_id is not null
    union all select tenant_id from public.payment_attempts     where tenant_id is not null
    union all select tenant_id from public.payment_proofs       where tenant_id is not null
    union all select tenant_id from public.agent_conversations  where tenant_id is not null
    union all select tenant_id from public.agent_messages       where tenant_id is not null
    union all select tenant_id from public.agent_runs           where tenant_id is not null
    union all select tenant_id from public.agent_control_events where tenant_id is not null
    union all select tenant_id from public.menu_send_deliveries where tenant_id is not null
    union all select tenant_id from public.webhook_events       where tenant_id is not null
  ) t
  where not exists (select 1 from public.tenants x where x.id = t.tenant_id);
  if v_n <> 0 then
    raise exception '0029: % filas apuntan a un tenant inexistente', v_n;
  end if;

  raise notice '0029: backfill verificado; menu_items completo, cero desajustes hija/padre';
end $$;


-- ============================================================================
-- 4. FK SIMPLE A `tenants` — las trece
--
-- Se añaden DESPUÉS del backfill a propósito: así PostgreSQL valida de una sola
-- pasada todo lo que se acaba de escribir, en vez de fila a fila.
--
-- `on delete restrict`, nunca `cascade`: borrar un tenant no puede llevarse por
-- delante los pedidos y los comprobantes de pago de un restaurante. Que falle
-- el borrado y lo mire una persona.
-- ============================================================================

alter table public.menu_items
  add constraint menu_items_tenant_id_fkey
  foreign key (tenant_id) references public.tenants (id) on delete restrict;

alter table public.menu_sessions
  add constraint menu_sessions_tenant_id_fkey
  foreign key (tenant_id) references public.tenants (id) on delete restrict;

alter table public.orders
  add constraint orders_tenant_id_fkey
  foreign key (tenant_id) references public.tenants (id) on delete restrict;

alter table public.order_items
  add constraint order_items_tenant_id_fkey
  foreign key (tenant_id) references public.tenants (id) on delete restrict;

alter table public.webhook_events
  add constraint webhook_events_tenant_id_fkey
  foreign key (tenant_id) references public.tenants (id) on delete restrict;

alter table public.order_notifications
  add constraint order_notifications_tenant_id_fkey
  foreign key (tenant_id) references public.tenants (id) on delete restrict;

alter table public.payment_attempts
  add constraint payment_attempts_tenant_id_fkey
  foreign key (tenant_id) references public.tenants (id) on delete restrict;

alter table public.payment_proofs
  add constraint payment_proofs_tenant_id_fkey
  foreign key (tenant_id) references public.tenants (id) on delete restrict;

alter table public.agent_conversations
  add constraint agent_conversations_tenant_id_fkey
  foreign key (tenant_id) references public.tenants (id) on delete restrict;

alter table public.agent_messages
  add constraint agent_messages_tenant_id_fkey
  foreign key (tenant_id) references public.tenants (id) on delete restrict;

alter table public.agent_runs
  add constraint agent_runs_tenant_id_fkey
  foreign key (tenant_id) references public.tenants (id) on delete restrict;

alter table public.agent_control_events
  add constraint agent_control_events_tenant_id_fkey
  foreign key (tenant_id) references public.tenants (id) on delete restrict;

alter table public.menu_send_deliveries
  add constraint menu_send_deliveries_tenant_id_fkey
  foreign key (tenant_id) references public.tenants (id) on delete restrict;


-- ============================================================================
-- 5. `UNIQUE (tenant_id, id)` — SOPORTE TÉCNICO, no contrato natural
--
-- PostgreSQL exige que el lado REFERENCIADO de una clave foránea sea una clave
-- única. Sin esto, `references orders (tenant_id, id)` es un error 42830. Eso
-- es TODO lo que son estas cinco: el requisito mecánico para poder escribir las
-- FK compuestas de la sección siguiente.
--
-- No aportan una restricción nueva —`id` ya es PK, así que la pareja
-- (tenant_id, id) no podía repetirse— y no tienen NADA que ver con los
-- contratos naturales de 2E (`code`, `order_number`, `customer_phone`…), que
-- esta migración no toca.
--
-- Siete tablas, ni una más: son exactamente las que aparecen como PADRE en
-- alguna de las doce FK compuestas de abajo. `payment_proofs` está por partida
-- doble —es padre de sí misma vía `duplicate_of_id`— y `agent_messages` porque
-- `agent_runs` la referencia dos veces.
-- ============================================================================

alter table public.menu_items
  add constraint menu_items_tenant_id_unique unique (tenant_id, id);

alter table public.menu_sessions
  add constraint menu_sessions_tenant_id_unique unique (tenant_id, id);

alter table public.orders
  add constraint orders_tenant_id_unique unique (tenant_id, id);

alter table public.agent_conversations
  add constraint agent_conversations_tenant_id_unique unique (tenant_id, id);

alter table public.payment_attempts
  add constraint payment_attempts_tenant_id_unique unique (tenant_id, id);

alter table public.payment_proofs
  add constraint payment_proofs_tenant_id_unique unique (tenant_id, id);

alter table public.agent_messages
  add constraint agent_messages_tenant_id_unique unique (tenant_id, id);


-- ============================================================================
-- 6. FK COMPUESTAS — la guarda cross-tenant
--
-- ══ POR QUÉ SE CONSERVAN TAMBIÉN LAS FK SIMPLES POR `id` ═══════════════════
--
-- No se elimina ni una. Durante toda la ventana 2B.1 → 2C, `tenant_id` está a
-- NULL en estas doce tablas, y con MATCH SIMPLE eso deja la FK compuesta SIN
-- COMPROBAR. Si además quitáramos la simple, esas relaciones se quedarían con
-- CERO integridad referencial justo durante la fase de transición: un
-- `order_item` podría apuntar a un pedido inexistente.
--
-- El coste de mantener ambas es una comprobación de índice extra por escritura
-- sobre tablas que hoy están vacías. Reemplazarlas es trabajo de 2B.2, cuando
-- el `NOT NULL` haga que la compuesta cubra de verdad lo que cubre la simple.
--
-- ══ POR QUÉ CADA COMPUESTA COPIA EL `on delete` DE SU SIMPLE ═══════════════
--
-- Si `order_items → orders` es `cascade` y su compuesta fuera `restrict`, el
-- borrado de un pedido pasaría de propagarse a estar PROHIBIDO. Sería un cambio
-- de comportamiento colado en una migración estructural. Cada compuesta repite
-- exactamente la política de la simple que acompaña, así que el resultado
-- observable de cualquier borrado es idéntico al de hoy.
--
-- ══ `ON DELETE SET NULL (columna)`: SOLO ESA COLUMNA ═══════════════════════
--
-- Las dos FK de `agent_runs` hacia `agent_messages` son `on delete set null`.
-- Una compuesta con `set null` a secas pondría a NULL LAS DOS columnas al
-- borrar el mensaje — incluido `tenant_id`—, dejando la ejecución huérfana de
-- tenant: exactamente el agujero que esta migración viene a tapar.
--
-- PostgreSQL 15 añadió la lista de columnas en la acción, y el servidor es
-- 17.6. Con `on delete set null (response_message_id)` se anula ÚNICAMENTE el
-- puntero al mensaje; `tenant_id` sobrevive intacto y la fila conserva su
-- dueño. Con la columna a NULL, MATCH SIMPLE deja de comprobar la compuesta,
-- que es justo lo que debe pasar.
--
-- ══ LA ÚNICA RELACIÓN QUE SE DEJA FUERA, Y POR QUÉ ═════════════════════════
--
--   payment_proofs → payment_attempts   REDUNDANTE.
--     El CHECK `payment_proofs_attempt_needs_order` obliga a que si hay
--     `attempt_id` haya `order_id`, y la FK `payment_proofs_attempt_order_fk`
--     ya ata ambos al MISMO pedido. Como el comprobante y el intento reciben
--     los dos una compuesta contra `orders(tenant_id, id)` por ese mismo
--     `order_id`, sus tenants quedan forzados a coincidir por transitividad.
--     Añadir la FK sería duplicar una garantía que ya existe, y una constraint
--     redundante no es gratis: cuesta una comprobación en cada escritura.
-- ============================================================================

-- order_items → orders   (la simple es `cascade`; se copia)
alter table public.order_items
  add constraint order_items_tenant_order_fk
  foreign key (tenant_id, order_id) references public.orders (tenant_id, id)
  on delete cascade;

-- order_items → menu_items   (la simple es `restrict`; se copia)
-- Esta es la que impide pedir el plato de OTRO restaurante.
alter table public.order_items
  add constraint order_items_tenant_menu_item_fk
  foreign key (tenant_id, menu_item_id) references public.menu_items (tenant_id, id)
  on delete restrict;

-- order_notifications → orders   (`cascade`)
alter table public.order_notifications
  add constraint order_notifications_tenant_order_fk
  foreign key (tenant_id, order_id) references public.orders (tenant_id, id)
  on delete cascade;

-- orders → menu_sessions   (`restrict`)
alter table public.orders
  add constraint orders_tenant_menu_session_fk
  foreign key (tenant_id, menu_session_id) references public.menu_sessions (tenant_id, id)
  on delete restrict;

-- payment_attempts → orders   (`restrict`) — lado dinero
alter table public.payment_attempts
  add constraint payment_attempts_tenant_order_fk
  foreign key (tenant_id, order_id) references public.orders (tenant_id, id)
  on delete restrict;

-- payment_proofs → orders   (`restrict`) — lado dinero
alter table public.payment_proofs
  add constraint payment_proofs_tenant_order_fk
  foreign key (tenant_id, order_id) references public.orders (tenant_id, id)
  on delete restrict;

-- agent_messages → agent_conversations   (`cascade`)
alter table public.agent_messages
  add constraint agent_messages_tenant_conversation_fk
  foreign key (tenant_id, agent_conversation_id)
  references public.agent_conversations (tenant_id, id)
  on delete cascade;

-- agent_runs → agent_conversations   (`cascade`)
alter table public.agent_runs
  add constraint agent_runs_tenant_conversation_fk
  foreign key (tenant_id, agent_conversation_id)
  references public.agent_conversations (tenant_id, id)
  on delete cascade;

-- agent_control_events → agent_conversations   (`cascade`)
alter table public.agent_control_events
  add constraint agent_control_events_tenant_conversation_fk
  foreign key (tenant_id, agent_conversation_id)
  references public.agent_conversations (tenant_id, id)
  on delete cascade;

-- payment_proofs → payment_proofs   (`restrict`, como su simple)
-- Autorreferencia: impide marcar un comprobante como duplicado de otro que
-- pertenece a un restaurante distinto.
alter table public.payment_proofs
  add constraint payment_proofs_tenant_duplicate_fk
  foreign key (tenant_id, duplicate_of_id)
  references public.payment_proofs (tenant_id, id)
  on delete restrict;

-- agent_runs → agent_messages   (`set null`, y SOLO sobre el puntero)
alter table public.agent_runs
  add constraint agent_runs_tenant_response_message_fk
  foreign key (tenant_id, response_message_id)
  references public.agent_messages (tenant_id, id)
  on delete set null (response_message_id);

alter table public.agent_runs
  add constraint agent_runs_tenant_source_message_fk
  foreign key (tenant_id, source_agent_message_id)
  references public.agent_messages (tenant_id, id)
  on delete set null (source_agent_message_id);


-- ============================================================================
-- 7. `NOT NULL` — una sola columna
--
-- `menu_items` es la ÚNICA tabla objetivo sin ninguna ruta de escritura desde
-- el runtime. Se verificó una a una: sus menciones en `src/` son lecturas
-- (`menu/repository.ts`) o comentarios. Solo la escriben las migraciones. Sus
-- once filas ya están backfilleadas y verificadas, así que endurecerla no puede
-- romper nada.
--
-- Las otras doce NO se endurecen. No es cautela: `create_order_web_v3`,
-- `route_and_claim_payment_proof`, `initialize_order_notifications` y los
-- repositorios del agente y del webhook insertan HOY sin `tenant_id`. Un
-- `NOT NULL` aquí haría fallar la primera escritura de cada uno. Eso es 2B.2,
-- después de que 2C enseñe al runtime a resolver el tenant.
--
-- `webhook_events` no se endurece NUNCA: ver la nota del backfill.
-- ============================================================================

alter table public.menu_items alter column tenant_id set not null;


-- ============================================================================
-- 8. ÍNDICES
--
-- ══ QUÉ SE INDEXA Y POR QUÉ ═══════════════════════════════════════════════
--
-- PostgreSQL indexa automáticamente el lado REFERENCIADO de una FK (es su clave
-- única) pero NUNCA el que referencia. Cada FK compuesta nueva deja a su tabla
-- hija sin respaldo, y sin él la comprobación de cada borrado del padre es un
-- recorrido secuencial de la hija.
--
-- Por eso los doce primeros índices llevan las MISMAS columnas y el MISMO
-- orden que su FK compuesta: `(tenant_id, <columna del padre>)`. Sirven además
-- a la consulta natural «lo de este tenant», porque `tenant_id` va primero.
--
-- Los tres de las relaciones nuevas hacían falta de verdad: se comprobó contra
-- `pg_index` que HOY no existe ningún índice sobre `payment_proofs
-- (duplicate_of_id)`, `agent_runs (response_message_id)` ni `agent_runs
-- (source_agent_message_id)` —ni solo, ni como prefijo de otro—. Sin ellos,
-- borrar un comprobante o un mensaje obligaría a recorrer la hija entera.
--
-- ══ QUÉ NO SE INDEXA, Y POR QUÉ NO ES UN OLVIDO ════════════════════════════
--
-- No se crean `ix_menu_items_tenant`, `ix_menu_sessions_tenant` ni
-- `ix_agent_conversations_tenant`. Esas tres tablas ya reciben en la sección 5
-- un `UNIQUE (tenant_id, id)`, que es un índice btree cuya PRIMERA columna es
-- `tenant_id`: cualquier consulta que filtre por tenant lo usa. Un índice
-- adicional sobre `(tenant_id)` sería un prefijo del que ya existe — ocuparía
-- espacio y frenaría cada escritura sin acelerar una sola lectura.
--
-- Lo mismo vale para `orders`, `payment_attempts`, `payment_proofs` y
-- `agent_messages`, que además reciben abajo su índice de FK compuesta.
--
-- `webhook_events` y `menu_send_deliveries` sí llevan índice simple por
-- `(tenant_id)`: no son padre de ninguna FK compuesta, así que no tienen ningún
-- otro índice que empiece por esa columna.
--
-- ══ POR QUÉ SIN `if not exists` ════════════════════════════════════════════
--
-- Los cuarenta y seis nombres que crea esta migración se comprobaron libres
-- contra `pg_class` y `pg_constraint` antes de escribirla. Con eso comprobado,
-- `if not exists` no daría idempotencia: daría silencio ante una colisión, que
-- es justo cuando queremos que la transacción reviente. Mismo criterio que 0028.
-- ============================================================================

create index ix_order_items_tenant
  on public.order_items (tenant_id, order_id);

create index ix_order_items_tenant_menu_item
  on public.order_items (tenant_id, menu_item_id);

create index ix_order_notifications_tenant
  on public.order_notifications (tenant_id, order_id);

create index ix_orders_tenant
  on public.orders (tenant_id, menu_session_id);

create index ix_payment_attempts_tenant
  on public.payment_attempts (tenant_id, order_id);

create index ix_payment_proofs_tenant
  on public.payment_proofs (tenant_id, order_id);

create index ix_agent_messages_tenant
  on public.agent_messages (tenant_id, agent_conversation_id);

create index ix_agent_runs_tenant
  on public.agent_runs (tenant_id, agent_conversation_id);

create index ix_agent_control_events_tenant
  on public.agent_control_events (tenant_id, agent_conversation_id);

create index ix_webhook_events_tenant
  on public.webhook_events (tenant_id);

create index ix_menu_send_deliveries_tenant
  on public.menu_send_deliveries (tenant_id);

create index ix_payment_proofs_tenant_duplicate
  on public.payment_proofs (tenant_id, duplicate_of_id);

create index ix_agent_runs_tenant_response_message
  on public.agent_runs (tenant_id, response_message_id);

create index ix_agent_runs_tenant_source_message
  on public.agent_runs (tenant_id, source_agent_message_id);

commit;
