-- ============================================================================
-- Smarky Orders SaaS — provenance durable del canal (0030_channel_provenance)
--
-- Fase 2C.P1. Da a cinco raíces del dominio la capacidad de RECORDAR por qué
-- conexión de WhatsApp nacieron, para que cualquier envío posterior pueda
-- responder por el número correcto sin preguntárselo al entorno.
--
-- Estado real sobre el que se diseñó (inspeccionado, no supuesto):
--   migraciones 0001→0029 aplicadas · 0030 ausente
--   orders, payment_proofs, payment_attempts, menu_sessions,
--   agent_conversations, whatsapp_connections = 0 filas
--   tenants = 1 · locations = 0 · webhook_events = 0
--   las 8 columnas nuevas ausentes · los 23 nombres planeados libres
--   whatsapp_connections SIN unique técnica sobre (tenant_id, id)
--
-- ── EL PROBLEMA QUE RESUELVE ───────────────────────────────────────────────
--
-- Hoy el canal solo vive en sitios EFÍMEROS —el evento del webhook— o en una
-- sola tabla, `menu_sessions`. Un pedido de WhatsApp Flow nace sin
-- `menu_session_id` (0003 lo dice: «Nullable: los pedidos de WhatsApp Flow no
-- la usan»), y un comprobante de pago nunca ha guardado canal. Cuando alguien
-- decide ese pago desde el panel media hora después, no queda ni un dato que
-- diga por qué número contestar, y el transporte acaba cayendo a
-- `KAPSO_PHONE_NUMBER_ID`. Con un solo negocio eso es invisible; con dos,
-- responde a un cliente desde el número del OTRO restaurante.
--
-- ── POR QUÉ DOS COLUMNAS Y NO UNA ──────────────────────────────────────────
--
-- Responden preguntas distintas y ninguna sustituye a la otra:
--
--   whatsapp_connection_id   IDENTIDAD. Con FK de verdad, y compuesta con
--                            `tenant_id`, así que la base puede demostrar que
--                            el canal de una fila pertenece a su mismo dueño.
--                            Un texto suelto no puede demostrar nada.
--
--   channel_phone_number_id  HECHO HISTÓRICO. El número por el que de verdad
--                            entró o salió aquello. Si algún día se rota el
--                            número de una conexión, la FK seguiría apuntando
--                            a la fila correcta pero el número habría cambiado
--                            bajo los pies: un comprobante de pago de hace seis
--                            meses diría que llegó por un número que entonces
--                            no existía. Para un pedido eso sería tolerable;
--                            para EVIDENCIA de un pago, no (ver 0017, que por
--                            eso mismo usa `on delete restrict` y no `cascade`).
--
-- ── LO QUE ESTA MIGRACIÓN NO HACE ──────────────────────────────────────────
--
-- No toca el runtime ni una sola función de `public`. No modifica ninguna RPC
-- —`route_and_claim_payment_proof`, `assign_payment_proof_to_order_v2` y
-- `decide_payment_attempt` siguen exactamente igual; eso es 2C.P2—. No cambia
-- ningún UNIQUE natural (2E). No crea `locations` ni `whatsapp_connections`
-- (2C.0). No pone `NOT NULL` en nada. No define ningún `default`. Y NO HACE
-- BACKFILL: ni una sola fila cambia de contenido.
--
-- ── POR QUÉ NO HAY BACKFILL, TENIENDO PRODUCTION VACÍA ─────────────────────
--
-- Porque no hay nada que rellenar, y no me refiero a que no haya filas. Para
-- las cinco tablas el canal de origen o bien nunca se persistió (Flow), o bien
-- solo existe dentro de un `jsonb` como dato forense. Inventar el valor —el
-- único tenant, la única conexión, el número del entorno— produciría filas que
-- AFIRMAN una procedencia que nadie comprobó, y una afirmación falsa en una
-- columna de auditoría es peor que un NULL honesto. Las columnas nacen NULL y
-- las llena 2C.P2 desde el webhook, que es el único sitio donde el canal consta.
--
-- ── POR QUÉ LAS COLUMNAS NACEN NULLABLE ────────────────────────────────────
--
-- Porque hoy NINGUNA ruta de escritura aporta el canal. Poner `NOT NULL` ahora
-- no endurecería nada: rompería la primera inserción. El endurecimiento llega
-- cuando 2C.P2 haya cableado las rutas, y se decidirá tabla por tabla —hay
-- raíces legítimamente no-WhatsApp, como el checkout web—, nunca en bloque.
--
-- ── POR QUÉ FK SIMPLE **Y** COMPUESTA EN LAS CINCO ─────────────────────────
--
-- No es redundancia: cubren huecos distintos, y ninguna de las dos sola basta.
--
-- Una FK compuesta usa MATCH SIMPLE: si CUALQUIERA de sus columnas es NULL, la
-- restricción NO se comprueba. Como `tenant_id` sigue nullable en las cinco
-- tablas (0029 lo dejó así a propósito), una fila con `tenant_id` NULL y un
-- `whatsapp_connection_id` inventado pasaría la compuesta sin que nadie chiste.
-- La FK SIMPLE tapa exactamente ese hueco: el id tiene que existir SIEMPRE,
-- haya tenant o no.
--
-- Y al revés: la simple acepta cualquier conexión, incluida la de otro
-- restaurante. La COMPUESTA es la que hace imposible que la fila del tenant A
-- cuelgue de una conexión del tenant B, en cuanto ambos valores existan.
--
-- Se usa MATCH SIMPLE deliberadamente, no MATCH FULL: con MATCH FULL habría que
-- tener las dos columnas a NULL o ninguna, y con la transición en curso —filas
-- con tenant pero todavía sin canal— eso rechazaría escrituras legítimas.
--
-- ── POR QUÉ EL CHECK ATÓMICO SOLO EN TRES TABLAS ───────────────────────────
--
-- En `orders`, `payment_proofs` y `payment_attempts` las dos columnas nacen
-- juntas y describen el MISMO hecho, así que media provenance es un dato
-- corrupto: un id sin número no sabe por dónde responder, y un número sin id no
-- puede demostrar de quién es. El CHECK las ata.
--
-- En `menu_sessions` y `agent_conversations` NO se aplica, y no por descuido:
-- esas dos ya tienen su propia columna de teléfono, con semántica y nullability
-- propias y anteriores (`phone_number_id` NOT NULL en 0002;
-- `provider_phone_number_id` nullable en 0014, que lo justifica con que «el
-- historial jamás puede fallar porque el evento no traiga phone_number_id»).
-- Atarlas al nuevo id cambiaría un contrato vigente, y eso no es esta fase.
-- Por eso reciben solo el id: la identidad que les falta, no un segundo
-- snapshot del dato que ya tienen.
-- ============================================================================

begin;

-- ══ 1. CLAVE REFERENCIABLE EN EL PADRE ═════════════════════════════════════
--
-- Requisito MECÁNICO, no de modelado: PostgreSQL exige que el lado referenciado
-- de una FK esté respaldado por un UNIQUE o PK sobre EXACTAMENTE esas columnas.
-- Sin esto, cada `foreign key (tenant_id, whatsapp_connection_id)` de abajo
-- fallaría con 42830. Mismo patrón y mismo motivo que los siete unique técnicos
-- de 0029.
--
-- No añade unicidad real —`id` ya es PK, así que (tenant_id, id) no podía
-- repetirse— ni expresa ninguna regla de negocio nueva.
--
-- `uq_whatsapp_connections_phone_number_id` (0027) NO se toca: es el índice del
-- que depende la resolución inversa del tenant.
alter table public.whatsapp_connections
  add constraint whatsapp_connections_tenant_id_unique unique (tenant_id, id);

-- ══ 2. LAS OCHO COLUMNAS ═══════════════════════════════════════════════════
--
-- Todas nullable y sin default. Ver la cabecera.

-- Genera cuatro salientes posteriores: solicitud de ubicación, notificaciones
-- de pedido, aviso de cotización manual y la reconciliación contra el historial.
alter table public.orders
  add column whatsapp_connection_id  uuid;
alter table public.orders
  add column channel_phone_number_id text;

-- El canal de ESTE archivo. El acuse de recepción ya responde por el número por
-- el que llegó el comprobante; esto es lo que permite que el aviso de decisión
-- —que ocurre horas después, desde el panel— haga lo mismo.
alter table public.payment_proofs
  add column whatsapp_connection_id  uuid;
alter table public.payment_proofs
  add column channel_phone_number_id text;

-- El canal del EPISODIO que abrió el intento. Deliberadamente NO se recalcula
-- con cada comprobante posterior del mismo intento: el aviso de aceptación o
-- rechazo responde al episodio, no al último archivo que llegó.
alter table public.payment_attempts
  add column whatsapp_connection_id  uuid;
alter table public.payment_attempts
  add column channel_phone_number_id text;

-- Ya guarda `phone_number_id` (0002, NOT NULL). Recibe SOLO la identidad: es la
-- tabla de la que hoy derivan su canal los pedidos web, y darle la conexión
-- permite verificar que ese canal es del tenant que dice ser.
alter table public.menu_sessions
  add column whatsapp_connection_id uuid;

-- Ya guarda `provider_phone_number_id` (0014, nullable a propósito). Recibe
-- SOLO la identidad, y también nullable: es memoria conversacional, no una
-- tabla de decisión, y no puede empezar a rechazar escrituras.
alter table public.agent_conversations
  add column whatsapp_connection_id uuid;

-- ══ 3. GUARDAS DE FORMA ════════════════════════════════════════════════════
--
-- Snapshot no vacío: `''` y `'   '` no son un canal. Sin esto, una cadena vacía
-- pasaría el `is not null` del CHECK atómico y viajaría hasta el transporte,
-- donde `options?.phoneNumberId || cfg.phoneNumberId` la trataría como ausente
-- y caería al número del entorno — exactamente el fallo que 0030 existe para
-- hacer imposible. Mismo criterio que `check_phone_number_id_not_empty` (0002).

alter table public.orders
  add constraint orders_channel_phone_number_not_empty
  check (channel_phone_number_id is null or btrim(channel_phone_number_id) <> '');

alter table public.payment_proofs
  add constraint payment_proofs_channel_phone_number_not_empty
  check (channel_phone_number_id is null or btrim(channel_phone_number_id) <> '');

alter table public.payment_attempts
  add constraint payment_attempts_channel_phone_number_not_empty
  check (channel_phone_number_id is null or btrim(channel_phone_number_id) <> '');

-- Provenance atómica: las dos columnas o están las dos, o no está ninguna.
-- La igualdad entre los dos `is null` expresa justo eso, y es NULL-safe: `=`
-- sobre dos booleanos no nulos siempre da true o false, nunca unknown, así que
-- el CHECK no puede quedarse «sin opinión» sobre ninguna fila.

alter table public.orders
  add constraint orders_channel_provenance_atomic
  check ((whatsapp_connection_id is null) = (channel_phone_number_id is null));

alter table public.payment_proofs
  add constraint payment_proofs_channel_provenance_atomic
  check ((whatsapp_connection_id is null) = (channel_phone_number_id is null));

alter table public.payment_attempts
  add constraint payment_attempts_channel_provenance_atomic
  check ((whatsapp_connection_id is null) = (channel_phone_number_id is null));

-- ══ 4. FK SIMPLES — LA CONEXIÓN TIENE QUE EXISTIR ══════════════════════════
--
-- Se comprueban aunque `tenant_id` sea NULL, que es justo donde la compuesta no
-- llega. `on delete restrict` en las cinco: borrar una conexión que todavía
-- explica el origen de un pedido o de un comprobante dejaría filas afirmando
-- una procedencia que ya no se puede auditar. Nunca `cascade` —se llevaría por
-- delante pedidos y evidencia de pagos— ni `set null`, que borraría la mitad de
-- la provenance y violaría el CHECK atómico con un error que no explica nada.

alter table public.orders
  add constraint orders_whatsapp_connection_fk
  foreign key (whatsapp_connection_id) references public.whatsapp_connections (id)
  on delete restrict;

alter table public.payment_proofs
  add constraint payment_proofs_whatsapp_connection_fk
  foreign key (whatsapp_connection_id) references public.whatsapp_connections (id)
  on delete restrict;

alter table public.payment_attempts
  add constraint payment_attempts_whatsapp_connection_fk
  foreign key (whatsapp_connection_id) references public.whatsapp_connections (id)
  on delete restrict;

alter table public.menu_sessions
  add constraint menu_sessions_whatsapp_connection_fk
  foreign key (whatsapp_connection_id) references public.whatsapp_connections (id)
  on delete restrict;

alter table public.agent_conversations
  add constraint agent_conversations_whatsapp_connection_fk
  foreign key (whatsapp_connection_id) references public.whatsapp_connections (id)
  on delete restrict;

-- ══ 5. FK COMPUESTAS — EL CANAL TIENE QUE SER DEL MISMO DUEÑO ══════════════
--
-- El orden de las columnas importa: (tenant_id, whatsapp_connection_id) tiene
-- que corresponderse posicionalmente con (tenant_id, id) del padre. Invertir un
-- lado compilaría —los dos son uuid— y compararía el tenant contra el id.
--
-- MATCH SIMPLE (el de por defecto): inertes mientras `tenant_id` esté a NULL.
-- Se instalan igual porque el coste sobre tablas vacías es cero y porque el día
-- que 2B.2 ponga `NOT NULL` la cerradura ya está puesta, sin tener que añadir
-- constraints sobre tablas con datos en producción.

alter table public.orders
  add constraint orders_tenant_whatsapp_connection_fk
  foreign key (tenant_id, whatsapp_connection_id)
  references public.whatsapp_connections (tenant_id, id)
  on delete restrict;

alter table public.payment_proofs
  add constraint payment_proofs_tenant_whatsapp_connection_fk
  foreign key (tenant_id, whatsapp_connection_id)
  references public.whatsapp_connections (tenant_id, id)
  on delete restrict;

alter table public.payment_attempts
  add constraint payment_attempts_tenant_whatsapp_connection_fk
  foreign key (tenant_id, whatsapp_connection_id)
  references public.whatsapp_connections (tenant_id, id)
  on delete restrict;

alter table public.menu_sessions
  add constraint menu_sessions_tenant_whatsapp_connection_fk
  foreign key (tenant_id, whatsapp_connection_id)
  references public.whatsapp_connections (tenant_id, id)
  on delete restrict;

alter table public.agent_conversations
  add constraint agent_conversations_tenant_whatsapp_connection_fk
  foreign key (tenant_id, whatsapp_connection_id)
  references public.whatsapp_connections (tenant_id, id)
  on delete restrict;

-- ══ 6. ÍNDICES DEL LADO HIJO ═══════════════════════════════════════════════
--
-- PostgreSQL indexa el lado REFERENCIADO de una FK, nunca el referenciante. Sin
-- estos, borrar o actualizar una conexión obligaría a un seq scan por cada
-- tabla hija para comprobar el `restrict`.
--
-- PARCIALES `where ... is not null` a propósito: durante toda la transición la
-- inmensa mayoría de las filas tendrán NULL, y un índice completo guardaría
-- sobre todo entradas que ninguna consulta va a buscar. Verificado antes de
-- crearlos que no existe ningún índice equivalente sobre esas columnas.
--
-- Sin `if not exists`: si alguno ya existiera, la migración debe fallar y que
-- lo mire una persona, no continuar sobre una suposición.

create index ix_orders_whatsapp_connection
  on public.orders (whatsapp_connection_id)
  where whatsapp_connection_id is not null;

create index ix_payment_proofs_whatsapp_connection
  on public.payment_proofs (whatsapp_connection_id)
  where whatsapp_connection_id is not null;

create index ix_payment_attempts_whatsapp_connection
  on public.payment_attempts (whatsapp_connection_id)
  where whatsapp_connection_id is not null;

create index ix_menu_sessions_whatsapp_connection
  on public.menu_sessions (whatsapp_connection_id)
  where whatsapp_connection_id is not null;

create index ix_agent_conversations_whatsapp_connection
  on public.agent_conversations (whatsapp_connection_id)
  where whatsapp_connection_id is not null;

commit;
