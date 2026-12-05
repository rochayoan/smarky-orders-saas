# Smarky Orders SaaS

Plataforma de pedidos por WhatsApp para restaurantes.

Este repositorio es la evolución controlada de **La Fija Orders**
(`rochayoan/la-fija-orders`), un sistema de pedidos en producción para un solo
restaurante. Smarky Orders lo convierte en un SaaS multitenant **preservando el
motor existente**: no es una reescritura.

## Estado actual

**Migración multitenant en curso, con el runtime todavía single-tenant.** El
comportamiento funcional es exactamente el de La Fija Orders: un negocio, una
sucursal, un número de WhatsApp y un proveedor (Kapso).

El eje `tenant` **existe, pero todavía no manda**:

- **Base de datos:** tenant core (0027), `tenant_id` en las 13 tablas de
  dominio (0029) y provenance del canal (0030). Las columnas son nullable y las
  FKs compuestas están inertes; el único tenant es `la-fija`.
- **Código:** `src/lib/tenant/` con `TenantContext` y un resolver fail-closed
  `phone_number_id → whatsapp_connections → tenant`. **Ningún camino del
  runtime lo llama todavía.**
- **Autorización:** sin cambios. Contraseña compartida en el dashboard, sin
  políticas RLS.

Subfase actual: **2C.0**, el bootstrap de la sede y la conexión de WhatsApp,
en el repositorio y pendiente de aplicar. Después viene **2C.P2**: conectar el
resolver al webhook.

Un objetivo de roadmap es que cada conexión de WhatsApp pueda usar **Kapso o
Meta Cloud API directa** (Fase 6, arquitectura multiproveedor).

Plan y registro de subfases:
[`docs/SAAS_MIGRATION_PLAN.md`](docs/SAAS_MIGRATION_PLAN.md).

El estado real por capa, separado entre lo que existe hoy y lo que se
construirá, está en [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Objetivo

Un SaaS multitenant para restaurantes: varios negocios sobre una aplicación y
una base compartidas, con separación lógica y de autorización estricta, y con la
posibilidad de que una persona administre varios restaurantes desde una misma
cuenta.

## Principio rector

> **Preservar los invariantes transaccionales.**

El sistema heredado escribe sus reglas de negocio como invariantes de base de
datos, no como promesas del código: claims, leases, CAS, locks pesimistas,
snapshots monetarios y verificación de firma sobre el cuerpo crudo. Ese motor
funciona y no se toca a la ligera.

Ningún cambio de esta migración puede debilitar:

- verificación HMAC sobre el **raw body** del webhook;
- inbox durable de webhooks y su recuperación;
- claims, leases y CAS de notificaciones y pagos;
- deduplicación y asociación de comprobantes de pago;
- la revisión **humana** como única autoridad sobre un pago;
- snapshots de nombre y precio en las líneas del pedido;
- el *money guard* del delivery;
- el direccionamiento determinístico del almacenamiento;
- la idempotencia de las notificaciones.

Cuando una fase necesite parametrizar uno de estos mecanismos por tenant, se
parametriza **el dato**, nunca el mecanismo.

## Stack

| Capa | Tecnología |
|---|---|
| Aplicación | Next.js 16 (App Router, React 19), TypeScript |
| Hosting | Vercel (runtime Node.js) |
| Base de datos | Supabase / PostgreSQL — migraciones SQL manuales |
| WhatsApp | Kapso (WhatsApp Cloud API). Objetivo: Kapso + Meta Cloud API directa, por conexión |
| Almacenamiento | Cloudflare R2 (privado, S3 API) |
| Cron / recuperación | Cloudflare Workers |
| Mapas | Mapbox Directions |
| IA (auxiliar) | OpenAI |
| Validación | Zod |
| Tests | Vitest (unitarios + evals contra PostgreSQL real) |

## Estructura

```text
src/
  app/            rutas (App Router): menú público, dashboard, API
  components/     UI (menú y dashboard)
  lib/            TODA la lógica de negocio, server-only
    agent/        asistente de WhatsApp (auxiliar, no toma pedidos)
    delivery/     Mapbox, tarifa y money guard
    kapso/        cliente, transporte y mensajes de WhatsApp
    menu/         catálogo y sesiones de menú
    orders/       pedidos, checkout web y notificaciones
    payment-proof/ comprobantes de pago, routing y revisión
    storage/      Cloudflare R2
    tenant/       TenantContext, resolver de tenant y tests de migraciones/bootstraps
    webhook/      recepción, firma e inbox durable
supabase/
  migrations/     30 migraciones SQL (esquema), aplicación MANUAL
  bootstrap/      datos iniciales por entorno (tenant, sede, conexión), aplicación MANUAL
cloudflare/       dos Workers de recuperación (cron), compartidos
docs/             arquitectura, runbooks y plan de migración
evals/            evals contra PostgreSQL real (concurrencia, dinero)
```

La lógica de negocio vive siempre en `src/lib/*` (server-only), nunca en
componentes visuales ni en el frontend.

## Desarrollo

```bash
npm ci          # instalar EXACTAMENTE lo que fija el lockfile
npm run dev     # servidor de desarrollo
npx tsc --noEmit
npm test        # suite de Vitest
npm run build
npm run lint
```

### Evals

Los evals corren contra una PostgreSQL real y **no** forman parte de `npm test`.
Son los que verifican concurrencia y dinero — la clase de fallo que un test
estático no puede ver:

```bash
npm run eval:payment-attempts   # concurrencia del routing de comprobantes
npm run eval:payment-bridge
npm run eval:delivery-tariff    # tarifa y money guard
npm run eval:selection
npm run smoke:r2
npm run smoke:payment-proof-repo
```

## Configuración

La configuración se lee de variables de entorno, validadas con Zod en
`src/lib/env/env.ts` (validación **lazy**: importar el módulo no valida nada).

Reglas que se respetan sin excepción:

- los secretos son **server-only**; nunca `NEXT_PUBLIC_`;
- un error de configuración menciona el **nombre** de la variable, jamás su valor;
- no hay valores de producción por defecto en el código. Si falta configuración
  obligatoria para una operación, esa operación **falla de forma explícita**.

Los nombres de las variables y su propósito están documentados en
`src/lib/env/env.ts` y en `docs/SETUP.md`. **Este repositorio no contiene
secretos ni valores de entorno.**

## Base de datos

Las migraciones de `supabase/migrations/` se aplican **manualmente**, en orden, y
son de sentido único. Ninguna se ejecuta automáticamente en el arranque ni en el
build.

Los scripts de `supabase/bootstrap/` son **datos**, no esquema. No consumen
número de migración. Se aplican una vez por entorno, con guardas que abortan si
el estado no es exactamente el previsto. Ver `docs/SETUP.md`.

## Remotes

| Remote | URL | Uso |
|---|---|---|
| `origin` | `github.com/rochayoan/smarky-orders-saas` | Repositorio oficial del SaaS |
| `la-fija` | `github.com/rochayoan/la-fija-orders` | Solo **referencia / fetch** |

El push a `la-fija` está **deliberadamente bloqueado** (`push → DISABLED`). El
repositorio original es un sistema en producción y esta migración jamás debe
escribir en él.

```bash
git remote -v   # la-fija debe mostrar push DISABLED
```
