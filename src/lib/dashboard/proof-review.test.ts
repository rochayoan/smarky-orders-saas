import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ASSIGNED_MATCH_METHODS, isAssignedMatchMethod, PROOF_ID_PATTERN } from './proof-review';
import { PAYMENT_PROOF_MATCH_METHODS } from '@/types/database';

/**
 * Lo que queda de 5D.8 tras el corte de 5D.9J.
 *
 * El CAS sobre `payment_proofs.review_status` se retiró: sus tests viven ahora
 * en `attempt-review.test.ts`, sobre la unidad correcta. Aquí quedan las dos
 * cosas que siguen siendo ciertas —qué `match_method` adjudica un pedido y qué
 * forma tiene un handle— más la prueba de que el camino viejo NO puede volver
 * por accidente.
 */

// Los saltos se normalizan a LF al LEER, que es donde entra la dependencia de
// plataforma: en un checkout Windows (`core.autocrlf=true`) el archivo llega con
// CRLF, y cualquier recorte estructural que busque `'\n}\n'` no encontraría nada
// —`indexOf` devuelve -1— dejando un bloque que se extiende hasta el final del
// archivo. Normalizar aquí, en el borde, hace que los recortes de abajo
// delimiten lo mismo en Windows y en CI. No cambia QUÉ se audita: solo quita los
// `\r`.
const src = (rel: string) =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');

describe('5D.9J — qué adjudica un pedido', () => {
  it('los seis métodos que atan el comprobante a un pedido', () => {
    expect([...ASSIGNED_MATCH_METHODS]).toEqual([
      'reply_to_qr',
      'single_open_qr_order',
      'current_qr_order',
      'attached',
      'duplicate',
      'manual',
    ]);
  });

  it('los que quedan fuera son exactamente los dos que van sin pedido', () => {
    // `ambiguous` (histórico) y `unresolved` (excepciones de routing). No es
    // una lista aparte que haya que mantener: es el complemento del dominio.
    const fuera = PAYMENT_PROOF_MATCH_METHODS.filter((m) => !isAssignedMatchMethod(m));
    expect([...fuera].sort()).toEqual(['ambiguous', 'unresolved']);
  });

  it('`manual` cuenta como adjudicado: lo eligió una persona', () => {
    // Que lo decidiera alguien no lo hace menos adjudicado que si lo hubiera
    // deducido el sistema; al contrario, es la evidencia más fuerte.
    expect(isAssignedMatchMethod('manual')).toBe(true);
  });

  it('un valor desconocido no adjudica nada: fail-closed', () => {
    expect(isAssignedMatchMethod('inventado')).toBe(false);
    expect(isAssignedMatchMethod('')).toBe(false);
  });
});

describe('5D.9J — el proofId es un handle con forma fija', () => {
  it('acepta un UUID y rechaza cualquier otra cosa', () => {
    expect(PROOF_ID_PATTERN.test('11111111-2222-4333-8444-555555555555')).toBe(true);
    for (const malo of ['', 'x', "1' or '1'='1", '../../secreto', '11111111-2222-4333-8444-5555']) {
      expect(PROOF_ID_PATTERN.test(malo), malo).toBe(false);
    }
  });
});

/**
 * ── LA PRUEBA QUE IMPORTA DE ESTE ARCHIVO ───────────────────────────────────
 *
 * `payment_proofs.review_status` conserva su historia y se sigue MOSTRANDO,
 * pero ya no puede recibir escrituras desde el panel. Si alguien reintrodujera
 * un CAS sobre esa columna habría DOS autoridades sobre el mismo dinero, cada
 * una capaz de decir lo contrario que la otra — y el bug no se vería hasta que
 * un cliente reclamara.
 *
 * Se comprueba sobre el fuente porque es una propiedad de AUSENCIA: no hay
 * ninguna llamada que ejecutar para demostrar que algo no existe.
 */
describe('5D.9J — el CAS viejo no puede volver', () => {
  it('el data source no escribe `review_status` en `payment_proofs`', () => {
    const ds = src('./proofs-data-source.ts');

    // Ni un `.update()` con la columna, ni el puerto que la escribía.
    expect(ds).not.toContain('createSupabaseProofReviewPort');
    expect(ds).not.toMatch(/\.update\(\{[\s\S]*?review_status/);
  });

  it('la Server Action de revisión de comprobantes ya no existe', () => {
    const actions = src('../../app/dashboard/actions.ts');

    // Se busca la EXPORTACIÓN, no la palabra: el comentario que explica la
    // sucesión sí nombra a la vieja, y prohibir el nombre borraría de la
    // historia por qué el camino cambió.
    expect(actions).not.toMatch(/export async function reviewPaymentProofAction/);
    expect(actions).toMatch(/export async function reviewPaymentAttemptAction/);
  });

  it('la decisión pasa por `decide_payment_attempt`, y por nada más', () => {
    const ds = src('./proofs-data-source.ts');

    expect(ds).toContain("rpc('decide_payment_attempt'");
    // La escritura de la decisión NO es un `.update()` de PostgREST: hace falta
    // una transacción para capturar el 23505 y devolver el teléfono ganado.
    const puerto = ds.slice(ds.indexOf('createSupabaseAttemptReviewPort'));
    const bloque = puerto.slice(0, puerto.indexOf('\n}\n'));
    expect(bloque).not.toContain('.update(');
  });

  it('el estado del comprobante se sigue pudiendo MOSTRAR', async () => {
    // Retirar la escritura no es esconder la historia: los comprobantes
    // anteriores al corte tienen la columna puesta y hay que poder leerla.
    const { PROOF_REVIEW_LABEL } = await import('./proof-view');
    expect(PROOF_REVIEW_LABEL.accepted).toBeTruthy();
    expect(PROOF_REVIEW_LABEL.rejected).toBeTruthy();
    expect(PROOF_REVIEW_LABEL.pending_review).toBeTruthy();
  });
});
