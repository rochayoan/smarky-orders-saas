import 'server-only';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { getServerEnv } from '@/lib/env/env';

/**
 * CLIENTE SUPABASE ACOTADO PARA EL HISTORIAL DEL AVISO (Fase 6D.3.E.1).
 *
 * ── Por qué no se toca `getSupabaseAdmin` ───────────────────────────────────
 *
 * Ese cliente es un SINGLETON de módulo con 33 puntos de uso en 14 archivos:
 * el agente, los workers, el panel y toda la captura de comprobantes. Ponerle
 * un techo global cambiaría el comportamiento de los 33 para resolver el
 * problema de dos. Aquí se construye un cliente INDEPENDIENTE, con su propio
 * `fetch`, que no comparte estado con aquél y que solo usan las dos escrituras
 * de historial del aviso de pago.
 *
 * ── Por qué el techo va en el `fetch` y no en la consulta ───────────────────
 *
 * Las escrituras las emite `createAgentStore`, que es del agente y está fuera
 * del alcance de esta subfase. Envolver el `fetch` del cliente mete el
 * `AbortSignal` en la petición REAL sin tocar ni una línea de aquel módulo.
 *
 * Y es un abort de verdad, no un `Promise.race`: la carrera devolvería antes
 * dejando la petición viva por debajo, dentro de una invocación que ya se dio
 * por terminada.
 *
 * ── El techo se pregunta POR PETICIÓN ───────────────────────────────────────
 *
 * `budgetMs` es una función, no un número: entre la primera escritura y la
 * segunda ha pasado tiempo, y la segunda tiene que ver el presupuesto que queda
 * de verdad. Un `null` aborta la petición antes de salir —quien llama debería
 * haberla omitido ya, y esto es la red de seguridad de ese contrato.
 */

export interface BudgetedClientDeps {
  /** Solo las pruebas inyectan otro. */
  fetch?: typeof fetch;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * Crea un cliente cuyo `fetch` lleva un `AbortSignal` derivado del presupuesto.
 *
 * NO se cachea: vive lo que dure el aviso y se recoge con él. Un singleton
 * congelaría el `budgetMs` de la primera invocación, que es el error que
 * `createInvocationDeadline` documenta para los deadlines de módulo.
 */
export function createBudgetedNoticeClient(
  budgetMs: () => number | null,
  deps: BudgetedClientDeps = {},
): SupabaseClient {
  const env = getServerEnv();
  const doFetch = deps.fetch ?? ((input, init) => fetch(input, init));
  const setTimer = deps.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimer =
    deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));

  return createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const ms = budgetMs();

        const controller = new AbortController();
        // Sin presupuesto se aborta ANTES de salir: la petición nace cancelada
        // en vez de colgarse de una invocación que ya no puede esperarla.
        if (ms === null) controller.abort();

        const timer = ms === null ? null : setTimer(() => controller.abort(), ms);

        try {
          return await doFetch(input, { ...init, signal: controller.signal });
        } finally {
          // Siempre. Un temporizador pendiente mantiene viva la función
          // serverless justo cuando el problema es el tiempo ya gastado.
          if (timer !== null) clearTimer(timer);
        }
      }) as typeof fetch,
    },
  });
}
