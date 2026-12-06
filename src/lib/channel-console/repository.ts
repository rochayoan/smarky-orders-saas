/**
 * LECTURAS de la consola — siempre dentro de UN tenant.
 *
 * Regla sin excepciones: toda consulta lleva `.eq('tenant_id', tenantId)`, y
 * `tenantId` viene de la sesión verificada, nunca del cliente. Un id de
 * conversación de otro negocio no da «prohibido»: da «no existe», porque la
 * consulta nunca lo ve. `repository.test.ts` comprueba el filtro consulta a
 * consulta.
 *
 * Qué NO se lee: `payload` (el JSON crudo del proveedor) ni nada del motor
 * comercial. La consola solo necesita lo que se muestra.
 *
 * El cliente se inyecta con la forma mínima del query builder de Supabase.
 */

import type { MessageStatus } from '@/lib/channel/providers';
import { MESSAGE_STATUSES } from '@/lib/channel/providers';
import type { ConsoleMessageRow } from './view';

type Resultado = { data: unknown; error: { code?: string | null } | null };

export interface ConsoleQuery extends PromiseLike<Resultado> {
  eq(column: string, value: string): ConsoleQuery;
  in(column: string, values: readonly string[]): ConsoleQuery;
  order(column: string, options: { ascending: boolean; nullsFirst?: boolean }): ConsoleQuery;
  limit(count: number): ConsoleQuery;
}

export interface ConsoleDb {
  from(table: string): { select(columns: string): ConsoleQuery };
}

export class ConsoleRepositoryError extends Error {
  constructor(readonly reason: string) {
    super(`channel_console:${reason}`);
    this.name = 'ConsoleRepositoryError';
  }
}

export const CONVERSATION_LIST_LIMIT = 50;
export const THREAD_MESSAGE_LIMIT = 200;

export interface ConversationSummary {
  readonly id: string;
  readonly connectionId: string;
  readonly contactWaId: string;
  readonly contactName: string | null;
  readonly lastInboundAt: string | null;
  readonly lastMessageAt: string | null;
  readonly lastMessage: ConsoleMessageRow | null;
}

export interface ConversationThread {
  readonly conversation: ConversationSummary;
  /** En orden cronológico; como mucho los últimos `THREAD_MESSAGE_LIMIT`. */
  readonly messages: readonly ConsoleMessageRow[];
}

export interface Membership {
  readonly tenantId: string;
  readonly role: string;
}

export interface MetaConnection {
  readonly id: string;
  readonly wabaId: string;
  readonly credentialRef: string | null;
  readonly displayPhoneNumber: string | null;
}

export interface ConsoleRepository {
  /** Conexiones Meta CONECTADAS y con WABA del tenant. */
  listMetaConnections(tenantId: string): Promise<MetaConnection[]>;
  findMembership(userId: string, tenantId: string): Promise<{ role: string; tenantStatus: string } | null>;
  listMemberships(userId: string): Promise<Membership[]>;
  listConversations(tenantId: string): Promise<ConversationSummary[]>;
  getThread(tenantId: string, conversationId: string): Promise<ConversationThread | null>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CONVERSATION_COLUMNS =
  'id, tenant_id, whatsapp_connection_id, contact_wa_id, contact_name, last_inbound_at, last_message_at';
const MESSAGE_COLUMNS =
  'id, tenant_id, conversation_id, direction, status, provider_message_id, message_type, body, template_name, error_code, message_timestamp, created_at';

type Fila = Record<string, unknown>;

async function filas(q: PromiseLike<Resultado>): Promise<Fila[]> {
  let r: Resultado;
  try {
    r = await q;
  } catch {
    throw new ConsoleRepositoryError('unavailable');
  }
  if (r.error) throw new ConsoleRepositoryError(`unavailable${r.error.code ? `:${r.error.code}` : ''}`);
  return Array.isArray(r.data) ? (r.data as Fila[]) : [];
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function esEstado(v: unknown): v is MessageStatus {
  return typeof v === 'string' && (MESSAGE_STATUSES as readonly string[]).includes(v);
}

/** Fila → mensaje, o `null` si no tiene la forma esperada (se descarta). */
function mensaje(f: Fila, tenantId: string): ConsoleMessageRow | null {
  // Defensa en profundidad: aunque la consulta ya filtra, una fila de otro
  // tenant nunca se convierte en vista.
  if (f.tenant_id !== tenantId) return null;
  const id = str(f.id);
  const ts = str(f.message_timestamp);
  const creado = str(f.created_at);
  if (!id || !ts || !creado || !esEstado(f.status)) return null;
  if (f.direction !== 'inbound' && f.direction !== 'outbound') return null;
  return {
    id,
    direction: f.direction,
    status: f.status,
    providerMessageId: str(f.provider_message_id),
    messageType: str(f.message_type) ?? 'unsupported',
    body: str(f.body),
    templateName: str(f.template_name),
    errorCode: str(f.error_code),
    messageTimestamp: ts,
    createdAt: creado,
  };
}

function conversacion(f: Fila, tenantId: string, ultimo: ConsoleMessageRow | null): ConversationSummary | null {
  if (f.tenant_id !== tenantId) return null;
  const id = str(f.id);
  const conn = str(f.whatsapp_connection_id);
  const waId = str(f.contact_wa_id);
  if (!id || !conn || !waId) return null;
  return {
    id,
    connectionId: conn,
    contactWaId: waId,
    contactName: str(f.contact_name),
    lastInboundAt: str(f.last_inbound_at),
    lastMessageAt: str(f.last_message_at),
    lastMessage: ultimo,
  };
}

export function createConsoleRepository(db: ConsoleDb): ConsoleRepository {
  return {
    async listMetaConnections(tenantId) {
      if (!UUID.test(tenantId)) return [];
      const filas_ = await filas(
        db
          .from('whatsapp_connections')
          .select('id, tenant_id, provider, status, waba_id, credential_ref, display_phone_number')
          .eq('tenant_id', tenantId)
          .eq('provider', 'meta_cloud')
          .limit(20),
      );
      return filas_.flatMap((f) => {
        const id = str(f.id);
        const waba = str(f.waba_id);
        // Defensa en profundidad: se re-comprueba todo lo que se filtró.
        if (f.tenant_id !== tenantId || f.provider !== 'meta_cloud' || f.status !== 'connected' || !id || !waba) return [];
        return [{ id, wabaId: waba, credentialRef: str(f.credential_ref), displayPhoneNumber: str(f.display_phone_number) }];
      });
    },

    async findMembership(userId, tenantId) {
      if (!UUID.test(userId) || !UUID.test(tenantId)) return null;
      const m = await filas(
        db.from('memberships').select('role, tenant_id, user_id').eq('user_id', userId).eq('tenant_id', tenantId).limit(2),
      );
      if (m.length !== 1 || typeof m[0].role !== 'string') return null;
      const t = await filas(db.from('tenants').select('id, status').eq('id', tenantId).limit(2));
      if (t.length !== 1 || typeof t[0].status !== 'string') return null;
      return { role: m[0].role, tenantStatus: t[0].status };
    },

    async listMemberships(userId) {
      if (!UUID.test(userId)) return [];
      const m = await filas(db.from('memberships').select('tenant_id, role, user_id').eq('user_id', userId).limit(10));
      return m.flatMap((f) =>
        typeof f.tenant_id === 'string' && typeof f.role === 'string' ? [{ tenantId: f.tenant_id, role: f.role }] : [],
      );
    },

    async listConversations(tenantId) {
      if (!UUID.test(tenantId)) return [];
      const convs = await filas(
        db
          .from('whatsapp_conversations')
          .select(CONVERSATION_COLUMNS)
          .eq('tenant_id', tenantId)
          .order('last_message_at', { ascending: false, nullsFirst: false })
          .limit(CONVERSATION_LIST_LIMIT),
      );
      const ids = convs.map((c) => str(c.id)).filter((x): x is string => x !== null);
      const ultimos = new Map<string, ConsoleMessageRow>();
      if (ids.length > 0) {
        const msgs = await filas(
          db
            .from('whatsapp_messages')
            .select(MESSAGE_COLUMNS)
            .eq('tenant_id', tenantId)
            .in('conversation_id', ids)
            .order('message_timestamp', { ascending: false })
            .limit(CONVERSATION_LIST_LIMIT * 10),
        );
        for (const f of msgs) {
          const cid = str(f.conversation_id);
          const m = mensaje(f, tenantId);
          if (cid && m && !ultimos.has(cid)) ultimos.set(cid, m);
        }
      }
      return convs.flatMap((f) => {
        const c = conversacion(f, tenantId, ultimos.get(str(f.id) ?? '') ?? null);
        return c ? [c] : [];
      });
    },

    async getThread(tenantId, conversationId) {
      if (!UUID.test(tenantId) || !UUID.test(conversationId)) return null;
      const convs = await filas(
        db
          .from('whatsapp_conversations')
          .select(CONVERSATION_COLUMNS)
          .eq('tenant_id', tenantId)
          .eq('id', conversationId)
          .limit(2),
      );
      if (convs.length !== 1) return null;

      const msgs = await filas(
        db
          .from('whatsapp_messages')
          .select(MESSAGE_COLUMNS)
          .eq('tenant_id', tenantId)
          .eq('conversation_id', conversationId)
          .order('message_timestamp', { ascending: false })
          .limit(THREAD_MESSAGE_LIMIT),
      );
      const messages = msgs
        .map((f) => mensaje(f, tenantId))
        .filter((m): m is ConsoleMessageRow => m !== null)
        .reverse();

      const conversation = conversacion(convs[0], tenantId, messages[messages.length - 1] ?? null);
      return conversation ? { conversation, messages } : null;
    },
  };
}
