/**
 * Detección determinística de intención de menú (Fase 6D.2E) — módulo PURO.
 *
 * Reemplaza en producción la necesidad de que el cliente escriba un código de
 * testing: reconoce frases naturales ("quiero pedir", "ver menú", "menu", …) con
 * normalización robusta (minúsculas, sin tildes, espacios colapsados) y matching
 * por FRASE/keyword controlada — NUNCA por substring ingenuo. Sin IA.
 *
 * Las NEGACIONES se evalúan ANTES que la intención positiva: "no quiero pedir"
 * jamás abre el menú. El trigger QA `TESTMENU9842` vive aparte (`menu-trigger`).
 */

/** Normaliza para matching: trim, minúsculas, NFD sin diacríticos, espacios colapsados. */
export function normalizeIntentText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '') // elimina diacríticos/tildes (marcas combinantes)
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Frases que solo activan por COINCIDENCIA EXACTA del texto completo normalizado.
 * Palabras sueltas o frases cortas donde un "empieza por" daría falsos positivos.
 */
const EXACT_PHRASES: ReadonlySet<string> = new Set([
  'menu', // "menú" normaliza a "menu"
  'carta',
  'pedir',
  'ordenar',
  'que tienen', // "qué tienen" → "que tienen"
]);

/**
 * Frases de intención que activan de forma EXACTA o como COMIENZO de frase
 * (p. ej. "quiero pedir una doble o nada" empieza por "quiero pedir").
 */
const PREFIX_PHRASES: readonly string[] = [
  'ver menu',
  'ver carta',
  'ver productos',
  'quiero pedir',
  'quiero ordenar',
  'quiero comprar',
  'quiero hacer un pedido',
  'quiero un pedido',
  'hacer pedido',
  'hacer un pedido',
];

/**
 * Negación explícita a nivel de PALABRA (nunca `includes("no")` ingenuo, que
 * daría falsos negativos con "numero", "mano", etc.). Cubre "no quiero pedir",
 * "ya no quiero pedir", "todavía/aún no quiero pedir", "no quiero ordenar", …
 */
const NEGATION = /\bno\b/;

/**
 * `true` solo si el texto expresa intención de ver/pedir del menú.
 *
 * Orden: (1) negación → false; (2) frase exacta o comienzo de frase controlada.
 * Cualquier otra cosa ("hola", "gracias", "precio", "comentario") → false.
 */
export function isMenuIntent(text: string | null | undefined): boolean {
  if (typeof text !== 'string') return false;

  const norm = normalizeIntentText(text);
  if (norm === '') return false;

  // 1. Negación primero: una negación explícita nunca abre el menú.
  if (NEGATION.test(norm)) return false;

  // 2. Intención positiva por frase/keyword controlada.
  if (EXACT_PHRASES.has(norm)) return true;
  return PREFIX_PHRASES.some((p) => norm === p || norm.startsWith(`${p} `));
}
