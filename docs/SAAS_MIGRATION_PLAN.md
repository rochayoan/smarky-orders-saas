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
FASE 1      Baseline SaaS
FASE 2      Tenant Core
FASE 3      DB Isolation & Integrity
FASE 4      Tenantize Existing Engines
FASE 5      Dynamic Tenant Configuration
FASE 6      Kapso Platform / Setup Link
FASE 7      Auth / Dashboard / Metrics
FASE 8      Self-Service Onboarding
FASE 9      Tenant A/B QA
FASE 10     La Fija Cutover
FASE 11     Hardening
```

| Fase | Alcance |
|---|---|
| **0 · Audit** ✅ | Auditoría técnica read-only. Mapa de dependencias single-tenant, invariantes a preservar, riesgos y modelo objetivo |
| **1 · Baseline SaaS** | Identidad técnica del repositorio, documentación real, y eliminación de defaults que apunten al deployment de La Fija. **Cero cambios de dominio** |
| **2 · Tenant Core** | `tenants`, `profiles`, `memberships`, `locations`, `whatsapp_connections`. El eje existe, pero todavía no manda |
| **3 · DB Isolation & Integrity** | `tenant_id` en las tablas de dominio, claves únicas compuestas, FKs compuestas, y RLS. La base deja de depender de que el código acierte |
| **4 · Tenantize Existing Engines** | Scope explícito en cada query y RPC: pagos, pedidos, notificaciones, sesiones, storage, agente. Incluye el lock de routing y todo lo que hoy se apoya solo en el teléfono |
| **5 · Dynamic Tenant Configuration** | Menú, categorías, tarifas de delivery, métodos de pago, QR, horarios, identidad del agente y branding pasan de código a datos por tenant |
| **6 · Kapso Platform / Setup Link** | Onboarding de WhatsApp por tenant y resolución del tenant desde el `phone_number_id` del evento |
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

### Kapso

Objetivo:

```text
tenant
→ Kapso customer
→ Setup Link
→ phone_number_id
→ whatsapp_connections
```

Hoy hay **un solo** `phone_number_id`, **un solo** secreto de webhook y un
cliente HTTP cacheado a nivel de módulo con ese número fijo.

> **No implementar Kapso Platform ni Setup Link todavía.** Es la Fase 6.

Dos puntos que la Fase 6 deberá cerrar y que conviene tener presentes desde
antes:

- `phone_number_id` debe ser **único global** en `whatsapp_connections`: es lo
  que hace posible la resolución inversa desde el webhook.
- Un `phone_number_id` desconocido debe **rechazarse**, nunca caer a un tenant
  por defecto.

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
- el almacenamiento **nunca** entrega a A un archivo de B.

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
