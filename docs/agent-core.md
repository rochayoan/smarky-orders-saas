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
