import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

/**
 * GUARDIÁN DEL CUTOVER v2 (Subfase C).
 *
 * Las RPC v1 —`apply_delivery_quote` y `mark_delivery_quote_result`— siguen
 * existiendo en la base y NO se han tocado: los pedidos históricos se
 * explican por ellas y 0009/0011 se conservan intactas. Lo que cambió es quién
 * las llama: desde la Subfase C, NADIE desde el código productivo.
 *
 * Este test recorre `src/` y falla si alguna vuelve a aparecer en un módulo que
 * entra en el bundle. Es lo que impide que un merge descuidado, un revert
 * parcial o un copiar-y-pegar reabran el contrato viejo en silencio — con la
 * tarifa vieja y con el techo de 18 km que la regla nueva prohíbe.
 *
 * Se excluyen los `*.test.ts`: los tests de migración citan los nombres v1 a
 * propósito, para probar precisamente que siguen intactas.
 */

const SRC = fileURLToPath(new URL('../../', import.meta.url));

/** Nombres exactos de las RPC retiradas del flujo. */
const RPC_V1 = ['apply_delivery_quote', 'mark_delivery_quote_result'] as const;

/** Extensiones que acaban en el bundle. */
const CODIGO = ['.ts', '.tsx'];

/** Este mismo archivo los nombra por definición; excluirlo evita el falso positivo. */
const ESTE_ARCHIVO = 'rpc-cutover.test.ts';

function archivosProductivos(dir: string, acc: string[] = []): string[] {
  for (const entrada of readdirSync(dir, { withFileTypes: true })) {
    const ruta = join(dir, entrada.name);
    if (entrada.isDirectory()) {
      archivosProductivos(ruta, acc);
      continue;
    }
    if (!CODIGO.some((ext) => entrada.name.endsWith(ext))) continue;
    if (entrada.name.endsWith('.test.ts') || entrada.name.endsWith('.test.tsx')) continue;
    if (entrada.name === ESTE_ARCHIVO) continue;
    acc.push(ruta);
  }
  return acc;
}

/**
 * Busca una invocación de RPC por nombre EXACTO.
 *
 * El `'` o `"` de cierre no es decorativo: sin él, `apply_delivery_quote`
 * casaría dentro de `apply_delivery_quote_v2` y el guardián se dispararía
 * contra el código nuevo — justo al revés de lo que existe para vigilar.
 */
function invocaRpc(fuente: string, nombre: string): boolean {
  return (
    fuente.includes(`rpc('${nombre}'`) ||
    fuente.includes(`rpc("${nombre}"`) ||
    fuente.includes(`rpc(\`${nombre}\``)
  );
}

describe('cutover v2 — el código productivo no vuelve a las RPC v1', () => {
  const archivos = archivosProductivos(SRC);

  it('encuentra código que revisar (el propio recorrido no está roto)', () => {
    expect(archivos.length).toBeGreaterThan(50);
  });

  for (const rpc of RPC_V1) {
    it(`ningún módulo productivo invoca ${rpc}`, () => {
      const culpables = archivos.filter((ruta) => invocaRpc(readFileSync(ruta, 'utf8'), rpc));
      expect(culpables, `${rpc} reaparece en: ${culpables.join(', ')}`).toEqual([]);
    });
  }

  it('el wiring de cotización SÍ invoca las dos RPC v2', () => {
    const wiring = readFileSync(join(SRC, 'lib/delivery/quote-service.ts'), 'utf8');
    expect(invocaRpc(wiring, 'apply_delivery_quote_v2')).toBe(true);
    expect(invocaRpc(wiring, 'mark_delivery_quote_result_v2')).toBe(true);
  });

  it('el guardián detectaría una reincidencia (no es vacuamente verde)', () => {
    // Prueba del propio detector: sobre una fuente sintética que SÍ llama a la
    // v1, `invocaRpc` tiene que decir que sí. Sin esto, un fallo en el matcher
    // dejaría el guardián en verde permanente.
    const reincidente = `await supabase.rpc('apply_delivery_quote', { p_order_id: id });`;
    expect(invocaRpc(reincidente, 'apply_delivery_quote')).toBe(true);
    // Y NO debe confundir la v2 con la v1.
    const correcto = `await supabase.rpc('apply_delivery_quote_v2', { p_order_id: id });`;
    expect(invocaRpc(correcto, 'apply_delivery_quote')).toBe(false);
  });
});
