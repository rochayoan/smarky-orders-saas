import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * La consola de conversaciones es un módulo APARTE del motor comercial: no
 * importa pedidos, pagos, menú, agente, Kapso ni el panel. Se comprueba sobre
 * la librería, los componentes y las rutas de la consola.
 */

const RAIZ = fileURLToPath(new URL('../../', import.meta.url));
const DIRS = ['lib/channel-console', 'components/channel-console', 'app/conversaciones'].map((d) => join(RAIZ, d));

function archivos(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    // Los fixtures son ayudas de test (importan vitest), no código de la consola.
    if (n === '__fixtures__') return [];
    if (statSync(p).isDirectory()) return archivos(p);
    return /\.tsx?$/.test(p) && !p.endsWith('.test.ts') ? [p] : [];
  });
}

const PERMITIDOS = [
  /^@\/lib\/channel\//,
  /^@\/lib\/channel-console\//,
  /^@\/lib\/channel-runtime\//,
  /^@\/components\/channel-console\//,
  /^@\/app\/conversaciones\//,
  /^@\/lib\/env\/env$/,
  /^@\/lib\/supabase\/server$/,
  /^next(\/|$)/,
  /^react$/,
  /^server-only$/,
  /^@supabase\/supabase-js$/,
  /^node:crypto$/,
  /^\.\.?\//,
];

describe('aislamiento de la consola', () => {
  const todos = DIRS.flatMap(archivos);

  it('hay código que comprobar', () => {
    expect(todos.length).toBeGreaterThan(10);
  });

  it('solo importa del canal y de infraestructura permitida', () => {
    for (const f of todos) {
      const t = readFileSync(f, 'utf8');
      for (const [, spec] of t.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)) {
        expect(
          PERMITIDOS.some((p) => p.test(spec)),
          `${f} importa ${spec}`,
        ).toBe(true);
      }
    }
  });

  it('los módulos puros no tocan el entorno, la red ni Next', () => {
    for (const n of ['view.ts', 'session-token.ts', 'access.ts', 'repository.ts', 'service.ts', 'templates.ts', 'template-messages.ts']) {
      const t = readFileSync(join(RAIZ, 'lib/channel-console', n), 'utf8');
      expect(t, n).not.toMatch(/process\.env|fetch\(|server-only|from 'next/);
    }
  });

  it('ninguna acción acepta tenant, conexión ni destinatario del formulario', () => {
    const acciones = readFileSync(join(RAIZ, 'app/conversaciones/actions.ts'), 'utf8');
    expect(acciones).not.toMatch(/formData\.get\(['"](tenant|connection|to['"]|phone|recipient)/i);
    // La acción de envío verifica la sesión por su cuenta.
    expect(acciones.slice(acciones.indexOf('consoleSendAction'))).toMatch(/getConsoleAccess\(\)/);
  });

  it('crear plantillas exige el rol de la SESIÓN, no uno del formulario', () => {
    const acciones = readFileSync(join(RAIZ, 'app/conversaciones/actions.ts'), 'utf8');
    expect(acciones).not.toMatch(/formData\.get\(['"]role/);
    expect(acciones).not.toMatch(/campo\(formData, ['"](role|tenant|waba|connection)/i);
    expect(acciones).toContain('role: access.role');
  });

  it('el JSON crudo del proveedor nunca se lee', () => {
    const repo = readFileSync(join(RAIZ, 'lib/channel-console/repository.ts'), 'utf8');
    expect(repo.replace(/\/\*[\s\S]*?\*\//g, '')).not.toMatch(/payload/);
  });
});

describe('cabeceras de seguridad de la consola', () => {
  it('next.config prohíbe enmarcarla y no filtra su URL', async () => {
    const { default: config } = await import('../../../next.config');
    const reglas = (await config.headers?.()) ?? [];
    const consola = reglas.find((r) => r.source === '/conversaciones/:path*');
    const h = Object.fromEntries((consola?.headers ?? []).map((x) => [x.key, x.value]));
    expect(h['X-Frame-Options']).toBe('DENY');
    expect(h['Content-Security-Policy']).toContain("frame-ancestors 'none'");
    expect(h['Referrer-Policy']).toBe('no-referrer');
  });
});
