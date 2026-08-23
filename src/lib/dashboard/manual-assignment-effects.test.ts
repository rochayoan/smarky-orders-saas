import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isProofReviewable, PROOF_MATCH_LABEL } from './proof-view';
import { ASSIGNED_MATCH_METHODS } from './proof-review';
import { PAYMENT_PROOF_MATCH_METHODS } from '@/types/database';

/**
 * Lo que debe ocurrir DESPUÉS de una asignación manual (5D.9I §12).
 *
 * La propiedad interesante es que casi nada de esto necesitó código nuevo: las
 * tres consultas del panel filtran por `order_id`, así que un comprobante
 * asignado desaparece de la bandeja y aparece en su pedido por construcción.
 *
 * Estos tests existen para que eso siga siendo verdad. Si alguien añadiera un
 * filtro por `match_method` a cualquiera de las tres, un comprobante `manual`
 * se volvería invisible —ni en la bandeja ni en el pedido— y nadie se enteraría
 * hasta que un cliente reclamara un pago que sí mandó.
 */

const dataSource = readFileSync(
  fileURLToPath(new URL('./proofs-data-source.ts', import.meta.url)),
  'utf8',
);

function bloque(nombre: string, fin: string): string {
  const i = dataSource.indexOf(nombre);
  const j = dataSource.indexOf(fin, i);
  return dataSource.slice(i, j === -1 ? undefined : j);
}

describe('5D.9I — M · desaparece de la bandeja', () => {
  it('`listUnassigned` exige ambiguous Y order_id null', () => {
    const q = bloque('async listUnassigned', 'unassigned_lookup_failed');

    expect(q).toContain(".eq('match_method', 'ambiguous')");
    expect(q).toContain(".is('order_id', null)");
  });

  it('un `manual` no puede colarse en la bandeja por ninguna de las dos vías', () => {
    // Tiene pedido (falla `order_id is null`) y no es ambiguo (falla el `eq`).
    // Las dos condiciones sobran por separado, y están las dos a propósito.
    const q = bloque('async listUnassigned', 'unassigned_lookup_failed');

    expect(q).not.toContain("'manual'");
  });
});

describe('5D.9I — L · aparece dentro del pedido', () => {
  it('`selectProofsForOrder` filtra SOLO por order_id', () => {
    const q = bloque('export async function selectProofsForOrder', 'order_proofs_failed');

    expect(q).toContain(".eq('order_id', orderId)");
    // Ni rastro de match_method: cómo se vinculó no decide si se ve.
    expect(q).not.toContain('match_method');
  });
});

describe('5D.9I — N · el chip «Pago por revisar»', () => {
  it('`selectOrderIdsWithPendingReview` filtra por order_id y estado, nada más', () => {
    const q = bloque(
      'export async function selectOrderIdsWithPendingReview',
      'pending_review_lookup_failed',
    );

    expect(q).toContain(".in('order_id', [...orderIds])");
    expect(q).toContain(".eq('review_status', 'pending_review')");
    expect(q).not.toContain('match_method');
  });
});

describe('5D.9I — O · asignar no confirma', () => {
  it('lo único que el puerto manda a escribir son los cuatro parámetros de la RPC', () => {
    // Se mira la LLAMADA, no el módulo entero: el puerto lee `review_status`
    // para saber si el comprobante es asignable, y prohibir la palabra
    // confundiría leer con escribir.
    const q = bloque('export function createSupabaseProofAssignmentPort', '\n}\n');
    const llamada = q.slice(q.indexOf("rpc('assign_payment_proof_to_order'"));
    const args = llamada.slice(0, llamada.indexOf('});'));

    expect([...args.matchAll(/\bp_\w+:/g)].map((m) => m[0]).sort()).toEqual([
      'p_confirmation_from:',
      'p_confirmation_to:',
      'p_order_id:',
      'p_proof_id:',
    ]);
    // Ni estado de revisión, ni fecha de decisión, ni conteo de candidatos.
    expect(args).not.toMatch(/review|reviewed|candidate_count/);
  });

  it('la única escritura del puerto es la RPC: ningún `.update()` suelto', () => {
    const q = bloque('export function createSupabaseProofAssignmentPort', '\n}\n');

    expect(q).toContain("rpc('assign_payment_proof_to_order'");
    expect(q).not.toContain('.update(');
    expect(q).not.toContain('.delete(');
    expect(q).not.toContain('.insert(');
  });

  it('el puerto no toca la tabla `orders` salvo para LEER número y total', () => {
    const q = bloque('export function createSupabaseProofAssignmentPort', '\n}\n');
    const orders = q.split("from('orders')").slice(1);

    expect(orders.length).toBeGreaterThan(0);
    for (const trozo of orders) {
      // Lo que sigue a cada `from('orders')` es un select, nunca un update.
      expect(trozo.trimStart().startsWith('.select(')).toBe(true);
    }
  });
});

describe('5D.9I — los botones de revisión sobre un `manual`', () => {
  it('la UI los enseña', () => {
    expect(isProofReviewable({ matchMethod: 'manual', reviewStatus: 'pending_review' })).toBe(true);
  });

  it('y el servidor los acepta: la UI y el CAS coinciden', () => {
    // Este es el par que 5D.9I casi rompe. Si divergieran, se verían botones
    // que fallan al pulsarlos.
    for (const m of PAYMENT_PROOF_MATCH_METHODS) {
      const laUiLoEnsena = isProofReviewable({ matchMethod: m, reviewStatus: 'pending_review' });
      const elServidorLoAcepta = (ASSIGNED_MATCH_METHODS as readonly string[]).includes(m);

      expect(laUiLoEnsena, m).toBe(elServidorLoAcepta);
    }
  });

  it('ya decidido, la UI no los enseña aunque sea `manual`', () => {
    expect(isProofReviewable({ matchMethod: 'manual', reviewStatus: 'accepted' })).toBe(false);
    expect(isProofReviewable({ matchMethod: 'manual', reviewStatus: 'rejected' })).toBe(false);
  });
});

describe('5D.9I — la etiqueta', () => {
  it('todo el dominio tiene etiqueta: tsc obliga a la exhaustividad', () => {
    for (const m of PAYMENT_PROOF_MATCH_METHODS) {
      expect(PROOF_MATCH_LABEL[m], m).toBeTruthy();
    }
  });

  it('`manual` dice que fue una persona', () => {
    expect(PROOF_MATCH_LABEL.manual).toBe('Asignado manualmente');
    // Y no se confunde con las dos automáticas.
    expect(PROOF_MATCH_LABEL.manual).not.toBe(PROOF_MATCH_LABEL.single_open_qr_order);
  });
});
