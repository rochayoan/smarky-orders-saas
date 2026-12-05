# ARCHITECTURE — Smarky Orders SaaS

Este documento separa deliberadamente **lo que existe en HEAD** de **lo que
construiremos**. La sección TARGET STATE describe leyes que todavía **no** están
implementadas; leerla como si ya lo estuvieran sería el error más caro posible
en esta migración.

El plan por fases vive en [`SAAS_MIGRATION_PLAN.md`](./SAAS_MIGRATION_PLAN.md).

---

# CURRENT STATE

Lo que realmente existe hoy. **El runtime es single-tenant.** El eje tenant ya
existe en el esquema (0027–0030) y en un módulo de código (`src/lib/tenant/`),
pero **todavía no manda**:

- ningún punto de entrada resuelve el tenant: el resolver existe y **ningún
  camino del runtime lo llama**;
- las columnas `tenant_id` del dominio nacen NULL en cada escritura, salvo en
  `menu_items`;
- no hay autorización por negocio, ni políticas RLS.

Ver [Eje tenant — lo que ya existe](#eje-tenant--lo-que-ya-existe) y el
registro de subfases en
[`SAAS_MIGRATION_PLAN.md`](./SAAS_MIGRATION_PLAN.md#estado-actual--registro-de-subfases).

## Visión general

```text
                        ┌──────────────────────────────────────┐
   Cliente WhatsApp ───▶ │ Kapso (WhatsApp Cloud API)           │
                        │ 1 API key · 1 phone_number_id GLOBAL │
                        └───────────────┬──────────────────────┘
                                        │ POST + HMAC (X-Webhook-Signature)
                                        ▼
   ┌────────────────────────────────────────────────────────────────────┐
   │ Next.js (App Router) en Vercel · runtime = nodejs                  │
   │                                                                    │
   │  /api/kapso/webhook        único ingreso de eventos del proveedor  │
   │  /api/store/orders         checkout web (autoridad = token sesión) │
   │  /api/telegram/webhook     decisiones de comprobante desde grupo   │
   │  /api/dashboard/*          5 rutas · cookie de sesión compartida   │
   │  /api/internal/*           5 rutas · Bearer VERCEL_INTERNAL_TOKEN  │
   │  /api/flow/order-summary   data endpoint de WhatsApp Flow          │
   │  /menu  (público)          /dashboard (protegido)                  │
   └───────────────┬────────────────────────────────┬───────────────────┘
                   │ service_role (bypassa RLS)     │
                   ▼                                ▼
        ┌──────────────────────┐        ┌───────────────────────────────┐
        │ Supabase / Postgres  │        │ OpenAI · Mapbox · R2 · Telegram│
        │ 18 tablas · 40+ RPC  │        └───────────────────────────────┘
        └──────────────────────┘
                   ▲
                   │ POST {} cada minuto (Bearer)
        ┌──────────┴────────────────────────────┐
        │ 2 Cloudflare Workers (cron * * * * *) │
        │ notification-recovery-cron            │
        │ webhook-events-recovery-cron          │
        └───────────────────────────────────────┘
```

En la práctica: un solo restaurante, una sucursal, un número de WhatsApp, un
proveedor (Kapso).

## Flujo de pedido real

```text
WhatsApp → botón/CTA → menú web → productos → checkout →
delivery o pickup → ubicación (si aplica) → cotización de delivery →
total → QR de pago → comprobante → dashboard →
staff confirma/rechaza → WhatsApp informa al cliente
```

El pedido **no** se toma por conversación. La IA es auxiliar: responde dudas y
manda el botón del menú; no anota pedidos ni decide pagos.

## Modelo de datos

**18 tablas** (13 de dominio + 5 del eje tenant), 30 migraciones SQL de
aplicación manual (`supabase/migrations/`), más 2 bootstraps de datos
(`supabase/bootstrap/`).

### Dominio (heredado)

Las 13 tienen `tenant_id` desde 0029: nullable, sin default y con FKs
compuestas **inertes** mientras haya NULL. La excepción es `menu_items`, que
tiene `NOT NULL` y está rellenado. Las claves únicas siguen siendo **globales**
(lo cambia 2E).

| Tabla | Papel |
|---|---|
| `menu_items` | catálogo. `code` único (global), categoría por CHECK |
| `orders` | pedidos. `order_number` único (global, secuencia en BD) |
| `order_items` | detalle con **snapshots** de nombre y precio |
| `menu_sessions` | sesión firmada que autoriza el checkout web |
| `order_notifications` | envío idempotente por pedido y tipo, con claim y lease |
| `webhook_events` | inbox durable del proveedor; `event_id` único, lease, intentos |
| `agent_conversations` | conversación durable; hoy `customer_phone` es único **global** |
| `agent_messages` | historial; WAMID único cuando existe |
| `agent_runs` | idempotencia de la reacción de la IA a un mensaje |
| `agent_control_events` | auditoría de pausa/reanudación (append-only) |
| `menu_send_deliveries` | idempotencia del envío del botón de menú |
| `payment_proofs` | comprobantes: captura, análisis y evidencia |
| `payment_attempts` | episodio de cobro; un solo intento vivo por pedido |

Desde 0030, cinco raíces (`orders`, `payment_proofs`, `payment_attempts`,
`menu_sessions`, `agent_conversations`) tienen además `whatsapp_connection_id`
(FK compuesta con `tenant_id`) y `channel_phone_number_id` (el hecho
histórico). Ambas son nullable y **ninguna ruta las rellena todavía** (2C.P2).

### Eje tenant (0027)

| Tabla | Papel | Filas hoy |
|---|---|---|
| `tenants` | el negocio; `slug` validado | 1 (`la-fija`, bootstrap 2A.2A) |
| `profiles` | perfil global de un `auth.users` | 0 |
| `memberships` | usuario ↔ tenant con rol | 0 |
| `locations` | sedes; como mucho una primaria activa por tenant | 0 → 1 con 2C.0 |
| `whatsapp_connections` | canal: `provider`, `phone_number_id` **único global**, `status`; sin credenciales | 0 → 1 con 2C.0 |

Las filas que se indican son el estado documentado en las cabeceras de los
scripts. 2C.0 está en el repositorio, pero no se ha aplicado.

**RLS habilitado en todas las tablas, sin políticas.** `anon` y `authenticated`
están cerrados por completo; todo el acceso es `service_role`, que bypassa RLS.
Hoy el aislamiento no lo da la base: lo da el hecho de que solo hay un negocio.

## Autorización actual

| Punto de entrada | Autoridad |
|---|---|
| Webhook de Kapso | HMAC-SHA256 sobre el **raw body**, un secreto global |
| Dashboard | contraseña **compartida** + cookie httpOnly firmada (HMAC, TTL 8 h) |
| Checkout web | `token_hash` → `menu_sessions`; **el teléfono nunca llega del cliente** |
| Menú público | abierto; `?session=TOKEN` opcional |
| API internas | Bearer `VERCEL_INTERNAL_TOKEN`; **el caller no elige el trabajo** |
| Telegram | `secret_token` + HMAC en el callback + membresía viva del grupo |

No existe identidad de usuario en el runtime. Las tablas `profiles` y
`memberships` (roles `owner` / `staff`) existen, están vacías y nadie las lee.

## Eje tenant — lo que ya existe

| Pieza | Dónde | Estado |
|---|---|---|
| Esquema del eje | `0027_tenant_core` | aplicado; vacío salvo el tenant |
| `tenant_id` en el dominio | `0029_domain_tenant_id` | aplicado; inerte (nullable, FKs con NULL no se comprueban) |
| Provenance del canal | `0030_channel_provenance` | aplicado; sin rellenar |
| `TenantContext` | `src/lib/tenant/context.ts` | módulo puro. `tenantId`, `phoneNumberId` (obligatorio), `locationId`, `connectionId` |
| Resolver | `src/lib/tenant/resolver.ts` + `resolver-repository.ts` | implementado y testeado; **no importado por el runtime** |
| Tenant inicial | `supabase/bootstrap/initial-tenant.sql` | aplicado |
| Sede + conexión iniciales | `supabase/bootstrap/initial-location-connection.sql` | en el repositorio; **pendiente de aplicar** |

El resolver es **fail-closed**. Solo devuelve un contexto si la conexión
existe, está `connected` y su tenant está `active`. En cualquier otro caso
lanza un error tipado: `invalid_phone_number_id`, `unknown_channel`,
`connection_not_connected`, `tenant_not_active`, `integrity_error` o
`resolver_unavailable` (este último es el único reintentable). Nunca cae a un
tenant por defecto.

Hoy el resolver **no puede resolver nada**, porque `whatsapp_connections` está
vacía. Lo desbloquea 2C.0.

## Recuperación

Los dos Cloudflare Workers son **despertadores HTTP puros**: no conocen
Supabase, ni Kapso, ni teléfonos. Hacen como máximo un `POST` por ejecución,
con timeout explícito y logs saneados. **Quién se procesa lo decide la base**,
mediante claims atómicos con `FOR UPDATE SKIP LOCKED` y lease.

Son **compartidos por diseño**: no hay ni habrá un Worker por restaurante.

## Principios de código

- La lógica de negocio vive en `src/lib/*` (server-only), nunca en componentes.
- Precios y menú provienen de la base; el cliente nunca es fuente de verdad de
  precios, totales ni de su propio teléfono.
- Secretos solo en el backend; nunca en el navegador ni en logs. Un error de
  configuración menciona el **nombre** de la variable, jamás su valor.
- Sin valores de producción por defecto: si falta configuración obligatoria, la
  operación **falla de forma explícita** en vez de adivinar.
- Las reglas de negocio se escriben como invariantes de base cuando se puede,
  no como promesas del código.

---

# TARGET STATE

**Nada de esta sección manda todavía en el runtime.** Es el diseño hacia el que
se migra. La única pieza con código es el resolver del webhook (2C.1), que
existe pero no está conectado.

## Tenant resolution — la ley fundamental

El `tenant_id` **jamás** llega por parámetro desde fuera. Siempre se **deriva**:

```text
Dashboard:
auth.uid()
→ membership
→ tenant

Webhook:
verified event (adapter del proveedor)
→ phone_number_id
→ whatsapp_connection   (su provider debe coincidir con el adapter)
→ tenant

Checkout:
menu session
→ tenant
```

Para el menú público, el *slug* de la URL puede decidir **qué restaurante
mostrar**; cualquier acción sensible se revalida server-side contra la sesión.

Para los Workers, la fila reclamada **trae** su tenant: el despertador sigue sin
saber nada. Para las RPC de dominio, el tenant se deriva del recurso (por
ejemplo, del pedido), nunca del argumento.

## Canal de WhatsApp multiproveedor

Cada `whatsapp_connection` usa **Kapso** o **Meta Cloud API directa**. El
proveedor es un dato de la conexión, no del deployment.

```text
/api/kapso/webhook ─┐                      ┌─ KapsoAdapter ─┐
                    ├─ adapter.verify ─────┤                ├─ eventos normalizados
/api/meta/webhook  ─┘  (raw body, HMAC)    └─ MetaAdapter  ─┘   → inbox durable (único)
                                                                → resolver (phone_number_id)
                                                                → motor (sin saber de proveedor)
envío: TenantContext.connectionId → conexión → adapter → credenciales por conexión
```

- El motor (inbox, claims, recovery, notificaciones, pagos) **no conoce el
  proveedor**: consume eventos normalizados y un `TenantContext`.
- Credenciales por conexión, en un almacén de secretos. En la base, como mucho,
  una referencia.
- Cambiar una conexión de proveedor es una transición de la **misma** fila: el
  `phone_number_id` y el `whatsapp_connection_id` de la provenance se conservan.

Diseño, estado de partida y reglas en
[`SAAS_MIGRATION_PLAN.md`](./SAAS_MIGRATION_PLAN.md#proveedores-de-whatsapp--kapso--meta-cloud-api-directa)
(Fase 6).

## Principio

> **Un `tenant_id` externo nunca es autoridad.**

Un `body.tenant_id`, un campo oculto de formulario o un parámetro de query son
entrada del usuario. Aceptarlos como autoridad convierte cualquier fallo de
validación en un acceso cruzado entre negocios.

## Defensa en profundidad

```text
Auth / membership
+
RLS
+
explicit tenant scoping
+
tenant-aware DB integrity
```

Las cuatro capas, no una. El *scoping* explícito en cada query no sustituye a
RLS, y RLS no sustituye a las claves e integridad referenciales conscientes del
tenant (claves únicas compuestas y FKs compuestas), que son las que impiden que
un bug del código cruce negocios en silencio.

## Modelo objetivo (esbozo)

```text
tenants · profiles · memberships · locations
whatsapp_connections · onboarding_attempts
business_profiles · agent_configs
menu_categories · menu_items · media_assets
delivery_profiles · delivery_tariff_bands
payment_profiles · payment_methods · payment_qr_assets
contacts · conversations · messages · menu_sessions
orders · order_items
payment_attempts · payment_proofs
provider_webhook_events · order_notifications
plans · subscriptions · entitlements · usage_events
```

Buena parte ya existe con otro nombre y sin el eje tenant. La migración añade el
eje; no reemplaza el motor.

---

# INVARIANTES PRESERVADOS

Estos mecanismos existen hoy, funcionan, y **ninguna fase puede debilitarlos**.
Cuando una fase necesite que uno dependa del tenant, se parametriza **el dato**
que consume, nunca el mecanismo.

| Invariante | Qué garantiza |
|---|---|
| **HMAC / raw body** | La firma se verifica sobre el cuerpo crudo **antes** de interpretar nada. Parsear antes de verificar sería procesar datos aún no atribuidos al proveedor |
| **Durable inbox** | El evento se persiste y se acusa; el procesamiento posterior es latencia, no durabilidad. Si el proceso muere, el evento sigue ahí |
| **Recovery** | Reclamo atómico de trabajo vencido con `FOR UPDATE SKIP LOCKED`, lease e intentos acotados. Un proceso muerto a medias se recupera solo |
| **CAS** | La decisión humana sobre un pago es un compare-and-swap: **los efectos cuelgan de GANAR el CAS**, nunca del estado final. Una repetición no vuelve a enviar nada |
| **Leases** | Un reclamo caduca. Dos trabajadores no pueden operar la misma fila a la vez, y una fila reclamada no queda bloqueada para siempre |
| **Claims** | El identificador de mensaje del proveedor, único, **es** el claim. Se reclama antes de producir cualquier efecto externo |
| **Payment proof dedupe** | Un archivo repetido no abre una segunda tarea de cobro ni consume otro pedido. La deduplicación **no es destructiva**: cada mensaje recibido se conserva como evidencia |
| **Payment association** | Vínculo exacto > candidato único > ambiguo. Ante varios candidatos **no se elige ninguno**, y la base lo impide: un comprobante ambiguo no puede tener pedido |
| **Human review** | Una persona autenticada es la **única** autoridad sobre un pago. La IA describe lo que ve; nunca decide |
| **Snapshots** | Las líneas del pedido guardan nombre y precio del momento. Editar el menú no reescribe el histórico |
| **Delivery money guard** | El importe del envío debe coincidir **exactamente** con la banda de la tarifa, con aritmética entera. Nunca se cobra «lo que salga» |
| **Deterministic storage** | La clave del objeto se deriva solo de datos durables de la fila. Un reintento tras un crash escribe en la misma clave: mismos bytes, cero huérfanos |
| **Notification idempotency** | Una notificación por pedido y tipo, con coherencia de estado forzada por la base. El cliente no recibe dos QR ni dos totales distintos |

Detalle completo, con archivos y objetos de base de datos, en el informe de
Fase 0 y en `SAAS_MIGRATION_PLAN.md`.
