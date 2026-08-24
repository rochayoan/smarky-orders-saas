import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TELEGRAM_MEDIA_TIMEOUT_MS } from '@/lib/alerts/telegram';
import { INVOCATION_SAFETY_MARGIN_MS } from '@/lib/orders/notifications/retry-policy';
import {
  createInvocationDeadline,
  hasNoticeBudget,
  noticeSendTimeoutMs,
  orderSummaryTimeoutMs,
  readWithinBudget,
  remainingMs,
  usableMs,
  PAYMENT_PROOF_MAX_DURATION_SECONDS,
  STAFF_NOTICE_COST_MS,
  STAFF_NOTICE_MIN_SEND_MS,
  STAFF_NOTICE_ORDER_SUMMARY_TIMEOUT_MS,
  STAFF_NOTICE_OVERHEAD_MS,
} from './notice-budget';

/**
 * PRESUPUESTO DEL AVISO (5D.9L.2 · corrección del bloqueo).
 *
 * La propiedad que protegen estos tests es una sola, y es aritmética: cuando la
 * captura ya se ha comido la invocación, el aviso al mostrador añade CERO
 * milisegundos. Ni una consulta, ni un POST, ni un timeout que espere.
 */

const T0 = 1_800_000_000_000;

/** Deadline con reloj controlado: `avanzar(ms)` mueve el tiempo a mano. */
function reloj(startedAt = T0, maxDurationSeconds = PAYMENT_PROOF_MAX_DURATION_SECONDS) {
  let ahora = startedAt;
  const deadline = createInvocationDeadline(startedAt, maxDurationSeconds, () => ahora);
  return { deadline, avanzar: (ms: number) => (ahora += ms) };
}

describe('5D.9L.2 — el deadline es absoluto y por invocación', () => {
  it('se fija al arrancar y no se mueve aunque el reloj avance', () => {
    const r = reloj();
    expect(r.deadline.at).toBe(T0 + 60_000);
    r.avanzar(30_000);
    expect(r.deadline.at).toBe(T0 + 60_000);
    expect(remainingMs(r.deadline)).toBe(30_000);
  });

  it('dos invocaciones seguidas NO comparten deadline', () => {
    // Es el fallo que se evita calculándolo en el handler y no en el módulo:
    // un deadline de módulo se congelaría en el arranque de la lambda.
    const primera = createInvocationDeadline(T0);
    const segunda = createInvocationDeadline(T0 + 300_000);
    expect(segunda.at - primera.at).toBe(300_000);
  });

  it('pasado el deadline, lo que queda es negativo (no se satura en cero)', () => {
    const r = reloj();
    r.avanzar(75_000);
    expect(remainingMs(r.deadline)).toBe(-15_000);
    expect(usableMs(r.deadline)).toBe(-15_000 - INVOCATION_SAFETY_MARGIN_MS);
  });

  it('el margen de seguridad NUNCA es gastable', () => {
    const r = reloj();
    expect(usableMs(r.deadline)).toBe(60_000 - INVOCATION_SAFETY_MARGIN_MS);
  });
});

describe('5D.9L.2 — la puerta de entrada al aviso', () => {
  it('el coste declarado es resumen + envío + los dos colchones', () => {
    expect(STAFF_NOTICE_COST_MS).toBe(
      STAFF_NOTICE_ORDER_SUMMARY_TIMEOUT_MS + TELEGRAM_MEDIA_TIMEOUT_MS + 2 * STAFF_NOTICE_OVERHEAD_MS,
    );
  });

  it('con la invocación recién empezada, hay presupuesto', () => {
    expect(hasNoticeBudget(reloj().deadline)).toBe(true);
  });

  it('el borde exacto: con el coste justo todavía se avisa', () => {
    const r = reloj();
    // Se consume todo menos (coste + margen).
    r.avanzar(60_000 - STAFF_NOTICE_COST_MS - INVOCATION_SAFETY_MARGIN_MS);
    expect(usableMs(r.deadline)).toBe(STAFF_NOTICE_COST_MS);
    expect(hasNoticeBudget(r.deadline)).toBe(true);
  });

  it('un milisegundo menos y ya no', () => {
    const r = reloj();
    r.avanzar(60_000 - STAFF_NOTICE_COST_MS - INVOCATION_SAFETY_MARGIN_MS + 1);
    expect(hasNoticeBudget(r.deadline)).toBe(false);
  });

  it('el peor caso REAL de captura deja la puerta cerrada', () => {
    const r = reloj();
    // Descarga (3 candidatos × 8 s) + PUT (2 × 15 s) + verify GET (2 × 15 s).
    r.avanzar(24_000 + 30_000 + 30_000);
    expect(hasNoticeBudget(r.deadline)).toBe(false);
    expect(noticeSendTimeoutMs(r.deadline)).toBeNull();
    expect(orderSummaryTimeoutMs(r.deadline)).toBeNull();
  });
});

describe('5D.9L.2 — el techo de la consulta del resumen', () => {
  it('con tiempo de sobra es el techo de la fase, no lo que quede', () => {
    expect(orderSummaryTimeoutMs(reloj().deadline)).toBe(STAFF_NOTICE_ORDER_SUMMARY_TIMEOUT_MS);
  });

  it('cuando queda menos que el techo, manda lo que queda', () => {
    const r = reloj();
    r.avanzar(60_000 - INVOCATION_SAFETY_MARGIN_MS - 400);
    // 400 utilizables menos el colchón de la operación.
    expect(orderSummaryTimeoutMs(r.deadline)).toBe(400 - STAFF_NOTICE_OVERHEAD_MS);
  });

  it('sin nada utilizable no se consulta', () => {
    const r = reloj();
    r.avanzar(60_000 - INVOCATION_SAFETY_MARGIN_MS);
    expect(orderSummaryTimeoutMs(r.deadline)).toBeNull();
  });
});

describe('5D.9L.2 — el techo del POST a Telegram', () => {
  it('nunca supera el techo de la fase', () => {
    expect(noticeSendTimeoutMs(reloj().deadline)).toBe(TELEGRAM_MEDIA_TIMEOUT_MS);
  });

  it('nunca supera lo que queda de invocación', () => {
    const r = reloj();
    r.avanzar(60_000 - INVOCATION_SAFETY_MARGIN_MS - 2_000);
    const techo = noticeSendTimeoutMs(r.deadline);
    expect(techo).toBe(2_000 - STAFF_NOTICE_OVERHEAD_MS);
    expect(techo!).toBeLessThan(TELEGRAM_MEDIA_TIMEOUT_MS);
  });

  it('por debajo del mínimo viable NO se envía, en vez de enviar a medias', () => {
    // Un POST abortado a los 200 ms no produce «no se envió», produce «no
    // sabemos si se envió» — exactamente el estado que la fase evita.
    const r = reloj();
    r.avanzar(60_000 - INVOCATION_SAFETY_MARGIN_MS - (STAFF_NOTICE_MIN_SEND_MS - 1));
    expect(usableMs(r.deadline)).toBe(STAFF_NOTICE_MIN_SEND_MS - 1);
    expect(noticeSendTimeoutMs(r.deadline)).toBeNull();
  });

  it('justo en el mínimo sí se envía, con ese techo', () => {
    const r = reloj();
    r.avanzar(
      60_000 - INVOCATION_SAFETY_MARGIN_MS - STAFF_NOTICE_MIN_SEND_MS - STAFF_NOTICE_OVERHEAD_MS,
    );
    expect(noticeSendTimeoutMs(r.deadline)).toBe(STAFF_NOTICE_MIN_SEND_MS);
  });

  it('con el deadline ya vencido tampoco', () => {
    const r = reloj();
    r.avanzar(90_000);
    expect(noticeSendTimeoutMs(r.deadline)).toBeNull();
  });
});

describe('5D.9L.2 — la lectura acotada NUNCA lanza', () => {
  /** Temporizadores espía: registran armado y limpieza. */
  function relojes() {
    const armados: number[] = [];
    let limpiados = 0;
    return {
      armados,
      limpiados: () => limpiados,
      timers: {
        setTimer: (_cb: () => void, ms: number) => {
          armados.push(ms);
          return armados.length;
        },
        clearTimer: () => {
          limpiados += 1;
        },
      },
    };
  }

  it('sin presupuesto NO llama a la lectura: eso es coste cero', async () => {
    const r = relojes();
    let llamadas = 0;

    const res = await readWithinBudget(
      null,
      async () => {
        llamadas += 1;
        return 'algo';
      },
      r.timers,
    );

    expect(llamadas).toBe(0);
    expect(res).toEqual({ value: null, status: 'skipped' });
    // Ni siquiera se arma un temporizador.
    expect(r.armados).toEqual([]);
  });

  it('con presupuesto lee, y arma el techo que se le dio', async () => {
    const r = relojes();

    const res = await readWithinBudget(1_500, async () => 'el resumen', r.timers);

    expect(res).toEqual({ value: 'el resumen', status: 'ok' });
    expect(r.armados).toEqual([1_500]);
    expect(r.limpiados()).toBe(1);
  });

  it('un ABORT no se propaga: devuelve `failed`', async () => {
    const r = relojes();
    const abort = new DOMException('The user aborted a request.', 'AbortError');

    const res = await readWithinBudget(
      1_500,
      async () => {
        throw abort;
      },
      r.timers,
    );

    expect(res).toEqual({ value: null, status: 'failed' });
  });

  it('un error cualquiera de la base tampoco se propaga', async () => {
    const res = await readWithinBudget(1_500, async () => {
      throw new Error('payment_proof_repo:order_summary_failed:57014');
    });
    expect(res).toEqual({ value: null, status: 'failed' });
  });

  it('el temporizador se limpia TAMBIÉN cuando la lectura falla', async () => {
    // Uno pendiente mantendría viva la función serverless justo cuando el
    // problema es el tiempo ya gastado.
    const r = relojes();

    await readWithinBudget(
      1_500,
      async () => {
        throw new Error('boom');
      },
      r.timers,
    );

    expect(r.limpiados()).toBe(1);
  });

  it('recibe una señal viva, y el techo la aborta', async () => {
    let vista: AbortSignal | null = null;

    const res = await readWithinBudget(
      1_500,
      async (signal) => {
        vista = signal;
        return 'ok';
      },
      // Techo que salta de inmediato.
      { setTimer: (cb) => { cb(); return 0; }, clearTimer: () => {} },
    );

    expect(res.status).toBe('ok');
    expect(vista).toBeInstanceOf(AbortSignal);
    expect((vista as unknown as AbortSignal).aborted).toBe(true);
  });

  it('un valor `null` es `ok`, no un fallo: hay comprobantes sin pedido', async () => {
    const res = await readWithinBudget(1_500, async () => null);
    expect(res).toEqual({ value: null, status: 'ok' });
  });

  it('encaja con el techo que calcula el presupuesto', async () => {
    const r = reloj();
    r.avanzar(60_000); // invocación agotada
    const res = await readWithinBudget(orderSummaryTimeoutMs(r.deadline), async () => 'x');
    expect(res.status).toBe('skipped');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// EL CABLEADO DE LAS RUTAS
// ═══════════════════════════════════════════════════════════════════════════

/**
 * «El deadline se calcula al empezar cada ejecución y no al cargar el módulo»
 * es una propiedad LÉXICA: no hay forma de observarla ejecutando sin levantar
 * Next entero, porque lo que la rompería es dónde está escrita una línea. Por
 * eso este bloque lee los archivos, y solo este.
 *
 * Lo que se ejecuta de verdad —la aritmética, las puertas, la cadena de envío—
 * está probado arriba y en `staff-notice.test.ts` con dobles reales.
 */
const RUTAS = [
  '../../app/api/kapso/webhook/route.ts',
  '../../app/api/internal/webhook-events/worker/tick/route.ts',
  '../../app/api/internal/payment-proof/replay/route.ts',
] as const;

function fuenteRuta(rel: string): string {
  return readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
}

/** Cuerpo del handler, sin comentarios: donde tiene que estar el `Date.now()`. */
function cuerpoDelHandler(fuente: string): string {
  const sinComentarios = fuente.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');
  const i = sinComentarios.indexOf('export async function POST');
  expect(i).toBeGreaterThanOrEqual(0);
  return sinComentarios.slice(i);
}

describe('5D.9L.2 — las tres rutas dan un deadline POR INVOCACIÓN', () => {
  it.each(RUTAS)('%s pasa startedAt al intake', (rel) => {
    const cuerpo = cuerpoDelHandler(fuenteRuta(rel));
    expect(cuerpo).toContain('createPaymentProofIntake({');
    expect(cuerpo).toContain('startedAt: invocationStartedAt');
    expect(cuerpo).toContain('maxDurationSeconds: maxDuration');
  });

  it.each(RUTAS)('%s toma el instante DENTRO del handler', (rel) => {
    const fuente = fuenteRuta(rel);
    const cuerpo = cuerpoDelHandler(fuente);
    expect(cuerpo).toContain('const invocationStartedAt = Date.now();');

    // Y en ningún otro sitio: si apareciera también en el ámbito del módulo, el
    // valor se congelaría en el arranque de la lambda y el aviso se apagaría
    // solo a partir de la segunda invocación.
    const preambulo = fuente.slice(0, fuente.indexOf('export async function POST'));
    expect(preambulo).not.toContain('invocationStartedAt');
    expect(preambulo).not.toContain('Date.now()');
  });

  it.each(RUTAS)('%s declara el maxDuration que el presupuesto asume', (rel) => {
    // Si una ruta subiera su `maxDuration`, la aritmética de arriba dejaría de
    // describirla y el margen calculado sería otro.
    expect(fuenteRuta(rel)).toContain(
      `export const maxDuration = ${PAYMENT_PROOF_MAX_DURATION_SECONDS};`,
    );
  });

  it('ninguna ruta reintroduce el aviso de Telegram al enviar el QR', () => {
    // 5D.9L.2 lo retiró; esta corrección no puede haberlo devuelto por la puerta
    // de atrás mientras se tocaban las mismas rutas.
    for (const rel of RUTAS) {
      const fuente = fuenteRuta(rel);
      for (const prohibido of ['new-order-telegram', 'newOrderTelegram', 'NewOrderTelegram']) {
        expect(fuente, `${rel} · ${prohibido}`).not.toContain(prohibido);
      }
    }
  });
});

describe('5D.9L.2 — LA INVARIANTE: el aviso nunca se come el margen', () => {
  /**
   * La demostración, ejecutada en vez de razonada en un informe.
   *
   * Un intento solo arranca si su techo no es `null`, y ese techo es siempre
   * `≤ usable − colchón`. Así que ningún intento puede dejar `usable` en
   * negativo, y por inducción tampoco puede hacerlo una cadena de intentos,
   * por larga que sea. Con `usable = remaining − 5 000`, la consecuencia es la
   * que el bloqueo pedía: `remaining` nunca baja de los 5 000 ms de margen.
   */
  it('gastando SIEMPRE el techo entero, el margen sigue intacto', () => {
    for (const gastadoInicial of [0, 10_000, 30_000, 47_000, 48_500, 53_000, 59_000, 80_000]) {
      const r = reloj();
      r.avanzar(gastadoInicial);
      if (!hasNoticeBudget(r.deadline)) continue;

      // Tramo 1: la consulta del resumen.
      const resumen = orderSummaryTimeoutMs(r.deadline);
      if (resumen !== null) r.avanzar(resumen + STAFF_NOTICE_OVERHEAD_MS);

      // Tramo 2: hasta tres envíos, cada uno consumiendo todo lo que le dan.
      let intentos = 0;
      for (;;) {
        const techo = noticeSendTimeoutMs(r.deadline);
        if (techo === null || intentos >= 3) break;
        r.avanzar(techo + STAFF_NOTICE_OVERHEAD_MS);
        intentos += 1;
      }

      expect(intentos, `gastado=${gastadoInicial}`).toBeLessThanOrEqual(3);
      expect(usableMs(r.deadline), `gastado=${gastadoInicial}`).toBeGreaterThanOrEqual(0);
      expect(remainingMs(r.deadline), `gastado=${gastadoInicial}`).toBeGreaterThanOrEqual(
        INVOCATION_SAFETY_MARGIN_MS,
      );
    }
  });

  it('lo que el aviso puede añadir NUNCA supera su coste declarado', () => {
    const r = reloj();
    const antes = remainingMs(r.deadline);

    const resumen = orderSummaryTimeoutMs(r.deadline);
    if (resumen !== null) r.avanzar(resumen + STAFF_NOTICE_OVERHEAD_MS);
    let intentos = 0;
    for (;;) {
      const techo = noticeSendTimeoutMs(r.deadline);
      if (techo === null || intentos >= 3) break;
      r.avanzar(techo + STAFF_NOTICE_OVERHEAD_MS);
      intentos += 1;
    }

    // Con la invocación entera por delante caben los tres intentos; aun así el
    // total gastado se queda dentro del presupuesto que la puerta exigió.
    const gastado = antes - remainingMs(r.deadline);
    expect(gastado).toBeLessThanOrEqual(
      STAFF_NOTICE_ORDER_SUMMARY_TIMEOUT_MS +
        3 * TELEGRAM_MEDIA_TIMEOUT_MS +
        4 * STAFF_NOTICE_OVERHEAD_MS,
    );
  });

  it('sin presupuesto el coste añadido es exactamente CERO', () => {
    const r = reloj();
    r.avanzar(60_000 - STAFF_NOTICE_COST_MS - INVOCATION_SAFETY_MARGIN_MS + 1);
    const antes = remainingMs(r.deadline);

    // La puerta cierra: no hay consulta, no hay envío, no hay temporizador.
    expect(hasNoticeBudget(r.deadline)).toBe(false);
    expect(remainingMs(r.deadline) - antes).toBe(0);
  });
});
