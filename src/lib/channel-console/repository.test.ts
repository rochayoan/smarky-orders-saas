import { describe, it, expect } from 'vitest';
import { ConsoleRepositoryError, createConsoleRepository } from './repository';
import {
  CONV_A,
  CONV_B,
  T_A,
  T_B,
  U_1,
  U_2,
  createFakeDb,
  mensajeFila,
  tablasBase,
  type ConsultaRegistrada,
} from './__fixtures__/fake-db';

const TABLAS_DE_TENANT = new Set(['whatsapp_conversations', 'whatsapp_messages']);

function todasFiltranTenant(consultas: ConsultaRegistrada[], tenantId: string) {
  const deTenant = consultas.filter((c) => TABLAS_DE_TENANT.has(c.table));
  expect(deTenant.length).toBeGreaterThan(0);
  for (const q of deTenant) {
    expect(q.eq, `${q.table} sin tenant_id`).toContainEqual(['tenant_id', tenantId]);
  }
}

describe('repositorio de la consola — aislamiento por tenant', () => {
  it('lista solo las conversaciones del tenant, con su último mensaje', async () => {
    const { db, consultas } = createFakeDb(tablasBase());
    const lista = await createConsoleRepository(db).listConversations(T_A);
    expect(lista.map((c) => c.id)).toEqual([CONV_A]);
    expect(lista[0].lastMessage?.body).toBe('respuesta A');
    todasFiltranTenant(consultas, T_A);
  });

  it('un id de conversación de OTRO tenant da «no existe»', async () => {
    const { db, consultas } = createFakeDb(tablasBase());
    expect(await createConsoleRepository(db).getThread(T_A, CONV_B)).toBeNull();
    todasFiltranTenant(consultas, T_A);
  });

  it('el hilo propio sale en orden cronológico y sin payload', async () => {
    const { db, consultas } = createFakeDb(tablasBase());
    const h = await createConsoleRepository(db).getThread(T_A, CONV_A);
    expect(h?.messages.map((m) => m.body)).toEqual(['hola', 'respuesta A']);
    expect(h?.conversation.contactWaId).toBe('59170000001');
    for (const q of consultas) expect(q.columns).not.toMatch(/payload|\*/);
    todasFiltranTenant(consultas, T_A);
  });

  it('una fila ajena con el conversation_id propio no aparece', async () => {
    const t = tablasBase();
    t.whatsapp_messages.push(
      mensajeFila({ id: 'e0000000-0000-4000-8000-0000000000ff', tenant_id: T_B, body: 'intrusa' }),
    );
    const { db } = createFakeDb(t);
    const h = await createConsoleRepository(db).getThread(T_A, CONV_A);
    expect(h?.messages.map((m) => m.body)).not.toContain('intrusa');
  });

  it('defensa en profundidad: aunque la base devolviera una fila ajena, se descarta', async () => {
    const t = tablasBase();
    t.whatsapp_messages.push(
      mensajeFila({ id: 'e0000000-0000-4000-8000-0000000000fe', tenant_id: T_B, body: 'intrusa' }),
    );
    const { db } = createFakeDb(t);
    // Base «rota» que ignora el filtro de tenant.
    const sinFiltroTenant: typeof db = {
      from(table) {
        const s = db.from(table);
        return {
          select(cols) {
            const q = s.select(cols);
            const envolver = (x: typeof q): typeof q => ({
              ...x,
              eq: (c, v) => (c === 'tenant_id' ? envolver(x) : envolver(x.eq(c, v))),
              in: (c, v) => envolver(x.in(c, v)),
              order: (c, o) => envolver(x.order(c, o)),
              limit: (n) => envolver(x.limit(n)),
              then: x.then.bind(x),
            });
            return envolver(q);
          },
        };
      },
    };
    const h = await createConsoleRepository(sinFiltroTenant).getThread(T_A, CONV_A);
    expect(h?.messages.map((m) => m.body)).not.toContain('intrusa');
  });

  it('ids que no son UUID no llegan a la base', async () => {
    const { db, consultas } = createFakeDb(tablasBase());
    const r = createConsoleRepository(db);
    expect(await r.getThread(T_A, "x' or 1=1")).toBeNull();
    expect(await r.listConversations('nope')).toEqual([]);
    expect(await r.findMembership('nope', T_A)).toBeNull();
    expect(consultas).toHaveLength(0);
  });

  it('membresía: solo la del par usuario+tenant, con el estado del tenant', async () => {
    const { db, consultas } = createFakeDb(tablasBase());
    const r = createConsoleRepository(db);
    expect(await r.findMembership(U_1, T_A)).toEqual({ role: 'owner', tenantStatus: 'active' });
    expect(await r.findMembership(U_1, T_B)).toBeNull();
    expect(await r.listMemberships(U_2)).toEqual([{ tenantId: T_B, role: 'staff' }]);
    const m = consultas.find((q) => q.table === 'memberships');
    expect(m?.eq).toContainEqual(['user_id', U_1]);
    expect(m?.eq).toContainEqual(['tenant_id', T_A]);
  });

  it('un error de la base se convierte en ConsoleRepositoryError', async () => {
    const { db } = createFakeDb(tablasBase(), { failOn: 'whatsapp_conversations' });
    await expect(createConsoleRepository(db).listConversations(T_A)).rejects.toBeInstanceOf(ConsoleRepositoryError);
  });
});

describe('repositorio de la consola — conexiones Meta (F6)', () => {
  it('solo las del tenant, de Meta, conectadas y con WABA', async () => {
    const t = tablasBase();
    t.whatsapp_connections.push(
      { id: 'c0000000-0000-4000-8000-0000000000k1', tenant_id: T_A, provider: 'kapso', status: 'connected', waba_id: '1', credential_ref: null },
      { id: 'c0000000-0000-4000-8000-0000000000p1', tenant_id: T_A, provider: 'meta_cloud', status: 'pending', waba_id: '2', credential_ref: null },
      { id: 'c0000000-0000-4000-8000-0000000000n1', tenant_id: T_A, provider: 'meta_cloud', status: 'connected', waba_id: null, credential_ref: null },
    );
    const { db, consultas } = createFakeDb(t);
    const r = await createConsoleRepository(db).listMetaConnections(T_A);
    expect(r).toEqual([
      { id: 'c0000000-0000-4000-8000-00000000000a', wabaId: '102030405060', credentialRef: 'env:META_SYSTEM_USER_TOKEN', displayPhoneNumber: '+591 7000 0001' },
    ]);
    expect(consultas[0].eq).toContainEqual(['tenant_id', T_A]);
    expect(consultas[0].eq).toContainEqual(['provider', 'meta_cloud']);
  });

  it('tenant inválido no consulta', async () => {
    const { db, consultas } = createFakeDb(tablasBase());
    expect(await createConsoleRepository(db).listMetaConnections('x')).toEqual([]);
    expect(consultas).toHaveLength(0);
  });
});
