# Agent Core — configuración y garantías

Documento **trackeado** de las variables de entorno del agente. `.env.example`
está cubierto por el patrón `.env*` de `.gitignore` y no se versiona, así que la
referencia canónica es esta.

## Variables

Todas son **opcionales** y **server-only** (nunca `NEXT_PUBLIC_`). Si falta
cualquiera de ellas el agente no llama a OpenAI y el sistema se comporta
exactamente como antes de la Fase 6D.2F.3.

| Variable | Efecto | Valor en producción hoy |
|---|---|---|
| `AI_ENABLED` | Interruptor general. **Solo la cadena exacta `true` enciende el agente.** Ausente, vacía, `TRUE`, `1` o cualquier otra cosa lo dejan apagado. | `true` (solo para `AI_TEST_PHONE`) |
| `AI_TEST_PHONE` | Único teléfono atendido, por **coincidencia exacta** de dígitos normalizados. Sin prefijos, listas ni comodines. | `59162139119` |
| `OPENAI_API_KEY` | Credencial del modelo. Sin ella, el agente queda apagado (`not_configured`) y **no se hace ninguna llamada externa**. | configurada |
| `OPENAI_MODEL` | Modelo a usar. Por defecto `gpt-4o-mini`. | `gpt-4.1-mini` |

El valor por defecto se deja en `gpt-4o-mini` a propósito: si `OPENAI_MODEL`
desapareciera del entorno, el `agent_runs.model` lo delataría en vez de fingir
que el despliegue sigue con el modelo previsto.

No existe `OPENAI_BASE_URL`. El host de OpenAI es una **constante** del
adaptador (`https://api.openai.com/v1/responses`): hacerlo configurable
permitiría que una variable mal puesta enviara el `Bearer` de la clave a un host
arbitrario, y no hay ningún requisito de proxy que lo justifique. En pruebas se
inyecta `fetch`, no se reapunta la URL.

## Tamaño de la respuesta

WhatsApp premia lo breve, así que el techo se pone en tres sitios que se
refuerzan entre sí:

| Control | Valor | Dónde |
|---|---|---|
| `max_output_tokens` | `300` | `LA_FIJA_MAX_OUTPUT_TOKENS`, con el mismo valor por defecto en el adaptador |
| `text.verbosity` | `low` | adaptador |
| `reasoning.effort` | `none` | adaptador |
| Prompt | "una o dos frases" | Business Adapter |

`effort: 'none'` no es solo latencia: los tokens de razonamiento **se descuentan
del mismo `max_output_tokens`**, así que sin él un modelo de razonamiento podría
agotar los 300 pensando y devolver `status: incomplete` — que esta fase descarta
sin enviar nada.

`reasoning` y `text` solo se envían a los modelos que los admiten
(`supportsResponseTuning`, hoy la familia `gpt-5.x`). Cambiar `OPENAI_MODEL` a
cualquier otro nombre no rompe el envío: los campos simplemente no se mandan.
`gpt-5` a secas queda fuera porque no acepta `effort: 'none'`.

**Hoy en producción no se envían**: el modelo es `gpt-4.1-mini`, que no
pertenece a esa familia. Los frenos activos son `max_output_tokens` y el
prompt. Funcionó como se diseñó — el primer turno real salió `completed` sin
que nadie tuviera que acordarse de quitar los campos.

## Qué puede afirmar el agente

Las reglas grounded viven en `src/lib/agent/business/prompt.ts`, no aquí:

> COMPRENDER = flexible · AFIRMAR = con respaldo · ACTUAR = solo el sistema

El agente entiende faltas de ortografía, abreviaciones y referencias
conversacionales, pero no afirma nada sobre productos, precios, ingredientes,
disponibilidad ni recomendaciones sin una fuente que lo respalde. Los claims de
**seguridad alimentaria** (gluten, celiaquía, alérgenos) son categoría aparte:
no se afirman ni siquiera teniendo la lista de ingredientes, porque el contacto
cruzado en cocina no está en ninguna lista.

El historial sirve para entender el contexto, **no** como fuente de hechos: una
afirmación previa del propio agente no se convierte en dato por estar escrita.
Lo único que se reafirma en cada turno es el system prompt.

El comportamiento semántico se mide con `docs/agent-eval-grounded.md` contra el
modelo real. **No se ejecuta desde `npm test`**: un modelo falso no puede
demostrar que el real no inventa.

## Herramientas (Fase 6D.2F.5B)

Dos, y ninguna recibe argumentos. No es una simplificación temporal: sin
parámetros no hay `force`, no hay `reason`, no hay filtros inventados y
no queda nada que validar más allá de "vino vacío".

| Tool | Qué hace | Autoridad |
|---|---|---|
| `get_menu_items` | nombre, precio y categoría de los productos activos | lee `menu_items`, la misma fuente que el resto del sistema |
| `send_menu` | envía el CTA del menú | delega en `dispatchMenu`; el `reason` lo pone el backend |

### Cuál se usa para qué

El criterio es **cuántos productos tendría que nombrar la respuesta**:

| La respuesta nombraría… | Herramienta |
|---|---|
| varios productos, una categoría entera, "lo que hay" | `send_menu` |
| uno o dos productos concretos | `get_menu_items` |

Reescribir el catálogo entero en un chat es peor experiencia que el CTA, que ya
existe y se ve mucho mejor — y encima gasta tokens en repetir algo que el
cliente puede abrir de un toque. Las dos juntas en el mismo turno son ruido:
CTA **o** dato, no ambos, salvo que el cliente pidiera las dos cosas.

La regla es **semántica y vive en el prompt y en las descripciones de las
tools**, no en una lista de frases. Nada de esto toca `menu-intent.ts` ni añade
keywords.

**Por qué se formula contando productos.** La primera versión separaba
"explorar" de "preguntar un dato", y `"q hamburguesas tienen?"` cae honestamente
en los dos lados: es una pregunta, y su respuesta es una lista. En el smoke de
producción el modelo la leyó como dato y enumeró las cuatro hamburguesas.
Contribuyó un error propio: la descripción de `get_menu_items` traía **"qué
extras hay"** como ejemplo de pregunta concreta — una categoría disfrazada de
dato puntual—, y generalizar de ahí a "qué hamburguesas hay" es exactamente lo
que un modelo debe hacer. Contar productos no tiene ese doble filo: la respuesta
es una y el propio modelo puede comprobarla sobre su borrador.

Se refuerza con una regla que el modelo puede autoaplicar: *si te descubres
enumerando productos, la respuesta correcta era mandar el menú*.

Y una prohibición nacida del caso real: después del CTA, **no volver a ofrecer
los precios**. La respuesta de producción terminó en *"¿Querés que te cuente
precios o algo más?"*, que deshace justo lo que el CTA acaba de resolver.

El grounding no se afloja: si el agente afirma un precio o un producto, tiene
que haberlo consultado. Recomendaciones subjetivas, ingredientes, dieta y
alérgenos siguen exactamente igual de prohibidos.

Lo que el modelo ve de cada producto es **más pobre** que la fila de base: sin
`id`, sin `code`, sin `is_active`, sin `sort_order`, sin timestamps. Y el
resultado incluye una nota explícita de que **no hay ingredientes ni alérgenos**
— porque una ausencia implícita el modelo la rellena deduciendo del nombre.

La `description` es el **copy de vitrina** que el cliente ya lee en `/menu`
(`PRODUCT_DESCRIPTIONS`), no una ficha técnica. Puede repetirse tal cual; de
ella **no** se concluye vegetariano, vegano, sin carne, sin gluten, libre de
alérgenos ni seguro para una alergia. La regla dura de alérgenos no la afloja
nada de esto.

`send_menu` devuelve solo `{sent, status}`: ni URL, ni token, ni WAMID, ni id de
la entrega. El enlace vive en el botón del CTA, no en la conversación con
OpenAI.

El **motivo** del envío lo decide el backend leyendo el entrante real del turno:
si el cliente nombró el menú va como `explicit_request` y si no, como
`agent_suggestion`. Es **observabilidad**: desde que se quitó el cooldown de
quince minutos, los dos motivos envían igual y ningún camino del código se
ramifica por ese valor. Y significa solo lo que dice — `agent_suggestion` es
"el entrante no nombró el menú", no "al agente se le ocurrió a él". El detalle está en `docs/menu-dispatch.md`; lo que
importa aquí es que el modelo no participa en esa decisión, ni siquiera
indirectamente: la tool no acepta argumentos y el texto que se clasifica no es
suyo.

**No hay ventana temporal que bloquee `send_menu`.** Un mensaje nuevo del
cliente puede producir un CTA nuevo; lo único que lo impide es el mismo WAMID.
Contener ráfagas es trabajo del buffering de Kapso y del Conversation Guard,
no de esta herramienta.

### Tool loop

`MAX_TOOL_STEPS = 3` rondas por turno. Política en TypeScript, no en la base:
el CHECK de `agent_runs.tool_rounds` solo exige que no sea negativo.

Pasado el tope, el run se cierra en `failed` con `tool.max_steps_exceeded`
**sin volver a llamar al modelo** y sin enviar nada.

Fail-safe en las dos formas en que el modelo puede equivocarse: una tool que no
existe devuelve `{error:'unknown_tool'}` y unos argumentos inventados
`{error:'invalid_arguments'}`, sin ejecutar nada. Lanzar convertiría una
alucinación en un 500 del webhook.

### Callarse después de mandar algo

El prompt autoriza mandar el CTA y no decir nada más. Pero para el core un texto
final vacío siempre había significado `model.empty_response` → `failed`: sin
herramientas, un modelo que no escribe es un modelo que falló. Con `send_menu`
eso dejó de ser cierto — el cliente ya tiene el menú en su WhatsApp.

La regla: **un texto vacío cierra el run en `completed` solo si alguna
herramienta de ese turno confirmó un efecto que el cliente ve.** Entonces no se
envía nada, no se fabrica texto y **no se persiste un `agent_messages` de IA
vacío**; la evidencia visible es el mensaje `actor=automation` del CTA. El turno
devuelve `completed_silent`.

La señal viaja en el contrato de las tools, no en el nombre de ninguna:

```ts
AgentToolOutcome = { result: unknown; userVisibleEffectConfirmed?: boolean }
```

El core nunca pregunta *"¿era `send_menu`?"* — un `if` por nombre de herramienta
dentro del core lo ataría a este negocio. La decide la tool desde el resultado
**real** de su dependencia, y `executeToolCall` la normaliza a booleano.

| Resultado de `dispatchMenu` | ¿Efecto visible? |
|---|---|
| `sent` | **sí** |
| `duplicate` | **sí** — el menú está en el chat |
| `failed` · `send_unknown` | no |
| `get_menu_items` (cualquier caso) | no — el cliente no ve una consulta |
| `unknown_tool` · `invalid_arguments` · `tool_failed` | no — no se ejecutó nada |

`send_unknown` es el que importa: ahí el proveedor no dio certeza, y cerrarlo
como éxito silencioso dejaría al cliente sin nada y sin rastro de que faltó
algo. La duda la sigue custodiando el ledger del menú.

El modelo no participa: la tool no acepta argumentos, la señal no viaja en el
`function_call_output` y nunca se deduce de su prosa. La decisión vive en el
core y no en el adaptador a propósito — para el transporte, una respuesta sin
texto y sin herramientas sigue siendo una anomalía; si es aceptable depende de
lo que pasó antes en el turno.

Observabilidad: `agent_runs.tool_rounds` guarda el contador. **Qué**
herramientas fueron no cabe en la tabla, así que va al log estructurado
(`agent_tools_used`) con los nombres y nada más — nunca argumentos ni
resultados. Añadir una columna sería una migración, y esta fase no la necesita.

## Historial ≠ contexto

La base guarda el historial completo; el modelo recibe una ventana. Y esa
ventana no es una copia: **lo que alguien dijo viaja con su texto; lo que el
sistema hizo, no**.

| Actor | Rol para el modelo | Contenido |
|---|---|---|
| `customer` | `user` | su texto real |
| `ai` | `assistant` | su texto real |
| `human` | `assistant` | su texto real — así el agente no repite lo que ya contestó una persona |
| `automation` (acción conocida) | **`system`** | una **línea de evento**, nunca el contenido de la fila |
| `automation` (acción desconocida) | — | **se omite** del contexto |

La línea, literal y completa:

> Evento del canal: el sistema envió un menú interactivo al cliente.

Es **factual y nada más**. No dice "no hace falta repetirlo" ni "ya fue
atendido": eso sería el cooldown otra vez, escrito en prosa, justo después de
haberlo quitado. Un mensaje nuevo del cliente puede necesitar el menú otra vez,
y eso lo decide el turno actual.

`ContextMessage` no lleva metadata: el repositorio lee `metadata.action` y lo
reduce en el sitio a una **lista blanca** (`toAutomationAction`, hoy solo
`send_menu`). Lo que sale hacia el core es un valor de un conjunto cerrado, y es
**fail-closed**: una acción que no esté en la lista **no llega al modelo**.
Describir en genérico algo que no sabemos interpretar sería inventar, y un
automatismo futuro no debería aparecer en la conversación hasta que alguien
decida cómo se cuenta. La fila sigue en la base.

El recorte de `maxMessages` se aplica **después** de proyectar: una fila
descartada no le roba sitio a un mensaje real.

**Por qué.** El 16-08-2026, ante `"Que opciones tienen?"`, el turno terminó sin
llamar a `send_menu` y con un texto que reproducía el mensaje del menú: mismo
copy, mismo emoji, sin botón. El copy estaba a mano porque la memoria del
automatismo guarda el cuerpo real del CTA —correcto para la base— y el contexto
lo proyectaba como si fuera una frase del asistente. Con el hecho, el agente no
vuelve a ofrecer un menú ya enviado; sin el copy, no lo puede imitar.

Esto corrige la **imitación**. No garantiza por sí solo que una pregunta amplia
acabe en `send_menu`: eso es selección de herramienta y se mide aparte.

## Fail-closed

Ninguna combinación parcial amplía el alcance:

| Configuración | Resultado |
|---|---|
| `AI_ENABLED` ausente | `disabled` — sin modelo, sin run |
| `AI_ENABLED=false` | `disabled` |
| `AI_ENABLED=true`, sin `OPENAI_API_KEY` | `not_configured` — sin llamada externa |
| `AI_ENABLED=true`, sin `AI_TEST_PHONE` | `phone_not_allowed` — no se atiende a nadie |
| `AI_ENABLED=true`, teléfono distinto | `phone_not_allowed` |

Un `no` **no crea `agent_runs`**: la tabla mide ejecuciones del agente, y
anotar cada mensaje de cada cliente mientras el despliegue está limitado a un
teléfono la dejaría sin significado.

## Garantías del pipeline

- El agente solo actúa donde el pipeline determinístico **declinó** el mensaje.
  `TESTMENU9842`, la intención de menú, las ubicaciones y los `nfm_reply` no
  pueden ser interceptados por construcción.
- **Solo texto.** Imagen, audio, vídeo, documento, sticker, `unknown`,
  `location` e `interactive` nunca llegan al modelo: esta fase no es multimodal
  y responder sin haber entendido el mensaje sería adivinar.
- El `agent_run` se **reclama antes** de gastar un token, con el UNIQUE de
  `source_message_id`. Una reentrega encuentra el run y no vuelve a llamar.
- Conversación pausada ⇒ `skipped_paused` en la barrera `pre_openai`, sin modelo
  y sin saliente de IA.
- Nunca se envía texto vacío ni truncado, y nunca se inventa una respuesta que
  el modelo no dio.

## Las dos barreras de pausa (6D.2F.5C.1)

Desde el ACK durable, el turno puede ejecutarse segundos —o minutos, si entra
por el recovery— después de que el mensaje llegara. En ese hueco cabe que una
persona tome la conversación desde WhatsApp Business App. **Un trabajo aceptado
no otorga permiso permanente para hablar.**

| Barrera | Cuándo | Cierre |
|---|---|---|
| `pre_openai` | antes del modelo | `skipped_paused` |
| `pre_send` | antes de **cada efecto visible** | ver abajo |

La segunda no es "después del modelo": es antes de cada salida, y hoy hay dos —
el texto final y **`send_menu`**, que ocurre *dentro* del bucle de herramientas,
antes del texto. Comprobar solo al final dejaría escapar el CTA.

El core no sabe cuál es cuál. Pregunta por la declaración estática
`producesUserVisibleEffect` de la herramienta, no por su nombre: un
`if (name === 'send_menu')` en el núcleo lo ataría a este negocio, y la
siguiente herramienta con efecto se olvidaría de la barrera sin que nada
avisara.

Cómo cierra el run:

| Al detectar la pausa | Cierre |
|---|---|
| nada visible aún | `skipped_paused` · `pre_send` |
| un efecto ya confirmado en una ronda anterior | `completed`, en silencio |

El segundo caso reutiliza el *silent completion* de 5B y su señal
`userVisibleEffectConfirmed`. Decir `skipped` sería mentir cuando el cliente ya
tiene el menú en la mano. **No hay estados nuevos**: `pre_send` llevaba en el
CHECK de 0014 desde el principio sin que nadie lo escribiera.

Y la pausa detiene al **agente**, no al negocio: `location`, `nfm_reply` y
`TESTMENU9842` siguen funcionando con la conversación pausada. El GPS de un
cliente al que atiende una persona sigue haciendo falta. Por eso la barrera vive
en el camino de salida del agente y **no** en el webhook.

**Carrera residual, reconocida:** entre la comprobación y la llamada HTTP quedan
milisegundos en los que la pausa podría escribirse. No se cierra en esta fase.

## Estados de `agent_runs`

`processing` → `sending` → `completed` | `failed` | `skipped_paused` |
`send_unknown`.

`send_unknown` significa **"desde aquí no hay certeza del desenlace"**, y nunca
se reenvía a ciegas. Se usa en dos situaciones distintas, que se distinguen por
`error_code`:

- `send.*` — el envío a Kapso no dio evidencia concluyente (timeout, error de
  red, 5xx, o un 2xx ilegible).
- `persist.ai_message_failed` — Kapso **sí** aceptó el envío y devolvió el
  WAMID, pero la escritura local falló. Aquí la incertidumbre es sobre nuestra
  contabilidad, no sobre el envío.

## Pendientes conocidos

- Persistir los salientes determinísticos del backend como `actor=automation`.
- Reconciliar un `send_unknown` cuyo mensaje sí salió: llegará su
  `whatsapp.message.sent` con `origin=cloud_api`, hoy clasificado como
  `system_outbound` y no persistido. `agent_runs` no tiene columna para un WAMID
  saliente, así que esa reconciliación tendrá que venir del evento del proveedor.
- Recuperación de runs colgados en `processing` / `sending`.
- Tools, function calling, multimodal y audio.
