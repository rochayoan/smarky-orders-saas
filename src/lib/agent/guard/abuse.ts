/**
 * LÉXICO DE AGRESIÓN DEL CONVERSATION GUARD (Fase 6D.2F.7) — módulo PURO.
 *
 * ── Por qué esto no contradice la política del Guard ────────────────────────
 *
 * `policy.ts` deja fuera "cliente molesto" a propósito y para siempre: no es
 * medible sin un juicio, y un juicio equivocado silencia a un cliente real.
 * Esto NO es eso. Aquí no se mide enfado, ni tono, ni intención: se mira si
 * aparecen palabras de una LISTA CERRADA, escrita a mano, que se puede leer
 * entera en treinta segundos y discutir término a término. Un cliente furioso
 * que escribe "esto es un desastre, llevo media hora esperando" no dispara
 * nada, y debe seguir sin dispararlo.
 *
 * La diferencia práctica: "está molesto" es una opinión sobre una persona;
 * "el mensaje contiene la palabra X" es una afirmación sobre un texto.
 *
 * ── Lo que esta señal SIRVE para hacer, y lo que no ─────────────────────────
 *
 * Sirve para dejar de contestar. No sirve, ni debe usarse nunca, para juzgar al
 * cliente, para bloquearlo, para negarle atención humana ni para escribirle
 * nada distinto: la conversación pasa a una persona, que decide con criterio lo
 * que una lista de palabras no puede decidir.
 *
 * ── Por qué hace falta un UMBRAL y no basta con un acierto ──────────────────
 *
 * En Bolivia varias de estas palabras se usan como énfasis y no contra nadie
 * ("qué mierda de calor", "está de puta madre"). Un solo acierto no distingue
 * el énfasis de la agresión, y no hay forma determinista de que lo distinga.
 * Por eso la regla de `policy.ts` exige DOS mensajes: el énfasis suelto no
 * pausa a nadie, y una andanada sí. Ver `GUARD_THRESHOLDS.abuseMessages`.
 *
 * ── Qué NO está en la lista, y por qué ──────────────────────────────────────
 *
 * Fuera quedan los términos ambiguos que en Production aparecieron sin agredir
 * o que significan otra cosa en el contexto de un restaurante: `gato`, `pavo`,
 * `caca`, `asco`, `horrible`, `pésimo`, `basura`, `estafa`, `robo`. Varios son
 * QUEJAS legítimas —"esta hamburguesa es una basura" es un cliente al que hay
 * que atender, no callar— y esa es exactamente la clase de mensaje que el
 * agente no puede dejar de recibir.
 *
 * También quedan fuera tres que sí son insultos pero no se pueden separar de su
 * uso inocente sin mirar el contexto: `carajo` (interjección de frustración
 * legítima: "carajo, llevo una hora esperando"), `concha` suelto (apellido, y
 * marisco) y `gil` (apellido). Solo entra `conchatumadre`, que no tiene lectura
 * ambigua ninguna.
 */

/**
 * Normalización para BUSCAR en el texto. Más agresiva que la de
 * `normalizeForCompare`, y por un motivo distinto: allí se comparan dos textos
 * entre sí y quitar tildes cambiaría el significado; aquí se busca un término
 * dentro de un texto que alguien escribió a propósito para que se entienda.
 *
 * Tres pasos, todos reversibles de leer:
 *   1. minúsculas y tildes fuera        "PUTÁ" → "puta"
 *   2. sustituciones leet mínimas       "pvt4" → "pvta", "m1erda" → "mierda"
 *   3. repeticiones de 3+ a una sola    "putaaaa" → "puta"
 *
 * No hay distancia de edición ni similitud difusa: eso volvería a meter un
 * umbral subjetivo por la puerta de atrás.
 */
export function normalizeForAbuse(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[04]/g, (d) => (d === '0' ? 'o' : 'a'))
    .replace(/1/g, 'i')
    .replace(/3/g, 'e')
    .replace(/5/g, 's')
    .replace(/[@]/g, 'a')
    .replace(/\$/g, 's')
    .replace(/(.)\1{2,}/g, '$1');
}

/**
 * LA LISTA. Cerrada, explícita y ordenada por familias para que se pueda
 * revisar. Cada entrada se busca como palabra completa (ver `ABUSE_PATTERN`),
 * de modo que `puta` no acierte dentro de `disputa` ni `ctm` dentro de otra
 * sigla.
 *
 * Las formas femenina/masculina y singular/plural van escritas una a una en vez
 * de con un sufijo comodín: un `\w*` al final convertiría `mierda` en `mierdo`,
 * `mierdas` y también en cualquier palabra que empiece igual, y ese es
 * justamente el tipo de acierto que nadie puede prever leyendo la lista.
 */
export const ABUSE_TERMS: readonly string[] = [
  // Insultos directos a la persona.
  'pelotudo', 'pelotuda', 'pelotudos',
  'boludo', 'boluda',
  'imbecil', 'imbeciles',
  'idiota', 'idiotas',
  'estupido', 'estupida', 'estupidos', 'estupidas',
  'tarado', 'tarada', 'tarados',
  'cojudo', 'cojuda', 'cojudos',
  'pendejo', 'pendeja', 'pendejos',
  'culiado', 'culiao', 'culeado',
  'maricon', 'maricones',
  'forro', 'sorete',
  // Familia de "puta" y derivados dirigidos.
  'puta', 'puto', 'putas', 'putos', 'pta', 'ptm',
  'hijueputa', 'hijoputa', 'joputa', 'hdp',
  'conchatumadre', 'ctm', 'csm',
  'malparido', 'malparida',
  // Soez genérico. Solo cuenta con el umbral de dos mensajes.
  'mierda', 'mierdas',
  'verga', 'vergas', 'vrga',
  'chupame', 'chupamela', 'mamame', 'mamamela',
];

/**
 * Un solo patrón compilado UNA vez. `\b` no vale con acentos ya eliminados y
 * con dígitos sustituidos, así que el límite se declara a mano: o principio/fin
 * de cadena, o algo que no sea una letra.
 */
const ABUSE_PATTERN = new RegExp(
  `(?:^|[^a-z])(?:${ABUSE_TERMS.join('|')})(?:[^a-z]|$)`,
);

/**
 * ¿Este texto del cliente contiene agresión léxica?
 *
 * Devuelve un booleano y nada más: no puntúa, no gradúa y no dice cuál acertó.
 * Quién acumula y cuándo se actúa es decisión de `policy.ts`, que es donde
 * están todos los umbrales del Guard.
 */
export function hasAbusiveLanguage(text: string): boolean {
  return ABUSE_PATTERN.test(normalizeForAbuse(text));
}
