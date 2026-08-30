# ARCHITECTURE — Smarky Orders SaaS

Este documento separa deliberadamente **lo que existe en HEAD** de **lo que
construiremos**. La sección TARGET STATE describe leyes que todavía **no** están
implementadas; leerla como si ya lo estuvieran sería el error más caro posible
en esta migración.

El plan por fases vive en [`SAAS_MIGRATION_PLAN.md`](./SAAS_MIGRATION_PLAN.md).

---

# CURRENT STATE

Lo que realmente existe hoy. **Sistema single-tenant.** No hay `tenant_id` en
ninguna tabla, ni resolución de tenant en ningún punto de entrada, ni
autorización por negocio.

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
        │ 13 tablas · 40+ RPC  │        └───────────────────────────────┘
        └──────────────────────┘
                   ▲
                   │ POST {} cada minuto (Bearer)
        ┌──────────┴────────────────────────────┐
        │ 2 Cloudflare Workers (cron * * * * *) │
        │ notification-recovery-cron            │
        │ webhook-events-recovery-cron          │
        └───────────────────────────────────────┘
```

Un solo restaurante, una sucursal, un número de WhatsApp.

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

**13 tablas**, 26 migraciones SQL de aplicación manual (`supabase/migrations/`).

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

No existe identidad de usuario, ni roles, ni membresías.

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

**Nada de esta sección está implementado.** Es el diseño hacia el que se migra.

## Tenant resolution — la ley fundamental

El `tenant_id` **jamás** llega por parámetro desde fuera. Siempre se **deriva**:

```text
Dashboard:
auth.uid()
→ membership
→ tenant

Webhook:
verified event
→ phone_number_id
→ whatsapp_connection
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
