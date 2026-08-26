import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TELEGRAM_CALLBACK_TIMEOUT_MS } from '@/lib/alerts/telegram';
import { INVOCATION_SAFETY_MARGIN_MS } from '@/lib/orders/notifications/retry-policy';
import { createInvocationDeadline, remainingMs, usableMs } from './notice-budget';
import {
  memoryWriteBudgetMs,
  noticeSendBudgetMs,
  telegramOpBudgetMs,
  DECISION_MEMORY_TIMEOUT_MS,
  DECISION_MIN_SEND_MS,
  DECISION_NOTICE_TIMEOUT_MS,
  DECISION_OVERHEAD_MS,
} from './decision-budget';

/**
 * EL PRESUPUESTO DE LA DECISIÓN (6D.3.E.1).
 *
 * Nada de sumar constantes: se mueve un reloj y se observa qué techo sale. El
 * reloj entra como dependencia de `createInvocationDeadline`, así que no hace
 * falta `vi.useFakeTimers()` —que aquí interferiría con los transportes—.
 */

const ARRANQUE = 1_000_000;

/** Deadline de 60 s cuyo «ahora» se mueve a mano. */
function reloj(transcurridoMs: number) {
  return createInvocationDeadline(ARRANQUE, 60, () => ARRANQUE + transcurridoMs);
}

describe('6D.3.E.1 · el reloj es el compartido, no uno nuevo', () => {
  it('`usableMs` reserva el margen de seguridad de 5 s', () => {
    expect(INVOCATION_SAFETY_MARGIN_MS).toBe(5_000);

    const d = reloj(0);
    expect(remainingMs(d)).toBe(60_000);
    expect(usableMs(d)).toBe(55_000);
  });

  it('el tiempo útil ENCOGE conforme avanza la invocación', () => {
    const observado = [0, 10_000, 30_000, 50_000, 56_000].map((t) => usableMs(reloj(t)));
    expect(observado).toEqual([55_000, 45_000, 25_000, 5_000, -1_000]);
  });
});

describe('6D.3.E.1 · el aviso al cliente', () => {
  it('con la invocación recién empezada, el techo es el de Kapso', () => {
    // No lo ALARGA: `sendText` sustituye su default por lo que se le pase, así
    // que pasar más de 10 s ampliaría el timeout en vez de acortarlo.
    expect(noticeSendBudgetMs(reloj(0))).toBe(DECISION_NOTICE_TIMEOUT_MS);
    expect(noticeSendBudgetMs(reloj(0))).toBeLessThanOrEqual(DECISION_NOTICE_TIMEOUT_MS);
  });

  it('cuando queda poco, el techo se ENCOGE al remanente', () => {
    // A los 48 s quedan 7 s útiles menos el colchón: 6,75 s, por debajo del
    // techo de Kapso. El envío se intenta igual, pero con menos margen.
    const techo = noticeSendBudgetMs(reloj(48_000));
    expect(techo).toBe(55_000 - 48_000 - DECISION_OVERHEAD_MS);
    expect(techo).toBeLessThan(DECISION_NOTICE_TIMEOUT_MS);
  });

  it('por debajo del mínimo NO se envía: `null`', () => {
    // Mandar y abortar a los 200 ms no produce «no se envió», produce «no
    // sabemos». Sin idempotencia en Kapso, ese estado es el que hay que evitar.
    const justo = 55_000 - DECISION_OVERHEAD_MS - DECISION_MIN_SEND_MS;
    expect(noticeSendBudgetMs(reloj(justo))).toBe(DECISION_MIN_SEND_MS);
    expect(noticeSendBudgetMs(reloj(justo + 1))).toBeNull();
  });

  it('pasado el margen de seguridad, nunca hay envío', () => {
    for (const t of [55_000, 56_000, 60_000, 90_000]) {
      expect(noticeSendBudgetMs(reloj(t)), String(t)).toBeNull();
    }
  });
});

describe('6D.3.E.1 · las escrituras auxiliares de historial', () => {
  it('techo propio de 3 s, siempre acortado por el remanente', () => {
    expect(memoryWriteBudgetMs(reloj(0))).toBe(DECISION_MEMORY_TIMEOUT_MS);
    expect(DECISION_MEMORY_TIMEOUT_MS).toBe(3_000);

    // A los 52,5 s quedan 2,5 s útiles: por debajo del techo propio, así que
    // manda el remanente. A los 51 s todavía quedan 3,75 s y manda el techo.
    expect(memoryWriteBudgetMs(reloj(51_000))).toBe(DECISION_MEMORY_TIMEOUT_MS);

    const apretado = memoryWriteBudgetMs(reloj(52_500));
    expect(apretado).toBe(55_000 - 52_500 - DECISION_OVERHEAD_MS);
    expect(apretado).toBeLessThan(DECISION_MEMORY_TIMEOUT_MS);
  });

  it('sin presupuesto se OMITEN', () => {
    expect(memoryWriteBudgetMs(reloj(54_500))).toBeNull();
    expect(memoryWriteBudgetMs(reloj(60_000))).toBeNull();
  });

  it('la segunda escritura ve menos que la primera', () => {
    // Se pregunta por escritura, no una vez: lo que gastó la primera es lo que
    // ya no tiene la segunda.
    const primera = memoryWriteBudgetMs(reloj(52_000)) as number;
    const segunda = memoryWriteBudgetMs(reloj(52_800)) as number;
    expect(segunda).toBeLessThan(primera);
  });
});

describe('6D.3.E.1 · las operaciones de Telegram', () => {
  it('nunca superan SU techo ni el remanente', () => {
    expect(telegramOpBudgetMs(reloj(0), TELEGRAM_CALLBACK_TIMEOUT_MS)).toBe(
      TELEGRAM_CALLBACK_TIMEOUT_MS,
    );

    const tarde = telegramOpBudgetMs(reloj(52_000), TELEGRAM_CALLBACK_TIMEOUT_MS);
    expect(tarde).toBe(55_000 - 52_000 - DECISION_OVERHEAD_MS);
    expect(tarde).toBeLessThan(TELEGRAM_CALLBACK_TIMEOUT_MS);
  });

  it('`null` en vez de 0: pasar 0 RESTAURARÍA el techo completo', () => {
    // `effectiveTimeoutMs` ignora un valor <= 0 y devuelve el configurado. Por
    // eso el contrato es `null` y quien llama NO llama, en vez de pasar cero.
    expect(telegramOpBudgetMs(reloj(55_000), TELEGRAM_CALLBACK_TIMEOUT_MS)).toBeNull();
    expect(telegramOpBudgetMs(reloj(58_000), TELEGRAM_CALLBACK_TIMEOUT_MS)).toBeNull();
  });
});

describe('6D.3.E.1 · GUARDIÁN: la RPC decisiva no se cancela', () => {
  /**
   * La regla que esta subfase existe para no romper.
   *
   * Abortar la petición HTTP de `decide_payment_attempt` cancela el `fetch`,
   * pero NO demuestra que PostgreSQL revirtiera: un COMMIT confirmado cuya
   * respuesta se pierde queda como decisión escrita que el webhook lee como
   * fallo, sin WhatsApp y sin recuperación posible —`repeated` ni siquiera
   * devuelve el teléfono—.
   *
   * ── Qué se vigila y dónde (endurecido en el hardening de 6D.3.E.1) ────────
   *
   * La versión anterior arrancaba el recorrido en `src/lib/` y dejaba fuera los
   * DOS únicos sitios desde los que se invoca el flujo decisivo:
   * `src/app/api/telegram/webhook/route.ts` y `src/app/dashboard/actions.ts`.
   * Un `Promise.race([decidePaymentAttempt(…), reloj])` escrito ahí pasaba el
   * guardián entero — y es justo la forma más peligrosa, porque un `race`
   * devuelve antes DEJANDO LA TRANSACCIÓN CORRIENDO.
   *
   * Ahora la raíz es `src/` completo y los call sites se DERIVAN del árbol, no
   * de una lista: una lista fija olvidaría el tercer consumidor el día que
   * exista.
   */

  /**
   * Blanquea comentarios y literales de cadena conservando las posiciones.
   *
   * Se sustituye por espacios y no por vacío para que los índices sigan
   * alineados con el original: de eso depende poder recortar la SENTENCIA que
   * rodea a cada llamada. Los saltos de línea se conservan.
   *
   * Las dos exclusiones son necesarias y distintas:
   *
   *   comentarios  el JSDoc de `decide-attempt.ts` EXPLICA por qué no se
   *                cancela; buscarlo ahí haría fallar la prueba por decir la
   *                verdad;
   *   cadenas      `decide-attempt.test.ts` enumera `'abortSignal'`,
   *                `'timeoutMs'`… como datos de una aserción que comprueba su
   *                AUSENCIA. Son fixtures que describen lo prohibido, no lo
   *                introducen.
   */
  const codigo = (txt: string): string => {
    const huecos = (m: string) => m.replace(/[^\n]/g, ' ');
    return txt
      .replace(/\/\*[\s\S]*?\*\//g, huecos)
      .replace(/\/\/[^\n]*/g, huecos)
      .replace(/`(?:\\.|[^`\\])*`/g, huecos)
      .replace(/'(?:\\.|[^'\\\n])*'/g, huecos)
      .replace(/"(?:\\.|[^"\\\n])*"/g, huecos);
  };

  /** Todo `src/`, recursivo. */
  const archivosDeSrc = (): string[] => {
    const raiz = fileURLToPath(new URL('../..', import.meta.url));
    const pendientes = [raiz];
    const encontrados: string[] = [];

    while (pendientes.length > 0) {
      const dir = pendientes.pop() as string;
      for (const entrada of readdirSync(dir, { withFileTypes: true })) {
        const ruta = join(dir, entrada.name);
        if (entrada.isDirectory()) {
          pendientes.push(ruta);
          continue;
        }
        if (/\.tsx?$/.test(entrada.name)) encontrados.push(ruta);
      }
    }
    return encontrados;
  };

  const relativo = (ruta: string) => {
    const raiz = fileURLToPath(new URL('../..', import.meta.url));
    return ruta.slice(raiz.length).replace(/\\/g, '/');
  };

  /** Lo que NO puede acompañar a la RPC. Cada una permite volver antes. */
  const PROHIBIDAS: Array<[string, RegExp]> = [
    ['Promise.race/any', /\bPromise\s*\.\s*(?:race|any)\b/],
    ['AbortController', /\bAbortController\b/],
    ['AbortSignal', /\bAbortSignal\b/],
    ['abortSignal', /\babortSignal\b/],
    ['setTimeout', /\bsetTimeout\b/],
    ['setInterval', /\bsetInterval\b/],
    ['withTimeout', /\bwithTimeout\b/],
    ['timeoutMs', /\btimeoutMs\b/],
    ['signal:', /\bsignal\s*:/],
  ];

  /**
   * La SENTENCIA completa que envuelve a una llamada.
   *
   * Hacia atrás hasta el `;`/`{`/`}` anterior; hacia delante hasta cerrar los
   * paréntesis de la llamada y llegar al siguiente `;`/`{`/`}`. Con eso, un
   * `Promise.race([decidePaymentAttempt(…), reloj])` queda dentro del recorte
   * aunque el archivo entero sea por lo demás inocente.
   */
  const sentenciaQueEnvuelve = (src: string, indice: number): string => {
    let inicio = indice;
    while (inicio > 0 && !';{}'.includes(src[inicio - 1])) inicio -= 1;

    let i = src.indexOf('(', indice);
    let profundidad = 0;
    for (; i < src.length; i += 1) {
      if (src[i] === '(') profundidad += 1;
      else if (src[i] === ')') {
        profundidad -= 1;
        if (profundidad === 0) {
          i += 1;
          break;
        }
      }
    }
    while (i < src.length && !';{}'.includes(src[i])) i += 1;
    return src.slice(inicio, Math.min(i + 1, src.length));
  };

  /** Call sites REALES, derivados del árbol. Nunca de una lista escrita a mano. */
  const callSites = (): Array<{ archivo: string; codigo: string; llamadas: number[] }> => {
    const sitios = [];
    for (const ruta of archivosDeSrc()) {
      // El propio guardián nombra las primitivas para poder vigilarlas.
      if (ruta.endsWith('decision-budget.test.ts')) continue;

      const src = codigo(readFileSync(ruta, 'utf8'));
      const patron = /\bdecidePaymentAttempt\s*\(/g;
      const llamadas: number[] = [];
      let m: RegExpExecArray | null;
      while ((m = patron.exec(src)) !== null) llamadas.push(m.index);
      if (llamadas.length > 0) sitios.push({ archivo: relativo(ruta), codigo: src, llamadas });
    }
    return sitios;
  };

  it('ni AbortSignal, ni Promise.race, ni timeout alrededor del CAS', () => {
    // El guardián ESTRICTO se conserva: estos tres archivos son el camino por
    // el que la RPC se emite, y ahí no se admite ninguna de las primitivas ni
    // siquiera lejos de la llamada.
    for (const rel of [
      './decide-attempt.ts',
      '../dashboard/proofs-data-source.ts',
      '../dashboard/attempt-review.ts',
    ]) {
      const src = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/^\s*\/\/.*$/gm, ' ');
      expect(src, rel).not.toContain('abortSignal');
      expect(src, rel).not.toContain('AbortController');
      expect(src, rel).not.toContain('Promise.race');
    }
  });

  it('el recorrido cubre `src/` ENTERO y encuentra los call sites conocidos', () => {
    // Sin esto, un fallo de ruta dejaría el guardián recorriendo cero archivos
    // y las dos pruebas de abajo pasarían por vacío, que es la peor forma de
    // pasar. No es una allowlist: es un suelo que prueba que el escáner vive.
    const archivos = archivosDeSrc().map(relativo);
    expect(archivos.length).toBeGreaterThan(300);
    expect(archivos).toContain('app/api/telegram/webhook/route.ts');
    expect(archivos).toContain('app/dashboard/actions.ts');
    expect(archivos).toContain('lib/dashboard/proofs-data-source.ts');
    expect(archivos).toContain('lib/dashboard/attempt-review.ts');
    expect(archivos).toContain('lib/payment-proof/decide-attempt.ts');

    const sitios = callSites().map((s) => s.archivo);
    // Los DOS que el guardián anterior no veía.
    expect(sitios).toContain('app/api/telegram/webhook/route.ts');
    expect(sitios).toContain('app/dashboard/actions.ts');
    expect(sitios.length).toBeGreaterThanOrEqual(3);
  });

  it('ninguna llamada a `decidePaymentAttempt` va envuelta en una cancelación', () => {
    // Por SENTENCIA, no por archivo: así se detecta el envoltorio aunque el
    // resto del archivo use temporizadores por motivos legítimos.
    const culpables: string[] = [];

    for (const sitio of callSites()) {
      for (const indice of sitio.llamadas) {
        const trozo = sentenciaQueEnvuelve(sitio.codigo, indice);
        for (const [nombre, patron] of PROHIBIDAS) {
          if (patron.test(trozo)) culpables.push(`${sitio.archivo}: ${nombre}`);
        }
      }
    }

    expect(culpables).toEqual([]);
  });

  it('ningún archivo de PRODUCCIÓN que llame al CAS nombra una cancelación', () => {
    // Complementa al anterior: cubre el `const c = new AbortController()`
    // declarado dos líneas más arriba, que la sentencia no alcanza.
    //
    // Los `.test.ts` quedan fuera de ESTA comprobación y solo de esta: no se
    // despliegan, y necesitan nombrar las primitivas para afirmar su ausencia.
    // El envoltorio directo sí se les exige, en la prueba de arriba.
    const culpables: string[] = [];

    for (const sitio of callSites()) {
      if (/\.test\.tsx?$/.test(sitio.archivo)) continue;
      for (const [nombre, patron] of PROHIBIDAS) {
        if (patron.test(sitio.codigo)) culpables.push(`${sitio.archivo}: ${nombre}`);
      }
    }

    expect(culpables).toEqual([]);
  });
});
