# Shared Menu Dispatch

Documento **trackeado** de la única autoridad sobre el efecto *"mandarle el
menú a un cliente"* (Fase 6D.2F.5A).

## Por qué existe

Hasta 6D.2F.5A el CTA se enviaba directo desde el webhook. La única
idempotencia era que el mismo `source_message_id` producía el mismo token: un
reintento reenviaba el **mismo enlace**, pero lo reenviaba.

Con `send_menu()` a la vista, el envío pasa a tener dos puertas y ninguna puede
fiarse de la otra:

```
ruta determinística ─┐
                     ├→ dispatchMenu() → menu_send_deliveries → Kapso
send_menu() (agente) ┘
```

Desde 6D.2F.5B las dos puertas están conectadas y comparten dependencias:
`createMenuDispatchDeps()` se construye en un solo sitio y lo usan tanto el
webhook como la tool. Si cada una armara las suyas, "una sola autoridad sobre el
efecto" duraría hasta el primer despiste.

## Las dos protecciones, que no son la misma

| | Qué protege | Mecanismo |
|---|---|---|
| **Idempotencia técnica** | el mismo WAMID entrante jamás produce dos CTAs | `UNIQUE (source_message_id)` |
| **Anti-repeat de UX** | no spamear a quien no lo pidió | cooldown en TypeScript |

Un WAMID **nuevo** sí puede producir un CTA nuevo. Confundir ambas cosas es el
error caro: un bloqueo de 24 h "por idempotencia" dejaría sin menú a quien lo
pide otra vez porque no le cargó, que es de las cosas más normales que pasan en
WhatsApp.

## Orden de las operaciones

```
1. política (lectura)   ← solo `agent_suggestion` puede quedar bloqueada
2. sesión de menú       ← idempotente por source_message_id, sin efecto visible
3. CLAIM                ← inmediatamente antes del envío
4. Kapso                ← el único efecto irreversible
5. ledger → memoria
```

El claim va lo más **tarde** posible sin dejar de ir **antes** del envío. Así,
una fila en `pending` solo puede significar *"nos caímos durante la llamada a
Kapso"* — el caso ambiguo en el que no reenviar es exactamente lo correcto. Si
el claim fuera antes de crear la sesión, un fallo transitorio de base dejaría
ese mensaje del cliente sin menú para siempre.

## Estados

| Estado | Significado |
|---|---|
| `pending` | reclamado; pudo haber salido |
| `sent` | consta que salió: hay WAMID del proveedor |
| `failed` | consta que **no** salió (rechazo determinístico, 4xx) |
| `send_unknown` | pudo salir (timeout, red, 5xx, 2xx ilegible) |
| `blocked_recent` | la política dijo que no — una decisión, no un fallo |

El criterio `failed` vs `send_unknown` es el mismo que usa Agent Core y vive en
un solo sitio: `@/lib/kapso/send-outcome`.

## Motivos

| `reason` | Origen | ¿Cooldown? |
|---|---|---|
| `explicit_request` | el cliente lo pidió: `isMenuIntent` (ruta determinística) o `isExplicitMenuRequest` (ruta del agente) | no |
| `explicit_resend` | "no me llegó", "mandámelo otra vez" | no |
| `agent_suggestion` | nadie lo pidió; al agente le pareció útil | **sí, 15 min** |
| `qa_trigger` | `TESTMENU9842` | no |

**El motivo lo decide el backend**, a partir de qué detector disparó. La tool
`send_menu()` no lleva `force`, `bypass_cooldown` ni `explicit_resend`: no
acepta **ningún** argumento, y el `reason` se fija dentro de la propia tool. El
modelo puede pedir; no puede autorizarse.

### Quién compra el bypass del cooldown

Fijar el motivo en `agent_suggestion` para **toda** llamada del agente producía
un bug de producto:

```
cliente: "mandme la carta otra vez"   (con un CTA de hace dos minutos)
modelo:  entiende bien → send_menu()
backend: agent_suggestion → cooldown → blocked_recent
```

El cliente pidió algo explícitamente y no lo recibió. El cooldown existe para
que **nosotros** no seamos pesados, no para racionar lo que alguien pide.

Así que el backend clasifica el **entrante real del turno** —no la salida del
modelo— con `isExplicitMenuRequest` (`src/lib/agent/business/menu-request.ts`):

| El cliente… | `reason` | Cooldown |
|---|---|---|
| nombra el menú o la carta | `explicit_request` | no |
| pregunta cualquier otra cosa | `agent_suggestion` | sí |

No es `menu-intent.ts` y no debe convertirse en él. `isMenuIntent` **dispara**
el pipeline determinístico y por eso reconoce frases enteras; esto es un
**permiso** que solo se evalúa cuando el modelo ya decidió enviar, así que le
basta con dos sustantivos. Entender "mandme la carta" sigue siendo trabajo del
modelo — de hecho `isMenuIntent` no la reconoce, y por eso el mensaje llega al
agente.

La tolerancia a typos se limita a dos transformaciones que no pueden convertir
otra palabra en estas: **letras repetidas** (`mennu`, `carrta`) y
**transposición contigua** (`mneu`, `acrta`), más el plural. Se descarta la
distancia de edición 1, que con palabras de cuatro y cinco letras se traga
`menos`, `corta`, `carga` y `cara`. Y `no carga` es justo el reenvío ambiguo
que esta fase decidió no resolver: no queremos resolverlo de rebote por un typo.

El fallo cae del lado seguro: un falso negativo solo hace que el envío cuente
como sugerencia; un falso positivo regalaría el bypass.

`MENU_SUGGESTION_COOLDOWN_MINUTES` es política y vive en TypeScript, no en un
CHECK — mismo precedente que `tool_rounds` en 0014. Cambiarlo no debe exigir
una migración. Un envío que **no** salió no gasta cooldown: negarle el menú a
alguien por un fallo nuestro sería castigarle por algo que no hizo.

## Memoria del automatismo

Un envío confirmado se persiste en `agent_messages` como
`direction=outbound · role=assistant · actor=automation · content_type=interactive`,
con `metadata = {action: 'send_menu', resource_type: 'menu'}`.

Se guarda el **texto real del CTA**, no un marcador interno: el principio 4 de
0014 dice que `agent_messages` contiene solo mensajes reales del canal. Como el
contenido no es nulo, la ventana de contexto lo incluye, y el agente pasa a ver:

```
customer → automation (menú enviado) → customer
```

Sin esto veía dos mensajes del cliente seguidos, como si en medio no hubiera
pasado nada, y podía ofrecer el menú que se acababa de enviar.

## Token y URL

No aparecen en `menu_send_deliveries`, ni en `agent_messages.metadata`, ni en
logs, ni en errores, ni en ningún documento de observabilidad. El enlace vive
en el botón del CTA y en `menu_sessions` (hasheado). La fila del ledger dice
**qué** pasó, nunca **cómo** entrar al menú de nadie.

## Pendientes conocidos

- **Reenvío ambiguo**: "mandámelo otra vez", "no me llegó" y "no abre" sin un
  referente claro. Hoy caen en `agent_suggestion` y por tanto en el cooldown.
  Resolverlos pide mirar el contexto (la memoria del automatismo ya deja la
  huella del CTA), y eso es un clasificador aparte, no un typo más.
- Reconciliar un `send_unknown` que sí salió: llegará su
  `whatsapp.message.sent` con `origin=cloud_api`.
- Una fila `sent` cuya memoria conversacional falló queda sin mensaje en
  `agent_messages`. El ledger conserva la verdad; reconciliarlo es trabajo
  futuro.
- Dos envíos exactamente simultáneos con `reason='agent_suggestion'` y WAMIDs
  distintos pueden pasar los dos: la lectura del cooldown no es transaccional.
  El límite aceptado es el mismo que se documentó para el resume.
