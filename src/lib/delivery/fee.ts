/**
 * Tarifario de delivery de La Fija (Subfase C — tarifa v2) — módulo PURO.
 *
 * Trabaja EXCLUSIVAMENTE con metros enteros: la banda se elige con aritmética
 * ENTERA, la misma que usa el money guard de `apply_delivery_quote_v2` (0025).
 * NO llama a Mapbox ni a la red. La tarifa jamás se "inventa": una distancia
 * inválida se rechaza en vez de redondearse.
 *
 * == La tarifa es una TABLA, no una fórmula ==================================
 *
 * Los saltos son irregulares —+2 hasta la banda 6, luego +3, +3, +2, +2, +3 en
 * adelante—, así que cualquier fórmula sería una aproximación, y una
 * aproximación sobre dinero es un error con retraso. Las 16 bandas van escritas
 * una a una, y la RPC v2 las repite como defensa final: si el importe no
 * coincide EXACTAMENTE con la banda, la base rechaza la cotización.
 *
 * MANTENER SINCRONIZADO con `v_tarifa` en
 * `supabase/migrations/0025_delivery_tariff_v2_and_manual_quote.sql`.
 *
 * La sincronía NO se protege comparando las dos tablas entre sí, sino anclando
 * cada una por separado al MISMO tarifario aprobado, transcrito a mano en cada
 * prueba:
 *
 *   - `fee.test.ts` fija la tabla TypeScript de aquí contra esa transcripción;
 *   - `migration-0025.test.ts` fija, de forma independiente, la tabla SQL de
 *     `v_tarifa` contra la suya.
 *
 * Dos anclas y no una comparación directa, a propósito: comparar `fee.ts` con
 * el SQL pasaría en verde si ambos se movieran a la vez. Anclados por separado,
 * un desvío en cualquiera de los dos lados pone en rojo la prueba de ESE lado.
 *
 * == Por encima de 16 000 m NO hay tarifa automática =========================
 *
 * No es «fuera de cobertura»: ahí SÍ se reparte, y el precio lo pone una
 * persona desde el dashboard. Este módulo devuelve `manual_quote` y el
 * orquestador lleva el pedido a `pending_manual`, vivo y esperando precio.
 *
 * `out_of_coverage` ya no se produce por distancia en ningún punto del flujo v2
 * (ver la cabecera de 0025): el valor sobrevive solo por compatibilidad con los
 * pedidos históricos y con las RPC v1, que no se tocan.
 *
 * Este módulo es la ÚNICA fuente de verdad del tarifario y del techo
 * automático: nada más en el código debe redefinir estos valores.
 */

/** Ancho de cada banda (m). La banda k cubre ((k-1)*1000, k*1000]; la 1 incluye el 0. */
export const DELIVERY_BAND_METERS = 1000;

/**
 * LA TARIFA APROBADA, en Bs, por banda de 1 km. Índice 0 = banda 1 (0–1000 m).
 *
 * banda  1 → 0–1000 m        Bs 10      banda  9 →  8001–9000 m   Bs 28
 * banda  2 → 1001–2000 m     Bs 12      banda 10 →  9001–10000 m  Bs 30
 * banda  3 → 2001–3000 m     Bs 14      banda 11 → 10001–11000 m  Bs 33
 * banda  4 → 3001–4000 m     Bs 16      banda 12 → 11001–12000 m  Bs 36
 * banda  5 → 4001–5000 m     Bs 18      banda 13 → 12001–13000 m  Bs 39
 * banda  6 → 5001–6000 m     Bs 20      banda 14 → 13001–14000 m  Bs 42
 * banda  7 → 6001–7000 m     Bs 23      banda 15 → 14001–15000 m  Bs 45
 * banda  8 → 7001–8000 m     Bs 26      banda 16 → 15001–16000 m  Bs 48
 */
export const DELIVERY_TARIFF_BS = [
  10, 12, 14, 16, 18, 20, 23, 26, 28, 30, 33, 36, 39, 42, 45, 48,
] as const;

/**
 * Techo de la cotización automática (m). Por encima el precio lo pone una
 * persona: `manual_quote`. Se deriva de la tabla para que no puedan divergir.
 */
export const DELIVERY_MAX_AUTOMATIC_METERS = DELIVERY_TARIFF_BS.length * DELIVERY_BAND_METERS;

/**
 * Resultado del tarifario.
 * - `manual_quote`:     distancia válida por encima del techo automático (> 16 km).
 *                       El pedido sigue vivo; lo cotiza una persona.
 * - `invalid_distance`: entrada no utilizable (negativa, no entera, NaN, Infinity).
 */
export type DeliveryFee =
  | { ok: true; amount: number; band: number }
  | { ok: false; reason: 'manual_quote' | 'invalid_distance' };

/**
 * Calcula la tarifa de delivery a partir de la distancia de ruta en metros.
 *
 * Determinista y sin efectos: la misma distancia siempre da la misma tarifa.
 * Nunca lanza; toda entrada dudosa devuelve `invalid_distance`.
 */
export function feeForMeters(meters: number): DeliveryFee {
  // Entrada estricta: entero finito ≥ 0. `Number.isInteger` ya excluye NaN,
  // ±Infinity y los no enteros; nunca se adivina ni se redondea la distancia.
  if (typeof meters !== 'number' || !Number.isInteger(meters) || meters < 0) {
    return { ok: false, reason: 'invalid_distance' };
  }

  // Techo automático ANTES de tarifar: por encima no hay banda que aplicar.
  if (meters > DELIVERY_MAX_AUTOMATIC_METERS) {
    return { ok: false, reason: 'manual_quote' };
  }

  // Banda por aritmética ENTERA, idéntica a `greatest(1, (m + 999) / 1000)` de
  // la RPC v2. El `max(1, …)` cubre el 0, que cae en la primera banda igual que
  // cualquier distancia hasta 1000 m.
  const band = Math.max(1, Math.trunc((meters + DELIVERY_BAND_METERS - 1) / DELIVERY_BAND_METERS));
  const amount = DELIVERY_TARIFF_BS[band - 1];

  // Inalcanzable con el techo de arriba; red por si alguien toca la tabla sin
  // mirar. Nunca se cotiza «lo que salga».
  if (amount === undefined) {
    return { ok: false, reason: 'invalid_distance' };
  }

  return { ok: true, amount, band };
}
