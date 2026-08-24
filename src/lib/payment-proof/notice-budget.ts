import { TELEGRAM_MEDIA_TIMEOUT_MS } from '@/lib/alerts/telegram';
import { INVOCATION_SAFETY_MARGIN_MS } from '@/lib/orders/notifications/retry-policy';

/**
 * PRESUPUESTO DEL AVISO AL MOSTRADOR (Fase 6D.2F.5D.9L.2) — PURO.
 *
 * ── El problema que resuelve ────────────────────────────────────────────────
 *
 * La captura de un comprobante puede consumir sola todo el presupuesto de la
 * invocación, y bastante más:
 *
 *   descarga de Kapso    hasta 3 candidatos × 8 s              24 s
 *   PUT a R2             2 intentos × 15 s + backoff del SDK  ~30 s
 *   GET de verificación  solo si el PUT da precondition_failed ~30 s
 *
 * Nada de eso lo introdujo esta fase —es el pipeline de 5D.5— pero el aviso se
 * engancha DESPUÉS de todo ello, dentro de la misma invocación de 60 s. Sumarle
 * 5 s a ciegas cuando ya no quedan es empujar la invocación hasta que la
 * plataforma la mate a media función, y lo que se pierde entonces no es el
 * aviso: son las líneas de log del webhook y la respuesta.
 *
 * ── La regla ────────────────────────────────────────────────────────────────
 *
 * El aviso NO tiene derecho a tiempo. Solo usa el que sobra, y solo si sobra
 * entero. Cuando no queda margen, el coste añadido por 5D.9L.2 es exactamente
 * CERO milisegundos: ni consulta a Supabase, ni redacción, ni FormData, ni
 * POST. El comprobante ya está capturado y se ve en el panel; el mostrador se
 * queda sin el empujón, que es el único modo de fallo aceptable.
 *
 * ── Deadline ABSOLUTO, no presupuesto relativo ──────────────────────────────
 *
 * Se mide contra un instante fijado al empezar la invocación, no contra
 * cronómetros parciales. Un presupuesto relativo obliga a que cada tramo
 * descuente lo suyo, y basta con que uno se olvide para que la cuenta mienta
 * justo en el caso lento, que es el único que importa.
 */

/**
 * `maxDuration` de las TRES rutas que capturan comprobantes: el webhook de
 * Kapso, el tick del worker del inbox y el replay interno.
 *
 * Duplicarlo aquí sería una segunda fuente de verdad, así que hay un test que
 * lee los tres archivos de ruta y comprueba que declaran este mismo número.
 */
export const PAYMENT_PROOF_MAX_DURATION_SECONDS = 60;

/**
 * Techo de la lectura del resumen del pedido.
 *
 * Corto a propósito. Es un SELECT por clave primaria con un embed por FK: en
 * condiciones normales son decenas de milisegundos. Si tarda segundos es que
 * algo va mal en la base, y en ese caso el aviso degrada al formato de revisión
 * manual —que sigue siendo cierto— en vez de arrastrar a la invocación entera.
 *
 * Sin este techo la consulta es ILIMITADA, y no por descuido de `fetch`:
 * postgrest-js reintenta los GET hasta 3 veces con backoff exponencial
 * (1 s + 2 s + 4 s) ante 503/520 y ante errores de red. Cuatro intentos sin
 * timeout más 7 s de esperas es un tramo sin cota superior colgado del aviso.
 */
export const STAFF_NOTICE_ORDER_SUMMARY_TIMEOUT_MS = 1_500;

/**
 * Colchón por operación de red, para el trabajo que el timeout NO cubre.
 *
 * Un timeout acota la ESPERA, no la operación entera. Quedan fuera, en los dos
 * extremos:
 *
 *   antes  el `FormData` y la copia de los bytes — hasta 8 MB, que se copian
 *          antes de armar el temporizador;
 *   después el propio aborto: disparar el timer, rechazar la promesa, recorrer
 *          el `catch` y clasificar el desenlace.
 *
 * Son decenas de milisegundos, no segundos. Pero sin reservarlos, la frase «el
 * aviso conserva 5 s de margen» sería aproximadamente cierta en vez de cierta,
 * y este presupuesto existe precisamente porque una cifra aproximada ya falló
 * una vez. Reservándolos, la afirmación es exacta y comprobable.
 */
export const STAFF_NOTICE_OVERHEAD_MS = 250;

/**
 * Lo que cuesta el aviso completo en el peor caso: la lectura del resumen más
 * un envío a Telegram, cada uno con su colchón.
 *
 * Es lo que se exige ANTES de empezar. Pedir solo lo del primer tramo dejaría
 * pasar el caso peor de todos: gastar la consulta y descubrir después que ya no
 * hay tiempo de mandar nada.
 */
export const STAFF_NOTICE_COST_MS =
  STAFF_NOTICE_ORDER_SUMMARY_TIMEOUT_MS +
  TELEGRAM_MEDIA_TIMEOUT_MS +
  2 * STAFF_NOTICE_OVERHEAD_MS;

/**
 * Timeout mínimo con el que tiene sentido empezar un POST.
 *
 * No es una optimización: es la misma regla que gobierna toda la cadena de
 * fallbacks. Lanzar un POST y abortarlo a los 200 ms no produce «no se envió»,
 * produce NO SABEMOS si se envió — la subida pudo completarse y la respuesta
 * perderse. Ese estado es justo el que esta fase evita a cualquier precio,
 * porque impide degradar sin arriesgar un duplicado.
 *
 * Con menos de un segundo utilizable, no enviar nada es una respuesta
 * verdadera; enviar a medias no lo es.
 */
export const STAFF_NOTICE_MIN_SEND_MS = 1_000;

/**
 * Instante en el que la invocación debe haber terminado.
 *
 * El reloj entra como dependencia para que las pruebas puedan moverlo sin
 * `vi.useFakeTimers()`, que aquí interferiría con los timeouts reales de los
 * transportes.
 */
export interface InvocationDeadline {
  /** Epoch ms. Fijo durante toda la invocación. */
  readonly at: number;
  now(): number;
}

/**
 * Crea el deadline de UNA invocación.
 *
 * `startedAt` lo pasa la ruta, tomado dentro del handler. Nunca al cargar el
 * módulo: un deadline calculado en el ámbito del módulo se congelaría en el
 * arranque de la lambda y las invocaciones siguientes lo verían vencido desde
 * el primer milisegundo — el aviso dejaría de salir para siempre, en silencio.
 */
export function createInvocationDeadline(
  startedAt: number,
  maxDurationSeconds: number = PAYMENT_PROOF_MAX_DURATION_SECONDS,
  now: () => number = Date.now,
): InvocationDeadline {
  return { at: startedAt + maxDurationSeconds * 1000, now };
}

/** Cuánto falta para el deadline. Puede ser negativo si ya se pasó. */
export function remainingMs(deadline: InvocationDeadline): number {
  return deadline.at - deadline.now();
}

/**
 * Lo que se puede gastar de verdad: lo que queda MENOS el margen de seguridad.
 *
 * El margen no se toca nunca. Es lo que le permite a la invocación devolver su
 * respuesta y escribir sus logs incluso cuando el aviso ha usado todo lo demás.
 */
export function usableMs(deadline: InvocationDeadline): number {
  return remainingMs(deadline) - INVOCATION_SAFETY_MARGIN_MS;
}

/**
 * ¿Hay presupuesto para el aviso ENTERO?
 *
 * Se pregunta una sola vez, antes del primer trabajo exclusivo de Telegram. Un
 * `false` aquí significa cero coste añadido por esta fase.
 */
export function hasNoticeBudget(deadline: InvocationDeadline): boolean {
  return usableMs(deadline) >= STAFF_NOTICE_COST_MS;
}

/**
 * Techo de la lectura del resumen, revalidado en el momento de consultarla.
 *
 * `null` cuando ya no da tiempo: entonces no se consulta y el aviso sale con lo
 * que se sabe sin preguntar.
 */
export function orderSummaryTimeoutMs(deadline: InvocationDeadline): number | null {
  const disponible = usableMs(deadline) - STAFF_NOTICE_OVERHEAD_MS;
  if (disponible <= 0) return null;
  return Math.min(STAFF_NOTICE_ORDER_SUMMARY_TIMEOUT_MS, disponible);
}

/**
 * Timeout efectivo del POST a Telegram, revalidado INMEDIATAMENTE antes de cada
 * llamada al transporte.
 *
 * Dos garantías, y las dos importan:
 *
 *   nunca supera `TELEGRAM_MEDIA_TIMEOUT_MS`  — el techo de la fase;
 *   nunca supera lo que queda de invocación   — el techo de la plataforma.
 *
 * `null` significa «no envíes nada»: ni este intento ni ningún fallback. Se
 * revalida por llamada y no una vez al principio porque la cadena puede
 * degradar hasta tres veces, y el tiempo que gastó el primer intento es
 * exactamente el que ya no tiene el segundo.
 */
export function noticeSendTimeoutMs(deadline: InvocationDeadline): number | null {
  // El colchón se descuenta AQUÍ, por intento, y no una vez al principio: la
  // cadena puede degradar hasta tres veces y cada intento paga su copia de
  // bytes y su aborto. Restándolo en cada uno, `usableMs` no puede bajar de 0
  // por muchos intentos que haya — y con ello el margen de seguridad queda
  // intacto por construcción, no por estimación.
  const disponible = usableMs(deadline) - STAFF_NOTICE_OVERHEAD_MS;
  if (disponible < STAFF_NOTICE_MIN_SEND_MS) return null;
  return Math.min(TELEGRAM_MEDIA_TIMEOUT_MS, disponible);
}

// ── LA LECTURA ACOTADA ──────────────────────────────────────────────────────

/**
 * Desenlace de una lectura best-effort. Los tres casos significan cosas
 * distintas para quien diagnostica, y colapsarlos en «no hay dato» borraría
 * justo la información útil:
 *
 *   ok       se leyó (el valor puede ser `null`: no hay pedido, y es normal)
 *   skipped  decisión NUESTRA: no quedaba presupuesto, no se preguntó
 *   failed   la base contestó mal, o tarde
 */
export interface BudgetedRead<T> {
  value: T | null;
  status: 'ok' | 'skipped' | 'failed';
}

/** Temporizadores inyectables. Solo las pruebas pasan otros. */
export interface BudgetTimers {
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * Ejecuta una lectura con techo de tiempo. NUNCA LANZA.
 *
 * Que no lance es el contrato entero, no un detalle de implementación: quien la
 * llama está en medio del aviso al mostrador, después de que el comprobante
 * quede guardado, y ahí no existe ningún fallo que merezca propagarse. Un
 * `try/catch` en cada punto de uso daría lo mismo hasta que alguien olvidara
 * uno; aquí no hay nada que olvidar.
 *
 * El `AbortSignal` corta el TRABAJO, no solo la espera. Un `Promise.race`
 * devolvería antes pero dejaría la petición viva por debajo, con sus reintentos
 * y su backoff corriendo dentro de una invocación que ya se dio por terminada.
 *
 * El temporizador se limpia siempre. Uno pendiente mantiene viva la función
 * serverless justo cuando el problema es el tiempo ya gastado.
 *
 * `timeoutMs` llega ya calculado —normalmente de `orderSummaryTimeoutMs`— y un
 * `null` significa «no queda presupuesto»: entonces no se llama a `read`
 * siquiera, que es lo que hace que el coste sea cero y no «cero coma algo».
 */
export async function readWithinBudget<T>(
  timeoutMs: number | null,
  read: (signal: AbortSignal) => Promise<T | null>,
  timers: BudgetTimers = {},
): Promise<BudgetedRead<T>> {
  if (timeoutMs === null) return { value: null, status: 'skipped' };

  const setTimer = timers.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = timers.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));

  const controller = new AbortController();
  const timer = setTimer(() => controller.abort(), timeoutMs);

  try {
    return { value: await read(controller.signal), status: 'ok' };
  } catch {
    // Sin `error.message`: puede traer detalle del cliente HTTP o de la
    // consulta. Un abort llega por aquí igual que un error de la base, y para
    // el aviso los dos significan lo mismo — no hay resumen.
    return { value: null, status: 'failed' };
  } finally {
    clearTimer(timer);
  }
}
