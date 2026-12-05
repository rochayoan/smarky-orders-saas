# Sandbox — WhatsApp Cloud API directa (App Review de Meta)

Entorno **aislado de Production** para construir y demostrar el MVP de Meta
Cloud API: enviar, recibir, ver conversaciones y gestionar plantillas. Plan
completo en
[`docs/SAAS_MIGRATION_PLAN.md`](../../docs/SAAS_MIGRATION_PLAN.md#pista-meta-cloud-api--app-review).

> **Nada de este directorio toca Production.** Otro proyecto de Supabase, otro
> proyecto de Vercel, otro número de WhatsApp, otra numeración de migraciones.

## Qué hay aquí

```text
sandbox/meta-cloud/supabase/
  config.toml                         project_id smarky-meta-sandbox · puertos +1000 · sin seed
  migrations/
    20261205100000_sandbox_base.sql           set_updated_at() (= 0001 + 0028)
    20261205100100_tenant_core.sql            copia LITERAL de 0027
    20261205100200_connection_tenant_key.sql  clave (tenant_id, id) de 0030
    20261205100300_whatsapp_channel.sql       módulo de canal multiproveedor (lo nuevo)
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
> Supabase, Vercel y Meta.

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

### 3. Vercel: proyecto aparte, mismo repositorio

Variables, **solo** en ese proyecto y **solo** como server-side:

| Variable | Valor |
|---|---|
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | las del proyecto **sandbox** |
| `META_CLOUD_ENABLED` | `true` (la cadena exacta) |
| `META_APP_SECRET` | App secret de la app de Meta |
| `META_WEBHOOK_VERIFY_TOKEN` | cadena aleatoria de 24 caracteres o más que eliges tú; la misma se configura en Meta |
| `META_GRAPH_API_VERSION` | p. ej. `v24.0` |
| `META_SYSTEM_USER_TOKEN` | token del System User. La conexión lo referencia como `env:META_SYSTEM_USER_TOKEN` |

**No** definas en el sandbox `KAPSO_*`, `TELEGRAM_*`, `R2_*`, `OPENAI_*` ni
`DASHBOARD_*` de Production: el MVP no las necesita.

**Nunca** definas ninguna variable `META_*` en el proyecto de Production.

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
2. Copiar `20261205100300_whatsapp_channel.sql` a `supabase/migrations/` con el
   **siguiente número libre** (0031 si nada lo ha ocupado antes).
3. Actualizar el test de no interferencia de `sandbox-schema.test.ts`, que hoy
   exige que Production no contenga el módulo.

La migración solo depende de `tenants`, `whatsapp_connections` (0027), la clave
de 0030 y `set_updated_at()`. Production ya tiene las cuatro.
