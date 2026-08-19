-- ============================================================================
-- La Fija Orders — Comprobantes de pago (0017_payment_proofs)
--
-- Una sola tabla. CERO cambios sobre tablas existentes: orders, agent_*,
-- order_notifications, menu_send_deliveries y el resto quedan intactas.
-- Sin seed y sin backfill.
--
-- ── Por qué existe ──────────────────────────────────────────────────────────
--
-- Cuando un cliente con un pedido QR abierto manda una foto o un PDF, el
-- sistema tiene que quedarse con el hecho: qué llegó, de quién, a qué pedido
-- corresponde y qué se pudo leer de él. Esta tabla es la FUENTE ESTRUCTURADA
-- DE VERDAD de todo eso.
--
-- Los BYTES no viven aquí. Van a Cloudflare R2 privado, y aquí solo se guarda
-- su dirección (`storage_key`). Postgres no almacena binarios en este proyecto.
--
-- ── La autoridad del pago sigue siendo humana ───────────────────────────────
--
-- Las columnas `analysis_*` y `detected_*` son ASISTENCIA: lo que un modelo
-- creyó leer en el archivo. No aprueban nada. `review_status` es lo único que
-- dice si una persona aceptó el pago, y solo lo escribe el dashboard.
--
-- Un análisis que diga `not_payment_proof` NO borra ni oculta el archivo: si
-- llegó dentro de un contexto QR válido, se conserva y lo juzga una persona.
-- La IA no tiene autoridad para destruir evidencia.
--
-- ── Tres protecciones distintas que conviene no confundir ───────────────────
--
--  1. IDEMPOTENCIA TÉCNICA — `source_message_id` UNIQUE. Una reentrega del
--     mismo WAMID jamás produce una segunda fila, un segundo objeto en R2 ni
--     un segundo acuse al cliente.
--  2. CAPTURA CRASH-SAFE — la fila se inserta ANTES de tocar la red, para que
--     el UNIQUE sea el claim. Pero entonces "existe la fila" y "el archivo
--     está a salvo" dejan de ser lo mismo, y confundirlos perdería el archivo
--     para siempre: una reentrega vería el duplicado y lo daría por hecho.
--     Por eso hay un `capture_status` SEPARADO del análisis. Ver su bloque.
--  3. RECONOCIMIENTO DE ARCHIVO — `media_sha256` permite ver que dos filas
--     traen el mismo archivo. NUNCA deduplica. Se observó en Production el
--     19-08-2026: el mismo PDF enviado dos veces dio el MISMO sha256 con
--     `media_id` y WAMID distintos. Mandar dos veces el comprobante es algo
--     que la gente hace, y son dos mensajes.
--
-- ── Esta migración FALLA FUERTE, y es a propósito ───────────────────────────
--
-- Sin `if not exists` en ninguna parte. Es one-shot: si al ejecutarla ya
-- existiera `payment_proofs`, un índice o el trigger, la transacción aborta y
-- no se aplica nada.
--
-- La alternativa —`create table if not exists`— sería idempotencia APARENTE y
-- peor que ninguna: con todas las constraints declaradas EN LÍNEA dentro del
-- CREATE TABLE, encontrar la tabla ya creada saltaría el bloque entero. Una
-- tabla con schema distinto (drift, o una aplicación parcial anterior) se
-- daría por buena en silencio y ningún ADD CONSTRAINT posterior la repararía,
-- porque no hay ninguno. Un error ruidoso es información; un `skip` silencioso
-- es una mentira que se descubre en 5D.5.
--
-- NO ejecutar automáticamente. Aplicar MANUALMENTE en el SQL Editor después de
-- 0001 + … + 0016. Postgres / Supabase. Atómica.
-- ============================================================================

begin;

create table public.payment_proofs (
  id                  uuid        primary key default gen_random_uuid(),

  -- ── Identidad y origen ────────────────────────────────────────────────────

  -- Identidad durable del cliente: dígitos normalizados, mismo formato que
  -- `agent_conversations.customer_phone`. Comparar formatos distintos sería no
  -- comparar.
  customer_phone      text        not null,

  -- WAMID REAL del mensaje entrante que trajo el archivo. Sin WAMID no hay
  -- claim, y sin claim no se captura nada.
  source_message_id   text        not null,

  -- ── Asociación al pedido ──────────────────────────────────────────────────

  -- NULLABLE a propósito: un comprobante que no se puede adjudicar con
  -- certeza se guarda SIN pedido antes que adjudicarlo al que parezca.
  --
  -- `on delete restrict` y no `cascade`: order_items y order_notifications sí
  -- cascadean porque son detalle del pedido, pero un comprobante de pago es
  -- EVIDENCIA. Borrar un pedido no puede llevarse por delante la constancia de
  -- que alguien pagó. Hoy ningún código borra pedidos, así que la restricción
  -- no bloquea nada existente: solo impide que un borrado futuro lo haga en
  -- silencio. Y `set null` sería peor todavía — dispararía un UPDATE que
  -- violaría `match_coherence` y fallaría con un error que no explica nada.
  order_id            uuid        references public.orders (id) on delete restrict,

  -- Cómo se decidió la asociación. Es auditoría, no adorno: permite responder
  -- "¿por qué este comprobante quedó en este pedido?" sin reconstruir nada.
  --
  --   reply_to_qr            el cliente RESPONDIÓ citando el mensaje del QR.
  --                          Vínculo exacto, confirmado en Production el
  --                          19-08-2026: message.context.id coincide con
  --                          order_notifications.external_message_id.
  --   single_open_qr_order   sin vínculo exacto, pero había exactamente UN
  --                          pedido QR abierto para ese teléfono.
  --   ambiguous              había dos o más. NO se elige ninguno.
  match_method        text        not null,

  -- Cuántos pedidos QR abiertos había cuando se decidió. Es lo que hace
  -- comprobable que `ambiguous` no fue un capricho.
  candidate_count     integer     not null default 0,

  -- WAMID del mensaje del QR que el cliente citó, cuando lo hubo. Es la
  -- evidencia del vínculo exacto. Un WAMID no es un secreto —ya viven en
  -- order_notifications y agent_messages—, pero no sale nunca al dashboard.
  context_message_id  text,

  -- ── Facts durables del archivo ────────────────────────────────────────────
  -- Lo que se sabe del archivo con independencia de que sus bytes sigan
  -- existiendo. Sobreviven a la expiración de R2.

  -- Nuestra clasificación, no el MIME: 'image' o 'document'.
  content_type        text        not null,

  -- Identificador de media del proveedor. Cambia en cada mensaje, incluso con
  -- el mismo archivo.
  media_id            text,
  -- Para RECONOCER, jamás para deduplicar. Ver la cabecera.
  media_sha256        text,
  media_mime_type     text,
  -- Tamaño en bytes. Además de dato del archivo, es la base para medir consumo
  -- de almacenamiento: SUM(media_byte_size) por namespace y mes. Se conserva
  -- aunque el objeto expire, así que el histórico de consumo no se pierde.
  media_byte_size     integer,
  media_filename      text,

  -- ── Captura del archivo (Kapso → R2) ──────────────────────────────────────
  --
  -- EL PROBLEMA QUE RESUELVE
  --
  -- El claim tiene que ocurrir ANTES del efecto: si se descargara y subiera
  -- primero y se insertara después, dos ejecuciones concurrentes subirían dos
  -- objetos antes de que el UNIQUE dijera nada. Así que la fila se inserta
  -- primero, y `source_message_id` UNIQUE es el claim.
  --
  -- Pero eso crea el hueco inverso: si el proceso muere entre el INSERT y R2,
  -- queda una fila sin archivo. Una reentrega del mismo WAMID chocaría con el
  -- UNIQUE, y si el código leyera ese choque como "ya procesado", el archivo se
  -- perdería para siempre. `capture_status` es lo que hace esa distinción:
  --
  --   capturing  hay claim, NO hay archivo. Alguien lo está intentando, o
  --              murió intentándolo.
  --   stored     el objeto está en R2 y sus campos `storage_*` lo dicen.
  --   failed     no se pudo, y `capture_error_code` dice por qué.
  --
  -- POR QUÉ NO HAY UN SEGUNDO WORKER NI UN SEGUNDO CALENDARIO
  --
  -- El reintento ya existe: `webhook_events` (0016) reclama con LEASE, cuenta
  -- intentos y vuelve a entregar el evento entero. Un `processing` vencido allí
  -- ES trabajo abandonado por definición, así que la reparación de una captura
  -- a medias es, sencillamente, que el evento se vuelva a procesar. Añadir aquí
  -- un `capture_next_attempt_at` sería un segundo planificador para el mismo
  -- trabajo.
  --
  -- Lo único que esta tabla necesita aportar es poder responder, cuando llega
  -- ese reintento: ¿ya está el archivo? ¿lo está intentando alguien vivo?
  --
  -- POR QUÉ NO HAY `capture_claim_token`
  --
  -- Un token protege contra que dos escritores pisen el resultado del otro. Ese
  -- riesgo aquí no existe, porque la object key es DETERMINÍSTICA a partir de
  -- la propia fila: dos ejecuciones suben los mismos bytes a la misma clave y
  -- escriben los mismos valores. No hay resultado que pisar.
  --
  -- POR QUÉ LOS REINTENTOS SON POCOS, Y ES HONESTO
  --
  -- Las URLs de Kapso caducan. Reintentar la captura dos días después no falla
  -- por mala suerte: falla siempre. Por eso `capture_max_attempts` es pequeño y
  -- un `failed` agotado es de verdad terminal — a partir de ahí el camino es
  -- humano (el archivo sigue en el WhatsApp del negocio), no automático.

  capture_status        text        not null default 'capturing',
  -- Código corto y saneado. Un `failed` sin motivo no se puede diagnosticar.
  capture_error_code    text,
  -- Nace en 1: la fila la crea quien va a hacer el trabajo, así que el primer
  -- intento ya está en curso cuando existe la fila.
  --
  -- ADEMÁS DE CONTAR, ES EL TOKEN DE FENCING.
  --
  -- Cada reclamo lo incrementa, y nada lo decrementa ni lo reinicia jamás. Al
  -- ser estrictamente monótono, un valor NUNCA se repite en esta fila: por eso
  -- sirve como versión durable del claim y por eso el problema ABA no existe
  -- aquí.
  --
  -- Todo cierre de captura —éxito o fallo— va con `WHERE capture_status =
  -- 'capturing' AND capture_attempt_count = <el mío>`. Un escritor rezagado,
  -- cuyo lease venció y al que otro proceso ya relevó, encuentra el contador
  -- movido, actualiza 0 filas y no puede pisar el resultado más nuevo.
  --
  -- Es también la razón por la que NO hay `capture_claim_token`: un UUID no
  -- aportaría ninguna información que este contador no lleve ya.
  capture_attempt_count integer     not null default 1,
  capture_max_attempts  integer     not null default 3,
  -- Desde cuándo se está intentando. Es lo que permite distinguir "alguien vivo
  -- lo está haciendo" de "murió a medias" cuando dos entregas DISTINTAS de
  -- Kapso traen el mismo WAMID. El umbral de abandono es política (TypeScript).
  capture_claimed_at    timestamptz,

  -- ── Almacenamiento (Cloudflare R2 privado) ────────────────────────────────
  --
  -- Semántica NEUTRAL: `storage_provider` existe para que cambiar de proveedor
  -- no exija reinterpretar una columna llamada como el proveedor de hoy.
  --
  -- AQUÍ NO ENTRA NINGUNA URL. Ni firmada, ni pública, ni temporal. Ni el
  -- hostname, ni un token, ni base64. Solo la clave del objeto. Las URLs de
  -- Kapso (document.url, document.link, kapso.media_url, media_data.url) son
  -- credenciales de acceso al archivo de un cliente y no se persisten jamás.
  storage_provider    text,
  -- Namespace de almacenamiento REALMENTE usado. No es un tenant_id: es la
  -- primera parte de la clave, desnormalizada para poder agrupar consumo sin
  -- parsear cadenas. Se alimenta desde configuración del negocio; nunca
  -- "la-fija" incrustado en el módulo reutilizable.
  storage_namespace   text,
  -- Solo la object key: `<namespace>/<yyyy>/<mm>/<id>.<ext>`.
  --
  -- DETERMINÍSTICA, y de ahí sale la seguridad ante crashes: se deriva SOLO de
  -- datos durables de esta fila —`storage_namespace`, el año y mes de
  -- `created_at`, el `id` y la extensión de `media_mime_type`—, nunca de `now()`
  -- ni de un UUID nuevo por intento.
  --
  -- Consecuencia: si el proceso murió DESPUÉS de subir el objeto pero antes de
  -- marcar la fila, el reintento calcula la MISMA clave y sube encima. Mismo
  -- objeto, mismos bytes, cero basura acumulada. Con una clave nueva por
  -- intento, cada crash dejaría un huérfano.
  --
  -- El mes sale de `created_at` y no de la fecha del reintento: si no, un
  -- reintento al otro lado de un cambio de mes escribiría en otra ruta y
  -- dejaría el objeto anterior suelto.
  --
  -- La ruta NO lleva order_id a propósito. Un comprobante `ambiguous` no tiene
  -- pedido —y es justo el que más revisión necesita—, así que esa ruta no
  -- existiría para él. Y si una persona resolviera la ambigüedad después,
  -- habría que MOVER el objeto para reflejar un cambio de estado. La
  -- asociación vive en esta tabla; la clave solo direcciona el archivo.
  storage_key         text,
  storage_stored_at   timestamptz,
  -- ESTIMACIÓN para la UI. Se calcula al almacenar (stored_at + retención) y
  -- sirve para que el dashboard pueda explicar por qué un archivo ya no está.
  --
  -- NO ES AUTORIDAD DE BORRADO. Quien borra es la Lifecycle Rule de Cloudflare
  -- R2. No existe ni debe existir un cron propio de purga: dos autoridades
  -- sobre el mismo borrado es una de más.
  --
  -- CONSECUENCIA PARA QUIEN LEA EL ARCHIVO: el endpoint del dashboard tiene
  -- que manejar "objeto no encontrado" SIEMPRE, diga lo que diga esta columna.
  -- Puede quedarse corta (R2 borra antes) o larga (la regla cambió), así que
  -- no se puede usar para decidir si merece la pena intentar la lectura.
  storage_expires_at  timestamptz,

  -- ── Análisis automático (asistencia, nunca autoridad) ─────────────────────
  --
  -- ESTADOS Y REINTENTOS
  --
  --   blocked     NO hay archivo que analizar. Es el estado INICIAL: la fila
  --               nace para reclamar el WAMID, antes de que el objeto exista.
  --               Solo se sale de aquí cuando la captura queda `stored`.
  --   pending     disponible para el primer análisis.
  --   processing  reclamado ahora mismo por un worker.
  --   completed   terminal con éxito.
  --   failed      falló. Y aquí `analysis_next_attempt_at` decide qué es:
  --                 · NOT NULL → reintentable, aún no agotó los intentos.
  --                 · NULL     → TERMINAL. No se vuelve a reclamar solo.
  --
  -- El worker (5D.7) solo puede reclamar cuando:
  --
  --   analysis_status = 'pending'
  --   O ( analysis_status = 'failed'
  --       and analysis_next_attempt_at <= now()
  --       and analysis_attempt_count   <  analysis_max_attempts )
  --
  -- Y NO hace falta que ese worker compruebe además si hay archivo: la
  -- constraint `analysis_requires_captured_file` garantiza que salir de
  -- `blocked` es imposible sin `capture_status='stored'`. El worker no puede
  -- descubrir una fila sin bytes ni equivocándose.
  --
  -- Sin `analysis_next_attempt_at` y `analysis_max_attempts`, un comprobante
  -- que falle siempre volvería a analizarse en cada tick del cron y gastaría
  -- una llamada a OpenAI cada minuto, para siempre. El tope vive en la FILA y
  -- no en el código para que sea auditable y ajustable caso a caso.
  --
  -- `analysis_attempt_count` se incrementa AL RECLAMAR, no al fallar: si el
  -- proceso muere a mitad, el intento ya está contado y no puede convertirse
  -- en un bucle. La recuperación de un `processing` colgado es problema de
  -- 5D.7, no de este schema.

  -- Nace `blocked`, no `pending`: cuando se crea la fila todavía no hay bytes,
  -- y decir `pending` sería prometer un trabajo que no se puede hacer.
  analysis_status         text        not null default 'blocked',
  analysis_classification text,
  -- 0.00 a 1.00.
  analysis_confidence     numeric(3,2),
  -- Código corto y saneado, mismo formato que el resto del proyecto. Nunca el
  -- cuerpo de una respuesta, ni el prompt, ni la clave.
  analysis_error_code     text,
  -- Reclamo atómico del worker: sin él, dos ticks analizan la misma fila y se
  -- paga dos veces al modelo.
  analysis_claim_token    uuid,
  analysis_claimed_at     timestamptz,
  analysis_attempt_count  integer     not null default 0,
  analysis_max_attempts   integer     not null default 3,
  -- Cuándo vuelve a estar disponible. Solo tiene sentido en `failed`, y su
  -- ausencia allí ES la marca de fallo terminal.
  analysis_next_attempt_at timestamptz,
  analysis_completed_at   timestamptz,

  -- ── Lo que el modelo dijo ver ─────────────────────────────────────────────
  -- Todo NULLABLE: si un campo no se puede leer, se guarda NULL. Nunca se
  -- inventa un valor para rellenar.

  -- El monto ya normalizado a número.
  detected_amount              numeric(12,2),
  -- El monto TAL COMO SE VE en el comprobante, sin normalizar.
  --
  -- Existe por un motivo concreto y local: en Bolivia se escribe "Bs 1.234,50"
  -- —punto de miles, coma decimal—, y un modelo con convención anglosajona
  -- puede devolver 1.234. Sin el crudo, el dashboard mostraría "Bs 1.23" y una
  -- discrepancia inexplicable; con él, quien revisa ve en un segundo qué pasó.
  detected_amount_raw          text,
  detected_currency            text,
  detected_bank                text,
  detected_destination_account text,
  detected_reference           text,
  -- Texto, no `date`: la fecha impresa en un comprobante puede ser ambigua
  -- (04/08 sin año, sin zona, en cualquier orden). Convertirla a `date` sería
  -- decidir por el que revisa. Se guarda lo que se leyó.
  detected_payment_date        text,
  detected_payer_name          text,

  -- ¿El monto detectado coincide con el total del pedido?
  --
  -- Lo calcula EXCLUSIVAMENTE el backend comparando `detected_amount` con
  -- `orders.total_amount`. El modelo nunca lo reporta: la aritmética que toca
  -- dinero no se delega. NULL = no se pudo comparar (sin monto leído, o
  -- comprobante sin pedido asociado).
  amount_matches_order         boolean,

  -- ── Revisión humana ───────────────────────────────────────────────────────
  -- La ÚNICA autoridad sobre el pago. Solo la escribe el dashboard.

  review_status       text        not null default 'pending_review',
  reviewed_at         timestamptz,
  -- Nota opcional de quien revisó. No hay identidad de usuario en el
  -- dashboard (contraseña compartida), así que no se registra "quién": sería
  -- un campo que miente.
  review_notes        text,

  -- ── Tiempos ───────────────────────────────────────────────────────────────

  -- Instante del PROVEEDOR (cuándo lo mandó el cliente), no cuándo lo
  -- procesamos: es lo que ve el que revisa.
  received_at         timestamptz not null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),

  -- ══ Idempotencia ══════════════════════════════════════════════════════════
  -- La barrera entera de esta tabla. Genera su propio índice único.
  constraint payment_proofs_source_message_id_unique
    unique (source_message_id),

  -- ══ Higiene de identificadores ════════════════════════════════════════════
  constraint payment_proofs_customer_phone_format
    check (customer_phone ~ '^[0-9]{8,15}$'),
  constraint payment_proofs_source_message_id_not_empty
    check (btrim(source_message_id) <> ''),
  constraint payment_proofs_context_message_id_not_empty
    check (context_message_id is null or btrim(context_message_id) <> ''),

  -- ══ Dominios cerrados ═════════════════════════════════════════════════════
  -- Estructura en SQL; política (qué MIME se aceptan, cuánto backoff, qué
  -- ventana) en TypeScript, donde puede cambiar sin migración.
  constraint payment_proofs_match_method_check
    check (match_method in ('reply_to_qr', 'single_open_qr_order', 'ambiguous')),

  constraint payment_proofs_content_type_check
    check (content_type in ('image', 'document')),

  constraint payment_proofs_storage_provider_check
    check (storage_provider is null or storage_provider in ('r2')),

  constraint payment_proofs_capture_status_check
    check (capture_status in ('capturing', 'stored', 'failed')),

  constraint payment_proofs_analysis_status_check
    check (analysis_status in ('blocked', 'pending', 'processing', 'completed', 'failed')),

  constraint payment_proofs_analysis_classification_check
    check (analysis_classification is null
           or analysis_classification in ('payment_proof', 'uncertain', 'not_payment_proof')),

  constraint payment_proofs_review_status_check
    check (review_status in ('pending_review', 'accepted', 'rejected')),

  -- ══ Adjudicación ══════════════════════════════════════════════════════════
  --
  -- LA REGLA DE NEGOCIO CENTRAL, escrita como invariante de base y no como
  -- promesa del TypeScript: un comprobante ambiguo NO puede tener pedido.
  --
  -- Si alguien algún día "mejora" la policy para elegir el más reciente entre
  -- varios candidatos, el INSERT falla aquí. Es la diferencia entre una regla
  -- que se cumple y una que se recuerda.
  constraint payment_proofs_match_coherence check (
    (
      match_method in ('reply_to_qr', 'single_open_qr_order')
      and order_id is not null
      and candidate_count >= 1
    )
    or (
      match_method = 'ambiguous'
      and order_id is null
      and candidate_count >= 2
    )
  ),

  constraint payment_proofs_candidate_count_check
    check (candidate_count >= 0),

  -- ══ Facts del archivo ═════════════════════════════════════════════════════
  constraint payment_proofs_media_id_not_empty
    check (media_id is null or btrim(media_id) <> ''),
  constraint payment_proofs_media_sha256_format
    check (media_sha256 is null or media_sha256 ~ '^[A-Za-z0-9+/=_-]{16,128}$'),
  -- Forma de un MIME, no lista blanca: qué MIME se aceptan es política.
  constraint payment_proofs_media_mime_type_format
    check (media_mime_type is null or media_mime_type ~ '^[a-z]+/[a-z0-9.+-]+$'),
  constraint payment_proofs_media_byte_size_check
    check (media_byte_size is null or media_byte_size >= 0),
  constraint payment_proofs_media_filename_sane
    check (media_filename is null
           or (btrim(media_filename) <> '' and length(media_filename) <= 255)),

  -- ══ Captura ═══════════════════════════════════════════════════════════════
  -- Solo `capturing` tiene intento en curso; en cualquier otro estado no hay
  -- nada vivo que fechar.
  constraint payment_proofs_capture_claim_coherence
    check ((capture_status = 'capturing') = (capture_claimed_at is not null)),

  -- Una captura fallida dice POR QUÉ.
  constraint payment_proofs_capture_failed_coherence
    check (capture_status <> 'failed' or capture_error_code is not null),

  constraint payment_proofs_capture_attempt_count_check
    check (capture_attempt_count >= 0),
  constraint payment_proofs_capture_max_attempts_check
    check (capture_max_attempts >= 1),

  -- El contador NO puede desbordar su tope.
  --
  -- Es un invariante real del algoritmo, no una precaución: el reclamo solo
  -- ocurre con `capture_attempt_count < capture_max_attempts`, así que el
  -- último incremento legítimo deja el contador EXACTAMENTE en el tope. Si
  -- alguna vez lo superara, sería porque un reclamo se saltó su guarda — y eso
  -- debe fallar de forma ruidosa, no dejar una fila con 50 intentos sobre un
  -- máximo de 3 gastando red en cada reentrega.
  --
  -- Efecto secundario conocido y aceptado: bajar `capture_max_attempts` por
  -- debajo de intentos ya consumidos queda rechazado. Es correcto — la fila
  -- registra que esos intentos ocurrieron, y un tope que los contradiga sería
  -- falso.
  constraint payment_proofs_capture_attempts_within_max
    check (capture_attempt_count <= capture_max_attempts),

  -- ══ Almacenamiento ════════════════════════════════════════════════════════
  --
  -- LA CONSTRAINT QUE ATA LA CAPTURA A SUS BYTES, en los dos sentidos.
  --
  -- `stored` EXIGE los cuatro campos: nunca puede haber una fila que se declare
  -- capturada con `storage_key` NULL. Y cualquier otro estado los exige NULL:
  -- una fila `capturing` no puede arrastrar la dirección de un objeto que
  -- todavía no se confirmó, porque el dashboard la leería como disponible.
  --
  -- Efecto práctico: la transición de captura es ATÓMICA por construcción. El
  -- UPDATE que marca `stored` tiene que escribir los cuatro campos —y el
  -- `analysis_status`— en la MISMA sentencia, o la fila no pasa. No hay forma
  -- de dejar un estado intermedio ni queriendo.
  constraint payment_proofs_capture_storage_coherence check (
    (capture_status = 'stored'
     and storage_provider is not null and storage_namespace is not null
     and storage_key is not null and storage_stored_at is not null)
    or
    (capture_status <> 'stored'
     and storage_provider is null and storage_namespace is null
     and storage_key is null and storage_stored_at is null)
  ),

  -- `storage_key` es una object key y nada más. Estas tres comprobaciones
  -- hacen IMPOSIBLE guardar aquí una URL o una ruta con salto de directorio,
  -- en vez de confiar en que nadie lo haga.
  constraint payment_proofs_storage_key_is_not_a_url
    check (storage_key is null or strpos(storage_key, '://') = 0),
  constraint payment_proofs_storage_key_no_traversal
    check (storage_key is null or strpos(storage_key, '..') = 0),
  constraint payment_proofs_storage_key_format
    check (storage_key is null
           or storage_key ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$'),

  -- La clave EMPIEZA por su namespace. Es lo que mantiene honesta la columna
  -- desnormalizada: no puede decir un namespace y guardar en otro.
  --
  -- El formato del namespace excluye `%` y `_`, que es justo lo que hace
  -- seguro este LIKE: sin esa restricción, un namespace con comodines
  -- convertiría la comprobación en un colador.
  constraint payment_proofs_storage_key_under_namespace
    check (storage_key is null
           or storage_namespace is null
           or storage_key like storage_namespace || '/%'),

  constraint payment_proofs_storage_namespace_format
    check (storage_namespace is null
           or storage_namespace ~ '^[a-z0-9][a-z0-9-]{0,62}$'),

  -- La clave TERMINA con el id de esta fila. Es lo que hace estructuralmente
  -- imposible que un proof apunte —o escriba— sobre el objeto de otro: dos
  -- filas distintas tienen ids distintos, así que jamás comparten clave.
  --
  -- También obliga a la disciplina que hace seguro el reintento: la clave se
  -- deriva de la fila, no se inventa. Un UUID nuevo por intento no pasaría.
  --
  -- Exige extensión (el `.` final). Si el MIME fuera desconocido, la política
  -- debe poner una explícita (`.bin`) en vez de dejar la clave sin sufijo.
  constraint payment_proofs_storage_key_belongs_to_proof
    check (storage_key is null or storage_key like '%/' || id::text || '.%'),

  -- Informativa, pero coherente: no se puede expirar antes de guardarse.
  constraint payment_proofs_storage_expiry_after_stored
    check (storage_expires_at is null
           or (storage_stored_at is not null and storage_expires_at > storage_stored_at)),

  -- ══ Análisis ══════════════════════════════════════════════════════════════
  --
  -- LA PUERTA. Salir de `blocked` es imposible sin archivo asegurado.
  --
  -- Se eligió un estado explícito (`blocked`) en vez de dejar `pending` como
  -- inicial y confiar en que la consulta del worker filtre bien: con `pending`,
  -- ese valor significaría dos cosas —"en cola" y "nunca se podrá analizar"— y
  -- una captura fallida se quedaría para siempre anunciando un trabajo
  -- imposible. `blocked` dice lo que pasa.
  --
  -- Y la semántica clara se acompaña de la garantía estructural: esta constraint
  -- hace que la consulta del worker no PUEDA descubrir una fila sin bytes,
  -- aunque su WHERE se escriba mal. Por eso el índice de descubrimiento puede
  -- filtrar solo por `analysis_status` y seguir siendo correcto.
  constraint payment_proofs_analysis_requires_captured_file
    check (analysis_status = 'blocked' or capture_status = 'stored'),

  -- Solo 'processing' está reclamada; cualquier otro estado no tiene claim.
  constraint payment_proofs_analysis_claim_coherence check (
    (analysis_status <> 'processing'
       and analysis_claim_token is null and analysis_claimed_at is null)
    or
    (analysis_status = 'processing'
       and analysis_claim_token is not null and analysis_claimed_at is not null)
  ),

  -- Un análisis 'completed' tiene veredicto y fecha. Sin eso no está completo,
  -- por mucho que lo diga la columna.
  constraint payment_proofs_analysis_completed_coherence check (
    analysis_status <> 'completed'
    or (analysis_classification is not null and analysis_completed_at is not null)
  ),

  -- Un 'failed' dice POR QUÉ. Un fallo sin motivo no se puede diagnosticar.
  constraint payment_proofs_analysis_failed_coherence check (
    analysis_status <> 'failed' or analysis_error_code is not null
  ),

  -- Una cita de reintento SOLO tiene sentido en 'failed'. Impide que un
  -- 'pending' arrastre una fecha vieja o que un 'completed' parezca pendiente.
  constraint payment_proofs_analysis_next_attempt_only_failed check (
    analysis_next_attempt_at is null or analysis_status = 'failed'
  ),

  -- EL FRENO. Agotados los intentos, no puede haber siguiente.
  --
  -- Es lo que hace que "fallo terminal" sea un estado imposible de falsificar
  -- en vez de una convención del worker: aunque alguien programara otro
  -- reintento por error, la fila no lo admite.
  constraint payment_proofs_analysis_retry_exhausted check (
    analysis_attempt_count < analysis_max_attempts
    or analysis_next_attempt_at is null
  ),

  constraint payment_proofs_analysis_confidence_range
    check (analysis_confidence is null
           or (analysis_confidence >= 0 and analysis_confidence <= 1)),

  constraint payment_proofs_analysis_error_code_format
    check (analysis_error_code is null
           or analysis_error_code ~ '^[A-Za-z0-9._:-]{1,64}$'),

  constraint payment_proofs_analysis_attempt_count_check
    check (analysis_attempt_count >= 0),

  constraint payment_proofs_analysis_max_attempts_check
    check (analysis_max_attempts >= 1),

  -- El mismo tope que en la captura, y por el mismo motivo: el worker reclama
  -- con `analysis_attempt_count < analysis_max_attempts`, así que superarlo
  -- solo puede venir de una guarda olvidada. Aquí el precio de no detectarlo
  -- sería una llamada a OpenAI por tick, indefinidamente.
  constraint payment_proofs_analysis_attempts_within_max
    check (analysis_attempt_count <= analysis_max_attempts),

  -- ══ Campos detectados ═════════════════════════════════════════════════════
  --
  -- Topes GENEROSOS, a propósito. No son validación: son un tope de daño por
  -- si un modelo decide escribir un párrafo donde iba un nombre de banco. El
  -- runner recorta antes de insertar, así que estos CHECK son la red de
  -- seguridad y no el filo que corta.
  constraint payment_proofs_detected_amount_check
    check (detected_amount is null or detected_amount >= 0),
  constraint payment_proofs_detected_amount_raw_sane
    check (detected_amount_raw is null
           or (btrim(detected_amount_raw) <> '' and length(detected_amount_raw) <= 64)),
  constraint payment_proofs_detected_currency_sane
    check (detected_currency is null
           or (btrim(detected_currency) <> '' and length(detected_currency) <= 16)),
  constraint payment_proofs_detected_bank_sane
    check (detected_bank is null
           or (btrim(detected_bank) <> '' and length(detected_bank) <= 200)),
  constraint payment_proofs_detected_account_sane
    check (detected_destination_account is null
           or (btrim(detected_destination_account) <> ''
               and length(detected_destination_account) <= 200)),
  constraint payment_proofs_detected_reference_sane
    check (detected_reference is null
           or (btrim(detected_reference) <> '' and length(detected_reference) <= 200)),
  constraint payment_proofs_detected_payment_date_sane
    check (detected_payment_date is null
           or (btrim(detected_payment_date) <> '' and length(detected_payment_date) <= 100)),
  constraint payment_proofs_detected_payer_name_sane
    check (detected_payer_name is null
           or (btrim(detected_payer_name) <> '' and length(detected_payer_name) <= 200)),

  -- ══ Revisión ══════════════════════════════════════════════════════════════
  -- Pendiente ⟺ sin fecha de revisión. Resuelto ⟺ con fecha. No hay estado
  -- intermedio en el que alguien haya decidido y no conste cuándo.
  constraint payment_proofs_review_coherence
    check ((review_status = 'pending_review') = (reviewed_at is null)),

  constraint payment_proofs_review_notes_sane
    check (review_notes is null
           or (btrim(review_notes) <> '' and length(review_notes) <= 1000)),

  -- ══ Cordura temporal ══════════════════════════════════════════════════════
  -- Mismo criterio que `agent_messages`: un timestamp basura del proveedor no
  -- puede envenenar el orden de la bandeja.
  constraint payment_proofs_received_at_range check (
    received_at >= timestamptz '2000-01-01T00:00:00Z'
    and received_at < timestamptz '2100-01-01T00:00:00Z'
  )
);


-- ── Índices ─────────────────────────────────────────────────────────────────

-- DESCUBRIMIENTO DEL WORKER — dos índices parciales, no uno compuesto.
--
-- Son dos consultas distintas y cada índice contiene EXACTAMENTE las filas de
-- la suya. Un índice único sobre `analysis_status in ('pending','failed')`
-- acabaría lleno de fallos terminales que nunca se van a reclamar, y crecería
-- con el histórico de lo que ya no se puede hacer.
--
-- Ningún predicado usa `now()`: no es inmutable y Postgres lo rechazaría. El
-- tiempo se compara en el WHERE de la consulta, no en la definición del índice.

-- 1) Primer análisis.
create index ix_payment_proofs_analysis_pending
  on public.payment_proofs (created_at)
  where analysis_status = 'pending';

-- 2) Reintentos VIVOS. Los fallos terminales salen solos del índice: al agotar
--    los intentos, `analysis_next_attempt_at` queda NULL y la fila deja de
--    cumplir el predicado. El índice se poda solo.
create index ix_payment_proofs_analysis_retry
  on public.payment_proofs (analysis_next_attempt_at)
  where analysis_status = 'failed' and analysis_next_attempt_at is not null;

-- CAPTURAS EN CURSO. Índice diminuto por construcción —solo lo que está
-- volando ahora mismo— y no implica un worker nuevo: es para diagnóstico y para
-- que un futuro camino de reparación pueda encontrar lo abandonado sin recorrer
-- la tabla entera.
create index ix_payment_proofs_capture_in_flight
  on public.payment_proofs (capture_claimed_at)
  where capture_status = 'capturing';

-- Bloque MULTIMEDIA del detalle y estado de pago derivado en la lista.
create index ix_payment_proofs_order
  on public.payment_proofs (order_id, received_at desc)
  where order_id is not null;

-- Bandeja "Comprobantes sin asignar". Ningún archivo persistido puede quedar
-- operacionalmente invisible, y este índice es lo que hace barata esa vista.
create index ix_payment_proofs_unassigned
  on public.payment_proofs (received_at desc)
  where order_id is null;

-- Historial por cliente y base para medir consumo por periodo.
create index ix_payment_proofs_customer
  on public.payment_proofs (customer_phone, received_at desc);


-- ── updated_at automático (trigger genérico de 0001; NO se redefine) ────────
-- Sin `drop trigger if exists`: la tabla acaba de crearse en esta misma
-- transacción, así que el trigger no puede existir. Si existiera, querríamos
-- enterarnos.

create trigger trg_payment_proofs_updated_at
  before update on public.payment_proofs
  for each row execute function public.set_updated_at();


-- ── RLS ─────────────────────────────────────────────────────────────────────
-- Sin políticas: nadie llega por PostgREST. El backend usa `service_role`, que
-- las omite por diseño. Aquí hay teléfonos, montos y nombres de pagadores:
-- ninguna lectura anónima tiene sentido.

alter table public.payment_proofs enable row level security;


-- ── Privilegios ─────────────────────────────────────────────────────────────
-- Mismo criterio que 0014 y 0015: revoke explícito antes del grant, porque los
-- roles de Supabase traen privilegios por defecto sobre tablas nuevas.
--
-- SIN `delete`, y es deliberado: un comprobante es evidencia de que alguien
-- dice haber pagado. El archivo caduca en R2 por Lifecycle; la fila no se
-- borra. Si algún día hace falta purgar, que exija una migración y una
-- decisión, no un `.delete()` de paso.

revoke all on table public.payment_proofs from public;
revoke all on table public.payment_proofs from anon;
revoke all on table public.payment_proofs from authenticated;
revoke all on table public.payment_proofs from service_role;
grant select, insert, update on table public.payment_proofs to service_role;

commit;
