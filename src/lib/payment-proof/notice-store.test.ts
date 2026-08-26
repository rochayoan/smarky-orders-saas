import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * EL CLIENTE ACOTADO DEL HISTORIAL (6D.3.E.1).
 *
 * Lo que se prueba es que el `AbortSignal` llega al `fetch` REAL y que corta la
 * petición, no solo la espera. Un `Promise.race` pasaría una prueba de «tarda
 * poco» y fallaría la única que importa: que la petición quede cancelada.
 */

vi.mock('@/lib/env/env', () => ({
  getServerEnv: () => ({
    SUPABASE_URL: 'https://ejemplo.invalid',
    SUPABASE_SERVICE_ROLE_KEY: 'clave-de-servicio-falsa',
  }),
}));

const { createBudgetedNoticeClient } = await import('./notice-store');

/** Señales que vio el `fetch`, en orden. */
const señales: Array<AbortSignal | null | undefined> = [];
/** Milisegundos con los que se armó cada temporizador. */
const armados: number[] = [];
/** Handles liberados. */
const liberados: unknown[] = [];

const HANDLE = Symbol('temporizador-historial');

const fetchDoble = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
  señales.push(init?.signal);
  return new Response('[]', {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
});

function cliente(budget: () => number | null, disparar = false) {
  return createBudgetedNoticeClient(budget, {
    fetch: fetchDoble as unknown as typeof fetch,
    setTimer: (cb, ms) => {
      armados.push(ms);
      if (disparar) cb();
      return HANDLE;
    },
    clearTimer: (h) => {
      liberados.push(h);
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  señales.length = 0;
  armados.length = 0;
  liberados.length = 0;
});

describe('6D.3.E.1 · el techo llega al fetch REAL', () => {
  it('la peticion sale con un AbortSignal y el reloj armado con el presupuesto', async () => {
    const c = cliente(() => 3_000);
    await c.from('agent_messages').insert({ contenido: 'x' });

    expect(fetchDoble).toHaveBeenCalledTimes(1);
    expect(armados).toEqual([3_000]);

    const signal = señales[0];
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);
  });

  it('el presupuesto se pregunta POR PETICION, no una vez', async () => {
    // Entre la primera escritura y la segunda pasa tiempo: la segunda tiene que
    // ver lo que queda de verdad, no lo que quedaba al construir el cliente.
    const restos = [3_000, 1_200];
    const c = cliente(() => restos.shift() ?? null);

    await c.from('agent_conversations').upsert({ a: 1 });
    await c.from('agent_messages').insert({ b: 2 });

    expect(armados).toEqual([3_000, 1_200]);
  });

  it('al vencer el plazo la peticion queda ABORTADA de verdad', async () => {
    const c = cliente(() => 3_000, true);
    await c.from('agent_messages').insert({ contenido: 'x' });

    // El transporte vio la señal ya disparada: no es que devolviéramos antes
    // dejando la petición viva por debajo.
    expect(señales[0]?.aborted).toBe(true);
  });

  it('sin presupuesto la peticion NACE cancelada y no se arma temporizador', async () => {
    const c = cliente(() => null);
    await c.from('agent_messages').insert({ contenido: 'x' });

    expect(señales[0]?.aborted).toBe(true);
    expect(armados).toEqual([]);
  });

  it('el temporizador se libera SIEMPRE, con el mismo handle', async () => {
    // Uno pendiente mantiene viva la función serverless justo cuando el
    // problema es el tiempo ya gastado.
    const c = cliente(() => 3_000);
    await c.from('agent_messages').insert({ contenido: 'x' });
    expect(liberados).toEqual([HANDLE]);
  });

  it('tambien se libera cuando el fetch LANZA', async () => {
    fetchDoble.mockImplementationOnce(async () => {
      throw new Error('socket hang up');
    });

    const c = cliente(() => 3_000);
    await c.from('agent_messages').insert({ contenido: 'x' });

    expect(liberados).toEqual([HANDLE]);
  });
});

describe('6D.3.E.1 · GUARDIAN: quien puede usar el cliente acotado', () => {
  /**
   * Allowlist EXACTA y MÍNIMA, en rutas relativas a `src/`.
   *
   * El cliente acotado existe para dos escrituras concretas; cualquier otro
   * consumidor sería una segunda ruta hacia Supabase con reglas propias, y el
   * singleton global sigue siendo el camino de todo lo demás.
   *
   * ── Por qué la raíz es `src/` y no `src/lib/` (hardening de 6D.3.E.1) ─────
   *
   * La versión anterior arrancaba en `src/lib/`, así que un consumidor nuevo
   * bajo `src/app/**` o `src/components/**` —una Server Action, una ruta, un
   * componente de servidor— no se habría detectado: exactamente las carpetas
   * desde las que es más probable que alguien lo importe por error.
   */
  const PERMITIDOS = [
    // Los DOS de producción. `service.ts` lo construye; `notice-store.ts` es él.
    'lib/payment-proof/notice-store.ts',
    'lib/payment-proof/service.ts',
    // Y los DOS tests que necesariamente lo nombran: este guardián, que lo
    // importa para probarlo, y el del aviso, que lo DOBLA — que es justo la
    // forma de comprobar que el aviso usa el acotado y no el singleton.
    'lib/payment-proof/decision-notice.test.ts',
    'lib/payment-proof/notice-store.test.ts',
  ];

  /** Todo `src/`, recursivo. */
  const raizSrc = () => fileURLToPath(new URL('../..', import.meta.url));

  const archivosDeSrc = (): string[] => {
    const pendientes = [raizSrc()];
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

  const relativo = (ruta: string) => ruta.slice(raizSrc().length).replace(/\\/g, '/');

  /**
   * Consumidores REALES. Se despojan los comentarios pero NO las cadenas: aquí
   * conviene el criterio conservador —un archivo nuevo que lo nombre de
   * cualquier forma merece pasar por esta lista— al revés que en el guardián de
   * la RPC, donde las cadenas son fixtures que describen lo prohibido.
   */
  const consumidores = (): string[] => {
    const usos: string[] = [];
    for (const ruta of archivosDeSrc()) {
      const src = readFileSync(ruta, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/^\s*\/\/.*$/gm, ' ');
      if (src.includes('createBudgetedNoticeClient')) usos.push(relativo(ruta));
    }
    return usos.sort();
  };

  it('el recorrido cubre `src/` ENTERO, no solo `src/lib/`', () => {
    // Si la raíz se rompiera, la comparación de abajo pasaría por vacío.
    const archivos = archivosDeSrc().map(relativo);
    expect(archivos.length).toBeGreaterThan(300);
    expect(archivos).toContain('app/dashboard/actions.ts');
    expect(archivos).toContain('app/api/telegram/webhook/route.ts');
    expect(archivos.some((f) => f.startsWith('components/'))).toBe(true);
  });

  it('solo la allowlist nombra `createBudgetedNoticeClient`', () => {
    expect(consumidores()).toEqual([...PERMITIDOS].sort());
  });

  it('NINGÚN consumidor bajo `app/` ni `components/`', () => {
    const fuera = consumidores().filter(
      (f) => f.startsWith('app/') || f.startsWith('components/'),
    );
    expect(fuera).toEqual([]);
  });

  it('inalcanzable desde el panel y desde el camino de la RPC decisiva', () => {
    // Los cuatro archivos que NO deben poder tocarlo nunca: la Server Action
    // del panel y los tres del camino por el que se emite el CAS. Si alguno lo
    // importara, la RPC decisiva pasaría a viajar por un cliente cancelable.
    for (const rel of [
      'app/dashboard/actions.ts',
      'lib/payment-proof/decide-attempt.ts',
      'lib/dashboard/proofs-data-source.ts',
      'lib/dashboard/attempt-review.ts',
    ]) {
      const src = readFileSync(join(raizSrc(), rel), 'utf8');
      expect(src, rel).not.toContain('createBudgetedNoticeClient');
      expect(src, rel).not.toContain('notice-store');
    }
  });

  it('el singleton global NO se toca desde aqui', () => {
    // Sin comentarios: el JSDoc del módulo explica precisamente POR QUÉ no usa
    // `getSupabaseAdmin`, y buscarlo ahí haría fallar la prueba por decir la
    // verdad. Lo que se vigila es el código, no la explicación.
    const src = readFileSync(fileURLToPath(new URL('./notice-store.ts', import.meta.url)), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/^\s*\/\/.*$/gm, ' ');

    expect(src).not.toContain('getSupabaseAdmin');
    // Y sí construye el suyo propio.
    expect(src).toContain('createClient(');
  });
});
