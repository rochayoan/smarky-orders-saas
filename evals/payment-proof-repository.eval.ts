import { describe, it, expect, beforeAll } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { createSupabasePaymentProofRepository, structuralBounds } from '@/lib/payment-proof/repository';
import {
  CLOSED_ORDER_STATUSES,
  QR_DISCOVERY_WINDOW_MS,
  resolveAssociation,
} from '@/lib/payment-proof/association';
import { maskPhone, normalizePhone } from '@/lib/phone';
import type { OrderStatus } from '@/types/database';

/**
 * SMOKE DEL REPOSITORIO — SELECT-ONLY contra Supabase PRODUCTION (Fase 6D.2F.5D.5).
 *
 * ── Por qué existe ──────────────────────────────────────────────────────────
 *
 * Las consultas de asociación usan `!inner` y filtros sobre el recurso embebido
 * de PostgREST. Eso no se puede probar con un doble: un fake devuelve lo que le
 * pidas, y lo que hay que averiguar es si PostgREST resuelve la relación, si el
 * `!inner` filtra de verdad y si `orders.customer_phone` es un filtro válido.
 *
 * Si alguna de esas tres cosas no funcionara, el intake entero fallaría en
 * Production con un error que parecería de otra cosa.
 *
 * ── El fixture se DESCUBRE, no se copia a mano ──────────────────────────────
 *
 * Probar que una consulta es VÁLIDA y probar que CASA son cosas distintas. Para
 * lo segundo hacen falta datos reales, y pedirlos por variable de entorno obliga
 * a alguien a sacar un teléfono y un WAMID de Production y pegarlos en un shell.
 *
 * Así que el propio smoke los busca con un SELECT y los usa sin enseñarlos: el
 * teléfono va enmascarado, el WAMID no se imprime nunca, y los identificadores
 * de pedido salen truncados a ocho caracteres — bastante para distinguirlos, no
 * para nada más.
 *
 * ── ESTRICTAMENTE READ-ONLY ─────────────────────────────────────────────────
 *
 *   NO inserta.        NO actualiza.      NO borra.       NO hace upsert.
 *   NO llama a RPC.    NO toca R2.        NO descarga media.
 *   NO habla con Kapso, ni con WhatsApp, ni con OpenAI.
 *   NO cambia el esquema.
 *
 * Solo se ejercitan `findOrderCandidates` y las consultas que lo componen. Los
 * métodos de escritura del repositorio —`insertClaim`, `reclaim`, `markStored`,
 * `markFailed`— NO se llaman en ningún caso. El conteo de `payment_proofs` se
 * toma al empezar y se vuelve a comprobar al final.
 *
 * ── El smoke se adapta a los datos; la lógica NO se adapta al smoke ─────────
 *
 * Si Production no tiene un pedido que permita probar la rama estructural, esto
 * lo dice —`STRUCTURAL_SEMANTIC_FIXTURE_UNAVAILABLE`— y no lo trata como fallo.
 * Lo que no hace nunca es tocar la ventana, el skew, los estados ni las reglas
 * de comprobante aceptado para conseguir un fixture cómodo.
 *
 * ── Cómo se ejecuta ─────────────────────────────────────────────────────────
 *
 *     npm run smoke:payment-proof-repo
 *
 * Lee `SUPABASE_URL` y `SUPABASE_SERVICE_ROLE_KEY` de `.env.local`, igual que
 * los evals del modelo. Si faltan, los casos se saltan en vez de fallar.
 */

const url = process.env.SUPABASE_URL ?? '';
const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
const configurado = url !== '' && key !== '';

const supabase = configurado
  ? createClient(url, key, { auth: { persistSession: false } })
  : null;

const repo = supabase ? createSupabasePaymentProofRepository(supabase) : null;

/** Ocho caracteres de un UUID: distinguen sin identificar. */
function corto(id: string): string {
  return id.slice(0, 8);
}

/** Un teléfono que no existe, para ejercitar la consulta sin tocar datos reales. */
const TELEFONO_INEXISTENTE = '00000000000';

/**
 * Una confirmación real, ya validada. `wamid` y `phone` se usan pero NO se
 * imprimen.
 */
interface Fixture {
  orderId: string;
  wamid: string;
  /** Normalizado a dígitos, como espera el repositorio. */
  phone: string;
  /** ¿El valor en la base ya venía en dígitos? Ver la nota de la rama estructural. */
  phoneYaNormalizado: boolean;
  sentAt: Date;
  orderStatus: string;
}

/** Cuántas confirmaciones recientes se miran para encontrar un fixture. */
const VENTANA_DE_BUSQUEDA = 50;

let fixtureExacto: Fixture | null = null;
let fixtureEstructural: Fixture | null = null;
let motivoEstructural = '';
let conteoInicial = -1;
let confirmacionesQr = 0;

describe.skipIf(!configurado)('smoke · repositorio de Payment Proof (READ-ONLY)', () => {
  beforeAll(async () => {
    // Foto del estado ANTES de tocar nada. Se vuelve a mirar al final.
    const { count } = await supabase!
      .from('payment_proofs')
      .select('id', { count: 'exact', head: true });
    conteoInicial = count ?? 0;

    // ── Descubrimiento del fixture · un SELECT, sin escribir nada ────────────
    const { data, error } = await supabase!
      .from('order_notifications')
      .select('external_message_id, sent_at, orders!inner(id, customer_phone, payment_method, status)')
      .eq('notification_type', 'confirmation')
      .eq('status', 'sent')
      .not('sent_at', 'is', null)
      .not('external_message_id', 'is', null)
      .eq('orders.payment_method', 'qr')
      .order('sent_at', { ascending: false })
      .limit(VENTANA_DE_BUSQUEDA);

    if (error) throw new Error(`fixture_lookup_failed:${error.code ?? ''}`);

    const filas: Fixture[] = [];
    for (const cruda of (data ?? []) as unknown as {
      external_message_id: string | null;
      sent_at: string | null;
      orders: { id: string; customer_phone: string | null; status: string | null } | null;
    }[]) {
      const order = cruda.orders;
      if (order === null || order.customer_phone === null || order.status === null) continue;
      if (cruda.external_message_id === null || cruda.sent_at === null) continue;

      const normalizado = normalizePhone(order.customer_phone);
      if (normalizado === '') continue;

      filas.push({
        orderId: order.id,
        wamid: cruda.external_message_id,
        phone: normalizado,
        phoneYaNormalizado: normalizado === order.customer_phone,
        sentAt: new Date(cruda.sent_at),
        orderStatus: order.status,
      });
    }

    confirmacionesQr = filas.length;

    // ── Fixture EXACTO ──────────────────────────────────────────────────────
    //
    // Vale cualquiera. `reply_to_qr` no filtra por antigüedad, ni por estado del
    // pedido, ni por comprobante ya aceptado: una respuesta explícita al QR es
    // una afirmación del cliente sobre qué está pagando, y no caduca.
    fixtureExacto = filas[0] ?? null;

    // ── Fixture ESTRUCTURAL ─────────────────────────────────────────────────
    //
    // Aquí sí manda el predicado real del nivel 2: pedido abierto y sin
    // comprobante aceptado. No se relaja nada para encontrar uno.
    const abiertas = filas.filter(
      (f) => !CLOSED_ORDER_STATUSES.includes(f.orderStatus as OrderStatus),
    );

    if (abiertas.length === 0) {
      motivoEstructural = 'no hay confirmaciones QR de pedidos abiertos';
      return;
    }

    const { data: aceptados, error: errorAceptados } = await supabase!
      .from('payment_proofs')
      .select('order_id')
      .in(
        'order_id',
        abiertas.map((f) => f.orderId),
      )
      .eq('review_status', 'accepted');

    if (errorAceptados) throw new Error(`accepted_lookup_failed:${errorAceptados.code ?? ''}`);

    const bloqueados = new Set(
      ((aceptados ?? []) as { order_id: string | null }[])
        .map((r) => r.order_id)
        .filter((id): id is string => id !== null),
    );

    const elegibles = abiertas.filter((f) => !bloqueados.has(f.orderId));

    if (elegibles.length === 0) {
      motivoEstructural = 'todas las confirmaciones abiertas ya tienen comprobante aceptado';
      return;
    }

    // El teléfono tiene que estar en dígitos: la consulta estructural filtra por
    // `orders.customer_phone` con igualdad exacta, así que una fila guardada como
    // `+591...` no la encontraría. Es una limitación real del ACOTADO, no del
    // resolver, y el smoke la señala en vez de disimularla.
    const conTelefonoUsable = elegibles.filter((f) => f.phoneYaNormalizado);

    if (conTelefonoUsable.length === 0) {
      motivoEstructural = 'los teléfonos de los pedidos elegibles no están normalizados en la base';
      return;
    }

    fixtureEstructural = conTelefonoUsable[0];
  });

  it('0 · la conexión funciona y las tablas existen', async () => {
    const { error: e1 } = await supabase!.from('orders').select('id').limit(1);
    const { error: e2 } = await supabase!.from('order_notifications').select('id').limit(1);
    const { error: e3 } = await supabase!.from('payment_proofs').select('id').limit(1);

    expect(e1, JSON.stringify(e1)).toBeNull();
    expect(e2, JSON.stringify(e2)).toBeNull();
    expect(e3, JSON.stringify(e3)).toBeNull();

    console.log('  filas en payment_proofs al empezar:', conteoInicial);
    console.log('  confirmaciones QR disponibles como fixture:', confirmacionesQr);
  });

  it('1 · la relación embebida orders!inner RESUELVE', async () => {
    // Lo primero que podría no funcionar: que PostgREST no encuentre la FK.
    const { data, error } = await supabase!
      .from('order_notifications')
      .select('external_message_id, sent_at, orders!inner(id, customer_phone, payment_method, status)')
      .limit(1);

    expect(error, JSON.stringify(error)).toBeNull();
    console.log('  relación embebida: OK ·', (data ?? []).length, 'fila(s) de muestra');
  });

  it('2 · los filtros sobre el recurso EMBEBIDO son válidos', async () => {
    // `orders.payment_method` es un filtro sobre la tabla embebida. Si PostgREST
    // no lo admitiera, la consulta estructural entera sería inválida.
    const { data, error } = await supabase!
      .from('order_notifications')
      .select('external_message_id, sent_at, orders!inner(id, customer_phone, payment_method, status)')
      .eq('notification_type', 'confirmation')
      .eq('status', 'sent')
      .eq('orders.payment_method', 'qr')
      .limit(5);

    expect(error, JSON.stringify(error)).toBeNull();
    console.log('  filtro embebido: OK ·', (data ?? []).length, 'confirmación(es) QR');
  });

  it('3 · el filtro de tipo excluye order_received y location_request', async () => {
    // Sin él, un cliente que respondiera al mensaje de «pedido recibido» casaría
    // contra su WAMID. Se comprueba que los tres tipos existen por separado.
    const conteos: Record<string, number> = {};
    for (const tipo of ['confirmation', 'order_received', 'location_request']) {
      const { count, error } = await supabase!
        .from('order_notifications')
        .select('id', { count: 'exact', head: true })
        .eq('notification_type', tipo);
      expect(error, JSON.stringify(error)).toBeNull();
      conteos[tipo] = count ?? 0;
    }

    console.log('  notificaciones por tipo:', conteos);
    // Solo se afirma que la consulta es válida para los tres; que haya filas de
    // cada uno depende de lo que Production tenga.
    expect(Object.keys(conteos)).toHaveLength(3);
  });

  it('4 · sent_at NO es null en ninguna confirmación con status=sent', async () => {
    // Es la invariante de 0004 en la que se apoya el contrato del resolver.
    const { count, error } = await supabase!
      .from('order_notifications')
      .select('id', { count: 'exact', head: true })
      .eq('notification_type', 'confirmation')
      .eq('status', 'sent')
      .is('sent_at', null);

    expect(error, JSON.stringify(error)).toBeNull();
    console.log('  confirmaciones sent con sent_at NULL:', count ?? 0, '(debe ser 0)');
    expect(count ?? 0).toBe(0);
  });

  it('5 · los límites temporales son filtros válidos', async () => {
    const { lower, upper } = structuralBounds(new Date());
    const { data, error } = await supabase!
      .from('order_notifications')
      .select('external_message_id, sent_at, orders!inner(id, customer_phone, payment_method, status)')
      .eq('notification_type', 'confirmation')
      .eq('status', 'sent')
      .gte('sent_at', lower.toISOString())
      .lte('sent_at', upper.toISOString())
      .limit(20);

    expect(error, JSON.stringify(error)).toBeNull();
    console.log('  confirmaciones en las últimas 24 h:', (data ?? []).length);
  });

  it('6 · la consulta de comprobantes aceptados es válida', async () => {
    // `review_status='accepted'` y NADA de `analysis_*`: la IA describe, no decide.
    const { count, error } = await supabase!
      .from('payment_proofs')
      .select('order_id', { count: 'exact', head: true })
      .eq('review_status', 'accepted');

    expect(error, JSON.stringify(error)).toBeNull();
    console.log('  comprobantes aceptados hoy:', count ?? 0);
  });

  it('7 · findOrderCandidates COMPLETO, sin context (rama estructural)', async () => {
    const phone = fixtureEstructural?.phone ?? TELEFONO_INEXISTENTE;

    const candidatos = await repo!.findOrderCandidates({
      customerPhone: phone,
      contextMessageId: null,
      receivedAt: new Date(),
    });

    console.log('  teléfono:', maskPhone(phone));
    console.log('  candidatos:', candidatos.length);
    for (const c of candidatos) {
      console.log(
        `    ${corto(c.orderId)} · ${c.paymentMethod} · ${c.status} · aceptado=${c.hasAcceptedProof}`,
      );
    }

    // Una fila por pedido, siempre. Si `mergeCandidates` detectara un duplicado
    // dentro de una consulta, habría lanzado antes de llegar aquí.
    const ids = candidatos.map((c) => c.orderId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('8 · findOrderCandidates con context (rama exacta)', async () => {
    const candidatos = await repo!.findOrderCandidates({
      customerPhone: fixtureExacto?.phone ?? TELEFONO_INEXISTENTE,
      contextMessageId: fixtureExacto?.wamid ?? 'wamid.INEXISTENTE_SMOKE',
      receivedAt: new Date(),
    });

    console.log('  candidatos con context:', candidatos.length);
    for (const c of candidatos) {
      console.log(`    ${corto(c.orderId)} · confirmación presente=${c.confirmationSentAt !== null}`);
    }

    const ids = candidatos.map((c) => c.orderId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('9 · el mapeo a OrderCandidate tiene la forma que espera el resolver', async () => {
    const { data, error } = await supabase!
      .from('order_notifications')
      .select('external_message_id, sent_at, orders!inner(id, customer_phone, payment_method, status)')
      .eq('notification_type', 'confirmation')
      .eq('status', 'sent')
      .limit(1);

    expect(error, JSON.stringify(error)).toBeNull();
    if ((data ?? []).length === 0) {
      console.log('  ⚠ no hay confirmaciones enviadas: no se pudo comprobar el mapeo.');
      return;
    }

    const fila = data![0] as unknown as {
      external_message_id: string | null;
      sent_at: string | null;
      orders: unknown;
    };

    // Lo que importa: si `orders` llegara como array, `firstOrder` lo desenvuelve.
    console.log('  forma de la relación embebida:', Array.isArray(fila.orders) ? 'array' : 'objeto');
    console.log('  external_message_id presente:', fila.external_message_id !== null);
    console.log('  sent_at presente:', fila.sent_at !== null);

    expect(fila.sent_at).not.toBeNull();
    expect(fila.orders).not.toBeNull();
  });

  it('10 · el conteo de payment_proofs sigue igual antes de las pruebas semánticas', async () => {
    const { count, error } = await supabase!
      .from('payment_proofs')
      .select('id', { count: 'exact', head: true });

    expect(error, JSON.stringify(error)).toBeNull();
    console.log('  payment_proofs:', count ?? 0, '· al empezar:', conteoInicial);
    expect(count ?? 0).toBe(conteoInicial);
  });

  it('11 · SEMÁNTICA de la rama exacta: reply_to_qr contra datos reales', async () => {
    if (fixtureExacto === null) {
      console.log('  EXACT_SEMANTIC_FIXTURE_UNAVAILABLE');
      console.log('  (no hay ninguna confirmación QR enviada con external_message_id)');
      return;
    }

    // El instante del comprobante se coloca DELIBERADAMENTE fuera de la ventana
    // estructural: 25 h después del QR. Así la consulta estructural no puede
    // traer este pedido, y si el veredicto sale `reply_to_qr` es porque casó el
    // nivel 1 y solo el nivel 1.
    //
    // Es un instante DERIVADO del dato real, no `Date.now()`: el mismo fixture
    // da el mismo veredicto se ejecute cuando se ejecute.
    const receivedAt = new Date(
      fixtureExacto.sentAt.getTime() + QR_DISCOVERY_WINDOW_MS + 60 * 60 * 1000,
    );

    const entrada = {
      customerPhone: fixtureExacto.phone,
      contextMessageId: fixtureExacto.wamid,
      receivedAt,
    };

    const candidatos = await repo!.findOrderCandidates(entrada);
    const veredicto = resolveAssociation({ ...entrada, orders: candidatos });

    console.log('  teléfono:', maskPhone(fixtureExacto.phone));
    console.log('  estado del pedido:', fixtureExacto.orderStatus, '(irrelevante para el nivel 1)');
    console.log('  edad simulada del comprobante: 25 h → FUERA de la ventana estructural');
    console.log('  candidatos traídos:', candidatos.length);
    console.log('  order id:', veredicto.orderId === null ? '(ninguno)' : corto(veredicto.orderId));

    expect(veredicto.match).toBe('reply_to_qr');
    expect(veredicto.orderId).toBe(fixtureExacto.orderId);
    expect(veredicto.candidateCount).toBe(1);
    console.log('  exact semantic match: PASS');
  });

  it('12 · SEMÁNTICA de la rama estructural contra datos reales', async () => {
    if (fixtureEstructural === null) {
      console.log('  STRUCTURAL_SEMANTIC_FIXTURE_UNAVAILABLE ·', motivoEstructural);
      console.log('  (NO es un fallo: la consulta ya se probó válida en Production y el');
      console.log('   resolver tiene tests unitarios exhaustivos de la ventana)');
      return;
    }

    // Un minuto después del QR: dentro de la ventana pase el tiempo que pase.
    // Derivado del `sent_at` real, nunca de `Date.now()`, para que un fixture
    // antiguo siga siendo válido mañana.
    const receivedAt = new Date(fixtureEstructural.sentAt.getTime() + 60 * 1000);

    const entrada = {
      customerPhone: fixtureEstructural.phone,
      contextMessageId: null,
      receivedAt,
    };

    const candidatos = await repo!.findOrderCandidates(entrada);
    const veredicto = resolveAssociation({ ...entrada, orders: candidatos });

    console.log('  teléfono:', maskPhone(fixtureEstructural.phone));
    console.log('  fixture:', corto(fixtureEstructural.orderId), '·', fixtureEstructural.orderStatus);
    console.log('  candidatos traídos por el repositorio:', candidatos.length);
    for (const c of candidatos) {
      console.log(`    ${corto(c.orderId)} · ${c.status} · aceptado=${c.hasAcceptedProof}`);
    }
    console.log(
      '  structural semantic match:',
      veredicto.match,
      '· elegibles:',
      veredicto.candidateCount,
    );

    // El fixture cumple el predicado del nivel 2 por construcción, así que el
    // acotado TIENE que haberlo traído. Si no está, el bug es de la consulta.
    expect(candidatos.some((c) => c.orderId === fixtureEstructural!.orderId)).toBe(true);
    expect(veredicto.match).not.toBe('no_match');

    // El veredicto se compara con el conjunto REAL. No se fuerza que sea único:
    // si este teléfono tiene dos pedidos abiertos, lo correcto es `ambiguous`.
    if (veredicto.candidateCount === 1) {
      expect(veredicto.match).toBe('single_open_qr_order');
      expect(veredicto.orderId).toBe(fixtureEstructural.orderId);
      console.log('  structural semantic match: PASS (single_open_qr_order)');
    } else {
      expect(veredicto.match).toBe('ambiguous');
      expect(veredicto.candidateCount).toBeGreaterThanOrEqual(2);
      expect(veredicto.orderId).toBeNull();
      console.log('  structural semantic match: PASS (ambiguous, como corresponde)');
    }
  });

  it('13 · READ-ONLY confirmado: payment_proofs no cambió en todo el smoke', async () => {
    const { count, error } = await supabase!
      .from('payment_proofs')
      .select('id', { count: 'exact', head: true });

    expect(error, JSON.stringify(error)).toBeNull();
    console.log('  payment_proofs antes:', conteoInicial, '· después:', count ?? 0);
    console.log('  (este smoke no inserta, no actualiza y no borra)');
    expect(count ?? 0).toBe(conteoInicial);
  });
});
