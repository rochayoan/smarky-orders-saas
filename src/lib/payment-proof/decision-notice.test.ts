import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { InvocationDeadline } from './notice-budget';

/**
 * EL AVISO AL CLIENTE, BAJO PRESUPUESTO (6D.3.E.1).
 *
 * Las dos fábricas gemelas —aceptado y rechazado— con y sin deadline. Lo que se
 * fija aquí es el ORDEN y la PRIORIDAD: el WhatsApp va antes que el historial,
 * el historial se omite si no cabe, y ninguna de las dos cosas puede provocar
 * un segundo envío.
 */

const ARRANQUE = 1_000_000;
const TELEFONO = '59170000001';

/** Deadline de 60 s con el «ahora» movible a mano. */
let transcurrido = 0;
const deadline: InvocationDeadline = {
  at: ARRANQUE + 60_000,
  now: () => ARRANQUE + transcurrido,
};

/** Orden REAL de operaciones. Es la prueba de la prioridad. */
const orden: string[] = [];

const envios: Array<{ phone: string; text: string; options?: { timeoutMs?: number } }> = [];
function envioBase(ok: boolean) {
  return async (phone: string, text: string, options?: { timeoutMs?: number }) => {
    orden.push('kapso');
    envios.push({ phone, text, options });
    return { ok, wamid: (ok ? 'wamid.XYZ' : null) as string | null };
  };
}

const sendText = vi.fn(envioBase(true));

const upsertConversation = vi.fn(async () => {
  orden.push('upsert');
  return { id: 'conv-1', state: 'active' };
});
const insertMessage = vi.fn(async () => {
  orden.push('insert');
  return { inserted: true };
});

/** Con qué cliente se construyó el almacén: el singleton o el acotado. */
const clientesDelStore: unknown[] = [];
const SINGLETON = Symbol('supabase-singleton');
const ACOTADO = Symbol('supabase-acotado');

/** Las funciones de presupuesto que recibió el cliente acotado. */
const presupuestos: Array<() => number | null> = [];

vi.mock('@/lib/env/env', () => ({
  getServerEnv: () => ({
    SUPABASE_URL: 'https://ejemplo.invalid',
    SUPABASE_SERVICE_ROLE_KEY: 'clave-falsa',
  }),
}));

vi.mock('@/lib/supabase/server', () => ({ getSupabaseAdmin: () => SINGLETON }));

vi.mock('./notice-store', () => ({
  createBudgetedNoticeClient: (budget: () => number | null) => {
    presupuestos.push(budget);
    return ACOTADO;
  },
}));

vi.mock('@/lib/agent/memory/repository', () => ({
  createAgentStore: (cliente: unknown) => {
    clientesDelStore.push(cliente);
    return { upsertConversation, insertMessage };
  },
}));

vi.mock('@/lib/kapso/client', () => ({ getKapsoClient: () => ({ sendText }) }));

vi.mock('@/lib/log', () => ({
  log: { info: () => {}, warn: () => {}, error: () => {} },
}));

const { createPaymentProofAcceptedNotice, createPaymentProofRejectedNotice } =
  await import('./service');

beforeEach(() => {
  vi.clearAllMocks();
  transcurrido = 0;
  orden.length = 0;
  envios.length = 0;
  clientesDelStore.length = 0;
  presupuestos.length = 0;
  sendText.mockImplementation(envioBase(true));
});

// ═══════════════════════════════════════════════════════════════════════════
// EL PANEL: SIN DEADLINE, TODO COMO ANTES
// ═══════════════════════════════════════════════════════════════════════════

describe('6D.3.E.1 — sin deadline el comportamiento es el previo', () => {
  it('usa el singleton global y NO pasa techo a Kapso', async () => {
    const r = await createPaymentProofAcceptedNotice().notify(TELEFONO);

    expect(r).toBe('sent');
    expect(clientesDelStore).toEqual([SINGLETON]);
    expect(presupuestos).toEqual([]);

    // Tercer argumento AUSENTE: `sendText` conserva su default de 10 s.
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendText.mock.calls[0][2]).toBeUndefined();
  });

  it('el gemelo del rechazo tampoco cambia', async () => {
    const r = await createPaymentProofRejectedNotice().notify(TELEFONO);

    expect(r).toBe('sent');
    expect(clientesDelStore).toEqual([SINGLETON]);
    expect(sendText.mock.calls[0][2]).toBeUndefined();
  });

  it('el historial se escribe entero, sin puertas de presupuesto', async () => {
    await createPaymentProofAcceptedNotice().notify(TELEFONO);
    expect(orden).toEqual(['kapso', 'upsert', 'insert']);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// TELEGRAM: CON DEADLINE
// ═══════════════════════════════════════════════════════════════════════════

describe('6D.3.E.1 — con deadline, prioridades y techos', () => {
  it('el WhatsApp va PRIMERO; el historial, después', async () => {
    // La prioridad de la subfase: el cliente se entera antes de que gastemos
    // presupuesto en escribir nuestro propio historial.
    await createPaymentProofAcceptedNotice(deadline).notify(TELEFONO);
    expect(orden).toEqual(['kapso', 'upsert', 'insert']);
  });

  it('Kapso recibe un techo acotado por el remanente, y UN solo intento', async () => {
    transcurrido = 48_000; // quedan 7 s útiles − 250 ms de colchón
    await createPaymentProofAcceptedNotice(deadline).notify(TELEFONO);

    expect(sendText).toHaveBeenCalledTimes(1);
    const techo = envios[0].options?.timeoutMs as number;
    expect(techo).toBe(6_750);
    expect(techo).toBeLessThan(10_000);
  });

  it('con la invocación fresca, el techo es el de Kapso y NO lo supera', async () => {
    await createPaymentProofAcceptedNotice(deadline).notify(TELEFONO);
    expect(envios[0].options?.timeoutMs).toBe(10_000);
  });

  it('SIN tiempo útil no se inicia la petición, y el desenlace es `failed`', async () => {
    transcurrido = 56_000;
    const r = await createPaymentProofAcceptedNotice(deadline).notify(TELEFONO);

    expect(r).toBe('failed');
    // Cero red: el mismo desenlace observable que un envío fallido, pero sin
    // dejar un estado ambiguo que nadie podría reintentar sin duplicar.
    expect(sendText).not.toHaveBeenCalled();
    expect(orden).toEqual([]);
  });

  it('un envío que falla NO se reintenta', async () => {
    sendText.mockImplementation(envioBase(false));

    const r = await createPaymentProofAcceptedNotice(deadline).notify(TELEFONO);

    expect(r).toBe('failed');
    expect(sendText).toHaveBeenCalledTimes(1);
    // Y sin envío confirmado no se escribe historial: recordar un mensaje que
    // no salió le daría al agente una conversación que nunca ocurrió.
    expect(orden).toEqual(['kapso']);
  });

  it('un envío que LANZA tampoco se reintenta', async () => {
    sendText.mockImplementationOnce(async () => {
      orden.push('kapso');
      throw new Error('socket hang up');
    });

    const r = await createPaymentProofAcceptedNotice(deadline).notify(TELEFONO);

    expect(r).toBe('failed');
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  it('el texto al cliente NO cambia por llevar presupuesto', async () => {
    await createPaymentProofAcceptedNotice(deadline).notify(TELEFONO);
    const conDeadline = envios[0].text;

    envios.length = 0;
    await createPaymentProofAcceptedNotice().notify(TELEFONO);

    expect(envios[0].text).toBe(conDeadline);
  });
});

describe('6D.3.E.1 — el historial es auxiliar y se omite sin presupuesto', () => {
  it('usa el cliente ACOTADO, no el singleton', async () => {
    await createPaymentProofAcceptedNotice(deadline).notify(TELEFONO);

    expect(clientesDelStore).toEqual([ACOTADO]);
    expect(presupuestos).toHaveLength(1);
    // Y el presupuesto es una FUNCIÓN: se evalúa por petición, no al construir.
    expect(typeof presupuestos[0]).toBe('function');
    expect(presupuestos[0]()).toBe(3_000);
  });

  it('sin presupuesto se OMITE, y el desenlace sigue siendo `sent`', async () => {
    // El cliente ya recibió su WhatsApp: que no quede sitio para nuestro
    // historial no cambia lo que él vio.
    let paso = 0;
    sendText.mockImplementationOnce(async (phone, text, options) => {
      orden.push('kapso');
      envios.push({ phone, text, options });
      transcurrido = 56_000; // el envío consumió el resto del presupuesto
      paso = 1;
      return { ok: true, wamid: 'wamid.XYZ' };
    });

    const r = await createPaymentProofAcceptedNotice(deadline).notify(TELEFONO);

    expect(paso).toBe(1);
    expect(r).toBe('sent');
    expect(orden).toEqual(['kapso']);
    expect(upsertConversation).not.toHaveBeenCalled();
    expect(insertMessage).not.toHaveBeenCalled();
  });

  it('la SEGUNDA escritura se revalida por separado', async () => {
    // Cabe el `upsert` y, al terminarlo, ya no cabe el `insert`.
    upsertConversation.mockImplementationOnce(async () => {
      orden.push('upsert');
      transcurrido = 56_000;
      return { id: 'conv-1', state: 'active' };
    });

    const r = await createPaymentProofAcceptedNotice(deadline).notify(TELEFONO);

    expect(r).toBe('sent');
    expect(orden).toEqual(['kapso', 'upsert']);
    expect(insertMessage).not.toHaveBeenCalled();
  });

  it('una escritura que FALLA no cambia el desenlace ni se reintenta', async () => {
    upsertConversation.mockImplementationOnce(async () => {
      orden.push('upsert');
      throw new Error('abortado');
    });

    const r = await createPaymentProofAcceptedNotice(deadline).notify(TELEFONO);

    expect(r).toBe('sent');
    expect(upsertConversation).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  it('el gemelo del rechazo aplica las mismas puertas', async () => {
    transcurrido = 56_000;
    const r = await createPaymentProofRejectedNotice(deadline).notify(TELEFONO);

    expect(r).toBe('failed');
    expect(sendText).not.toHaveBeenCalled();
    expect(upsertConversation).not.toHaveBeenCalled();
  });
});
