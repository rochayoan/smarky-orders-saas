import type { ConsoleDb, ConsoleQuery } from '../repository';

/**
 * Query builder EN MEMORIA con la forma mínima que usa el repositorio.
 * Aplica de verdad los filtros (`eq`, `in`, `order`, `limit`) y registra cada
 * consulta, para poder afirmar QUÉ se pidió además de qué se devolvió.
 */

type Fila = Record<string, unknown>;

export interface ConsultaRegistrada {
  table: string;
  columns: string;
  eq: Array<[string, string]>;
  in: Array<[string, readonly string[]]>;
}

export function createFakeDb(tablas: Record<string, Fila[]>, opts: { failOn?: string } = {}) {
  const consultas: ConsultaRegistrada[] = [];

  const db: ConsoleDb = {
    from(table) {
      return {
        select(columns) {
          const reg: ConsultaRegistrada = { table, columns, eq: [], in: [] };
          consultas.push(reg);
          let orden: { col: string; asc: boolean } | null = null;
          let tope = Infinity;
          const q: ConsoleQuery = {
            eq(c, v) {
              reg.eq.push([c, v]);
              return q;
            },
            in(c, vs) {
              reg.in.push([c, vs]);
              return q;
            },
            order(c, o) {
              orden = { col: c, asc: o.ascending };
              return q;
            },
            limit(n) {
              tope = n;
              return q;
            },
            then(ok, ko) {
              const resolver = () => {
                if (opts.failOn === table) return { data: null, error: { code: 'XX000' } };
                let filas = (tablas[table] ?? []).filter(
                  (f) =>
                    reg.eq.every(([c, v]) => f[c] === v) && reg.in.every(([c, vs]) => vs.includes(f[c] as string)),
                );
                if (orden) {
                  const { col, asc } = orden;
                  filas = [...filas].sort((a, b) => {
                    const x = String(a[col] ?? '');
                    const y = String(b[col] ?? '');
                    return (x < y ? -1 : x > y ? 1 : 0) * (asc ? 1 : -1);
                  });
                }
                return { data: filas.slice(0, tope), error: null };
              };
              return Promise.resolve(resolver()).then(ok, ko);
            },
          };
          return q;
        },
      };
    },
  };
  return { db, consultas };
}

export const T_A = '11111111-1111-4111-8111-111111111111';
export const T_B = '22222222-2222-4222-8222-222222222222';
export const U_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const U_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const CONN_A = 'c0000000-0000-4000-8000-00000000000a';
export const CONN_B = 'c0000000-0000-4000-8000-00000000000b';
export const CONV_A = 'd0000000-0000-4000-8000-00000000000a';
export const CONV_B = 'd0000000-0000-4000-8000-00000000000b';

export const NOW = Date.parse('2026-12-05T15:00:00.000Z');
export const iso = (msAntes: number) => new Date(NOW - msAntes).toISOString();

export function mensajeFila(over: Fila): Fila {
  return {
    id: 'e0000000-0000-4000-8000-000000000001',
    tenant_id: T_A,
    conversation_id: CONV_A,
    direction: 'inbound',
    status: 'received',
    provider_message_id: 'wamid.X',
    message_type: 'text',
    body: 'hola',
    template_name: null,
    error_code: null,
    message_timestamp: iso(60 * 60_000),
    created_at: iso(60 * 60_000),
    payload: { secreto: true },
    ...over,
  };
}

export type Tablas = Record<
  'tenants' | 'memberships' | 'whatsapp_connections' | 'whatsapp_conversations' | 'whatsapp_messages',
  Fila[]
>;

export const WABA_A = '102030405060';
export const WABA_B = '999888777666';

export function tablasBase(): Tablas {
  return {
    tenants: [
      { id: T_A, status: 'active' },
      { id: T_B, status: 'active' },
    ],
    memberships: [
      { user_id: U_1, tenant_id: T_A, role: 'owner' },
      { user_id: U_2, tenant_id: T_B, role: 'staff' },
    ],
    whatsapp_connections: [
      { id: CONN_A, tenant_id: T_A, provider: 'meta_cloud', status: 'connected', waba_id: WABA_A, credential_ref: 'env:META_SYSTEM_USER_TOKEN', display_phone_number: '+591 7000 0001' },
      { id: CONN_B, tenant_id: T_B, provider: 'meta_cloud', status: 'connected', waba_id: WABA_B, credential_ref: 'env:META_SYSTEM_USER_TOKEN', display_phone_number: '+591 7000 0002' },
    ],
    whatsapp_conversations: [
      {
        id: CONV_A,
        tenant_id: T_A,
        whatsapp_connection_id: CONN_A,
        contact_wa_id: '59170000001',
        contact_name: 'Cliente A',
        last_inbound_at: iso(60 * 60_000),
        last_message_at: iso(30 * 60_000),
      },
      {
        id: CONV_B,
        tenant_id: T_B,
        whatsapp_connection_id: CONN_B,
        contact_wa_id: '59170000002',
        contact_name: 'Cliente B',
        last_inbound_at: iso(60 * 60_000),
        last_message_at: iso(10 * 60_000),
      },
    ],
    whatsapp_messages: [
      mensajeFila({ id: 'e0000000-0000-4000-8000-0000000000a1' }),
      mensajeFila({
        id: 'e0000000-0000-4000-8000-0000000000a2',
        direction: 'outbound',
        status: 'delivered',
        body: 'respuesta A',
        message_timestamp: iso(30 * 60_000),
        created_at: iso(30 * 60_000),
      }),
      mensajeFila({
        id: 'e0000000-0000-4000-8000-0000000000b1',
        tenant_id: T_B,
        conversation_id: CONV_B,
        body: 'mensaje de B',
      }),
    ],
  };
}
