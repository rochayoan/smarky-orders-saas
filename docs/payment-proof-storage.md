# Almacenamiento de comprobantes de pago — Cloudflare R2

Fase 6D.2F.5D.2. Este documento es la referencia canónica del módulo
`src/lib/storage/` y de la configuración que lo acompaña (`.env.example` no se
versiona).

---

## 1. Qué guarda cada sitio

| | qué contiene | quién lo borra |
|---|---|---|
| **Postgres** (`payment_proofs`) | metadatos, análisis, revisión humana | nadie: la fila es permanente |
| **Cloudflare R2** | el archivo (JPG, PNG, WEBP, GIF, PDF) | la Lifecycle Rule, a los ~30 días |

Postgres nunca guarda binarios. R2 nunca guarda datos personales: el objeto lleva
solo su `Content-Type`, sin `x-amz-meta-*`, sin teléfono, sin pedido, sin WAMID.

Cuando el archivo caduca, **la fila sobrevive**. El comprobante deja de poder
verse, pero queda constancia de que existió, de cuándo llegó, de qué dijo el
análisis y de qué decidió la persona que lo revisó.

---

## 2. Arquitectura

```
src/lib/storage/
  config.ts                  credenciales, namespace, retención     (server-only)
  object-key.ts              key determinística + whitelist MIME    (puro)
  r2.ts                      PUT / GET / HEAD genéricos             (server-only)
  payment-proof-storage.ts   la política del dominio                (server-only)
```

La frontera importa: **`r2.ts` no sabe qué es un comprobante**. Recibe bucket,
key y bytes. Toda la política —MIME, tamaño, namespace, forma de la key— vive en
`payment-proof-storage.ts`. Eso es lo que hace reutilizable la capa de abajo y lo
que permitiría cambiar de proveedor tocando un archivo, que es justo lo que
promete la columna `storage_provider` de la migración 0017.

Ningún módulo escribe «la-fija» en ninguna parte. El namespace entra por
configuración.

### Lo que el módulo NO tiene

- **`deletePaymentProof`** — el borrado lo hace la Lifecycle Rule. Que la función
  no exista es la única garantía real de que un bug no destruye evidencia.
- **`listObjects`** — ninguna ruta operativa recorre el bucket.
- **`getSignedUrl`** — el navegador nunca recibe una credencial de acceso a R2.
- **multipart** — 8 MB entran en un PUT simple.

---

## 3. La object key

```
<namespace>/<yyyy>/<mm>/<proof_id>.<ext>

smoke/2026/08/8f3c2b1e-4d5a-4c7b-9e2f-1a3b5c7d9e4a.pdf
```

Todo sale de datos durables de la fila: el namespace de configuración, el año y
el mes de `created_at`, el `id`, y la extensión del MIME. **Nunca `now()`, nunca
un UUID nuevo por intento.**

Eso es lo que hace idempotente el reintento tras un crash: si el proceso murió
después de subir el objeto pero antes de marcar la fila, el reintento calcula
exactamente la misma key. Y como el `id` va dentro, ningún comprobante puede
escribir sobre el archivo de otro.

**El mes se calcula en UTC.** Bolivia es UTC−4: un comprobante recibido el 31 de
agosto a las 21:00 locales es el 1 de septiembre en UTC. Da igual cuál se elija
mientras sea siempre el mismo, y UTC es el único que un reintento reproduce con
seguridad, porque no depende de la zona horaria del proceso. Si se tomara la
fecha del reintento, uno que cruce el cambio de mes dejaría el objeto huérfano.

| MIME | extensión |
|---|---|
| `image/jpeg` | `jpg` |
| `image/png` | `png` |
| `image/webp` | `webp` |
| `image/gif` | `gif` |
| `application/pdf` | `pdf` |

`image/jpg` **no** se acepta: no es un MIME real. Si llega, falla ruidosamente
como `unsupported_mime` en vez de colarse por una lista laxa.

---

## 4. Variables de entorno

Todas server-only. Nunca `NEXT_PUBLIC_`, nunca en logs, nunca en la base de
datos, nunca devueltas desde un endpoint.

| variable | Production | qué es |
|---|---|---|
| `R2_ACCOUNT_ID` | (32 hex) | id de cuenta de Cloudflare |
| `R2_ACCESS_KEY_ID` | — | del API Token de R2 |
| `R2_SECRET_ACCESS_KEY` | — | **secreto**, se muestra una sola vez |
| `R2_BUCKET` | `payment-proofs` | bucket dedicado |
| `PAYMENT_PROOF_STORAGE_NAMESPACE` | `la-fija` | prefijo de esta instalación |
| `PAYMENT_PROOF_RETENTION_DAYS` | `30` | solo `storage_expires_at` |

Si falta cualquiera de las cinco primeras, el módulo devuelve `not_configured`
sin abrir ninguna conexión. El resto del sistema no cambia.

**No existe `R2_ENDPOINT`**, por la misma razón por la que no existe
`OPENAI_BASE_URL`: el endpoint se deriva de `R2_ACCOUNT_ID` y es constante en el
módulo. Una variable de más ahí permitiría que un valor mal puesto enviara una
petición firmada —y con ella el acceso al bucket— a un host arbitrario. Como el
id acaba dentro de un hostname, además se valida su forma antes de usarlo.

`PAYMENT_PROOF_RETENTION_DAYS` **no borra nada**. Solo escribe una fecha
informativa. Quien borra es Cloudflare.

---

## 5. Configuración en Cloudflare (pasos manuales)

1. **Crear el bucket** `payment-proofs`. Ubicación: **Automatic**, salvo que se
   confirme la región de las Functions en Vercel (ver §8).
2. **Comprobar que es privado**: sin dominio público, sin `r2.dev` habilitado,
   sin reglas de CORS.
3. **Crear un R2 API Token** con permiso **Object Read & Write**, *limitado a ese
   único bucket* — no Admin. Anotar Access Key ID, Secret Access Key (aparece una
   sola vez) y el Account ID.
4. **Lifecycle Rule**: alcance el bucket completo (sin prefix, porque el bucket
   es exclusivo de comprobantes), acción *Delete uploaded objects*, **30 días**.
5. **Variables en Vercel**: las seis, **solo en Production**. En Preview se dejan
   sin poner: apuntar Preview al mismo bucket mezclaría objetos de prueba con
   evidencia real, y sin variables Preview falla cerrado.
6. **Ejecutar el smoke** (§6).

El Secret Access Key no se pega en chats, informes ni comandos.

---

## 6. Smoke real

```
npm run smoke:r2
```

Lee las credenciales de `.env.local` (ignorado por git) y escribe bajo el
namespace **`smoke`**, nunca bajo el de la instalación: un objeto de prueba no
puede acabar al lado de evidencia real. Los objetos que deja los barre la
Lifecycle Rule a los 30 días, como todo lo demás.

Comprueba, en este orden: que la config del entorno es válida · que el PUT sube y
el objeto no estaba · que el HEAD ve tamaño y tipo · que el GET en flujo devuelve
los mismos bytes (sha256 idéntico) · que el GET acotado también · **que reintentar
el mismo comprobante NO sobrescribe y la verificación de contenido cuadra**
(`If-None-Match` + SHA-256) · **que otros bytes en la misma key dan
`object_conflict`** y que el objeto original queda intacto · **que R2 rechaza un
`Content-MD5` que no cuadra** · que una key inexistente da `not_found`.

Las tres en negrita son las que no se pueden probar con un doble: son
comportamiento del proveedor.

El caso del conflicto **no corrompe el bucket**: manda otros bytes a la misma key
determinística, y el `If-None-Match` impide que lleguen a escribirse.

No toca Supabase, ni el webhook, ni OpenAI. No manda nada a nadie. No lista el
bucket. No borra objetos.

---

## 7. Runbook — «el archivo ya no está»

`not_found` es un **estado esperado**, no una incidencia:

1. ¿La fila tiene más de 30 días? Entonces el Lifecycle hizo su trabajo. El
   comprobante ya no puede verse; los metadatos y la decisión humana siguen ahí.
2. ¿Tiene menos? Comprobar `capture_status`. Si es `failed`, el archivo nunca
   llegó a subirse y `capture_error_code` dice por qué.
3. `storage_expires_at` es **informativo**. R2 aplica el Lifecycle de forma
   asíncrona, así que un objeto puede sobrevivir algo más de 30 días, y la fecha
   de la columna puede desfasarse si alguien cambia la regla en Cloudflare sin
   cambiar `PAYMENT_PROOF_RETENTION_DAYS`. **Nunca se decide nada mirando esa
   columna**: se pregunta a R2, y se maneja `not_found` pase lo que pase.

Si se cambia la retención, hay que cambiarla en **los dos sitios**: la regla en
Cloudflare (que es quien borra) y la variable (que es quien escribe la fecha).

---

## 8. Región

No hay `vercel.json` ni ninguna configuración de región en el repositorio, así
que la región efectiva de las Functions **no puede determinarse desde el código**.
Se mira en Vercel → Project Settings → Functions → Function Region.

Mientras no se confirme, la ubicación del bucket es **Automatic**. Si resulta ser
`iad1` (Washington D.C.), ENAM es la elección coherente.

---

## 9. Decisiones que no se tocan

- **El navegador no recibe URLs firmadas.** El panel operativo pedirá el archivo
  a un endpoint autenticado que lo sirve **en streaming** desde R2. Por eso
  `getPaymentProofStream` no materializa el archivo: un PDF de varios MB no puede
  cargarse entero en la memoria de una función serverless.
- **La IA no borra ni oculta nada.** `not_payment_proof` es una clasificación, no
  una orden de borrado.
- **`media_sha256` nunca deduplica.** En 5D.0 se observó el mismo PDF enviado dos
  veces con el mismo sha256 y distinto `media_id`. La idempotencia es por WAMID.
- **`Content-MD5` no es identidad ni seguridad.** Es integridad del transporte
  S3, y nada más.
- **Un 412 no es un éxito por sí solo.** Ver §10.

---

## 10. Qué pasa cuando la key ya está ocupada

`putPaymentProof` manda siempre `If-None-Match: *`, así que un objeto existente
nunca se sobrescribe. Pero que la key esté ocupada prueba que **hay algo**, no que
sea lo nuestro: pudo llegar ahí por un bug anterior, una prueba manual, una
escritura histórica incompleta o una operación externa sobre el bucket.

```
PUT If-None-Match: *
├─ escribe            → ok · alreadyPresent: false        (1 petición)
└─ 412                → descarga el objeto existente      (2 peticiones)
   ├─ tamaño y SHA-256 coinciden  → ok · alreadyPresent: true
   ├─ no coinciden                → object_conflict
   ├─ pesa más que el tope        → object_conflict   (no puede ser nuestro)
   ├─ ya no está                  → transient         (el reintento lo subirá)
   └─ no se puede leer            → se propaga el fallo
```

**`object_conflict`** significa: *la key determinística ya existe pero contiene
otro contenido*. El objeto **no** se sobrescribe, **no** se borra, y la captura
**no** se da por almacenada. Pide diagnóstico humano, no un reintento automático.

El **ETag no se usa como prueba de identidad**: es un valor que calcula el
proveedor con reglas suyas, que cambian según cómo se subió el archivo. Comparar
contenido es la única respuesta que no depende de eso. `putObject` ni siquiera lo
devuelve, para que nadie caiga en la tentación.

El coste —una descarga de como mucho 8 MB— solo se paga en el camino excepcional:
un reintento tras un crash o una carrera entre dos capturas. En el camino normal
no hay ninguna petición extra.

Y son **dos protecciones distintas**, que conviene no confundir:

| | qué comprueba |
|---|---|
| `Content-MD5` | que **esta** transmisión llegó íntegra |
| 412 + SHA-256 | que el objeto **que ya estaba** es el mismo archivo |
