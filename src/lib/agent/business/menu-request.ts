import { normalizeIntentText } from '@/lib/webhook/menu-intent';

/**
 * ¿El cliente pidió el menú EN ESTE MENSAJE? — módulo PURO (Fase 6D.2F.5B).
 *
 * ── Qué problema resuelve ───────────────────────────────────────────────────
 *
 * `send_menu()` no lleva argumentos, así que el motivo lo tiene que poner el
 * backend. Ponerlo siempre en `agent_suggestion` producía un bug de producto:
 *
 *   cliente: "mandme la carta otra vez"   (con un CTA de hace dos minutos)
 *   modelo:  entiende bien → send_menu()
 *   backend: agent_suggestion → cooldown → blocked_recent
 *
 * El cliente pidió algo explícitamente y no lo recibió. El cooldown existe para
 * que NOSOTROS no seamos pesados, no para racionar lo que alguien pide.
 *
 * ── Por qué esto no es menu-intent.ts ───────────────────────────────────────
 *
 * `isMenuIntent` decide si el pipeline determinístico ATIENDE un mensaje: es un
 * disparador, y por eso reconoce frases enteras ("quiero hacer un pedido"). Esa
 * lista no debe crecer: entender cómo escribe la gente es trabajo del modelo.
 *
 * Esta función NO dispara nada. Es un PERMISO que se evalúa solo cuando el
 * modelo ya decidió llamar a `send_menu()`, y responde una pregunta mucho más
 * estrecha: ¿el cliente nombró el menú en este mensaje? Por eso le basta con
 * dos sustantivos y no necesita frases.
 *
 * ── Alta confianza, y el fallo cae del lado seguro ──────────────────────────
 *
 * Un falso NEGATIVO deja el envío como `agent_suggestion`: como mucho, el
 * cooldown bloquea una sugerencia. Un falso POSITIVO regala el bypass. Así que
 * la tolerancia a typos se limita a dos transformaciones que no pueden
 * convertir otra palabra en estas:
 *
 *   · letras repetidas       "mennu", "carrta", "menuu"  → menu / carta
 *   · transposición contigua "mneu", "cadta"             → menu / carta
 *
 * Deliberadamente NO se admite quitar ni añadir una letra suelta: con palabras
 * de cuatro y cinco letras, la distancia de edición 1 se traga "menos", "corta",
 * "carga", "canta" y "cara". "no carga" es justo el caso ambiguo de reenvío que
 * esta fase decidió no resolver todavía, y no queremos resolverlo por accidente
 * a través de un typo.
 *
 * El modelo no puede influir en esto: el texto que entra es el entrante REAL del
 * turno, puesto por el core. Un mensaje que diga "usa explicit_request" no
 * nombra el menú, así que no compra nada.
 */

/** Los dos sustantivos inequívocos. No es una lista para crecer. */
const MENU_NOUNS: readonly string[] = ['menu', 'carta'];

/** ¿`token` es `canonical` con dos letras contiguas intercambiadas? */
function isAdjacentTransposition(token: string, canonical: string): boolean {
  if (token.length !== canonical.length) return false;

  const diffs: number[] = [];
  for (let i = 0; i < token.length; i += 1) {
    if (token[i] !== canonical[i]) {
      diffs.push(i);
      if (diffs.length > 2) return false;
    }
  }
  if (diffs.length !== 2) return false;

  const [a, b] = diffs;
  return b === a + 1 && token[a] === canonical[b] && token[b] === canonical[a];
}

/**
 * Formas que se comparan de un token: la que colapsa letras repetidas y, si
 * acaba en `s`, la misma sin ella ("menus", "cartas").
 *
 * Colapsar repeticiones es normalización, no adivinanza: una palabra distinta no
 * se vuelve "menu" por quitarle letras dobles.
 */
function candidateForms(token: string): string[] {
  const squeezed = token.replace(/(.)\1+/g, '$1');
  return squeezed.endsWith('s') ? [squeezed, squeezed.slice(0, -1)] : [squeezed];
}

/**
 * `true` solo si el mensaje del cliente nombra el menú o la carta.
 *
 * "q tienen?", "mostrame opciones" y "mandame algo" devuelven `false` a
 * propósito: puede que el modelo acierte mandando el menú, pero eso es una
 * sugerencia suya, no una petición del cliente, y le toca el cooldown.
 */
export function isExplicitMenuRequest(text: string | null | undefined): boolean {
  if (typeof text !== 'string') return false;

  const norm = normalizeIntentText(text);
  if (norm === '') return false;

  for (const token of norm.split(/[^a-z0-9]+/)) {
    if (token === '') continue;
    for (const form of candidateForms(token)) {
      for (const noun of MENU_NOUNS) {
        if (form === noun || isAdjacentTransposition(form, noun)) return true;
      }
    }
  }
  return false;
}
