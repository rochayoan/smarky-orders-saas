# Smarky Orders SaaS

Plataforma de pedidos por WhatsApp para restaurantes.

Este repositorio es la evolución controlada de **La Fija Orders**
(`rochayoan/la-fija-orders`), un sistema de pedidos en producción para un solo
restaurante. Smarky Orders lo convierte en un SaaS multitenant **preservando el
motor existente**: no es una reescritura.

## Estado actual

**Baseline single-tenant heredada.** El comportamiento funcional es exactamente
el de La Fija Orders: un negocio, una sucursal, un número de WhatsApp.

El eje `tenant` **todavía no existe** — ni en la base de datos, ni en el código,
ni en la autorización. Introducirlo es el trabajo de las fases siguientes, y su
plan vive en [`docs/SAAS_MIGRATION_PLAN.md`](docs/SAAS_MIGRATION_PLAN.md).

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
| WhatsApp | Kapso (WhatsApp Cloud API) |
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
    webhook/      recepción, firma e inbox durable
supabase/
  migrations/     26 migraciones SQL, aplicación MANUAL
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
build. Ver `docs/SETUP.md`.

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
