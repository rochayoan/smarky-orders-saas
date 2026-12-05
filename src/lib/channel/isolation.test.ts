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

  it('el código de producción del canal no hace red (hasta F4)', () => {
    for (const f of PRODUCCION) {
      expect(codigo(f), relative(DIR, f)).not.toMatch(/\bfetch\s*\(/);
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
