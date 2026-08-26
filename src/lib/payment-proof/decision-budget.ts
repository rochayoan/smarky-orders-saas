import {
  usableMs,
  type InvocationDeadline,
} from './notice-budget';

/**
 * PRESUPUESTO DE LA DECISIÓN DE UN PAGO (Fase 6D.3.E.1) — PURO.
 *
 * ── Qué problema cierra ─────────────────────────────────────────────────────
 *
 * Decidir un pago desde el grupo encadena, dentro de UNA invocación: membresía,
 * ACK, la RPC del CAS, el aviso al cliente por Kapso, dos escrituras de
 * historial y la edición del mensaje de Telegram. Hasta 6D.3.E la ruta declaraba
 * `maxDuration = 15` y esa cadena sumaba bastante más, así que la plataforma
 * podía matarla a media función: la decisión escrita y el grupo sin enterarse.
 *
 * ── El reloj NO se reimplementa ─────────────────────────────────────────────
 *
 * `InvocationDeadline`, `createInvocationDeadline`, `remainingMs` y `usableMs`
 * viven en `notice-budget.ts` desde 5D.9L.2 y ya reservan el margen de
 * seguridad. Aquí solo se añaden los TECHOS de las operaciones de esta cadena.
 * Un segundo reloj sería una segunda verdad sobre cuánto queda.
 *
 * ── Lo que este módulo NO acota, a propósito ────────────────────────────────
 *
 * La RPC `decide_payment_attempt` NO tiene techo y no debe tenerlo. Abortar su
 * petición HTTP cancela el `fetch` del cliente, pero NO demuestra que
 * PostgreSQL haya revertido: un COMMIT ya confirmado con la respuesta perdida
 * quedaría como decisión escrita que el webhook interpreta como fallo, sin
 * WhatsApp y sin forma de recuperar —la rama `repeated` del RPC ni siquiera
 * devuelve el teléfono—. Un techo ahí convierte una ventana rara en una
 * rutinaria. Ver el guardián en `decide-attempt.test.ts`.
 */

/**
 * Techo del envío a Kapso. ESPEJA el default del transporte (10 s).
 *
 * Se pasa explícitamente porque `sendText` usa `options.timeoutMs ?? default`:
 * el valor SUSTITUYE al default, no lo acorta. Pasar un número mayor lo
 * alargaría, así que quien llama tiene que garantizar el mínimo — y eso es
 * exactamente lo que hace `noticeSendBudgetMs`.
 */
export const DECISION_NOTICE_TIMEOUT_MS = 10_000;

/**
 * Techo de CADA UNA de las dos escrituras auxiliares de historial.
 *
 * Son `insert`/`upsert` por clave: decenas de milisegundos en condiciones
 * normales. Tres segundos ya es un síntoma, no una espera legítima. Y su fallo
 * no cambia nada de lo que el cliente vio: el mensaje ya salió.
 */
export const DECISION_MEMORY_TIMEOUT_MS = 3_000;

/**
 * Colchón por operación de red. Mismo criterio que `STAFF_NOTICE_OVERHEAD_MS`.
 *
 * Un timeout acota la ESPERA, no la operación entera: quedan fuera la
 * serialización previa y el propio aborto. Reservándolo por llamada, `usableMs`
 * no puede bajar de cero por muchas operaciones que haya, y el margen de
 * seguridad queda intacto por construcción y no por estimación.
 */
export const DECISION_OVERHEAD_MS = 250;

/**
 * Mínimo con el que tiene sentido EMPEZAR un POST.
 *
 * La misma regla de `STAFF_NOTICE_MIN_SEND_MS`, y aquí importa más que en
 * ningún otro sitio: lanzar el WhatsApp y abortarlo a los 200 ms no produce «no
 * se envió», produce NO SABEMOS si se envió. Kapso no ofrece clave de
 * idempotencia, así que un estado ambiguo no se puede reintentar sin arriesgar
 * un segundo mensaje al cliente sobre su dinero.
 *
 * Con menos de un segundo utilizable, no enviar es una respuesta verdadera;
 * enviar a medias no lo es.
 */
export const DECISION_MIN_SEND_MS = 1_000;

/**
 * Techo efectivo del aviso al cliente, revalidado justo antes de enviarlo.
 *
 * `null` significa «no lo inicies». Quien llama devuelve entonces el MISMO
 * desenlace observable que un envío fallido —`notification: 'failed'`, con su
 * advertencia visible en el grupo— sin haber tocado la red.
 */
export function noticeSendBudgetMs(deadline: InvocationDeadline): number | null {
  const disponible = usableMs(deadline) - DECISION_OVERHEAD_MS;
  if (disponible < DECISION_MIN_SEND_MS) return null;
  return Math.min(DECISION_NOTICE_TIMEOUT_MS, disponible);
}

/**
 * Techo efectivo de UNA escritura de historial, revalidado antes de cada una.
 *
 * Se pregunta por escritura y no una vez: lo que gastó la primera es justo lo
 * que ya no tiene la segunda. `null` ⇒ se omite, sin error y sin reintento.
 */
export function memoryWriteBudgetMs(deadline: InvocationDeadline): number | null {
  const disponible = usableMs(deadline) - DECISION_OVERHEAD_MS;
  if (disponible < DECISION_MIN_SEND_MS) return null;
  return Math.min(DECISION_MEMORY_TIMEOUT_MS, disponible);
}

/**
 * Techo efectivo de una operación de Telegram, acotada por SU techo y por lo
 * que quede de invocación.
 *
 * `null` ⇒ no se llama al transporte. Y esto NO es una optimización: los
 * emisores calculan `min(configurado, pedido)` e IGNORAN un valor menor o igual
 * a cero, así que pasar «0» no acortaría nada — restauraría el techo completo,
 * que es justo lo contrario de lo que hace falta cuando no queda tiempo.
 */
export function telegramOpBudgetMs(
  deadline: InvocationDeadline,
  ceilingMs: number,
): number | null {
  const disponible = usableMs(deadline) - DECISION_OVERHEAD_MS;
  if (disponible <= 0) return null;
  return Math.min(ceilingMs, disponible);
}
