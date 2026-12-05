import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DELIVERY_STATUSES, MESSAGE_STATUSES } from './providers';
import { ALLOWED_DELIVERY_TRANSITIONS, canApplyDeliveryStatus } from './status-transitions';
import { TERMINAL_STORE_REASONS } from './store';
import { CUSTOMER_SERVICE_WINDOW_MS } from './window';

/**
 * Verificación ESTÁTICA de `20261205100500_channel_outbound.sql`: envío en
 * tres pasos, ventana de 24 h, idempotencia de la petición y buffer de
 * estados tempranos.
 */

const RAIZ = fileURLToPath(new URL('../../../', import.meta.url));
const SBX_MIG = join(RAIZ, 'sandbox', 'meta-cloud', 'supabase', 'migrations');
const PROD_MIG = join(RAIZ, 'supabase', 'migrations');
const ARCHIVO = '20261205100500_channel_outbound.sql';

const plano = (sql: string) => sql.replace(/\r\n/g, '\n').replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').toLowerCase();
const c = plano(readFileSync(join(SBX_MIG, ARCHIVO), 'utf8'));

/** Cuerpo de la ÚLTIMA definición de una función entre todas las migraciones del sandbox. */
function efectiva(nombre: string): string {
  const archivos = readdirSync(SBX_MIG).filter((f) => f.endsWith('.sql')).sort();
  let cuerpo: string | null = null;
  for (const f of archivos) {
    const t = plano(readFileSync(join(SBX_MIG, f), 'utf8'));
    const re = new RegExp(`create (or replace )?function public\\.${nombre}\\(`, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(t)) !== null) cuerpo = t.slice(m.index, t.indexOf('$$;', m.index));
  }
  expect(cuerpo, nombre).not.toBeNull();
  return cuerpo ?? '';
}

const FUNCIONES = [
  ['channel_status_can_advance', 'text, text'],
  ['channel_window_open', 'timestamptz, timestamptz'],
  ['channel_lock_provider_message', 'uuid, text'],
  ['channel_assert_connection_owner', 'uuid, uuid, text'],
  ['channel_apply_delivery_status', 'uuid, uuid, text, text, text, timestamptz, text, text'],
  ['channel_begin_outbound', 'uuid, uuid, text, uuid, text, text, text, text, text, jsonb'],
  ['channel_mark_outbound_sent', 'uuid, uuid, text, uuid, text'],
  ['channel_mark_outbound_failed', 'uuid, uuid, text, uuid, text, text'],
] as const;

describe('salida SQL — forma y permisos', () => {
  it('una sola transacción; sin DELETE, DROP ni SECURITY DEFINER', () => {
    expect((c.match(/\bbegin;/g) ?? []).length).toBe(1);
    expect((c.match(/\bcommit;/g) ?? []).length).toBe(1);
    expect(c).not.toMatch(/\bdelete from\b/);
    expect(c).not.toMatch(/\bdrop\b/);
    expect(c).not.toContain('truncate');
    expect(c).not.toContain('security definer');
  });

  it('cada función: SECURITY INVOKER, search_path fijo y EXECUTE solo para service_role', () => {
    for (const [fn, args] of FUNCIONES) {
      const b = efectiva(fn);
      expect(b, fn).toContain('security invoker');
      expect(b, fn).toContain('set search_path = public, pg_temp');
      const firma = `public.${fn}(${args})`;
      for (const rol of ['public', 'anon', 'authenticated']) {
        expect(c, `${fn} ${rol}`).toContain(`revoke all on function ${firma} from ${rol};`);
      }
      expect(c, fn).toContain(`grant execute on function ${firma} to service_role;`);
    }
    expect(c).not.toMatch(/grant [^;]* to (anon|authenticated|public)\b/);
  });

  it('buffer: tenant obligatorio, FK compuesta al canal, RLS y permisos estrechos', () => {
    expect(c).toContain('tenant_id uuid not null references public.tenants (id)');
    expect(c).toContain(
      'foreign key (tenant_id, whatsapp_connection_id) references public.whatsapp_connections (tenant_id, id)',
    );
    expect(c).toContain('alter table public.whatsapp_pending_statuses enable row level security;');
    for (const rol of ['public', 'anon', 'authenticated', 'service_role']) {
      expect(c).toContain(`revoke all on table public.whatsapp_pending_statuses from ${rol};`);
    }
    expect(c).toContain('grant select, insert, update on table public.whatsapp_pending_statuses to service_role;');
    expect(c).toContain('unique (whatsapp_connection_id, provider_message_id, status)');
  });

  it('el buffer acepta exactamente los DELIVERY_STATUSES', () => {
    const m = c.match(/whatsapp_pending_statuses_status_check check \(status in \(([^)]*)\)\)/);
    expect([...(m?.[1] ?? '').matchAll(/'([a-z]+)'/g)].map((x) => x[1])).toEqual([...DELIVERY_STATUSES]);
  });

  it('client_request_id: único por canal y solo en salientes', () => {
    expect(c).toContain(
      'create unique index uq_whatsapp_messages_connection_client_request on public.whatsapp_messages (whatsapp_connection_id, client_request_id) where client_request_id is not null;',
    );
    expect(c).toContain("check (client_request_id is null or direction = 'outbound')");
  });

  it('todo motivo terminal que lanza este SQL lo reconoce TypeScript', () => {
    const lanzados = [...c.matchAll(/message = '([a-z_]+)(?::[a-z_]+)?'/g)].map((m) => m[1]);
    expect(lanzados).toContain('channel_outbound_not_found');
    expect(lanzados).toContain('channel_outbound_conflict');
    for (const m of lanzados) expect(TERMINAL_STORE_REASONS, m).toContain(m);
  });

  it('Production todavía no tiene nada de esto', () => {
    for (const f of readdirSync(PROD_MIG).filter((x) => x.endsWith('.sql'))) {
      const p = readFileSync(join(PROD_MIG, f), 'utf8');
      for (const t of ['whatsapp_pending_statuses', 'channel_begin_outbound', 'client_request_id']) {
        expect(p, `${f} ${t}`).not.toContain(t);
      }
    }
  });
});

describe('salida SQL — reglas gemelas de TypeScript', () => {
  it('channel_status_can_advance ≡ ALLOWED_DELIVERY_TRANSITIONS', () => {
    const b = efectiva('channel_status_can_advance');
    const sql = Object.fromEntries(
      [...b.matchAll(/when '([a-z]+)' then p_current in \(([^)]*)\)/g)].map((m) => [
        m[1],
        [...m[2].matchAll(/'([a-z]+)'/g)].map((x) => x[1]),
      ]),
    );
    expect(sql).toEqual(Object.fromEntries(Object.entries(ALLOWED_DELIVERY_TRANSITIONS).map(([k, v]) => [k, [...v]])));
    expect(b).toContain('else false');
    // Exhaustivo: la tabla de TS cubre todos los pares.
    for (const de of MESSAGE_STATUSES) {
      for (const a of DELIVERY_STATUSES) {
        expect(canApplyDeliveryStatus(de, a), `${de}→${a}`).toBe(sql[a].includes(de));
      }
    }
  });

  it('channel_window_open ≡ isCustomerServiceWindowOpen (24 h, desigualdad estricta)', () => {
    expect(CUSTOMER_SERVICE_WINDOW_MS).toBe(24 * 3600 * 1000);
    expect(efectiva('channel_window_open')).toContain(
      "p_last_inbound_at is not null and p_last_inbound_at > p_now - interval '24 hours'",
    );
  });
});

describe('salida SQL — estados de entrega (versión efectiva)', () => {
  const b = efectiva('channel_apply_delivery_status');

  it('la versión efectiva es la de esta migración', () => {
    expect(b.startsWith('create or replace function')).toBe(true);
  });

  it('guarda → lock por (conexión, WAMID) → escritura', () => {
    const guarda = b.indexOf('perform public.channel_assert_connection(p_tenant_id, p_connection_id, p_provider)');
    const lock = b.indexOf('perform public.channel_lock_provider_message(p_connection_id, p_provider_message_id)');
    const update = b.indexOf('update public.whatsapp_messages');
    expect(guarda).toBeGreaterThan(0);
    expect(lock).toBeGreaterThan(guarda);
    expect(update).toBeGreaterThan(lock);
  });

  it('solo salientes del mismo tenant y canal, y solo si avanza', () => {
    expect(b).toContain(
      "where m.tenant_id = p_tenant_id and m.whatsapp_connection_id = p_connection_id and m.provider_message_id = p_provider_message_id and m.direction = 'outbound' and public.channel_status_can_advance(m.status, p_status)",
    );
  });

  it('sin saliente: al buffer (idempotente); WAMID de un entrante: ni se aplica ni se guarda', () => {
    const entrante = b.indexOf("return 'unknown_message';");
    const buffer = b.indexOf('insert into public.whatsapp_pending_statuses');
    expect(entrante).toBeGreaterThan(0);
    expect(buffer).toBeGreaterThan(entrante);
    expect(b).toContain('on conflict (whatsapp_connection_id, provider_message_id, status) do nothing');
    expect(b).toContain("return 'buffered';");
  });
});

describe('salida SQL — los tres pasos del envío', () => {
  it('begin: guarda completa, lock por clave, idempotencia ANTES de la ventana, ventana ANTES de escribir', () => {
    const b = efectiva('channel_begin_outbound');
    const guarda = b.indexOf('perform public.channel_assert_connection(p_tenant_id, p_connection_id, p_provider)');
    const lock = b.indexOf("':request:'");
    const existente = b.indexOf("'outcome', 'existing'");
    const ventana = b.indexOf('public.channel_window_open(v_last_inbound_at, now())');
    const escritura = b.indexOf('insert into public.whatsapp_conversations');
    expect(guarda).toBeGreaterThan(0);
    expect(lock).toBeGreaterThan(guarda);
    expect(existente).toBeGreaterThan(lock);
    expect(ventana).toBeGreaterThan(existente);
    expect(escritura).toBeGreaterThan(ventana);
    expect(b).toContain("if p_message_type <> 'template' and not public.channel_window_open");
  });

  it('begin: el saliente nace pending, sin WAMID, con la clave', () => {
    const b = efectiva('channel_begin_outbound');
    expect(b).toContain("null, p_message_type, p_body, p_template_name, p_template_language, 'pending', p_payload, now(), p_client_request_id)");
  });

  it('begin: número y credencial salen de la conexión del tenant', () => {
    const b = efectiva('channel_begin_outbound');
    expect(b).toContain('select w.phone_number_id, w.credential_ref, w.location_id into v_conn from public.whatsapp_connections w where w.id = p_connection_id and w.tenant_id = p_tenant_id');
  });

  it('mark_sent: MISMO lock que los estados, idempotente, y aplica el buffer con la regla común', () => {
    const b = efectiva('channel_mark_outbound_sent');
    expect(b).toContain('perform public.channel_assert_connection_owner(p_tenant_id, p_connection_id, p_provider)');
    const lock = b.indexOf('perform public.channel_lock_provider_message(p_connection_id, p_provider_message_id)');
    const select = b.indexOf('from public.whatsapp_messages m where m.id = p_message_id');
    expect(lock).toBeGreaterThan(0);
    expect(select).toBeGreaterThan(lock);
    expect(b).toContain('if v_wamid = p_provider_message_id then return v_status;');
    expect(b).toContain('from public.whatsapp_pending_statuses p where p.tenant_id = p_tenant_id and p.whatsapp_connection_id = p_connection_id and p.provider_message_id = p_provider_message_id and p.consumed_at is null');
    expect(b).toContain('public.channel_status_can_advance(m.status, r.status)');
    expect(b).toContain('set consumed_at = now()');
  });

  it('mark_failed: solo un pending SIN WAMID pasa a failed', () => {
    const b = efectiva('channel_mark_outbound_failed');
    expect(b).toContain("and m.direction = 'outbound' and m.status = 'pending' and m.provider_message_id is null");
  });
});
