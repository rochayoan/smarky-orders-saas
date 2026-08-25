import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

/**
 * AUDITORÍA DE FUENTE DE VERDAD (5D.9J §6).
 *
 * ── Qué pregunta contesta este archivo ─────────────────────────────────────
 *
 *     ¿Puede algún flujo ACTIVO cambiar el resultado de una revisión de pago
 *     escribiendo en `payment_proofs.review_status`?
 *
 * La respuesta tiene que ser NO. Desde 5D.9J la autoridad es
 * `payment_attempts.review_status`, y dos autoridades sobre el mismo dinero
 * pueden decir lo contrario la una de la otra sin que nadie se entere hasta que
 * un cliente reclame.
 *
 * ── Lo que este test NO pide ───────────────────────────────────────────────
 *
 * NO pide que la columna desaparezca. Los comprobantes anteriores al corte la
 * tienen puesta, y esa historia no se borra: se sigue LEYENDO y MOSTRANDO. Lo
 * que se prohíbe es escribirla desde un camino vivo.
 *
 * Por eso el barrido separa las tres clases de uso, en vez de prohibir la
 * palabra:
 *
 *   A · compatibilidad legítima   SQL de migraciones y del puente. Escriben,
 *                                 y deben: el puente existe justo para reparar
 *                                 lo que el código viejo deje durante el corte,
 *                                 y 0023 lo retira.
 *   B · histórico / display       lecturas y etiquetas. Mostrar no es decidir.
 *   C · migrado a attempts        lo que antes escribía y ahora no existe.
 *   D · tests                     incluida esta auditoría.
 *
 * Se hace como test y no como un documento porque un documento no falla cuando
 * alguien reintroduce el camino viejo.
 */

const raizUrl = new URL('../../', import.meta.url);
const RAIZ = fileURLToPath(raizUrl);
const PROYECTO = fileURLToPath(new URL('../../../', import.meta.url));

function archivosTs(dir: string, acc: string[] = []): string[] {
  for (const entrada of readdirSync(dir)) {
    const ruta = join(dir, entrada);
    if (statSync(ruta).isDirectory()) {
      archivosTs(ruta, acc);
      continue;
    }
    if (/\.tsx?$/.test(ruta)) acc.push(ruta);
  }
  return acc;
}

/** Fuente SIN comentarios: la documentación explica el corte y lo nombra. */
function codigo(ruta: string): string {
  return readFileSync(ruta, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^\s*\/\/.*$/gm, ' ');
}

const FUENTES = archivosTs(RAIZ).filter((f) => !/\.test\.tsx?$/.test(f));
const rel = (f: string) => f.slice(PROYECTO.length).replace(/\\/g, '/');

describe('§6 — ningún flujo activo escribe `payment_proofs.review_status`', () => {
  it('ningún `.update()` de PostgREST toca la columna', () => {
    // El barrido es sobre TODO `src`, no sobre los archivos que uno recuerda.
    // Un camino nuevo en otro módulo contaría igual.
    const culpables = FUENTES.filter((f) =>
      /\.update\(\s*\{[\s\S]{0,200}?review_status/.test(codigo(f)),
    ).map(rel);

    expect(culpables).toEqual([]);
  });

  it('ninguna RPC de decisión escribe sobre `payment_proofs`', () => {
    // `decide_payment_attempt` escribe en `payment_attempts`; la única que toca
    // `payment_proofs` es la asignación manual, que cambia adjudicación —no
    // decisión— y NO puede tocar `review_status`.
    const rpcs = readFileSync(
      join(PROYECTO, 'supabase/migrations/0022_payment_attempt_rpcs.sql'),
      'utf8',
    );
    const asignar = rpcs.slice(rpcs.indexOf('create function public.assign_payment_proof_to_order_v2'));
    const update = asignar.slice(asignar.indexOf('update public.payment_proofs'));

    expect(update.slice(0, 400)).not.toContain('review_status');
  });

  it('la Server Action de decisión escribe SOLO por `decide_payment_attempt`', () => {
    const actions = codigo(join(PROYECTO, 'src/app/dashboard/actions.ts'));
    // 6D.3.B: el puerto se construye en el flujo compartido y la acción delega.
    // La regla no se mueve: se escribe por `decide_payment_attempt` y por nada
    // más. Se exige en los DOS archivos para que la prohibición no se pueda
    // esquivar cambiando de sitio la línea.
    const compartido = codigo(join(PROYECTO, 'src/lib/payment-proof/decide-attempt.ts'));

    expect(actions).toContain('reviewPaymentAttemptAction');
    expect(actions).toContain('decidePaymentAttempt');
    expect(compartido).toContain('createSupabaseAttemptReviewPort');
    expect(actions).not.toContain('createSupabaseProofReviewPort');
    expect(compartido).not.toContain('createSupabaseProofReviewPort');
  });
});

/**
 * Los usos que SÍ quedan, clasificados. Este test es la lista de §6: si
 * apareciera uno nuevo sin clasificar, falla y obliga a decidirlo a conciencia.
 */
describe('§6 — los usos que quedan, y por qué', () => {
  const conColumna = FUENTES.filter((f) => codigo(f).includes('review_status')).map(rel).sort();

  it('la lista completa de archivos que mencionan `review_status` es la esperada', () => {
    expect(conColumna).toEqual([
      // C · la autoridad NUEVA en la vista: mapea `payment_attempts.review_
      //     status` a `AttemptView`. Es la única fuente de los botones.
      'src/lib/dashboard/attempt-view.ts',
      // B · display. Mapea la columna DEL COMPROBANTE a `ProofView` para
      //     MOSTRAR el estado histórico. No escribe.
      'src/lib/dashboard/proof-view.ts',
      // C · lee `payment_attempts.review_status` (chip y RPC de decisión).
      //     Ya no contiene ningún CAS sobre `payment_proofs`.
      'src/lib/dashboard/proofs-data-source.ts',
      // C · consulta C del routing: «¿este pedido ya tiene un pago aceptado?».
      //     Migrada a `payment_attempts` en 5D.9J — leerla de `payment_proofs`
      //     habría hecho que tres archivos del mismo pago se contradijeran.
      'src/lib/payment-proof/repository.ts',
      // B · el dominio del valor, compartido por las dos tablas.
      'src/types/database.ts',
    ]);
  });

  it('B · `proof-view.ts` solo LEE la columna', () => {
    const vista = codigo(join(PROYECTO, 'src/lib/dashboard/proof-view.ts'));

    expect(vista).toContain('row.review_status as PaymentProofReviewStatus');
    expect(vista).not.toContain('.update(');
  });

  it('C · el routing pregunta «¿ya está pagado?» a `payment_attempts`', () => {
    const repo = codigo(join(PROYECTO, 'src/lib/payment-proof/repository.ts'));
    const consultaC = repo.slice(repo.indexOf('const { data: aceptados'));

    expect(consultaC.slice(0, 400)).toContain(".from('payment_attempts')");
    expect(consultaC.slice(0, 400)).not.toContain(".from('payment_proofs')");
  });

  it('C · en el data source, la columna solo aparece en SELECT y en attempts', () => {
    const ds = codigo(join(PROYECTO, 'src/lib/dashboard/proofs-data-source.ts'));

    // La única igualdad `review_status = ...` es contra `payment_attempts`.
    const chip = ds.slice(ds.indexOf('selectOrderIdsWithPendingReview'));
    expect(chip.slice(0, 900)).toContain(".from('payment_attempts')");
    expect(ds).not.toContain('casReview');
  });

  it('A · el SQL que SÍ escribe la columna es el puente, y 0023 lo retira', () => {
    const puente = readFileSync(
      join(PROYECTO, 'supabase/migrations/0020_payment_attempts.sql'),
      'utf8',
    );
    const contrato = readFileSync(
      join(PROYECTO, 'supabase/migrations/0023_payment_attempts_contract.sql'),
      'utf8',
    );

    // El puente propaga la decisión VIEJA hacia el intento durante el corte.
    expect(puente).toContain('trg_bridge_legacy_proof_review');
    // Y 0023 lo quita: el dual-write es temporal por construcción.
    expect(contrato).toContain('drop trigger');
    expect(contrato).toContain('trg_bridge_legacy_proof_review');
  });
});

describe('§6 — `reviewed_at` y `casReview`', () => {
  it('`casReview` no existe en ningún archivo de producción', () => {
    const culpables = FUENTES.filter((f) => codigo(f).includes('casReview')).map(rel);
    expect(culpables).toEqual([]);
  });

  it('`reviewed_at` de comprobantes solo se LEE, y para mostrar la hora', () => {
    const culpables = FUENTES.filter((f) =>
      /\.update\(\s*\{[\s\S]{0,200}?reviewed_at/.test(codigo(f)),
    ).map(rel);

    expect(culpables).toEqual([]);
  });
});

describe('§6 — `assign_payment_proof_to_order` (0019)', () => {
  it('ningún archivo de producción llama a la versión de 0019', () => {
    const culpables = FUENTES.filter((f) =>
      /rpc\(\s*'assign_payment_proof_to_order'/.test(codigo(f)),
    ).map(rel);

    expect(culpables).toEqual([]);
  });

  it('la de 0019 NO se borra de la base: durante el corte todavía hace falta', () => {
    // El código viejo desplegado puede llamarla mientras dura la ventana, y el
    // puente de 0020 repara lo que deje. Borrarla sería romper el rollback.
    const contrato = readFileSync(
      join(PROYECTO, 'supabase/migrations/0023_payment_attempts_contract.sql'),
      'utf8',
    );

    expect(contrato).not.toMatch(/drop function[\s\S]{0,80}assign_payment_proof_to_order\s*\(/);
  });

  it('el panel usa `_v2`, que abre episodio en la misma transacción', () => {
    const ds = codigo(join(PROYECTO, 'src/lib/dashboard/proofs-data-source.ts'));

    expect(ds).toContain("rpc('assign_payment_proof_to_order_v2'");
  });
});
