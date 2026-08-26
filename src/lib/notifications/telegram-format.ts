/**
 * FORMATO COMPARTIDO DE AVISOS A TELEGRAM — módulo PURO (Fase 6D.2F.5D.9L.2).
 *
 * Sin `Intl` obligatorio, sin red, sin entorno, sin base. Solo convierte datos
 * en las tres piezas que todo aviso al mostrador repite: la hora local, el
 * enlace al chat del cliente, y texto de una sola línea.
 *
 * Nace de 5D.9L: cuando el aviso de «QR enviado» se retiró, estas tres piezas
 * eran lo único que merecía sobrevivir. Viven aquí y no en el módulo del aviso
 * de comprobantes para que un tercer aviso futuro no vuelva a copiarlas.
 */

/**
 * Desfase fijo de Bolivia respecto a UTC.
 *
 * Bolivia NO aplica horario de verano desde 1932, así que −04:00 vale todo el
 * año y el fallback de abajo puede ser aritmético en vez de depender de la base
 * de datos de zonas horarias del runtime.
 */
const BOLIVIA_UTC_OFFSET_MS = -4 * 60 * 60 * 1000;

/**
 * La hora local de Bolivia, en 24 h.
 *
 * `hour`/`minute` explícitos y `hour12: false` en vez de `timeStyle: 'short'`:
 * aquel deja la elección de 12 o 24 horas al locale, y una actualización de ICU
 * podría cambiar el formato del aviso sin que nadie tocara este archivo.
 *
 * El fallback desplaza el instante −4 h y lee la hora en UTC, que para Bolivia
 * da el MISMO resultado que `Intl`. Devolver UTC tal cual bajo la etiqueta
 * «Hora:» sería peor que no dar hora: el mostrador leería un valor plausible y
 * equivocado en cuatro horas, sin nada que lo delate.
 */
export function formatBoliviaTime(now: number): string {
  try {
    return new Intl.DateTimeFormat('es-BO', {
      timeZone: 'America/La_Paz',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(now));
  } catch {
    return boliviaTimeFromOffset(now);
  }
}

/** Hora de Bolivia por aritmética, sin `Intl` ni base de zonas. */
function boliviaTimeFromOffset(now: number): string {
  const local = new Date(now + BOLIVIA_UTC_OFFSET_MS);
  const h = local.getUTCHours();
  const m = local.getUTCMinutes();
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 'no disponible';
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Enlace para abrir el chat del cliente.
 *
 * `wa.me` exige el número en dígitos puros: con `+`, espacios, guiones o
 * paréntesis, el enlace abre WhatsApp con un número vacío. Se toma la MISMA
 * normalización con la que el resto del sistema compara teléfonos, así que el
 * enlace y el routing no pueden divergir.
 *
 * `normalizePhone` se recibe en vez de importarse para que este módulo no
 * dependa de nada: quien llama ya la tiene.
 */
export function whatsappChatLink(digits: string): string | null {
  if (digits === '') return null;
  return `https://wa.me/${digits}`;
}

/**
 * Una línea de texto, sin saltos ni caracteres que rompan el formato.
 *
 * El nombre de un producto, de un cliente o de un archivo sale de datos que
 * escribió una persona; un salto de línea ahí desalinearía el resto del
 * mensaje. No hace falta escapar Markdown porque el transporte NO envía
 * `parse_mode`: para Telegram este texto es literal.
 */
export function singleLine(value: string, maxLength = 120): string {
  const limpio = value.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return limpio.length <= maxLength ? limpio : `${limpio.slice(0, maxLength - 1)}…`;
}

// ── UBICACIÓN DE ENTREGA ────────────────────────────────────────────────────

/**
 * Etiqueta del bloque de ubicación.
 *
 * Dice «del delivery», NO «ubicación actual»: es el punto de entrega que el
 * cliente registró al hacer el pedido, no dónde está esa persona ahora. La
 * diferencia importa para quien reparte, que sale hacia ahí horas después.
 */
export const DELIVERY_LOCATION_LABEL = '📍 Ubicación del delivery:';

/** Rangos geográficos válidos. Fuera de ellos el enlace no señalaría a la Tierra. */
const LAT_ABS_MAX = 90;
const LNG_ABS_MAX = 180;

/**
 * Decimales con los que se escribe cada coordenada.
 *
 * Siete decimales son ~1 cm: más precisión de la que da un GPS de teléfono. Se
 * fija un número EXACTO de decimales, en vez de volcar el número tal cual,
 * porque `String(0.0000001)` produce `1e-7` y Google Maps no interpreta la
 * notación exponencial: abriría el mapa en un punto equivocado sin dar error.
 */
const COORD_DECIMALS = 7;

/** `-16.5` → `'-16.5'`; `1e-7` → `'0.0000001'`. Nunca notación exponencial. */
function formatCoord(value: number): string {
  const fijo = value.toFixed(COORD_DECIMALS);
  // Se sueltan los ceros de cola por legibilidad; `toFixed` siempre deja punto,
  // así que el punto huérfano se va con ellos.
  const limpio = fijo.replace(/\.?0+$/, '');
  // `-0` sale de `(-0.00000001).toFixed(7)`: es válido pero se lee como error.
  return limpio === '-0' || limpio === '' ? '0' : limpio;
}

/**
 * Enlace de Google Maps al punto de entrega, o `null` si no se puede confiar.
 *
 * Valida ANTES de construir: una coordenada ausente, no numérica, no finita o
 * fuera de rango no se pega cruda en el mensaje. Devolver `null` —y no una URL
 * a medias— es lo que permite a quien llama omitir la línea entera en vez de
 * mandar un enlace que abre el mapa en cualquier parte.
 */
export function googleMapsLocationLink(latitude: unknown, longitude: unknown): string | null {
  if (typeof latitude !== 'number' || typeof longitude !== 'number') return null;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (Math.abs(latitude) > LAT_ABS_MAX || Math.abs(longitude) > LNG_ABS_MAX) return null;
  return `https://www.google.com/maps/search/?api=1&query=${formatCoord(latitude)},${formatCoord(longitude)}`;
}

/**
 * El bloque de ubicación listo para insertar en un aviso, o `[]` si no procede.
 *
 * ÚNICO sitio donde vive la regla: la ubicación solo acompaña a un pedido
 * `delivery`. En un pedido para recoger no hay nada que entregar a domicilio y
 * la línea sobra; aunque el pedido arrastre coordenadas de un intento anterior,
 * aquí no salen.
 *
 * Devuelve un array —vacío o de dos líneas— para que quien llama lo esparza con
 * `...` en su lista de líneas y no tenga que decidir nada.
 */
export function deliveryLocationLines(input: {
  deliveryType: string;
  latitude: unknown;
  longitude: unknown;
}): string[] {
  if (input.deliveryType !== 'delivery') return [];
  const enlace = googleMapsLocationLink(input.latitude, input.longitude);
  return enlace === null ? [] : [DELIVERY_LOCATION_LABEL, enlace];
}
