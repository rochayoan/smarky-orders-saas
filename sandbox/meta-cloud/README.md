# Sandbox — WhatsApp Cloud API directa (App Review de Meta)

Entorno **aislado de Production** para construir y demostrar el MVP de Meta
Cloud API: enviar, recibir, ver conversaciones y gestionar plantillas. Plan
completo en
[`docs/SAAS_MIGRATION_PLAN.md`](../../docs/SAAS_MIGRATION_PLAN.md#pista-meta-cloud-api--app-review).

> **Nada de este directorio toca Production.** Otro proyecto de Supabase, otra
> aplicación en Dokploy, otro número de WhatsApp, otra numeración de migraciones.
> Procedimiento paso a paso: [`DEPLOY.md`](./DEPLOY.md).

## Qué hay aquí

```text
sandbox/meta-cloud/supabase/
  config.toml                         project_id smarky-meta-sandbox · puertos +1000 · sin seed
  migrations/
    20261205100000_sandbox_base.sql           set_updated_at() (= 0001 + 0028)
    20261205100100_tenant_core.sql            copia LITERAL de 0027
    20261205100200_connection_tenant_key.sql  clave (tenant_id, id) de 0030
    20261205100300_whatsapp_channel.sql       módulo de canal multiproveedor (lo nuevo)
    20261205100400_channel_ingest.sql         RPC de ingesta idempotente del webhook (F3)
    20261205100500_channel_outbound.sql       envío en tres pasos, ventana de 24 h, estados tempranos (F4)
  bootstrap/
    demo-tenant-meta-connection.sql   tenant smarky-demo + sede + conexión meta_cloud
```

**Esquema mínimo:** el sandbox **no** carga 0001–0026 ni 0028–0030. Eso es el
motor comercial (pedidos, pagos, delivery, agente). Solo carga el eje tenant
y el canal. `src/lib/channel/sandbox-schema.test.ts` comprueba que las piezas
reutilizadas siguen siendo idénticas a las de Production.

## Por qué no interfiere con Production ni con 2C.0

| Riesgo | Cómo se evita |
|---|---|
| `supabase db push` contra Production | Este es un `--workdir` propio con su propio `.temp/` y su propio enlace. El `supabase/` de la raíz sigue enlazado a Production y no ve estos archivos |
| Consumir un número de la cadena `00NN` | Las versiones son de 14 dígitos y viven fuera de `supabase/migrations/` |
| Romper las guardas de 2C.0 (exige exactamente 30 migraciones) | Nada de aquí se aplica en Production. El módulo del canal se **promueve** después de 2C.0, con el siguiente número libre (ver abajo) |
| Aplicar el bootstrap en el proyecto equivocado | Su primera guarda aborta si la base tiene `orders`, `payment_proofs`, `menu_items` o el tenant `la-fija` |
| Encender Meta en Production | El módulo solo se enciende con `META_CLOUD_ENABLED=true`, y Production no define ninguna variable `META_*` |

## Puesta en marcha (manual, cuando se apruebe ejecutarla)

> Estos pasos **no** se han ejecutado. Requieren crear recursos nuevos en
> Supabase, Dokploy y Meta. Orden y comandos exactos: [`DEPLOY.md`](./DEPLOY.md).

### 1. Supabase: proyecto nuevo, nunca el de Production

```bash
# Desde la raíz del repo. SIEMPRE con --workdir.
supabase --workdir sandbox/meta-cloud link --project-ref <REF_DEL_PROYECTO_SANDBOX>
supabase --workdir sandbox/meta-cloud db push
```

Antes de `db push`, comprueba que
`sandbox/meta-cloud/supabase/.temp/project-ref` **no** es `ifxneykzkuanlhqjfqsw`
(Production).

### 2. Bootstrap del sandbox

1. Copia `bootstrap/demo-tenant-meta-connection.sql` fuera del repositorio.
2. Sustituye `__META_PHONE_NUMBER_ID__` y `__META_WABA_ID__` en todas sus
   apariciones, también las de los comentarios. Usa el número de prueba de
   Meta o uno propio de Smarky, **nunca el de La Fija**.
3. Comprueba que no queda ninguno:
   `grep -c -E '__META_PHONE_NUMBER_ID__|__META_WABA_ID__' copia.sql` debe
   devolver `0`.
4. Aplica la copia en el SQL Editor **del proyecto sandbox** y bórrala después.

### 3. Dokploy: aplicación aparte, mismo repositorio

Procedimiento completo (Nixpacks, Node 22, dominio y HTTPS, una réplica) en
[`DEPLOY.md`](./DEPLOY.md#4-dokploy). Variables, resumen:

**Solo** en esa aplicación:

| Variable | Valor |
|---|---|
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | las del proyecto **sandbox** |
| `META_CLOUD_ENABLED` | `true` (la cadena exacta) |
| `META_APP_SECRET` | App secret de la app de Meta |
| `META_WEBHOOK_VERIFY_TOKEN` | cadena aleatoria de 24 caracteres o más que eliges tú; la misma se configura en Meta |
| `META_GRAPH_API_VERSION` | p. ej. `v24.0` |
| `META_SYSTEM_USER_TOKEN` | token del System User. La conexión lo referencia como `env:META_SYSTEM_USER_TOKEN` |
| `CHANNEL_CONSOLE_SESSION_SECRET` | cadena aleatoria de 32 caracteres o más; firma la sesión de la consola `/conversaciones` (F5). Sin ella la consola responde 404 |

**No** definas en el sandbox `KAPSO_*`, `TELEGRAM_*`, `R2_*`, `OPENAI_*` ni
`DASHBOARD_*` de Production: el MVP no las necesita.

**Nunca** definas ninguna variable `META_*` en el proyecto de Production.

### 4. Webhook en la app de Meta

- **Callback URL:** `https://<deployment-del-sandbox>/api/meta/webhook`
- **Verify token:** el mismo valor de `META_WEBHOOK_VERIFY_TOKEN`.
- **Campos:** `messages` (entrantes y estados). `message_template_status_update`
  se acepta pero no se persiste: la fuente de verdad de las plantillas es la
  Graph API.

Comportamiento de la ruta:

| Situación | Respuesta |
|---|---|
| `META_CLOUD_ENABLED` distinto de `true` (Production) | 404, sin tocar la base |
| Encendido pero incompleto | 500 y log `meta_webhook.config_error` con los nombres de variable |
| Cuerpo de más de 1 MiB | 413 |
| Sin firma, firma mal formada o inválida | 401, sin parsear ni consultar nada |
| Firmado pero no es JSON UTF-8 válido | 400 |
| Canal desconocido, de Kapso, desconectado o tenant suspendido | 200, evento descartado y contado en el log |
| Base o resolver caídos | **500**: Meta reintenta, y el reintento no duplica |
| Todo escrito | 200 |

Postflight de una prueba real (solo lectura, en el sandbox):

```sql
select m.direction, m.status, m.message_type, right(c.contact_wa_id, 4) as contacto_last4,
       m.message_timestamp
  from public.whatsapp_messages m
  join public.whatsapp_conversations c
    on c.id = m.conversation_id and c.tenant_id = m.tenant_id
 order by m.message_timestamp desc
 limit 20;
```

### 5. Envío (F4)

Punto de entrada: `sendViaMetaCloud` (`src/lib/channel-runtime/meta-cloud.ts`).
La consola de F5 (sección 6) lo llama con el tenant y la
conexión del usuario autenticado y una `clientRequestId` (UUID) por intención
de envío.

| Desenlace | Significado | Qué hacer |
|---|---|---|
| `ok` | Meta lo aceptó; WAMID registrado | — |
| `window_closed` | Texto libre fuera de las 24 h | Usar una plantilla |
| `provider_rejected` | Meta dijo que no (4xx); queda `failed` con su código | Corregir y enviar con otra clave |
| `delivery_unknown` | Timeout/5xx: **puede haber llegado**; queda `pending` | No reenviar sin comprobar en el teléfono |
| `in_progress` / `previously_failed` | Clave ya usada | Nada se reenvía |
| `record_failed` | Salió, pero el WAMID no se pudo guardar | Reconciliar con el WAMID del log `channel_send.record_failed` |

Postflight de un envío (solo lectura, en el sandbox):

```sql
select m.status, m.message_type, m.template_name, m.error_code,
       m.provider_message_id is not null as tiene_wamid, m.created_at
  from public.whatsapp_messages m
 where m.direction = 'outbound'
 order by m.created_at desc
 limit 20;

-- estados que llegaron antes que su saliente y siguen sin reclamar
select status, count(*) from public.whatsapp_pending_statuses
 where consumed_at is null group by status;
```

### 6. Consola de conversaciones (F5)

`https://<deployment-del-sandbox>/conversaciones`. Existe solo con
`META_CLOUD_ENABLED=true` y `CHANNEL_CONSOLE_SESSION_SECRET`; si falta
cualquiera de las dos, 404.

Acceso: un usuario de Supabase Auth del proyecto **sandbox** con **una**
membresía `owner` o `staff` en el tenant del sandbox.

1. Supabase → Authentication → Users → *Add user* (correo + contraseña,
   «Auto confirm»). Copia su `id`.
2. Membresía (en el SQL editor del **sandbox**, nunca en Production):

   ```sql
   insert into public.memberships (user_id, tenant_id, role)
   values ('<id-del-usuario>', '<tenant-del-sandbox>', 'owner');
   ```

Comportamiento:

| Situación | Resultado |
|---|---|
| Correo o contraseña incorrectos | «Correo o contraseña incorrectos» |
| Usuario sin membresía, o con varias | No entra (no se elige un negocio en silencio) |
| Membresía revocada o tenant suspendido | Fuera en la siguiente petición, sin esperar a que caduque la cookie (8 h) |
| Conversación de otro tenant en la URL | «Esta conversación no existe» |
| Ventana de 24 h cerrada | Solo se puede elegir «Plantilla» |
| Último saliente sin WAMID tras 60 s | ⚠ **Entrega desconocida**; enviar otro exige marcar «Entiendo que el cliente podría recibir los dos» |
| «Enviar» dos veces con el mismo borrador | Misma `clientRequestId`: un solo mensaje |

La página se actualiza sola cada 10 s mientras la pestaña está visible.

### 7. Plantillas (F6)

`https://<deployment-del-sandbox>/conversaciones/plantillas`.

- La WABA es la de la conexión Meta **conectada** del tenant
  (`whatsapp_connections.waba_id`). Sin ella: «no tiene un número conectado».
- El token (`META_SYSTEM_USER_TOKEN`) necesita `whatsapp_business_management`
  para listar y crear, además de `whatsapp_business_messaging` para enviar.
- Crear: solo un usuario con membresía `owner`. La plantilla queda «En
  revisión» hasta que Meta la apruebe; «Consultar estado» pregunta a Meta en
  ese momento.
- En una conversación, con la ventana cerrada, «Plantilla» muestra solo las
  **aprobadas**; cada variable tiene su campo y una vista previa.

| Situación | Resultado |
|---|---|
| Variable vacía, con salto de línea o sobrante | No se envía; se marca la variable |
| Plantilla pausada o rechazada desde que se cargó la página | «Ya no está aprobada»; no se envía |
| Timeout al crear | «Puede haberse creado»: actualizar la lista antes de repetir |
| Meta rechaza la creación | Se muestra el mensaje de Meta (p. ej. nombre duplicado) |

Postflight de un envío de plantilla (solo lectura, en el sandbox):

```sql
select m.status, m.template_name, m.template_language, m.body is not null as tiene_texto,
       m.provider_message_id is not null as tiene_wamid, m.created_at
  from public.whatsapp_messages m
 where m.direction = 'outbound' and m.message_type = 'template'
 order by m.created_at desc
 limit 20;
```

## Credenciales: qué va dónde

| Dato | Dónde vive | Por qué |
|---|---|---|
| App secret, verify token | Entorno del sandbox | Son de la app de Meta, no de un restaurante |
| Token de envío | Entorno del sandbox (MVP) → almacén de secretos (Embedded Signup) | Por conexión. La base solo guarda `credential_ref` |
| `phone_number_id`, `waba_id` | `whatsapp_connections` | Identificadores, no credenciales |

`credential_ref` tiene **dos** barreras:

1. el CHECK de la base solo admite `env:META_*` / `env:KAPSO_*` o `vault:…`;
2. el código solo resuelve los nombres de `ENV_CREDENTIAL_ALLOWLIST`.

Una fila manipulada no puede hacer que se envíe otro secreto del proceso. Los
secretos viajan envueltos en `Secret`, que imprime `[redacted]` en logs,
`JSON.stringify` e `inspect`.

## Promoción a Production (Fase 6, más adelante)

1. Aplicar 2C.0 en Production.
2. Copiar, en este orden, `20261205100300_whatsapp_channel.sql`,
   `20261205100400_channel_ingest.sql` y `20261205100500_channel_outbound.sql`
   a `supabase/migrations/` con los **siguientes números libres** (0031, 0032
   y 0033 si nada los ha ocupado antes).
3. Actualizar los tests de no interferencia de `sandbox-schema.test.ts`,
   `channel-ingest-sql.test.ts` y `channel-outbound-sql.test.ts`, que hoy
   exigen que Production no contenga el módulo.

La migración del canal solo depende de `tenants`, `whatsapp_connections`
(0027), la clave de 0030 y `set_updated_at()`. Production ya tiene las cuatro.
Las de ingesta y envío dependen solo de las anteriores del canal.
