# SETUP — Smarky Orders SaaS

Guía para levantar el proyecto en local y preparar Supabase: variables de
entorno, migraciones y bootstraps de datos. Para desplegar en Vercel, ver
[DEPLOY_VERCEL.md](./DEPLOY_VERCEL.md). Estado de la migración multitenant:
[SAAS_MIGRATION_PLAN.md](./SAAS_MIGRATION_PLAN.md#estado-actual--registro-de-subfases).

## Requisitos

- Node.js 20+ (Next.js 16; probado con Node 24) y npm.
- Un proyecto de Supabase **exclusivo** para este sistema, con Supabase Auth
  presente (0027 referencia `auth.users`).

## 1. Instalar y correr en local

```bash
npm ci           # instala EXACTAMENTE lo que fija el lockfile
npm run dev      # http://localhost:3000
```

| Script | Qué hace |
|---|---|
| `npm run dev` | servidor de desarrollo |
| `npm run build` | build de producción (no necesita credenciales reales) |
| `npm run start` | sirve el build |
| `npm run lint` | ESLint |
| `npm test` | Vitest: tests unitarios, incluidos los tests estáticos de migraciones y bootstraps |
| `npx tsc --noEmit` | chequeo de tipos |
| `npm run eval:*`, `npm run smoke:*` | evals contra PostgreSQL / R2 reales; **no** forman parte de `npm test` |

## 2. Variables de entorno

Se definen en `.env.local`. Este archivo no se versiona: `.gitignore` excluye
`.env*`, y el repositorio no incluye un `.env.example`. La fuente de verdad de
nombres y comentarios es [`src/lib/env/env.ts`](../src/lib/env/env.ts).

Reglas:

- **Todas son server-only.** Ninguna usa `NEXT_PUBLIC_` y solo se leen desde
  `src/lib/env/env.ts`.
- La validación es **lazy**: corre cuando se usa un cliente, no al importar ni
  durante el build.
- Un valor vacío (`""`) cuenta como no definido. Un error de configuración
  nombra la variable, nunca su valor.
- No hay valores de producción por defecto. Si falta configuración obligatoria
  para una operación, esa operación falla de forma explícita.

| Grupo | Variables | Notas |
|---|---|---|
| Supabase | `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | **Únicas obligatorias para el esquema.** `service_role` omite RLS: solo backend |
| App | `APP_BASE_URL`, `MENU_SESSION_SECRET`, `VERCEL_INTERNAL_TOKEN`, `WEBHOOK_ASYNC_ACK` | Bearer de `/api/internal/*` y `/api/flow/order-summary`; firma de sesiones de menú |
| WhatsApp (Kapso) | `KAPSO_API_KEY`, `KAPSO_WEBHOOK_SECRET`, `KAPSO_PHONE_NUMBER_ID`, `KAPSO_API_BASE_URL` | Credenciales **globales** de un solo canal. `KAPSO_API_BASE_URL` solo para pruebas locales; en producción se omite. Ver la nota de abajo |
| WhatsApp (Meta Cloud API) | `META_CLOUD_ENABLED`, `META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN`, `META_GRAPH_API_VERSION`, `META_SYSTEM_USER_TOKEN`, `CHANNEL_CONSOLE_SESSION_SECRET` (consola `/conversaciones`) | **Solo en el deployment del sandbox de Meta. Nunca en Production.** Sin `META_CLOUD_ENABLED=true` el módulo está apagado; encendido a medias es un error explícito. Ver [`sandbox/meta-cloud/README.md`](../sandbox/meta-cloud/README.md) |
| Dashboard | `DASHBOARD_PASSWORD`, `DASHBOARD_SESSION_SECRET` | Contraseña compartida y firma de cookie |
| Telegram | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_CALLBACK_SECRET` | Alertas y decisiones de comprobante desde el grupo |
| Almacenamiento | `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `PAYMENT_PROOF_STORAGE_NAMESPACE`, `PAYMENT_PROOF_RETENTION_DAYS` | Comprobantes de pago en R2 privado |
| IA | `OPENAI_API_KEY`, `OPENAI_MODEL`, `AI_ENABLED`, `AI_ACCESS_MODE`, `AI_TEST_PHONES`, `AI_TEST_PHONE`, `AI_GUARD_MODE`, `AI_GUARD_PAUSE_MINUTES`, `AI_GUARD_HANDOFF_PAUSE_MINUTES`, `HUMAN_TAKEOVER_PAUSE_MINUTES` | Asistente auxiliar |

> **Nota multitenant / multiproveedor.** `KAPSO_PHONE_NUMBER_ID` y las demás
> credenciales `KAPSO_*` son el modelo single-tenant actual. A partir de 2C.P2
> el número de envío sale del `TenantContext`, no del entorno. En la Fase 6 las
> credenciales pasan a ser **por conexión** (Kapso o Meta Cloud API directa) y
> se guardan en un almacén de secretos. Ver
> [Proveedores de WhatsApp](./SAAS_MIGRATION_PLAN.md#proveedores-de-whatsapp--kapso--meta-cloud-api-directa).

## 3. Base de datos (manual)

> ⚠️ **Nada se ejecuta automáticamente.** Ni el arranque, ni el build, ni los
> tests aplican SQL. `[db.seed]` está desactivado en `supabase/config.toml`.
> Todo lo de esta sección lo aplica una persona, en orden, y comprueba el
> resultado.

Hay dos tipos de archivo SQL:

| Directorio | Qué contiene | Número de migración |
|---|---|---|
| `supabase/migrations/` | **Esquema**: 30 migraciones, `0001` → `0030`, de sentido único | sí |
| `supabase/bootstrap/` | **Datos** de un negocio concreto (tenant, sede, conexión) | **no** |

### Orden de aplicación en un entorno nuevo

Los bootstraps van **intercalados** entre las migraciones. 0029 rellena
`menu_items.tenant_id` resolviendo el tenant `la-fija` por slug, y aborta si no
existe. Por eso **no** se puede aplicar todo de una vez con `supabase db push`.

```text
1. migraciones 0001 → 0028
2. bootstrap/initial-tenant.sql               (2A.2A — exige exactamente 28 migraciones)
3. migraciones 0029 → 0030
4. bootstrap/initial-location-connection.sql  (2C.0  — exige exactamente 30 migraciones)
5. migraciones 0031+ (cuando existan)
```

Cada migración y cada bootstrap se aplica dentro de su propia transacción (lo
abren `begin; … commit;` en el propio archivo). Se aplican desde el SQL Editor
de Supabase o con `psql -v ON_ERROR_STOP=1`.

> `supabase/seed.sql` es el seed **heredado** del menú (anterior a 0029). No
> aporta `tenant_id`, así que después de 0029 falla por el `NOT NULL` de
> `menu_items.tenant_id`. **No se usa** para preparar entornos nuevos: el
> catálogo lo cargan las migraciones.

### Estado esperado de Production

Según las cabeceras de los scripts: 30 migraciones aplicadas (última `0030`),
`tenants = 1` (`la-fija`), `locations = 0` y `whatsapp_connections = 0`. El
siguiente paso pendiente es el bootstrap 2C.0.

## 4. Bootstraps de datos

Reglas comunes a todos:

- **No son idempotentes, a propósito.** Si el estado no es exactamente el
  previsto, abortan con un mensaje explícito, en lugar de hacer nada y
  devolver éxito. Sin `on conflict`.
- Resuelven el tenant **por slug**. Nunca usan un UUID literal ni "el primer
  tenant".
- Comprueban el resultado **antes del `commit`**: lo que debían escribir y lo
  que no debían tocar. Si algo no cuadra, revierte todo.
- Cada uno tiene su test estático en `src/lib/tenant/bootstrap-*.test.ts`.
  `supabase/bootstrap/` es una lista cerrada: un archivo nuevo exige añadirlo
  al test.

### `initial-tenant.sql` — 2A.2A ✅ aplicado

Crea el tenant `la-fija`. Se aplica después de 0028 y antes de 0029.

### `initial-location-connection.sql` — 2C.0 🟡 pendiente

Crea la **sede primaria** de La Fija y su **conexión de WhatsApp**
(`provider = 'kapso'`, `status = 'connected'`), unidas por una sola sentencia
con CTE. Es lo que permite que el resolver de 2C.1 encuentre el canal.

**Precondiciones**, que las guardas verifican:

- exactamente 30 migraciones, con la última `0030`. **Hay que aplicarlo antes
  de cualquier `0031`**;
- un solo tenant `la-fija`, en estado `active`;
- `locations = 0`, `whatsapp_connections = 0`, y el `phone_number_id` no está
  ya dado de alta;
- ninguna fila en las 12 tablas de dominio transaccionales (el assert final
  exige que sigan en 0).

**Los dos valores reales no están en el repositorio.** `__LOCATION_NAME__` y
`__KAPSO_PHONE_NUMBER_ID__` son marcadores que se sustituyen justo antes de
aplicar:

1. Copiar el archivo **fuera del repositorio**.
2. Sustituir **todas** las apariciones de los dos marcadores, también las de
   los comentarios. En el SQL ejecutable el nombre aparece 2 veces y el
   `phone_number_id` 3. El nombre de la sede lo da el propietario. El
   `phone_number_id` es el del número conectado en Kapso, como texto y sin
   convertirlo a número.
   - Si el nombre lleva una comilla simple, se escribe doble (`''`).
3. Comprobar que no queda ningún marcador:
   `grep -c -E '__LOCATION_NAME__|__KAPSO_PHONE_NUMBER_ID__' copia.sql` debe
   devolver `0`. No sirve buscar `__` a secas, porque un comentario de la
   guarda contiene `%__%`. Si quedara un marcador en el código, la guarda
   aborta antes de escribir.
4. Aplicar la copia con un rol que pueda escribir en `public` y leer
   `supabase_migrations.schema_migrations`.
5. Borrar la copia.

**Postflight** (solo lectura):

```sql
select l.name, l.is_primary, l.status,
       w.provider, w.status, right(w.phone_number_id, 4) as phone_last4,
       t.slug, t.status as tenant_status
  from public.whatsapp_connections w
  join public.locations l on l.id = w.location_id and l.tenant_id = w.tenant_id
  join public.tenants   t on t.id = w.tenant_id;
```

Resultado esperado: una fila con `la-fija`, `active`, `kapso`, `connected` y
`is_primary = true`.

## 5. Notas del esquema

- **RLS habilitado en todas las tablas, sin políticas.** El backend usa
  `service_role`; `anon` y `authenticated` están cerrados.
- **Eje tenant:** `tenant_id` existe en las 13 tablas de dominio, pero solo
  `menu_items` lo tiene obligatorio y relleno. El resto nace NULL hasta 2C.P2,
  y 2B.2 lo endurece.
- **Claves únicas todavía globales:** `menu_items.code`, `orders.order_number`
  y `agent_conversations.customer_phone`. Pasan a ser por tenant en 2E.
- **`whatsapp_connections.phone_number_id`** es único global entre las filas
  no nulas, y el CHECK de `provider` admite hoy solo `'kapso'` (se amplía en
  la Fase 6).
- **Idempotencia:** `webhook_events.event_id`, el WAMID en `agent_messages`, y
  una notificación por pedido y tipo.
- **Snapshots:** `order_items` guarda nombre y precio del momento. Los
  productos se desactivan con `is_active`, nunca se borran.
- Invariantes completos: [ARCHITECTURE.md](./ARCHITECTURE.md#invariantes-preservados).
