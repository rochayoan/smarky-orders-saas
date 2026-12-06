# Procedimiento — Supabase sandbox, Dokploy y Meta Cloud API

Pasos exactos para levantar el sandbox del App Review **desde cero**. Nada de
esto toca Production (proyecto Supabase `ifxneykzkuanlhqjfqsw`, deployment de
Vercel y número de La Fija).

> **Estos pasos no se han ejecutado.** Crean recursos nuevos en Supabase,
> Dokploy y Meta. Hazlos en este orden: cada uno necesita datos del anterior.

| # | Paso | Te deja |
|---|---|---|
| 0 | Prerrequisitos | — |
| 1 | Proyecto Supabase sandbox + migraciones | URL y clave de servicio |
| 2 | App de Meta, número, System User | `phone_number_id`, `waba_id`, token, app secret |
| 3 | Bootstrap del tenant demo | tenant `smarky-demo` con su conexión |
| 4 | Aplicación en Dokploy | `https://<host>` |
| 5 | Webhook en Meta | entrantes y estados llegando |
| 6 | Usuarios de la consola | acceso a `/conversaciones` |
| 7 | Prueba de punta a punta | evidencia para el screencast |
| 8 | Paquete del App Review | envío |

---

## 0. Prerrequisitos

- Supabase CLI 2.x (`supabase --version`).
- Un servidor con Dokploy y un (sub)dominio cuyo DNS controles, p. ej.
  `meta-sandbox.smarky.<tld>`.
- Cuenta de Meta for Developers y un **portafolio comercial de Smarky**, no el
  de La Fija. Para el App Review, el negocio tiene que estar verificado.
- Un número de WhatsApp **que no sea el de La Fija**: el número de prueba que
  da Meta, o uno propio de Smarky que no esté en la app de WhatsApp.
- La rama `feat/meta-cloud-api-review` en el remoto de GitHub. Hoy está **solo
  en local**: el push lo haces tú cuando lo apruebes.
- Un gestor de contraseñas para los 5 secretos de la tabla del paso 4.3.

---

## 1. Supabase: proyecto sandbox

### 1.1 Crear el proyecto

1. Supabase → **New project**. Organización de Smarky, nombre
   `smarky-meta-sandbox`, región cercana (p. ej. São Paulo). Guarda la
   contraseña de la base en el gestor.
2. Anota el **project ref** (Project Settings → General). Tiene que ser
   distinto de `ifxneykzkuanlhqjfqsw`.

### 1.2 Auth: sin registro público

Authentication → Sign In / Providers:

- **Allow new users to sign up: desactivado.** Las cuentas de la consola las
  creas tú (paso 6). Una cuenta registrada por libre no tendría membresía y no
  entraría, pero no tiene por qué existir.
- Email provider: activado (login con correo y contraseña).

### 1.3 Migraciones (con la CLI, no con el SQL Editor)

El bootstrap comprueba `supabase_migrations.schema_migrations`, y esa tabla
solo la llena `db push`. **Siempre con `--workdir`**: el `supabase/` de la raíz
está enlazado a Production.

```bash
# Desde la raíz del repo
supabase --workdir sandbox/meta-cloud link --project-ref <REF_SANDBOX>
cat sandbox/meta-cloud/supabase/.temp/project-ref   # ← tiene que ser <REF_SANDBOX>
supabase --workdir sandbox/meta-cloud migration list   # 6 locales, 0 remotas
supabase --workdir sandbox/meta-cloud db push
supabase --workdir sandbox/meta-cloud migration list   # 6 y 6
```

Si `project-ref` muestra `ifxneykzkuanlhqjfqsw`, **para**: estás enlazado a
Production.

### 1.4 Postflight del esquema (SQL Editor del sandbox, solo lectura)

```sql
select count(*) as migraciones, max(version) as ultima
  from supabase_migrations.schema_migrations;          -- 6 · 20261205100500

select c.relname as tabla, c.relrowsecurity as rls
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and c.relkind = 'r'
 order by 1;                                            -- rls = true en todas

select table_name, grantee, string_agg(privilege_type, ',' order by privilege_type)
  from information_schema.role_table_grants
 where table_schema = 'public' and grantee in ('anon', 'authenticated')
 group by 1, 2;                                         -- 0 filas
```

### 1.5 Claves

Project Settings → API Keys: copia la **URL del proyecto** y la clave
**`service_role`** (o la *secret key* `sb_secret_…`; supabase-js 2.110 acepta
las dos). Van solo al entorno de Dokploy. La clave pública (anon/publishable)
no la usa nada.

---

## 2. Meta: app, número y credenciales

### 2.1 App

1. developers.facebook.com → **Create app** → caso de uso **Connect with
   customers through WhatsApp** → portafolio de **Smarky**.
2. WhatsApp → **API Setup**: Meta crea una WABA de prueba con un número de
   prueba. Anota el **Phone number ID** y el **WhatsApp Business Account ID**.
3. Con el número de prueba, añade como destinatarios (máx. 5) los teléfonos
   con los que vas a probar.

**Número propio de Smarky (en lugar del de prueba):** añádelo en WhatsApp
Manager y verifícalo por SMS o llamada. Después, regístralo en el paso 2.4.

### 2.2 System User y token

Business settings (del portafolio de Smarky):

1. Users → **System users** → Add → rol **Admin**.
2. **Assign assets**: la app (control total) y la WABA (control total).
3. **Generate new token** → la app → caducidad **Never** → permisos
   `whatsapp_business_messaging` y `whatsapp_business_management`.
4. Guárdalo en el gestor. Es `META_SYSTEM_USER_TOKEN`. No lo pegues en chats,
   tickets ni en el historial de la shell.

### 2.3 App secret y versión

- App settings → Basic → **App secret** → `META_APP_SECRET`.
- `META_GRAPH_API_VERSION`: la versión actual que muestra el panel, en formato
  `vNN.N` (p. ej. `v24.0`).

### 2.4 Suscribir la app a la WABA y registrar el número

Sin `subscribed_apps`, Meta no manda los webhooks de esa WABA a la app.

```bash
read -rs META_TOKEN            # pega el token; no queda en el historial
export META_TOKEN
V=v24.0; WABA=<WABA_ID>; PHONE=<PHONE_NUMBER_ID>

curl -sS -X POST "https://graph.facebook.com/$V/$WABA/subscribed_apps" \
  -H "Authorization: Bearer $META_TOKEN"            # {"success":true}
curl -sS "https://graph.facebook.com/$V/$WABA/subscribed_apps" \
  -H "Authorization: Bearer $META_TOKEN"            # la app aparece en data

# Solo para un número PROPIO (el de prueba ya está registrado).
# El PIN de 6 dígitos queda como verificación en dos pasos: guárdalo.
curl -sS -X POST "https://graph.facebook.com/$V/$PHONE/register" \
  -H "Authorization: Bearer $META_TOKEN" -H "Content-Type: application/json" \
  -d '{"messaging_product":"whatsapp","pin":"<PIN_6_DIGITOS>"}'

unset META_TOKEN
```

---

## 3. Bootstrap del tenant demo

Igual que la sección 2 del [README](./README.md#2-bootstrap-del-sandbox):

1. Copia `supabase/bootstrap/demo-tenant-meta-connection.sql` **fuera** del repo.
2. Sustituye `__META_PHONE_NUMBER_ID__` y `__META_WABA_ID__` (todas las
   apariciones) por los ids del paso 2.
3. `grep -c -E '__META_PHONE_NUMBER_ID__|__META_WABA_ID__' copia.sql` → `0`.
4. Aplica la copia en el SQL Editor **del sandbox** y bórrala.

Crea `smarky-demo` → sede → conexión `meta_cloud` `connected` con
`credential_ref = env:META_SYSTEM_USER_TOKEN`. Aborta si detecta Production.

---

## 4. Dokploy

### 4.1 DNS

Registro `A` de `meta-sandbox.smarky.<tld>` → IP del servidor de Dokploy.
Espera a que resuelva antes de pedir el certificado.

### 4.2 Aplicación

1. Dokploy → **Create project** `smarky-meta-sandbox`. Sin nada más dentro:
   ningún recurso de Production.
2. **Create service → Application** `meta-sandbox`.
3. **Source**: GitHub → repositorio → rama `feat/meta-cloud-api-review`.
   **Autodeploy desactivado**: se despliega a mano, después de revisar.
4. **Build type: Nixpacks.** Start: el de `package.json` (`next start`,
   puerto 3000).

### 4.3 Variables (pestaña Environment)

| Variable | Valor |
|---|---|
| `NIXPACKS_NODE_VERSION` | `22` (Next 16.2 exige Node ≥ 20.9) |
| `SUPABASE_URL` | URL del proyecto **sandbox** (1.5) |
| `SUPABASE_SERVICE_ROLE_KEY` | clave de servicio del **sandbox** (1.5) |
| `META_CLOUD_ENABLED` | `true` (exacto) |
| `META_APP_SECRET` | 2.3 |
| `META_WEBHOOK_VERIFY_TOKEN` | `openssl rand -hex 24` |
| `META_GRAPH_API_VERSION` | 2.3, p. ej. `v24.0` |
| `META_SYSTEM_USER_TOKEN` | 2.2 |
| `CHANNEL_CONSOLE_SESSION_SECRET` | `openssl rand -hex 32` |

**No** definas `KAPSO_*`, `TELEGRAM_*`, `DASHBOARD_*`, `R2_*`, `OPENAI_*`,
`AI_*`, `MENU_SESSION_SECRET` ni `VERCEL_INTERNAL_TOKEN`. Sin ellas, las rutas
del motor comercial quedan cerradas (ver auditoría, S5). **Nunca** copies
estas variables `META_*` al proyecto de Production.

### 4.4 Dominio

Pestaña **Domains** → host `meta-sandbox.smarky.<tld>` · path `/` ·
**container port 3000** · **HTTPS activado** · certificado **Let's Encrypt**.
Meta exige HTTPS con certificado válido en el callback.

### 4.5 Despliegue

- **Una sola réplica.** La caché de plantillas vive en memoria del proceso, y
  una sola instancia evita desajustes de versión en las Server Actions.
- Deploy. En los logs, `next start` tiene que escuchar en 3000.
- Al redesplegar, una pestaña de la consola abierta desde antes puede pedir
  recargar la página.

### 4.6 Comprobación

```bash
H=https://meta-sandbox.smarky.<tld>
curl -sS $H/api/health                                    # {"ok":true,...}
curl -sS "$H/api/meta/webhook?hub.mode=subscribe&hub.verify_token=<VERIFY>&hub.challenge=123"   # 123
curl -s -o /dev/null -w '%{http_code}\n' "$H/api/meta/webhook?hub.mode=subscribe&hub.verify_token=mal&hub.challenge=1"  # 403
curl -s -o /dev/null -w '%{http_code}\n' -X POST $H/api/meta/webhook -d '{}'                     # 401 (sin firma)
curl -sI $H/conversaciones/login | grep -i -E 'x-frame-options|content-security-policy'          # DENY · frame-ancestors 'none'
```

---

## 5. Webhook en Meta

App → WhatsApp → **Configuration**:

1. **Callback URL**: `https://meta-sandbox.smarky.<tld>/api/meta/webhook`
2. **Verify token**: el de `META_WEBHOOK_VERIFY_TOKEN` → *Verify and save*.
   En los logs de Dokploy: `meta_webhook.verified`.
3. **Webhook fields → `messages`: Subscribe.** `message_template_status_update`
   es opcional: se acepta y no se guarda.

---

## 6. Usuarios de la consola

1. Supabase (sandbox) → Authentication → Users → **Add user** → correo +
   contraseña larga → **Auto confirm**. Copia el `id`.
2. SQL Editor del **sandbox**:

```sql
insert into public.memberships (user_id, tenant_id, role)
select '<ID_DEL_USUARIO>', id, 'owner' from public.tenants where slug = 'smarky-demo';
```

- `owner` crea plantillas; `staff` solo ve y envía.
- Para el App Review, crea un usuario **revisor** `owner` con contraseña
  propia; sus credenciales van en las instrucciones del envío.
- Para revocar: `delete from public.memberships where user_id = '…';`. Corta
  el acceso en la siguiente petición.

---

## 7. Prueba de punta a punta (graba la pantalla)

1. `https://<host>/conversaciones/login` → entra con el usuario `owner`.
2. Desde un teléfono destinatario, escribe «hola» al número → en ≤ 10 s
   aparece la conversación con **Ventana abierta**.
3. Responde con texto → ✓ Enviado → ✓✓ Entregado → ✓✓ Leído.
4. **Plantillas** → crea una `UTILITY`, p. ej.
   `Hola {{1}}, tu pedido {{2}} está listo.` con ejemplos → «En revisión».
   «Consultar estado» hasta que salga **Aprobada**.
5. En la conversación → **Plantilla** → elígela → rellena las variables →
   vista previa → Enviar → llega al teléfono.
6. Postflight (SQL del sandbox, solo lectura): consultas de las secciones 4,
   5 y 7 del [README](./README.md).

---

## 8. Paquete del App Review

Requisitos de Meta, según su
[documentación de App Review](https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/app-review):
acceso **Advanced** a `whatsapp_business_messaging` y
`whatsapp_business_management`; **screencast** obligatorio (no capturas) de
la interfaz **del negocio**; el envío forma parte del onboarding de **Tech
Provider**, que exige la verificación del negocio.

| Elemento | Dónde | Estado |
|---|---|---|
| Verificación del negocio (Smarky) | Business settings → Security Center | por hacer |
| Icono 1024×1024, categoría, dominio | App settings → Basic | por hacer |
| URL de política de privacidad | App settings → Basic | existe en la web corporativa de Smarky: pegar la URL |
| Instrucciones de eliminación de datos (URL) | App settings → Basic | existe en la web corporativa de Smarky: pegar la URL |
| Screencast `whatsapp_business_messaging` | Paso 7.1–7.3 y 7.5 | por grabar |
| Screencast `whatsapp_business_management` | Paso 7.4: crear plantilla → estado → aparece aprobada en el compositor | por grabar |
| Descripción de uso por permiso | Formulario del App Review | redactar: Smarky envía y recibe mensajes y gestiona plantillas **en nombre de sus negocios clientes** |
| Instrucciones para el revisor | Formulario | URL `/conversaciones/login` + usuario revisor (paso 6) |

- La interfaz está en español: añade **subtítulos o rótulos en inglés** al
  screencast.
- Da a los revisores `/conversaciones/login`, **no** `/`: la portada y el
  título por defecto todavía dicen «La Fija Orders» (auditoría A2).
