import { describe, it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createManualQuotePort, parseManualQuoteEnvelope } from './manual-quote-service';

const ORDER_ID = '44444444-4444-4444-8444-444444444444';
const ORDER_NUMBER = 'ORD-000100';

/** Sobre completo tal y como lo devuelve `apply_manual_delivery_quote`. */
function envelope(overrides: Record<string, unknown> = {}) {
  return {
    result: 'applied',
    order_id: ORDER_ID,
    order_number: 'ORD-000100',
    delivery_distance_meters: 17_000,
    delivery_amount: '55.50',
    total_amount: '135.50',
    status: 'confirmed',
    delivery_quote_status: 'quoted',
    ...overrides,
  };
}

/**
 * Supabase falso.
 *
 * `from('orders').select('id')` SÍ está permitido —es como se resuelve el uuid
 * sin exponerlo al navegador—, pero `update`, `insert`, `delete` y `upsert`
 * LANZAN: si algún día alguien mete una escritura directa sobre `orders` en
 * este flujo, este doble lo delata en vez de dejarlo pasar en verde.
 */
function fakeSupabase(respuesta: {
  data?: unknown;
  error?: { code?: string; message: string };
  /** `null` simula que el número de pedido no existe. */
  orderId?: string | null;
  lookupError?: { message: string };
}) {
  const rpc = vi.fn().mockResolvedValue({
    data: respuesta.data ?? null,
    error: respuesta.error ?? null,
  });
  const prohibida = (op: string) => () => {
    throw new Error(`escritura directa sobre tablas (${op}): el flujo manual solo usa la RPC`);
  };
  const maybeSingle = vi.fn().mockResolvedValue({
    data: respuesta.orderId === undefined ? { id: ORDER_ID } : respuesta.orderId === null ? null : { id: respuesta.orderId },
    error: respuesta.lookupError ?? null,
  });
  const eq = vi.fn(() => ({ maybeSingle }));
  const select = vi.fn(() => ({ eq }));
  const from = vi.fn(() => ({
    select,
    eq,
    maybeSingle,
    update: prohibida('update'),
    insert: prohibida('insert'),
    delete: prohibida('delete'),
    upsert: prohibida('upsert'),
  }));
  return { client: { rpc, from } as unknown as SupabaseClient, rpc, from, select };
}

describe('parseManualQuoteEnvelope', () => {
  it('normaliza los numeric que PostgREST manda como string', () => {
    const r = parseManualQuoteEnvelope(envelope());
    expect(r.outcome).toBe('applied');
    if (r.outcome === 'applied') {
      expect(r.data.deliveryAmount).toBe(55.5);
      expect(r.data.totalAmount).toBe(135.5);
      expect(r.data.orderNumber).toBe('ORD-000100');
    }
  });

  it('distingue los tres desenlaces', () => {
    expect(parseManualQuoteEnvelope(envelope({ result: 'applied' })).outcome).toBe('applied');
    expect(parseManualQuoteEnvelope(envelope({ result: 'already_applied' })).outcome).toBe(
      'already_applied',
    );
    expect(parseManualQuoteEnvelope(envelope({ result: 'conflict' })).outcome).toBe('conflict');
  });

  it('conflict conserva el importe GANADOR, para poder mostrarlo', () => {
    const r = parseManualQuoteEnvelope(
      envelope({ result: 'conflict', delivery_amount: '70.00', total_amount: '150.00' }),
    );
    expect(r.outcome).toBe('conflict');
    if (r.outcome === 'conflict') {
      expect(r.data.deliveryAmount).toBe(70);
      expect(r.data.totalAmount).toBe(150);
    }
  });

  it('un sobre incompleto se degrada a error en vez de seguir a medias', () => {
    for (const falta of [
      'order_id',
      'order_number',
      'delivery_amount',
      'total_amount',
      'status',
      'delivery_quote_status',
    ]) {
      const roto = envelope();
      delete (roto as Record<string, unknown>)[falta];
      expect(parseManualQuoteEnvelope(roto).outcome, falta).toBe('error');
    }
  });

  it('un result desconocido es error, nunca se asume éxito', () => {
    for (const r of ['ok', 'done', '', null, undefined, 42]) {
      expect(parseManualQuoteEnvelope(envelope({ result: r })).outcome, String(r)).toBe('error');
    }
  });

  it('data no-objeto es error', () => {
    for (const d of [null, undefined, 'applied', 42, []]) {
      expect(parseManualQuoteEnvelope(d).outcome).toBe('error');
    }
  });

  it('un importe no numérico es error, no se cuela como NaN', () => {
    expect(parseManualQuoteEnvelope(envelope({ delivery_amount: 'x' })).outcome).toBe('error');
    expect(parseManualQuoteEnvelope(envelope({ total_amount: null })).outcome).toBe('error');
  });
});

describe('createManualQuotePort.applyManualQuote', () => {
  it('llama a la RPC v2 con los parámetros exactos', async () => {
    const { client, rpc } = fakeSupabase({ data: envelope() });
    const port = createManualQuotePort(client);
    await port.applyManualQuote(ORDER_NUMBER, 55.5);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('apply_manual_delivery_quote', {
      p_order_id: ORDER_ID,
      p_delivery_amount: 55.5,
    });
  });

  it('solo LEE de orders para resolver el uuid: cero escritura directa', async () => {
    const { client, select } = fakeSupabase({ data: envelope() });
    const port = createManualQuotePort(client);
    await port.applyManualQuote(ORDER_NUMBER, 55.5);
    // Si el flujo intentara update/insert/delete/upsert, el doble lanzaria.
    expect(select).toHaveBeenCalledWith('id');
  });

  it('un numero de pedido inexistente es not_found', async () => {
    const { client } = fakeSupabase({ orderId: null });
    const port = createManualQuotePort(client);
    expect((await port.applyManualQuote('ORD-999999', 55.5)).outcome).toBe('not_found');
  });

  it('P1001 se traduce a not_found', async () => {
    const { client } = fakeSupabase({ error: { code: 'P1001', message: 'order not found' } });
    const port = createManualQuotePort(client);
    expect((await port.applyManualQuote(ORDER_NUMBER, 55.5)).outcome).toBe('not_found');
  });

  it('cualquier otro RAISE es error y NO filtra el mensaje de PostgreSQL', async () => {
    const { client } = fakeSupabase({
      error: {
        code: '22023',
        message: 'order is not pending_manual (quote=quoted) at public.orders',
      },
    });
    const port = createManualQuotePort(client);
    const r = await port.applyManualQuote(ORDER_NUMBER, 55.5);
    expect(r.outcome).toBe('error');
    // El sobre de vuelta no lleva ningún texto del motor.
    expect(JSON.stringify(r)).not.toContain('public.orders');
    expect(JSON.stringify(r)).not.toContain('pending_manual');
  });

  it('un doble clic sobre el MISMO importe devuelve already_applied', async () => {
    const { client } = fakeSupabase({ data: envelope({ result: 'already_applied' }) });
    const port = createManualQuotePort(client);
    const uno = await port.applyManualQuote(ORDER_NUMBER, 55.5);
    const dos = await port.applyManualQuote(ORDER_NUMBER, 55.5);
    expect(uno.outcome).toBe('already_applied');
    expect(dos.outcome).toBe('already_applied');
    if (dos.outcome === 'already_applied') {
      // Trae los datos completos: es lo que permite reanudar el QR.
      expect(dos.data.totalAmount).toBe(135.5);
      expect(dos.data.orderNumber).toBe('ORD-000100');
    }
  });

  it('dos operadores con importes distintos: el segundo recibe conflict', async () => {
    const { client } = fakeSupabase({
      data: envelope({ result: 'conflict', delivery_amount: '40.00', total_amount: '120.00' }),
    });
    const port = createManualQuotePort(client);
    const r = await port.applyManualQuote(ORDER_NUMBER, 70);
    expect(r.outcome).toBe('conflict');
    // El importe que vuelve es el GANADOR, no el que mandó este operador.
    if (r.outcome === 'conflict') expect(r.data.deliveryAmount).toBe(40);
  });

  it('el total sale de la BASE, nunca del cliente', async () => {
    const { client } = fakeSupabase({
      data: envelope({ delivery_amount: '55.50', total_amount: '135.50' }),
    });
    const port = createManualQuotePort(client);
    const r = await port.applyManualQuote(ORDER_NUMBER, 55.5);
    if (r.outcome === 'applied') {
      // 80.00 de subtotal + 55.50 de delivery. No lo calcula esta capa.
      expect(r.data.totalAmount).toBe(135.5);
      expect(r.data.totalAmount).toBe(80 + r.data.deliveryAmount);
    }
  });
});
