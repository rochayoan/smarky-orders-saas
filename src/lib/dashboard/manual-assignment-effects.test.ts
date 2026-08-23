import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PROOF_MATCH_LABEL } from './proof-view';
import { ASSIGNED_MATCH_METHODS, isAssignedMatchMethod } from './proof-review';
import { isAttemptDecidable } from './attempt-view';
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

describe('5D.9I — N · el chip «Pago por revisar» (rehecho en 5D.9J)', () => {
  it('`selectOrderIdsWithPendingReview` filtra por order_id y estado, nada más', () => {
    const q = bloque(
      'export async function selectOrderIdsWithPendingReview',
      'pending_review_lookup_failed',
    );

    expect(q).toContain(".in('order_id', [...orderIds])");
    expect(q).toContain(".eq('review_status', 'pending_review')");
    expect(q).not.toContain('match_method');
  });

  it('pregunta a `payment_attempts`, NUNCA a `payment_proofs`', () => {
    // Dos bugs a la vez si volviera a `payment_proofs`: tres archivos del mismo
    // pago encenderían el chip por triplicado, y —peor— tras el corte esa
    // columna deja de recibir escrituras, así que un pago YA ACEPTADO seguiría
    // encendiendo el chip para siempre.
    const q = bloque(
      'export async function selectOrderIdsWithPendingReview',
      'pending_review_lookup_failed',
    );

    expect(q).toContain(".from('payment_attempts')");
    expect(q).not.toContain(".from('payment_proofs')");
  });
});

describe('5D.9I — O · asignar no confirma', () => {
  it('lo único que el puerto manda a escribir son los cuatro parámetros de la RPC', () => {
    // Se mira la LLAMADA, no el módulo entero: el puerto lee `review_status`
    // para saber si el comprobante es asignable, y prohibir la palabra
    // confundiría leer con escribir.
    const q = bloque('export function createSupabaseProofAssignmentPort', '\n}\n');
    const llamada = q.slice(q.indexOf("rpc('assign_payment_proof_to_order_v2'"));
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

    expect(q).toContain("rpc('assign_payment_proof_to_order_v2'");
    // La de 0019 NO se llama desde el panel nuevo. No se borra de la base
    // —durante el corte sigue siendo la que puede usar el código viejo— pero
    // aquí no puede aparecer: no abre episodio, y asignar sin abrirlo dejaría
    // un comprobante con pedido y sin tarea de cobro.
    expect(q).not.toMatch(/rpc\('assign_payment_proof_to_order'/);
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

describe('5D.9J — los botones ya no cuelgan del `match_method`', () => {
  it('un `manual` sigue siendo un método que ADJUDICA pedido', () => {
    expect(isAssignedMatchMethod('manual')).toBe(true);
    expect((ASSIGNED_MATCH_METHODS as readonly string[]).includes('manual')).toBe(true);
  });

  it('los que NO adjudican son exactamente los dos que van sin pedido', () => {
    // `ambiguous` (histórico) y `unresolved` (excepciones). Cualquier otro valor
    // del dominio ata el comprobante a un pedido concreto.
    const sinPedido = PAYMENT_PROOF_MATCH_METHODS.filter((m) => !isAssignedMatchMethod(m));
    expect([...sinPedido].sort()).toEqual(['ambiguous', 'unresolved']);
  });

  it('lo que decide si hay botones es el ESTADO DEL INTENTO, no el archivo', () => {
    // El cambio de 5D.9J en una línea. Antes se preguntaba «¿este comprobante
    // se puede confirmar?», y tres archivos del mismo pago respondían que sí
    // tres veces. Ahora se pregunta por el episodio, que es uno.
    expect(isAttemptDecidable({ reviewStatus: 'pending_review' })).toBe(true);
    expect(isAttemptDecidable({ reviewStatus: 'accepted' })).toBe(false);
    expect(isAttemptDecidable({ reviewStatus: 'rejected' })).toBe(false);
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
