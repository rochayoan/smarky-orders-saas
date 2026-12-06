# SAAS MIGRATION PLAN — La Fija Orders → Smarky Orders

**Este archivo es documentación, no implementación.** Registra las fases
oficiales de la migración y las decisiones ya cerradas, para que ninguna se
vuelva a discutir por olvido ni se adelante por descuido.

Estado del sistema real y arquitectura: [`ARCHITECTURE.md`](./ARCHITECTURE.md).

## Estrategia

```text
motor existente estable
        ↓
hacer tenant-aware
        ↓
extraer configuración específica
        ↓
convertir en SaaS
```

No es una reescritura. El sistema heredado tiene motores en producción
—pagos, recuperación de webhooks, cotización de delivery, notificaciones— cuya
corrección está escrita como invariantes de base de datos. La migración añade el
eje `tenant`; **no reemplaza el motor**.

---

## FASES OFICIALES

```text
FASE 0   ✅ Audit
FASE 1   ✅ Baseline SaaS
FASE 2   🟡 Tenant Core                 (esquema ✅ · datos iniciales 🟡 2C.0)
FASE 3   🟡 DB Isolation & Integrity    (columnas y FKs inertes ✅ · NOT NULL, UNIQUE y RLS ⏳)
FASE 4   🟡 Tenantize Existing Engines  (resolver ✅ sin cablear · provenance ✅ esquema)
FASE 5      Dynamic Tenant Configuration
FASE 6      WhatsApp Providers: Kapso + Meta Cloud API directa
FASE 7      Auth / Dashboard / Metrics
FASE 8      Self-Service Onboarding
FASE 9      Tenant A/B QA
FASE 10     La Fija Cutover
FASE 11     Hardening
```

El detalle de qué está hecho, y con qué migración o commit, está en
[Estado actual](#estado-actual--registro-de-subfases).

| Fase | Alcance |
|---|---|
| **0 · Audit** ✅ | Auditoría técnica read-only. Mapa de dependencias single-tenant, invariantes a preservar, riesgos y modelo objetivo |
| **1 · Baseline SaaS** ✅ | Identidad técnica del repositorio, documentación real, y eliminación de defaults que apunten al deployment de La Fija. **Cero cambios de dominio**. Residuos conocidos y asignados a la Fase 5: `PAYMENT_QR_URL` y el branding del menú |
| **2 · Tenant Core** | `tenants`, `profiles`, `memberships`, `locations`, `whatsapp_connections`. El eje existe, pero todavía no manda |
| **3 · DB Isolation & Integrity** | `tenant_id` en las tablas de dominio, claves únicas compuestas, FKs compuestas, y RLS. La base deja de depender de que el código acierte |
| **4 · Tenantize Existing Engines** | Scope explícito en cada query y RPC: pagos, pedidos, notificaciones, sesiones, storage, agente. Incluye el lock de routing y todo lo que hoy se apoya solo en el teléfono |
| **5 · Dynamic Tenant Configuration** | Menú, categorías, tarifas de delivery, métodos de pago, QR, horarios, identidad del agente y branding pasan de código a datos por tenant |
| **6 · WhatsApp Providers** | Arquitectura multiproveedor: cada conexión de WhatsApp usa **Kapso** o **Meta Cloud API directa**, con credenciales por conexión. Onboarding por tenant (Kapso Setup Link / Meta Embedded Signup). Ver [Proveedores de WhatsApp](#proveedores-de-whatsapp--kapso--meta-cloud-api-directa) |
| **7 · Auth / Dashboard / Metrics** | Supabase Auth, roles `owner` / `staff`, plano `platform_admin` separado, y métricas por tenant |
| **8 · Self-Service Onboarding** | Alta autónoma de un restaurante de principio a fin |
| **9 · Tenant A/B QA** | Verificación adversarial con dos tenants simultáneos (ver más abajo) |
| **10 · La Fija Cutover** | Migrar el negocio real a la plataforma como un tenant más |
| **11 · Hardening** | Límites, cuotas, observabilidad, respuesta a incidentes y retención |

El orden **no es negociable** entre 2 → 3 → 4. Cambiar una clave única a
compuesta (`tenant_id`, …) mientras haya queries sin scope convierte un error
ruidoso de clave duplicada en una **escritura silenciosa sobre el tenant
equivocado**.

---

## ESTADO ACTUAL — registro de subfases

Las fases 2, 3 y 4 se están ejecutando como **un solo bloque con subfases
numeradas `2X`**. Es la numeración que usan las migraciones, los tests y los
commits. Este registro es la fuente de verdad de lo que está hecho.

| Subfase | Qué | Artefacto | Fase oficial | Estado |
|---|---|---|---|---|
| 2A | Tenant core: `tenants`, `profiles`, `memberships`, `locations`, `whatsapp_connections` | `0027_tenant_core` | 2 | ✅ |
| 2A.1 | Hardening: `search_path`, privilegios, índice | `0028_supabase_hardening` | 2 | ✅ |
| 2A.2A | Bootstrap del tenant `la-fija` | `bootstrap/initial-tenant.sql` | 2 | ✅ |
| 2B.1 | `tenant_id` en 13 tablas de dominio (nullable salvo `menu_items`), FKs compuestas **inertes** (MATCH SIMPLE con NULL) | `0029_domain_tenant_id` | 3 (parcial) | ✅ |
| 2C.1 | Resolver canónico `phone_number_id → whatsapp_connections → TenantContext`, fail-closed | `src/lib/tenant/` | 4 (parcial) | ✅ sin cablear |
| 2C.P1 | Provenance durable del canal: `whatsapp_connection_id` + `channel_phone_number_id` en 5 raíces | `0030_channel_provenance` | 4 (parcial) | ✅ esquema, sin backfill |
| **2C.0** | **Bootstrap de la sede y la conexión de WhatsApp de La Fija** | `bootstrap/initial-location-connection.sql` | 2 | 🟡 en repo; **sin aplicar** |
| 2C.P2 | Cablear el resolver al webhook; que las rutas de escritura y las RPC rellenen `tenant_id` y el canal; envío por el número de la conexión, sin fallback a `KAPSO_PHONE_NUMBER_ID` | código + RPC | 4 | ⏳ |
| 2B.2 | `NOT NULL` en `tenant_id` (y canal donde aplique, tabla por tabla) | migración | 3 | ⏳ |
| 2E | UNIQUE naturales por tenant (`code`, `order_number`, `customer_phone`…), contador de pedidos por tenant | migración + RPC | 3 | ⏳ |
| — | RLS con políticas | migración | 3 / 7 | ⏳ |

**Por qué el bloque no sigue el corte 2 → 3 → 4 al pie de la letra.** La regla
que protege el orden es la de la clave única: ninguna UNIQUE compuesta antes de
que todas las queries lleven scope. Esa regla se respeta, porque 2E va después
de 2C.P2. Lo que se adelantó es solo lo que es **inerte**: columnas nullable sin
default, FKs compuestas que no se aplican mientras haya NULL, y un resolver que
ningún camino del runtime llama. Nada de eso puede producir una escritura sobre
el tenant equivocado.

**Hoy el runtime sigue siendo single-tenant.** Ningún archivo fuera de
`src/lib/tenant/` importa el resolver. `KAPSO_PHONE_NUMBER_ID` sigue decidiendo
por qué número se envía. Las columnas `tenant_id` nuevas nacen NULL en cada
escritura, salvo en `menu_items`.

### Pista Meta Cloud API — App Review

**Prioridad:** la aprobación de Smarky como Meta Tech Provider. Esta pista
corre **en paralelo** a la migración multitenant y **no depende de que
termine**. App Review exige verificación del negocio y dos vídeos (un mensaje
enviado desde la app y recibido en WhatsApp, y una plantilla creada desde la
app). Embedded Signup no es requisito previo.

| Fase | Qué | Estado |
|---|---|---|
| F0 | Requisitos de Meta: verificación del negocio, app de Meta, número, System User | ⏳ fuera del repo |
| **F1** | Sandbox aislado: `sandbox/meta-cloud/` (workdir de Supabase propio), configuración fail-closed, credenciales por referencia | 🟡 en rama `feat/meta-cloud-api-review`; sin aplicar |
| **F2** | Esquema del canal multiproveedor: `whatsapp_conversations`, `whatsapp_messages`, `provider = kapso \| meta_cloud` | 🟡 en rama; sin aplicar |
| **F3** | Recibir: `/api/meta/webhook` (handshake GET, `X-Hub-Signature-256` sobre los bytes, normalización, tenant + proveedor, persistencia idempotente vía RPC, estados monótonos; 200 solo después de escribir) | 🟡 en rama; sin aplicar |
| **F4** | Enviar: transporte Graph (texto y plantillas), ventana de 24 h en la base, idempotencia por petición, a lo sumo una vez, estados tempranos guardados y aplicados al registrar el WAMID | 🟡 en rama; sin aplicar |
| **F5** | Consola `/conversaciones`: bandeja, historial, envío, estados de entrega, ventana de 24 h; autorización por membresía del tenant; «entrega desconocida» exige confirmación antes de otro envío | 🟡 en rama; sin desplegar |
| **F6** | Plantillas: listar, consultar estado y crear vía `/{waba_id}/message_templates`; enviar plantillas aprobadas desde el compositor con variables validadas; crear solo `owner` | 🟡 en rama; sin desplegar (borrar: pendiente) |
| F7 | Vídeos y envío del App Review | ⏳ |

**Aislamiento:** proyecto de Supabase y de Vercel propios, número que no es el
de La Fija, y ninguna variable `META_*` en Production. Runbook en
[`sandbox/meta-cloud/README.md`](../sandbox/meta-cloud/README.md).

**Numeración de migraciones:** el sandbox usa versiones de 14 dígitos fuera de
`supabase/migrations/`, así que no consume números `00NN` ni toca la historia
de Production. La migración del canal se **promueve** a Production después de
aplicar 2C.0, con el siguiente número libre, seguida de la de ingesta (F3) y
la de envío (F4), en ese orden.

**Ingesta (F3):** el webhook de Meta responde 200 **solo después** de que las
funciones `channel_record_inbound_message` / `channel_apply_delivery_status`
terminen. Un fallo de infraestructura responde 500 y Meta reenvía; el índice
único (conexión, WAMID) y las transiciones que solo avanzan hacen inocuo el
reenvío. La conexión tiene que ser del tenant resuelto **y** del proveedor
`meta_cloud`, comprobado en la misma transacción que escribe. Desde F4, un
estado de un WAMID que todavía no está registrado como saliente se guarda en
`whatsapp_pending_statuses` y se aplica al registrarlo (ver abajo).

**Envío (F4):** `sendChannelMessage` (`src/lib/channel/send.ts`), cableado
para Meta en `src/lib/channel-runtime/meta-cloud.ts`. Tres pasos:

1. `channel_begin_outbound` comprueba tenant, conexión y proveedor, aplica la
   ventana de 24 h con el reloj de la base y registra el saliente como
   `pending`. El texto libre solo sale dentro de la ventana; las plantillas
   salen siempre.
2. Graph API.
3. `channel_mark_outbound_sent` (WAMID, y aplica los estados que llegaron
   antes) o `channel_mark_outbound_failed`.

Garantías y límites:

- **A lo sumo una vez.** La Graph API no tiene clave de idempotencia: no hay
  reintento automático, un timeout o un 5xx deja el saliente `pending`
  (`delivery_unknown`), y repetir la misma `clientRequestId` no reenvía.
- **Sin carreras.** Estados y registro del WAMID toman el mismo advisory lock
  por (conexión, WAMID).
- **Número y credencial de la conexión.** El número de envío y la referencia
  a la credencial salen de la conexión en la base; la credencial pasa por la
  lista blanca.
- **Pendiente:**
  - reconciliar los `pending` huérfanos tras un `delivery_unknown`;
  - limpiar los estados en espera que nunca se reclaman, por ejemplo los de
    mensajes enviados con el mismo número desde fuera de la app.


**Consola (F5):** `/conversaciones`, separada del panel `/dashboard` (que usa
contraseña compartida y es de La Fija). Lista de conversaciones, historial,
envío de texto y plantillas, estados de entrega y ventana de 24 h.

- **Autorización por tenant.** Login con Supabase Auth; el usuario necesita
  **una** membresía `owner`/`staff` en un tenant activo (`memberships`, 0027).
  La cookie `smarky_console` firma usuario **y** tenant; cada petición vuelve a
  comprobar membresía y estado del tenant. Ninguna acción recibe tenant,
  conexión ni destinatario del cliente: salen de la sesión y de la
  conversación leída dentro del tenant. Una conversación de otro negocio da
  «no existe».
- **Entrega desconocida.** Un saliente `pending` sin WAMID con más de 60 s es
  «Entrega desconocida» (ámbar): puede haber llegado. Si el último saliente de
  la conversación está así (o todavía enviándose), el servidor exige una
  confirmación explícita antes de enviar otro. El compositor conserva la
  `clientRequestId` mientras el borrador no cambie: pulsar «Enviar» otra vez
  tras un timeout no duplica.
- **Aislada.** Solo importa del módulo de canal y de infraestructura
  (env, Supabase, Next); un test lo garantiza. Apagada (404) sin
  `META_CLOUD_ENABLED=true` y `CHANNEL_CONSOLE_SESSION_SECRET`.

**Plantillas (F6):** página `/conversaciones/plantillas` y selector de
plantillas aprobadas en el compositor. Sin migración: la fuente de verdad es
la Graph API.

- **Siempre dentro de la WABA del tenant.** La WABA sale de las conexiones
  Meta conectadas del tenant de la sesión; el cliente nunca la nombra. No se
  usa `GET /{template_id}`: el token del System User ve varias WABA y un id
  bastaría para leer plantillas de otro negocio. La paginación usa el cursor
  `after`, nunca la URL `paging.next` del servidor. Con conexiones en dos WABA
  distintas el tenant queda en `multiple_wabas` hasta que exista un selector.
- **Roles.** Ver y enviar: `owner` y `staff`. Crear: solo `owner`.
- **Variables.** Al crear: `{{1}}..{{n}}` sin saltos, un ejemplo por variable,
  ni al principio ni al final del cuerpo, cabecera con como mucho una. Al
  enviar: la plantilla se vuelve a buscar en la WABA de la conexión de la
  conversación, tiene que estar `APPROVED`, y cada variable tiene que estar
  presente, sin sobrantes, sin saltos de línea/tabuladores ni más de 4 espacios
  seguidos (error 132018 de Meta). Cabeceras multimedia y botones de copia,
  OTP o flujo se listan pero no se envían desde la consola.
- **Caché.** El listado se cachea 60 s por tenant + WABA; «Consultar estado»
  y «Actualizar desde WhatsApp» van siempre a Meta; crear invalida la caché.
- **Crear no se reintenta.** Un timeout al crear es «puede existir»: la
  persona mira la lista antes de repetir (Meta rechaza el duplicado por nombre
  e idioma).
- **Historial.** El texto final ya sustituido se guarda en `body` del saliente
  (el esquema lo admite para plantillas); a Meta solo van nombre, idioma y
  componentes.
- **Pendiente:** borrar plantillas; persistir `message_template_status_update`
  del webhook (hoy se acepta y no se guarda); selector de WABA.
**Módulo de canal (`src/lib/channel/`):** vocabulario de proveedores, contrato
`WhatsAppProvider`, credenciales por referencia con lista blanca, y
configuración de Meta cerrada por defecto. No importa nada del motor
comercial; un test lo garantiza. Es el futuro adaptador de la Fase 6: el día
de la integración, el motor dependerá del canal y no al revés.

### Siguiente paso: 2C.0 → 2C.P2

1. **Aplicar 2C.0** manualmente (ver [SETUP](./SETUP.md#bootstraps-de-datos)).
   Debe aplicarse **antes de cualquier migración 0031**: sus guardas exigen
   exactamente 30 migraciones con la última `0030`.
2. Postflight de solo lectura: el resolver devuelve el tenant `la-fija` para el
   `phone_number_id` real y `unknown_channel` para cualquier otro.
3. **2C.P2**, diseñado ya contra la interfaz de proveedor de la Fase 6 (ver
   abajo), para no cablear el webhook dos veces.

---

## DECISIONES CERRADAS

### Order numbering

- La identidad interna del pedido es y seguirá siendo el **UUID global**. Es lo
  que usan las claves foráneas y lo que debe usar toda resolución server-side.
- `ORD-XXXXXX` es un **número humano**, para el mostrador y para el cliente. Su
  unicidad pasará a ser **por tenant**.
- El contador dejará de ser una secuencia global y pasará a ser un **contador
  transaccional por tenant**.
- El tenant se derivará siempre del **recurso confiable** (la fila del pedido, la
  membresía, la sesión), **nunca del navegador**.

> **Consecuencia operativa que hay que resolver ANTES de tocar la unicidad:**
> hoy existen operaciones que resuelven un pedido por `order_number` solo. En
> cuanto el número deje de ser único globalmente, esas operaciones dejan de
> identificar una fila. Deben pasar a resolver por UUID + tenant.

### RLS

Defensa en profundidad, en cuatro capas:

```text
Auth/membership
+
RLS
+
explicit tenant scoping
+
tenant-aware DB integrity
```

Ninguna sustituye a otra. Hoy RLS está habilitado **sin políticas** y todo el
acceso es `service_role`, que lo bypassa: el aislamiento actual lo da que solo
haya un negocio, no la base.

Regla permanente: **una query server-side con `service_role` sobre datos
tenant-owned debe seguir llevando scope de tenant explícito.** Que RLS exista no
autoriza a quitar el `where`.

### QR — blocker absoluto

El QR de pago es hoy una **URL constante** apuntando al deployment de La Fija.
Es el único punto del sistema con exposición monetaria directa e inmediata:
habilitar un segundo tenant sin resolverlo haría que **sus clientes paguen a la
cuenta bancaria de La Fija**.

> **`PAYMENT_QR_URL` es un blocker absoluto antes de habilitar Tenant B.**

**No se soluciona todavía.** Corresponde a la Fase 5 (configuración por tenant),
junto con `payment_profiles` / `payment_methods` / `payment_qr_assets`. Se
registra aquí para que ninguna fase intermedia dé por bueno un onboarding
mientras siga pendiente.

### Telegram

Telegram **no formará parte** de Smarky Orders SaaS. Hoy sostiene alertas y la
decisión de comprobantes desde un grupo, con su propia cadena de seguridad
(secreto de webhook, HMAC en los botones y membresía viva del grupo).

> **No se elimina durante la Fase 1**, ni se refactoriza.

Su retirada es una fase posterior y necesita antes que el dashboard cubra el
mismo trabajo operativo. Desconectarlo primero dejaría al negocio real sin la
vía por la que hoy decide pagos.

### Proveedores de WhatsApp — Kapso + Meta Cloud API directa

**Objetivo decidido:** Smarky Orders soportará **dos proveedores** de WhatsApp,
elegidos **por conexión** y no por deployment:

- **Kapso**, el proveedor actual: BSP sobre WhatsApp Cloud API, con Setup Link
  para el onboarding.
- **Meta Cloud API directa**: Graph API, app propia de Meta y Embedded Signup.

Un tenant puede tener conexiones de proveedores distintos, y una conexión puede
**migrar** de un proveedor al otro sin perder su identidad.

```text
tenant
→ whatsapp_connections (provider = kapso | meta_cloud)
→ phone_number_id   ← único global, mismo espacio de nombres en ambos (lo define Meta)
→ adapter del proveedor → transporte / webhook / media
```

#### Estado de partida (lo que hay en HEAD)

Todo el canal está acoplado a Kapso, y en un solo sitio cada cosa:

| Pieza | Acoplamiento actual |
|---|---|
| Ingreso | Ruta `/api/kapso/webhook`. HMAC en `X-Webhook-Signature` con `KAPSO_WEBHOOK_SECRET` global. Sobre de Kapso (`x-webhook-event`, lotes `batch`/`data[]`, `kapso.media_url`) |
| Envío | `src/lib/kapso/client.ts`: singleton de módulo con `KAPSO_API_KEY` y `KAPSO_PHONE_NUMBER_ID` del entorno, `X-API-Key` contra `api.kapso.ai/meta/whatsapp/v24.0`. `KapsoTransport` cae al número del entorno si no se le pasa uno |
| Media | Política SSRF con allowlist exacta de `app.kapso.ai` y su bucket R2 |
| Base | `whatsapp_connections_provider_check` admite solo `'kapso'` (0027) |
| Neutral ya hoy | El **resolver** de 2C.1, el `TenantContext` y la provenance de 0030 no saben de proveedor. Las cargas de mensaje ya tienen forma Graph API, porque Kapso hace de proxy de Meta |

#### Diseño de la arquitectura (a cerrar en la Fase 6)

1. **Interfaz `WhatsAppProvider` con un adapter por proveedor.** Cubre
   verificación de firma sobre el raw body, normalización del sobre a eventos
   internos (con `phone_number_id` y orden del lote), envío, descarga de media
   y su política de URLs. El motor (inbox durable, claims, recovery,
   notificaciones) consume solo los eventos normalizados y el contexto.
2. **El proveedor sale de la conexión, nunca del entorno ni del evento.** En
   el ingreso, la ruta identifica el proveedor y su adapter verifica la firma.
   Después, el `phone_number_id` resuelve la conexión, y su `provider` tiene
   que coincidir con el adapter que verificó. Si no coincide, se rechaza
   (`integrity_error`).
3. **Una ruta de ingreso por proveedor**, por ejemplo `/api/kapso/webhook` y
   `/api/meta/webhook`. Meta exige además el handshake `GET`
   (`hub.mode` / `hub.verify_token` / `hub.challenge`) y firma con
   `X-Hub-Signature-256` usando el app secret. Ambas rutas escriben en el
   **mismo** inbox durable, con el proveedor registrado en el evento.
4. **Credenciales por conexión, fuera de la base.** API key de Kapso, access
   token de System User de Meta y secretos de webhook irán a un almacén de
   secretos. `whatsapp_connections` guarda como mucho una **referencia** a
   ellos, como ya dejó escrito 0027. El singleton de módulo del cliente
   desaparece: el cliente se obtiene por `connectionId`.
5. **Migración de esquema:** ampliar el CHECK a `provider in ('kapso',
   'meta_cloud')` y añadir los identificadores que exige Meta (WABA id, app)
   como datos, nunca como credenciales.
6. **Cambio de proveedor = transición de la MISMA fila.** `phone_number_id` es
   único global aunque la conexión esté desconectada, y la provenance de 0030
   apunta a `whatsapp_connection_id`. Pasar un número de Kapso a Meta actualiza
   `provider` y la referencia de credenciales de la conexión existente, con
   historial auditado. Así los pedidos y comprobantes antiguos siguen apuntando
   a una conexión válida.

#### Lo que esto exige ANTES de la Fase 6

- **2C.P2 se cablea contra la interfaz, no contra Kapso.** El resolver se llama
  después de verificar la firma y de normalizar el sobre, y el envío recibe el
  número desde el `TenantContext`. Cablearlo directamente sobre
  `handleKapsoWebhook` obligaría a rehacerlo.
- No se añade ningún `if (provider === 'kapso')` disperso: el proveedor se
  decide en un solo punto, el registro de adapters.

#### Reglas que siguen vigentes

- `phone_number_id` es **único global** en `whatsapp_connections`, para los dos
  proveedores: es lo que hace posible la resolución inversa desde el webhook.
- Un `phone_number_id` desconocido se **rechaza**, nunca cae a un tenant ni a
  un proveedor por defecto.
- HMAC sobre raw body, inbox durable e idempotencia por WAMID se parametrizan
  **por el dato** (qué secreto, qué cabecera), nunca se reimplementan por
  proveedor.

> **No implementar Kapso Platform, Setup Link, Embedded Signup ni el adapter
> de Meta todavía.** Es la Fase 6. Lo único que se adelanta es que 2C.P2
> respete la frontera de la interfaz.

---

## VERIFICACIÓN A/B (Fase 9)

Criterio de aceptación del aislamiento. Con **Tenant A** y **Tenant B**
simultáneos, compartiendo a propósito el mismo `customer_phone`, el mismo código
de producto, el mismo número de pedido visible y el mismo importe:

- un comprobante de A **nunca** puede asociarse a un pedido de B;
- un contacto de A **nunca** se mezcla con el de B;
- una sesión de menú de A **nunca** opera sobre B;
- un webhook de A **nunca** resuelve B;
- el owner de A **nunca** lee datos de B;
- el staff de A **nunca** modifica recursos de B;
- el almacenamiento **nunca** entrega a A un archivo de B;
- con A en **Kapso** y B en **Meta Cloud API directa**, un evento firmado por
  un proveedor **nunca** se acepta para una conexión del otro, y una respuesta
  **nunca** sale por el proveedor ni por el número equivocado.

Debe verificarse con pedidos y comprobantes **simultáneos**, no secuenciales, y
contra PostgreSQL real. La suite de evals existente ya encontró por esta vía un
fallo de concurrencia que ningún test estático podía ver; es la capa a extender,
no a reemplazar.

---

## INVARIANTES QUE NINGUNA FASE PUEDE DEBILITAR

HMAC sobre raw body · inbox durable · recovery · claims · leases · CAS ·
dedupe de comprobantes · asociación de comprobantes · revisión humana como única
autoridad · snapshots de pedido · money guard de delivery · storage
determinístico · idempotencia de notificaciones.

Descripción de cada uno en [`ARCHITECTURE.md`](./ARCHITECTURE.md#invariantes-preservados).

Cuando una fase necesite que uno de ellos dependa del tenant, se parametriza
**el dato** que consume —la tarifa, el namespace, la clave del lock—, nunca el
mecanismo.
