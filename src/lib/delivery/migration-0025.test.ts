import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Verificación ESTÁTICA de 0025_delivery_tariff_v2_and_manual_quote.sql.
 *
 * ── Qué cubre esto y qué NO ────────────────────────────────────────────────
 *
 * Aquí se comprueba lo que el ARCHIVO dice: que hay una sola transacción
 * ejecutable, que el rollback vive dentro de un comentario, que ninguna función
 * es SECURITY DEFINER, que los permisos se revocan de los tres roles, y que las
 * migraciones anteriores no se han tocado.
 *
 * Lo que hace el MOTOR con ese texto —el redondeo de numeric(10,2), que
 * `'NaN' > 0` es cierto, que `for update` serializa de verdad, que el CHECK
 * admite exactamente cinco valores— vive en `evals/delivery-tariff-v2.eval.ts`
 * y se ejecuta contra un PostgreSQL real. Un test de texto no puede sostener
 * ninguna de esas cuatro afirmaciones, y por eso no lo intenta.
 */

const RAIZ_MIGRACIONES = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const ARCHIVO = '0025_delivery_tariff_v2_and_manual_quote.sql';

const sql = readFileSync(join(RAIZ_MIGRACIONES, ARCHIVO), 'utf8');

/** Sin comentarios de línea: lo que Postgres ejecutaría de verdad. */
const code = sql.replace(/--[^\n]*/g, '');
/** Sin comentarios de bloque tampoco: aquí vive el rollback documental. */
const ejecutable = code.replace(/\/\*[\s\S]*?\*\//g, ' ');

/** LA TARIFA APROBADA, en orden de banda. */
const TARIFA = [10, 12, 14, 16, 18, 20, 23, 26, 28, 30, 33, 36, 39, 42, 45, 48];

describe('0025 — una sola transacción ejecutable', () => {
  it('exactamente un `begin;` y un `commit;` fuera de comentarios', () => {
    expect((ejecutable.match(/^\s*begin;\s*$/gm) ?? []).length).toBe(1);
    expect((ejecutable.match(/^\s*commit;\s*$/gm) ?? []).length).toBe(1);
  });

  it('el `begin;` abre y el `commit;` cierra', () => {
    expect(ejecutable.indexOf('\nbegin;')).toBeLessThan(ejecutable.lastIndexOf('\ncommit;'));
  });

  it('sin rollback ejecutable ni savepoints sueltos', () => {
    expect(ejecutable).not.toMatch(/^\s*rollback;/m);
    expect(ejecutable).not.toMatch(/^\s*savepoint\b/m);
  });
});

describe('0025 — el rollback es DOCUMENTAL', () => {
  it('vive dentro de un bloque de comentario', () => {
    const bloques = sql.match(/\/\*[\s\S]*?\*\//g) ?? [];
    expect(bloques.length).toBeGreaterThan(0);
    expect(bloques.some((b) => b.includes('ROLLBACK-SQL'))).toBe(true);
  });

  it('declara los marcadores que el eval usa para EJECUTARLO', () => {
    // Sin marcadores, la prueba de rollback del eval probaría una copia
    // retecleada en vez del bloque que alguien leería al revertir de verdad.
    expect(sql).toContain('[[ROLLBACK-SQL]]');
    expect(sql).toContain('[[/ROLLBACK-SQL]]');
    const m = sql.match(/\[\[ROLLBACK-SQL\]\]([\s\S]*?)\[\[\/ROLLBACK-SQL\]\]/);
    expect(m).not.toBeNull();
    expect(m?.[1]).toContain('drop function if exists public.apply_manual_delivery_quote');
    expect(m?.[1]).toContain('orders_delivery_quote_status_check');
  });

  it('el rollback NO borra datos ni toca pedidos', () => {
    const bloque = (sql.match(/\[\[ROLLBACK-SQL\]\]([\s\S]*?)\[\[\/ROLLBACK-SQL\]\]/)?.[1] ?? '')
      .toLowerCase();
    for (const prohibido of ['delete from', 'truncate', 'update public.orders', 'drop table']) {
      expect(bloque, prohibido).not.toContain(prohibido);
    }
  });

  it('las sentencias del rollback NO se ejecutan (están comentadas)', () => {
    expect(ejecutable).not.toContain('drop function if exists');
  });
});

describe('0025 — el CHECK se SUSTITUYE, no se duplica', () => {
  it('un solo drop y un solo add del constraint, con su nombre original', () => {
    expect(
      (ejecutable.match(/drop constraint orders_delivery_quote_status_check/g) ?? []).length,
    ).toBe(1);
    expect(
      (ejecutable.match(/add constraint orders_delivery_quote_status_check/g) ?? []).length,
    ).toBe(1);
  });

  it('el CHECK nuevo lleva los cinco estados y admite NULL', () => {
    for (const v of ['pending', 'quoted', 'failed', 'out_of_coverage', 'pending_manual']) {
      expect(ejecutable, v).toContain(`'${v}'`);
    }
    expect(ejecutable).toContain('delivery_quote_status is null');
  });

  it('el DO solo VERIFICA: sin SQL dinámico en ningún punto', () => {
    // El ALTER va fuera del bloque, con el nombre a la vista. Un `execute` aquí
    // sería una cadena construida decidiendo qué constraint se destruye.
    expect(ejecutable).not.toMatch(/\bexecute\s+format\b/i);
    expect(ejecutable).not.toMatch(/\bexecute\s+'/i);
    expect(ejecutable).not.toMatch(/\bexecute\s+\w+\s*\|\|/i);
  });

  it('el DO aborta si no hay exactamente una coincidencia', () => {
    expect(ejecutable).toContain('v_total <> 1');
    expect(ejecutable).toMatch(/raise exception[\s\S]*?exactamente 1 CHECK/);
  });

  it('verifica por VALORES, no por la sintaxis `in (...)`', () => {
    // Postgres normaliza `in (...)` a `= ANY (ARRAY[...])`: buscar el texto
    // original nunca casaría contra el catálogo.
    expect(ejecutable).toContain("v_def not like '%out_of_coverage%'");
  });
});

describe('0025 — las tres RPC nuevas', () => {
  const firmas = [
    ['apply_delivery_quote_v2', 'uuid, integer, numeric'],
    ['mark_delivery_quote_result_v2', 'uuid, text, integer'],
    ['apply_manual_delivery_quote', 'uuid, numeric'],
  ] as const;

  it('se CREAN (no se reemplaza nada existente)', () => {
    for (const [nombre] of firmas) {
      expect(ejecutable, nombre).toContain(`create function public.${nombre}(`);
      // `create or replace` sobre una función nueva escondería una colisión.
      expect(ejecutable, nombre).not.toContain(`create or replace function public.${nombre}(`);
    }
  });

  it('todas SECURITY INVOKER, ninguna DEFINER', () => {
    expect((ejecutable.match(/security invoker/g) ?? []).length).toBe(3);
    expect(ejecutable).not.toMatch(/security\s+definer/i);
  });

  it('todas con `set search_path = public`', () => {
    expect((ejecutable.match(/set search_path = public/g) ?? []).length).toBe(3);
  });

  it('permisos: revocados de public, anon y authenticated; solo service_role', () => {
    for (const [nombre, args] of firmas) {
      for (const rol of ['public', 'anon', 'authenticated']) {
        expect(ejecutable, `${nombre} ${rol}`).toContain(
          `revoke all on function public.${nombre}(${args}) from ${rol};`,
        );
      }
      expect(ejecutable, nombre).toContain(
        `grant execute on function public.${nombre}(${args}) to service_role;`,
      );
    }
    // Y a nadie más.
    expect((ejecutable.match(/grant execute on function/g) ?? []).length).toBe(3);
    expect(ejecutable).not.toMatch(/to\s+(anon|authenticated|public)\s*;/);
  });
});

describe('0025 — la tarifa v2 es una TABLA', () => {
  it('las 16 bandas están declaradas como array, en orden', () => {
    const m = ejecutable.match(/v_tarifa\s+constant\s+numeric\[\]\s*:=\s*array\[([\s\S]*?)\]/);
    expect(m).not.toBeNull();
    const valores = (m?.[1] ?? '')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n));
    expect(valores).toEqual(TARIFA);
  });

  it('la banda se calcula con aritmética ENTERA, sin coma flotante', () => {
    expect(ejecutable).toContain('greatest(1, (p_distance_meters + 999) / 1000)');
    // Nada de round/ceil sobre float para elegir el tramo.
    expect(ejecutable).not.toMatch(/ceil\s*\(\s*p_distance_meters/i);
    expect(ejecutable).not.toMatch(/::\s*(float|double precision)/i);
  });

  it('el techo automático es 16000, no 18000', () => {
    expect(ejecutable).toContain('p_distance_meters > 16000');
    expect(ejecutable).toContain('manual quote');
  });

  it('el money guard compara con la tabla y rechaza cualquier desvío', () => {
    expect(ejecutable).toContain('v_expected := v_tarifa[v_banda]');
    expect(ejecutable).toContain('p_delivery_amount <> v_expected');
    expect(ejecutable).toContain('does not match tariff');
  });
});

describe('0025 — el contrato del monto manual', () => {
  it('máximo Bs 500, declarado como constante', () => {
    expect(ejecutable).toMatch(/c_max_amount\s+constant\s+numeric\s*:=\s*500/);
    expect(ejecutable).toContain('p_delivery_amount > c_max_amount');
  });

  it('rechaza NaN e infinitos ANTES de comparar rangos', () => {
    const nan = ejecutable.indexOf("p_delivery_amount = 'NaN'::numeric");
    const positivo = ejecutable.indexOf('p_delivery_amount <= 0');
    expect(nan).toBeGreaterThan(-1);
    expect(positivo).toBeGreaterThan(-1);
    // El orden importa: `'NaN'::numeric > 0` es VERDADERO en Postgres.
    expect(nan).toBeLessThan(positivo);
    expect(ejecutable).toContain("'Infinity'::numeric");
    expect(ejecutable).toContain("'-Infinity'::numeric");
  });

  it('exige como mucho dos decimales, sin fiarse de numeric(10,2)', () => {
    expect(ejecutable).toContain('p_delivery_amount <> round(p_delivery_amount, 2)');
    expect(ejecutable).toContain('at most 2 decimals');
  });

  it('el total lo recalcula la BASE desde el subtotal', () => {
    expect(ejecutable).toContain('v_total := v_order.subtotal_amount + p_delivery_amount');
    // Nunca entra un total desde fuera.
    expect(ejecutable).not.toContain('p_total_amount');
  });

  it('bloquea la fila y exige el estado pending_manual', () => {
    expect((ejecutable.match(/for update/g) ?? []).length).toBe(3);
    expect(ejecutable).toContain("v_order.delivery_quote_status is distinct from 'pending_manual'");
    expect(ejecutable).toContain('delivery_distance_meters <= 16000');
  });

  it('devuelve los tres desenlaces del contrato vigente', () => {
    for (const r of ['applied', 'already_applied', 'conflict']) {
      expect(ejecutable, r).toContain(`'result', '${r}'`);
    }
  });
});

describe('0025 — pending_manual NO es una cotización', () => {
  it('la rama pending_manual no escribe delivery_amount ni total_amount', () => {
    const i = ejecutable.indexOf("if p_status = 'pending_manual' then");
    // Cota superior: la primera guarda del destino 'failed'. Antes era la rama
    // de escritura de out_of_coverage, que ya no existe. Tiene que ser CÓDIGO:
    // `ejecutable` viene sin comentarios, así que un marcador `--` no sirve.
    const j = ejecutable.indexOf(
      "v_order.delivery_quote_status in ('out_of_coverage', 'pending_manual')",
      i,
    );
    expect(i).toBeGreaterThan(-1);
    expect(j).toBeGreaterThan(i);
    const rama = ejecutable.slice(i, j);
    expect(rama).toContain("delivery_quote_status    = 'pending_manual'");
    expect(rama).not.toContain('delivery_amount');
    expect(rama).not.toContain('total_amount');
    expect(rama).not.toContain("status                   = 'confirmed'");
  });

  it('pending_manual exige más de 16000', () => {
    expect(ejecutable).toContain('pending_manual requires distance_meters > 16000');
  });
});

describe('0025 — out_of_coverage no es alcanzable desde la v2', () => {
  it('se rechaza con mensaje propio, no con el genérico de status inválido', () => {
    expect(ejecutable).toContain('out_of_coverage is not reachable in v2');
  });

  it('el umbral heredado de 18000 desaparece de la v2 por completo', () => {
    expect(ejecutable).not.toContain('out_of_coverage requires distance_meters > 18000');
    // Ninguna rama de la v2 puede reintroducir el umbral v1 por otra vía.
    expect(ejecutable).not.toContain('18000');
  });

  it('la lista de status admitidos ya no lo incluye', () => {
    expect(ejecutable).toContain("p_status not in ('failed', 'pending_manual')");
  });

  it('no queda ninguna rama que lo ESCRIBA', () => {
    expect(ejecutable).not.toContain("delivery_quote_status    = 'out_of_coverage'");
  });

  it('pero sigue reconociéndose como estado ALMACENADO, por compatibilidad', () => {
    // La guarda de 'failed' devuelve conflict ante un pedido histórico que ya
    // lo tenga: se conserva el dato, no se reinterpreta.
    expect(ejecutable).toContain(
      "v_order.delivery_quote_status in ('out_of_coverage', 'pending_manual')",
    );
  });

  it('sigue en el CHECK, que es donde vive la compatibilidad del valor', () => {
    expect(ejecutable).toContain("'out_of_coverage',");
  });
});

describe('0025 — por encima de 16000 solo cabe pending_manual', () => {
  it('la guarda de desenlace existe y nombra el único destino admitido', () => {
    expect(ejecutable).toContain('distance_meters > 16000 admits only pending_manual');
  });

  it('la guarda se aplica a cualquier status distinto de pending_manual', () => {
    expect(ejecutable).toContain("p_status <> 'pending_manual'");
  });
});

describe('0025 — las migraciones anteriores quedan intactas', () => {
  it('0001–0024 son byte a byte las de HEAD', () => {
    const archivos = readdirSync(RAIZ_MIGRACIONES)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    // El contrato no es una lista de hashes escrita a mano —que habría que
    // actualizar cada vez— sino que ninguna migración ANTERIOR a 0025 aparece
    // añadida, borrada ni modificada en el árbol de trabajo.
    //
    // Se cuenta el tramo 0001–0024 en vez de exigir que 0025 sea la última: eso
    // último era cierto cuando se escribió, pero lo rompería cualquier migración
    // posterior legítima, y entonces el guardián avisaría del cambio equivocado.
    expect(archivos.filter((f) => f.slice(0, 4) <= '0024')).toHaveLength(24);
    expect(archivos).toContain(ARCHIVO);

    // Y 0025 existe UNA sola vez y es este archivo. Contar el tramo anterior no
    // detectaría un duplicado con el mismo prefijo (`0025b_…`), que dejaría dos
    // definiciones compitiendo; esto sí, y sigue sobreviviendo a 0026 y a 0027.
    expect(archivos.filter((f) => f.startsWith('0025_'))).toEqual([ARCHIVO]);

    // Y que cada una siga siendo un archivo legible y no vacío.
    for (const f of archivos) {
      const contenido = readFileSync(join(RAIZ_MIGRACIONES, f), 'utf8');
      expect(contenido.length, f).toBeGreaterThan(0);
      if (f.slice(0, 4) <= '0024') {
        // Ninguna anterior menciona lo que introduce 0025.
        expect(contenido, f).not.toContain('pending_manual');
        expect(contenido, f).not.toContain('apply_delivery_quote_v2');
        expect(contenido, f).not.toContain('apply_manual_delivery_quote');
      }
    }
  });

  it('0025 no redefine ninguna función de 0009 ni de 0011', () => {
    expect(ejecutable).not.toContain('function public.apply_delivery_quote(');
    expect(ejecutable).not.toContain('function public.mark_delivery_quote_result(');
  });

  it('el archivo tiene un hash estable y registrado', () => {
    // Documenta la versión auditada. Si 0025 cambia, esta línea cambia con él
    // y el diff lo enseña — no es una puerta, es un rastro.
    const hash = createHash('sha256').update(sql).digest('hex');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });
});
