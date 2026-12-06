import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * El módulo de canal NO depende del motor comercial.
 *
 * Es lo que permite que el sandbox de Meta funcione sin pedidos, pagos,
 * delivery, agente ni Telegram, y que el día de la promoción a Production el
 * motor comercial dependa del canal y no al revés.
 */

const DIR = fileURLToPath(new URL('./', import.meta.url));

function archivosTs(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return archivosTs(p);
    return p.endsWith('.ts') ? [p] : [];
  });
}

const ARCHIVOS = archivosTs(DIR);
const PRODUCCION = ARCHIVOS.filter((f) => !f.endsWith('.test.ts'));

/** El archivo sin comentarios: se verifica lo que se ejecuta, no la documentación. */
function codigo(f: string): string {
  return readFileSync(f, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function importaciones(f: string): string[] {
  const t = readFileSync(f, 'utf8');
  return [...t.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
}

/** Lo único de `@/lib` que el canal puede usar. */
const PERMITIDOS = new Set([
  '@/lib/tenant/context',
  '@/lib/env/env',
  // F3: resolver PURO de 2C.1 (no su repositorio, que importa Supabase).
  '@/lib/tenant/resolver',
  // F3: comparación en tiempo constante, compartida con Kapso.
  '@/lib/security/compare',
]);

describe('aislamiento del módulo de canal', () => {
  it('hay código que comprobar', () => {
    expect(PRODUCCION.length).toBeGreaterThan(0);
  });

  it('solo importa de sí mismo y de los módulos puros permitidos', () => {
    for (const f of ARCHIVOS) {
      for (const spec of importaciones(f)) {
        const relativo = spec.startsWith('./') || spec.startsWith('../');
        const nativo = spec.startsWith('node:') || spec === 'vitest';
        if (relativo) {
          // Un relativo no puede escapar del módulo hacia otro de `src/lib`.
          const destino = join(f, '..', spec);
          expect(relative(DIR, destino).startsWith('..'), `${relative(DIR, f)} → ${spec}`).toBe(false);
          continue;
        }
        expect(nativo || PERMITIDOS.has(spec), `${relative(DIR, f)} importa ${spec}`).toBe(true);
      }
    }
  });

  it('el esquema de entorno solo se importa como TIPO', () => {
    for (const f of PRODUCCION) {
      const t = readFileSync(f, 'utf8');
      expect(t, relative(DIR, f)).not.toMatch(/import\s+\{[^}]*\}\s+from\s+'@\/lib\/env\/env'/);
    }
  });

  it('ningún archivo lee process.env: el entorno se inyecta', () => {
    for (const f of PRODUCCION) {
      expect(codigo(f), relative(DIR, f)).not.toContain('process.env');
    }
  });

  it('ningún archivo usa el fetch GLOBAL: la red solo entra inyectada', () => {
    for (const f of PRODUCCION) {
      expect(codigo(f), relative(DIR, f)).not.toMatch(/\bfetch\s*\(/);
      expect(codigo(f), relative(DIR, f)).not.toContain('globalThis.fetch');
    }
  });

  it('solo los dos adaptadores HTTP de Meta reciben un fetch, con host fijo y sin redirecciones', () => {
    const TRANSPORTE = join('providers', 'meta-cloud', 'transport.ts');
    const PLANTILLAS = join('providers', 'meta-cloud', 'templates-api.ts');
    const conFetch = PRODUCCION.filter(
      (f) => !f.includes('__fixtures__') && /\bfetch\s*:\s*typeof fetch\b/.test(codigo(f)),
    ).map((f) => relative(DIR, f));
    expect(conFetch.sort()).toEqual([PLANTILLAS, TRANSPORTE].sort());

    const t = codigo(join(DIR, TRANSPORTE));
    expect(t).toContain("redirect: 'error'");
    expect(t).toContain('if (!isGraphBaseUrl(options.graphBaseUrl)) throw');
    expect(t).toContain('`${graphBaseUrl}/${phoneNumberId}/messages`');

    const p = codigo(join(DIR, PLANTILLAS));
    expect(p).toContain("redirect: 'error'");
    expect(p).toContain('if (!isGraphBaseUrl(options.graphBaseUrl)) throw');
    // Plantillas SOLO a través de la WABA: ni `/{template_id}` ni la URL
    // `paging.next` que devuelve el servidor.
    const urls = [...p.matchAll(/`\$\{graphBaseUrl\}\/([^`]*)`/g)].map((m) => m[1]);
    expect(urls.length).toBeGreaterThan(0);
    for (const u of urls) expect(u.startsWith('${wabaId}/message_templates'), u).toBe(true);
    expect(p).not.toMatch(/peticion\(\s*(paging|json)\b/);
  });

  it('nada del canal resuelve credenciales fuera de credentials.ts', () => {
    for (const f of PRODUCCION) {
      if (f.endsWith('credentials.ts')) continue;
      expect(codigo(f), relative(DIR, f)).not.toMatch(/new Secret\(\s*(env|deps\.credentials)/);
    }
  });
});

describe('aislamiento — lo permitido es puro de verdad', () => {
  const LIB = join(DIR, '..');

  it('los módulos permitidos no arrastran Supabase, red ni entorno', () => {
    for (const spec of PERMITIDOS) {
      const f = join(LIB, `${spec.replace('@/lib/', '')}.ts`);
      for (const imp of importaciones(f)) {
        const ok = imp.startsWith('./') || imp.startsWith('node:') || imp === 'zod' || imp === 'server-only';
        expect(ok, `${spec} importa ${imp}`).toBe(true);
      }
      if (spec !== '@/lib/env/env') {
        expect(codigo(f), spec).not.toContain('process.env');
      }
      expect(codigo(f), spec).not.toMatch(/\bfetch\s*\(/);
    }
  });
});

describe('aislamiento — la ruta de Meta solo cablea', () => {
  const RUTA = join(DIR, '..', '..', 'app', 'api', 'meta', 'webhook', 'route.ts');

  it('no importa nada del motor comercial ni del webhook de Kapso', () => {
    const permitidos = new Set([
      '@/lib/env/env',
      '@/lib/log',
      '@/lib/supabase/server',
      '@/lib/tenant/resolver-repository',
      '@/lib/tenant/resolver',
    ]);
    for (const spec of importaciones(RUTA)) {
      const ok = spec.startsWith('@/lib/channel/') || permitidos.has(spec);
      expect(ok, `route.ts importa ${spec}`).toBe(true);
    }
  });

  it('no confirma antes de persistir: sin after() ni trabajo diferido', () => {
    for (const f of [RUTA, ...PRODUCCION]) {
      const c = codigo(f);
      expect(c, relative(DIR, f)).not.toMatch(/\bafter\s*\(/);
      expect(c, relative(DIR, f)).not.toMatch(/\bwaitUntil\s*\(/);
    }
  });
});

describe('aislamiento — el cableado de runtime del envío', () => {
  const RUNTIME = join(DIR, '..', 'channel-runtime', 'meta-cloud.ts');

  it('es server-only y solo importa canal, entorno, log y Supabase', () => {
    const imports = importaciones(RUNTIME);
    expect(imports[0]).toBe('server-only');
    const permitidos = new Set(['server-only', '@/lib/env/env', '@/lib/log', '@/lib/supabase/server']);
    for (const spec of imports) {
      expect(spec.startsWith('@/lib/channel/') || permitidos.has(spec), `meta-cloud.ts importa ${spec}`).toBe(true);
    }
  });

  it('solo entrega al canal la variable de la lista blanca, nunca el entorno entero', () => {
    const c = codigo(RUNTIME);
    expect(c).toContain('credentials: { META_SYSTEM_USER_TOKEN: env.META_SYSTEM_USER_TOKEN }');
    expect(c).not.toMatch(/credentials:\s*env\b/);
    expect(c).not.toContain('process.env');
  });

  it('apagado → error explícito; nunca otro proveedor', () => {
    const c = codigo(RUNTIME);
    expect(c).toContain('if (!config.enabled) throw new MetaCloudDisabledError()');
    expect(c).not.toMatch(/kapso/i);
  });
});
