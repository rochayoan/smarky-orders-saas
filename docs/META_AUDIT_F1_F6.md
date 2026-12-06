# Auditoría final — Meta Cloud API, F1–F6

Fecha: 2026-12-05 · Rama `feat/meta-cloud-api-review` · Commits auditados:
`f9313be` (F1–F2), `62b1d72` (F3), `b72fa2d` (F4), `0ebd552` (F5), `1d20de7` (F6).

**Alcance:** seguridad, aislamiento (de Production y entre tenants),
compatibilidad con la Graph API / webhooks de Meta y requisitos del App
Review. **Método:** lectura de código y de los tests de guarda, y pruebas de
mutación en F4–F6. **No incluye** una prueba contra Meta real: no hay sandbox
desplegado (procedimiento en
[`sandbox/meta-cloud/DEPLOY.md`](../sandbox/meta-cloud/DEPLOY.md)).

## Veredicto

El código está listo para desplegar el sandbox. **Lo único que bloquea el App
Review no es código:** la verificación del negocio y el onboarding de Tech
Provider. Las páginas legales ya existen en la web corporativa de Smarky (A1,
resuelto). Hay un hallazgo de
seguridad corregido en esta auditoría (S1) y uno medio abierto (S2), que es
aceptable mientras los usuarios sean pocos y conocidos.

| Severidad | Abiertos | Corregidos |
|---|---|---|
| Bloqueante (App Review) | — (A1 resuelto: páginas legales en la web corporativa) | — |
| Media | S2, A2 | S1 |
| Baja / informativa | S3, S4, M2, M3, M4 | — |

---

## 1. Seguridad

| Id | Hallazgo | Severidad | Estado |
|---|---|---|---|
| **S1** | La consola (`/conversaciones`) no enviaba cabeceras anti-enmarcado: otra web podía cargarla en un iframe e inducir clics (enviar un mensaje, crear una plantilla). | Media | **Corregido**: `next.config.ts` añade `X-Frame-Options: DENY`, `CSP frame-ancestors 'none'`, `Referrer-Policy: no-referrer` y `nosniff` solo en `/conversaciones/*`; hay test. Sin commit todavía. |
| **S2** | El login de la consola no tiene límite de intentos propio. Supabase Auth limita por IP de origen, pero esa IP es la del servidor: todos los intentos comparten un único cupo, lo que frena la fuerza bruta y a la vez permite bloquear el login a todos. | Media | Abierto. Mitigación sin código: registro público desactivado, pocos usuarios, contraseñas largas. Si hace falta, un *rate limit* de Traefik en Dokploy sobre `POST /conversaciones/login`. |
| **S3** | La sesión es un token firmado sin estado: cerrar sesión borra la cookie, pero una cookie robada vale hasta 8 h. | Baja | Aceptado. Cada petición revalida membresía y estado del tenant, así que revocar la membresía corta el acceso al instante. Cookie `httpOnly`, `secure`, `SameSite=Lax`, `path=/conversaciones`. |
| **S4** | Un único token de System User sirve a todos los tenants (MVP). | Baja | Aceptado para el App Review. Toda operación de plantillas va **dentro** de la WABA del tenant (nunca `GET /{template_id}`). Embedded Signup traerá un token por negocio (`vault:`, todavía sin implementar). |
| **S5** | El deployment del sandbox contiene también las rutas del motor comercial. | Info | Verificado: todas fallan cerradas sin sus variables. Kapso rechaza con secreto vacío (`!secret`), `/api/internal/*` y `/api/flow/*` exigen el token interno, el panel `/dashboard` se declara «no disponible», y menú/pedidos no tienen tablas en el sandbox. |

**Verificado sin hallazgos:**

- **Webhook:**
  - firma HMAC-SHA256 sobre los **bytes crudos** con el App Secret, comparada en tiempo constante, antes de parsear;
  - cuerpo limitado a 1 MiB;
  - verify token comparado en tiempo constante y challenge validado;
  - 200 **solo después** de persistir; 500 si falla la base, para que Meta reintente;
  - idempotencia por (conexión, WAMID).
- **Secretos:**
  - `credential_ref` con dos barreras (CHECK de la base y lista blanca en el código);
  - `Secret` imprime `[redacted]`;
  - los logs llevan códigos, nunca cuerpos, teléfonos, plantillas, mensajes de Meta ni tokens (comprobado por test en F6).
- **Transporte:**
  - host fijo `https://graph.facebook.com/vNN.N`;
  - `redirect: 'error'`, `no-store` y timeout;
  - solo dos archivos reciben `fetch`, y un test lo exige.
- **Base:**
  - RLS activo en todas las tablas;
  - sin permisos para `anon` ni `authenticated`;
  - funciones `security invoker` revocadas a `public`, `anon` y `authenticated`.
- **Consola:**
  - cada Server Action reverifica la sesión;
  - tenant, conexión, WABA y destinatario nunca salen del cliente;
  - el rol sale de la sesión;
  - Next compara el `Origin` de las Server Actions (CSRF).
- **Apagado por defecto:** sin `META_CLOUD_ENABLED=true` el webhook y la consola responden 404 sin tocar la base.

## 2. Aislamiento

| Frontera | Garantía | Prueba |
|---|---|---|
| Sandbox ↔ Production (datos) | Proyecto Supabase propio con `--workdir` aparte. El bootstrap aborta si ve `orders`, `payment_proofs`, `menu_items` o el tenant `la-fija`. | Guardas del SQL y `sandbox-schema.test.ts` |
| Sandbox ↔ Production (despliegue) | Production no define `META_*`, así que todo el módulo da 404. | Tests de `config` y del webhook |
| Canal ↔ motor comercial | `src/lib/channel/` y la consola no importan pedidos, pagos, menú, agente, Kapso ni el panel. | `isolation.test.ts` (canal y consola) |
| Tenant ↔ tenant (lecturas) | Cada consulta lleva `.eq('tenant_id')`, y además se descarta en código cualquier fila ajena. | `repository.test.ts` con una base que ignora el filtro |
| Tenant ↔ tenant (escrituras) | Las RPC comprueban tenant, conexión y proveedor en la misma transacción. | Tests SQL de F3 y F4 |
| Tenant ↔ tenant (plantillas) | La caché se indexa por tenant + WABA, y la WABA sale de las conexiones del tenant. | Mutaciones M2 y M3 de F6, detectadas |
| Número de La Fija | No aparece en el sandbox; los marcadores del bootstrap se sustituyen fuera del repo. | Revisión |

Pruebas de mutación: 5 en F4, 3 en F5 y 7 en F6. Todas detectadas.

## 3. Compatibilidad con Meta

| Id | Punto | Estado |
|---|---|---|
| — | Verificación GET (`hub.mode`, `hub.verify_token`, `hub.challenge` en texto plano) | ✓ |
| — | `X-Hub-Signature-256: sha256=…` sobre el cuerpo crudo | ✓ |
| — | `messages`: entrantes por `metadata.phone_number_id` y estados `sent`/`delivered`/`read`/`failed` con su error | ✓ |
| — | Estados que llegan antes que el WAMID saliente: se guardan en espera y se aplican al registrarlo | ✓ |
| — | Envío `POST /{phone_number_id}/messages`, texto (`preview_url:false`) y plantilla con `components` | ✓ |
| — | Ventana de 24 h calculada con el reloj de la base; las plantillas salen siempre | ✓ |
| — | A lo sumo una vez: sin reintentos (la Graph API no tiene clave de idempotencia); timeout o 5xx → «entrega desconocida» | ✓ |
| — | Plantillas: `GET`/`POST /{waba_id}/message_templates`, paginación con cursor `after`, `parameter_format`, variables posicionales y con nombre en el envío | ✓ |
| — | Valores de variables: sin `\n`/`\t` ni más de 4 espacios seguidos (error 132018) | ✓ |
| **M1** | `META_GRAPH_API_VERSION` acepta `vNN.N`: vale para las versiones actuales | ✓ (revisar al cambiar de versión) |
| **M2** | `subscribed_apps` y `register` no están automatizados | Por diseño: pasos manuales en DEPLOY 2.4. Embedded Signup los automatizará. |
| **M3** | `message_template_status_update` se acepta y no se guarda | Aceptado: el estado se consulta en Meta («Consultar estado»). |
| **M4** | Entrantes multimedia: solo se muestra el tipo (Imagen, Audio…), sin descargar el archivo | Aceptado para el MVP: no hace falta para los dos permisos. |

## 4. Requisitos del App Review

Fuente: [App Review — WhatsApp Business Platform](https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/app-review).

| Requisito de Meta | Cómo se cumple | Estado |
|---|---|---|
| Acceso Advanced a `whatsapp_business_messaging` | Bandeja, respuesta, estados de entrega y envío de plantillas (F3–F5) | ✓ funcionalidad |
| Acceso Advanced a `whatsapp_business_management` | Crear plantilla, consultar su estado y usarla aprobada (F6) | ✓ funcionalidad |
| Screencast de la interfaz **del negocio**, no capturas | Guion en DEPLOY 7 | por grabar |
| Negocio verificado / onboarding de Tech Provider | Business settings | por hacer |
| Credenciales para el revisor | Usuario `owner` del sandbox (DEPLOY 6) | por crear |

| Id | Hallazgo | Severidad |
|---|---|---|
| **A1** | App settings → Basic exige la URL de la **política de privacidad** y la de las **instrucciones de eliminación de datos**. **Resuelto:** ya están publicadas en la web corporativa de Smarky; solo hay que pegar sus URL en el panel de la app (DEPLOY 8). | Resuelto |
| **A2** | La portada `/` y el `<title>` por defecto dicen «La Fija Orders». La consola tiene título propio, pero un revisor que abra `/` vería otra marca. | Media: entregar siempre `/conversaciones/login`. Hacer la portada neutra tocaría la de Production, así que no se ha cambiado sin decisión. |
| A3 | La interfaz está en español. | Info: subtítulos en inglés en el screencast. |

## 5. Cambios de esta auditoría (sin commit)

- `next.config.ts`: cabeceras de seguridad para `/conversaciones/*` (S1).
- `src/lib/channel-console/isolation.test.ts`: test de esas cabeceras.
- `sandbox/meta-cloud/DEPLOY.md`: procedimiento Supabase → Meta → Dokploy → App Review.
- `sandbox/meta-cloud/README.md`: Vercel sustituido por Dokploy en el arranque.
- Este documento.
