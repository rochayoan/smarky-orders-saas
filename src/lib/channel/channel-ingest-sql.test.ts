import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DELIVERY_STATUSES } from './providers';
import { ALLOWED_DELIVERY_TRANSITIONS, canApplyDeliveryStatus } from './status-transitions';
import { TERMINAL_STORE_REASONS } from './store';

/**
 * Verificación ESTÁTICA de `20261205100400_channel_ingest.sql`.
 *
 * Lo que la ingesta promete —idempotencia, comprobación de proveedor y tenant
 * en la misma transacción, estados que solo avanzan, permisos estrechos— lo
 * cumple este SQL. Los tests de TypeScript usan un doble en memoria; este
 * archivo comprueba que el SQL dice lo mismo que el doble.
 */

const RAIZ = fileURLToPath(new URL('../../../', import.meta.url));
const SQL_PATH = join(RAIZ, 'sandbox', 'meta-cloud', 'supabase', 'migrations', '20261205100400_channel_ingest.sql');
const PROD_MIG = join(RAIZ, 'supabase', 'migrations');

const sql = readFileSync(SQL_PATH, 'utf8').replace(/\r\n/g, '\n');
const c = sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').toLowerCase();

/** Cuerpo de una función, entre su `create function` y el siguiente `$$;`. */
function cuerpo(nombre: string): string {
  const i = c.indexOf(`create function public.${nombre}(`);
  expect(i, nombre).toBeGreaterThanOrEqual(0);
  const fin = c.indexOf('$$;', i);
  return c.slice(i, fin);
}

const FUNCIONES = [
  ['channel_assert_connection', 'uuid, uuid, text'],
  [
    'channel_record_inbound_message',
    'uuid, uuid, text, text, text, text, text, text, jsonb, timestamptz',
  ],
  ['channel_apply_delivery_status', 'uuid, uuid, text, text, text, timestamptz, text, text'],
] as const;

describe('ingesta SQL — forma', () => {
  it('una sola transacción', () => {
    expect((c.match(/\bbegin;/g) ?? []).length).toBe(1);
    expect((c.match(/\bcommit;/g) ?? []).length).toBe(1);
  });

  it('solo funciones: no crea ni altera tablas, ni borra nada', () => {
    expect(c).not.toMatch(/\bcreate table\b/);
    expect(c).not.toMatch(/\balter table\b/);
    expect(c).not.toMatch(/\bdelete from\b/);
    expect(c).not.toContain('truncate');
    expect(c).not.toMatch(/\bdrop\b/);
  });

  it('SECURITY INVOKER y search_path fijo en las tres; ninguna SECURITY DEFINER', () => {
    expect(c).not.toContain('security definer');
    for (const [fn] of FUNCIONES) {
      const b = cuerpo(fn);
      expect(b, fn).toContain('security invoker');
      expect(b, fn).toContain('set search_path = public, pg_temp');
    }
  });

  it('EXECUTE solo para service_role: revocado de public, anon y authenticated', () => {
    for (const [fn, args] of FUNCIONES) {
      const firma = `public.${fn}(${args})`;
      for (const rol of ['public', 'anon', 'authenticated']) {
        expect(c, `${fn} ${rol}`).toContain(`revoke all on function ${firma} from ${rol};`);
      }
      expect(c, fn).toContain(`grant execute on function ${firma} to service_role;`);
    }
    expect(c).not.toMatch(/grant [^;]* to (anon|authenticated|public)\b/);
  });

  it('no toca el motor comercial ni webhook_events', () => {
    for (const t of ['orders', 'webhook_events', 'agent_messages', 'menu_items', 'payment_proofs']) {
      expect(c, t).not.toMatch(new RegExp(`\\b${t}\\b`));
    }
  });

  it('Production todavía no tiene estas funciones', () => {
    for (const f of readdirSync(PROD_MIG).filter((x) => x.endsWith('.sql'))) {
      const p = readFileSync(join(PROD_MIG, f), 'utf8');
      expect(p, f).not.toContain('channel_record_inbound_message');
      expect(p, f).not.toContain('channel_apply_delivery_status');
    }
  });
});

describe('ingesta SQL — tenant y proveedor en la misma transacción', () => {
  it('la guarda filtra por conexión Y tenant, bloquea la fila y compara el proveedor', () => {
    const b = cuerpo('channel_assert_connection');
    expect(b).toContain('where w.id = p_connection_id and w.tenant_id = p_tenant_id');
    expect(b).toContain('for share of w');
    expect(b).toContain('v_provider is distinct from p_provider');
    expect(b).toContain("v_status <> 'connected'");
    expect(b).toContain("v_tenant_status <> 'active'");
  });

  it('las dos escrituras llaman a la guarda ANTES de escribir', () => {
    for (const fn of ['channel_record_inbound_message', 'channel_apply_delivery_status']) {
      const b = cuerpo(fn);
      const guarda = b.indexOf('perform public.channel_assert_connection(p_tenant_id, p_connection_id, p_provider)');
      expect(guarda, fn).toBeGreaterThan(0);
      const primeraEscritura = Math.min(
        ...['insert into', 'update public.'].map((k) => b.indexOf(k)).filter((i) => i >= 0),
      );
      expect(guarda, fn).toBeLessThan(primeraEscritura);
    }
  });

  it('todo motivo terminal que lanza este SQL lo reconoce TypeScript', () => {
    const lanzados = [...c.matchAll(/message = '([a-z_]+)(?::[a-z_]+)?'/g)].map((m) => m[1]);
    expect(lanzados.length).toBeGreaterThan(0);
    for (const m of lanzados) expect(TERMINAL_STORE_REASONS, m).toContain(m);
  });

  it('el mensaje entrante se escribe con el tenant y el proveedor de los parámetros', () => {
    const b = cuerpo('channel_record_inbound_message');
    expect(b).toContain("(p_tenant_id, p_connection_id, v_conversation_id, p_provider, 'inbound',");
    expect(b).toContain("'received', p_payload, p_message_timestamp)");
  });

  it('los estados se filtran por tenant, conexión, WAMID y SOLO salientes', () => {
    const b = cuerpo('channel_apply_delivery_status');
    expect(b).toContain(
      "where m.tenant_id = p_tenant_id and m.whatsapp_connection_id = p_connection_id and m.provider_message_id = p_provider_message_id and m.direction = 'outbound'",
    );
  });
});

describe('ingesta SQL — idempotencia', () => {
  const b = cuerpo('channel_record_inbound_message');

  it('reintento: camino rápido que devuelve duplicate sin tocar la conversación', () => {
    const rapido = b.indexOf("return 'duplicate';");
    expect(rapido).toBeGreaterThan(0);
    expect(rapido).toBeLessThan(b.indexOf('insert into public.whatsapp_conversations'));
  });

  it('el insert del mensaje usa el índice único (conexión, WAMID) con DO NOTHING', () => {
    expect(b).toContain(
      'on conflict (whatsapp_connection_id, provider_message_id) where provider_message_id is not null do nothing returning id into v_message_id',
    );
    expect(b).toMatch(/if v_message_id is null then return 'duplicate';/);
  });

  it('la conversación es un upsert por (conexión, contacto)', () => {
    expect(b).toContain('on conflict (whatsapp_connection_id, contact_wa_id) do update');
  });

  it('las marcas de tiempo se mueven DESPUÉS de insertar, y con greatest()', () => {
    const upd = b.indexOf('update public.whatsapp_conversations');
    expect(upd).toBeGreaterThan(b.indexOf('insert into public.whatsapp_messages'));
    expect(b).toContain('last_inbound_at = greatest(');
    expect(b).toContain('last_message_at = greatest(');
  });
});

describe('ingesta SQL — transiciones gemelas de status-transitions.ts', () => {
  const b = cuerpo('channel_apply_delivery_status');
  const sqlTransiciones = Object.fromEntries(
    [...b.matchAll(/\(p_status = '([a-z]+)' and m\.status in \(([^)]*)\)\)/g)].map((m) => [
      m[1],
      [...m[2].matchAll(/'([a-z]+)'/g)].map((x) => x[1]),
    ]),
  );

  it('mismas transiciones permitidas, estado por estado', () => {
    expect(sqlTransiciones).toEqual(
      Object.fromEntries(Object.entries(ALLOWED_DELIVERY_TRANSITIONS).map(([k, v]) => [k, [...v]])),
    );
  });

  it('el SQL acepta exactamente los DELIVERY_STATUSES', () => {
    const lista = b.match(/p_status not in \(([^)]*)\)/);
    expect(lista).not.toBeNull();
    expect([...(lista?.[1] ?? '').matchAll(/'([a-z]+)'/g)].map((x) => x[1])).toEqual([...DELIVERY_STATUSES]);
  });

  it('nunca retrocede ni sale de read/failed; nunca toca received', () => {
    for (const s of DELIVERY_STATUSES) {
      expect(canApplyDeliveryStatus('read', s), `read→${s}`).toBe(false);
      expect(canApplyDeliveryStatus('failed', s), `failed→${s}`).toBe(false);
      expect(canApplyDeliveryStatus('received', s), `received→${s}`).toBe(false);
    }
    expect(canApplyDeliveryStatus('delivered', 'sent')).toBe(false);
    expect(canApplyDeliveryStatus('delivered', 'failed')).toBe(false);
    expect(canApplyDeliveryStatus('sent', 'delivered')).toBe(true);
    expect(canApplyDeliveryStatus('sent', 'read')).toBe(true);
  });

  it('el error solo se guarda en failed', () => {
    expect(b).toContain("error_code = case when p_status = 'failed' then p_error_code else null end");
    expect(b).toContain("error_title = case when p_status = 'failed' then p_error_title else null end");
  });
});
