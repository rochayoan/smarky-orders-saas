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
const PERMITIDOS = new Set(['@/lib/tenant/context', '@/lib/env/env']);

describe('aislamiento del módulo de canal', () => {
  it('hay código que comprobar', () => {
    expect(PRODUCCION.length).toBeGreaterThan(0);
  });

  it('solo importa de sí mismo, del contexto de tenant y del esquema de entorno', () => {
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

  it('el código de producción del canal no hace red todavía (F3/F4)', () => {
    for (const f of PRODUCCION) {
      expect(codigo(f), relative(DIR, f)).not.toMatch(/\bfetch\s*\(/);
    }
  });
});
