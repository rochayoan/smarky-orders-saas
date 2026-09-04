import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Verificación ESTÁTICA del contrato de 0029_domain_tenant_id.sql (Fase 2B.1).
 *
 * 0029 reparte la propiedad de los datos entre restaurantes. Lo que este test
 * fija son sus dos mitades peligrosas: que reparta TODO lo que debe (trece
 * tablas, nueve guardas cross-tenant) y que NO endurezca lo que el runtime
 * todavía no sabe rellenar (once columnas siguen nullable, y `webhook_events`
 * para siempre).
 *
 * Lo que este test NO puede decir: si el backfill asigna el tenant correcto.
 * Eso depende de los datos y lo comprueban los asserts de la propia migración
 * y el postflight contra la base.
 */

const RAIZ_MIGRACIONES = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const ARCHIVO = '0029_domain_tenant_id.sql';

const sql = readFileSync(join(RAIZ_MIGRACIONES, ARCHIVO), 'utf8');
/** Sin comentarios de línea: se verifica el DDL, no la documentación. */
const code = sql.replace(/--[^\n]*/g, '');
/** Espacios colapsados: inmune al formato y a CRLF/LF. */
const flat = code.replace(/\s+/g, ' ');
const bajo = flat.toLowerCase();

/** Las TRECE tablas que reciben `tenant_id`. Ni una más, ni una menos. */
const OBJETIVO = [
  'menu_items',
  'menu_sessions',
  'orders',
  'order_items',
  'webhook_events',
  'order_notifications',
  'payment_attempts',
  'payment_proofs',
  'agent_conversations',
  'agent_messages',
  'agent_runs',
  'agent_control_events',
  'menu_send_deliveries',
];

/** El núcleo de 0027 y `tenants`: NO reciben una segunda columna de tenant. */
const NO_OBJETIVO = ['tenants', 'profiles', 'memberships', 'locations', 'whatsapp_connections'];

/** Las siete que aparecen como PADRE en alguna FK compuesta. */
const PADRES_UNIQUE = [
  'menu_items',
  'menu_sessions',
  'orders',
  'agent_conversations',
  'payment_attempts',
  'payment_proofs',
  'agent_messages',
];

/**
 * Las doce guardas cross-tenant: [constraint, hija, columnas, padre, onDelete].
 * `onDelete` es la acción LITERAL, lista de columnas incluida: en las dos de
 * `agent_runs` esa lista es justo lo que impide que el borrado de un mensaje
 * anule también `tenant_id`.
 */
const COMPUESTAS: ReadonlyArray<readonly [string, string, string, string, string]> = [
  ['order_items_tenant_order_fk', 'order_items', 'tenant_id, order_id', 'orders', 'cascade'],
  ['order_items_tenant_menu_item_fk', 'order_items', 'tenant_id, menu_item_id', 'menu_items', 'restrict'],
  ['order_notifications_tenant_order_fk', 'order_notifications', 'tenant_id, order_id', 'orders', 'cascade'],
  ['orders_tenant_menu_session_fk', 'orders', 'tenant_id, menu_session_id', 'menu_sessions', 'restrict'],
  ['payment_attempts_tenant_order_fk', 'payment_attempts', 'tenant_id, order_id', 'orders', 'restrict'],
  ['payment_proofs_tenant_order_fk', 'payment_proofs', 'tenant_id, order_id', 'orders', 'restrict'],
  ['agent_messages_tenant_conversation_fk', 'agent_messages', 'tenant_id, agent_conversation_id', 'agent_conversations', 'cascade'],
  ['agent_runs_tenant_conversation_fk', 'agent_runs', 'tenant_id, agent_conversation_id', 'agent_conversations', 'cascade'],
  ['agent_control_events_tenant_conversation_fk', 'agent_control_events', 'tenant_id, agent_conversation_id', 'agent_conversations', 'cascade'],
  ['payment_proofs_tenant_duplicate_fk', 'payment_proofs', 'tenant_id, duplicate_of_id', 'payment_proofs', 'restrict'],
  ['agent_runs_tenant_response_message_fk', 'agent_runs', 'tenant_id, response_message_id', 'agent_messages', 'set null (response_message_id)'],
  ['agent_runs_tenant_source_message_fk', 'agent_runs', 'tenant_id, source_agent_message_id', 'agent_messages', 'set null (source_agent_message_id)'],
];

/** Los catorce índices, con sus columnas exactas. */
const INDICES: ReadonlyArray<readonly [string, string, string]> = [
  ['ix_order_items_tenant', 'order_items', 'tenant_id, order_id'],
  ['ix_order_items_tenant_menu_item', 'order_items', 'tenant_id, menu_item_id'],
  ['ix_order_notifications_tenant', 'order_notifications', 'tenant_id, order_id'],
  ['ix_orders_tenant', 'orders', 'tenant_id, menu_session_id'],
  ['ix_payment_attempts_tenant', 'payment_attempts', 'tenant_id, order_id'],
  ['ix_payment_proofs_tenant', 'payment_proofs', 'tenant_id, order_id'],
  ['ix_agent_messages_tenant', 'agent_messages', 'tenant_id, agent_conversation_id'],
  ['ix_agent_runs_tenant', 'agent_runs', 'tenant_id, agent_conversation_id'],
  ['ix_agent_control_events_tenant', 'agent_control_events', 'tenant_id, agent_conversation_id'],
  ['ix_webhook_events_tenant', 'webhook_events', 'tenant_id'],
  ['ix_menu_send_deliveries_tenant', 'menu_send_deliveries', 'tenant_id'],
  ['ix_payment_proofs_tenant_duplicate', 'payment_proofs', 'tenant_id, duplicate_of_id'],
  ['ix_agent_runs_tenant_response_message', 'agent_runs', 'tenant_id, response_message_id'],
  ['ix_agent_runs_tenant_source_message', 'agent_runs', 'tenant_id, source_agent_message_id'],
];

/** Contratos naturales globales que 2E convertirá a tenant-scoped. 0029 NO los toca. */
const DEFERRED_TO_PHASE_2E = [
  'menu_items_code_key',
  'orders_order_number_key',
  'orders_source_message_id_key',
  'orders_location_request_message_id_key',
  'orders_menu_session_id_unique',
  'orders_flow_token_unique',
  'agent_conversations_customer_phone_unique',
  'agent_runs_source_message_id_unique',
  'menu_sessions_source_message_id_key',
  'menu_sessions_token_hash_key',
  'menu_send_deliveries_source_message_id_unique',
  'payment_proofs_source_message_id_unique',
  'order_notifications_order_type_unique',
  'uq_order_notifications_external_message_id',
  'uq_agent_messages_provider_message_id',
  'uq_agent_control_events_provider_action',
  'uq_payment_attempts_live',
  'webhook_events_event_id_key',
];

describe('0029 — el archivo y su forma', () => {
  it('existe exactamente un archivo 0029_ y es este', () => {
    const archivos = readdirSync(RAIZ_MIGRACIONES).filter((f) => f.startsWith('0029'));
    expect(archivos).toEqual([ARCHIVO]);
  });

  it('vive en supabase/migrations/ y es la última', () => {
    const migraciones = readdirSync(RAIZ_MIGRACIONES).filter((f) => f.endsWith('.sql')).sort();
    expect(migraciones).toContain(ARCHIVO);
    expect(migraciones[migraciones.length - 1]).toBe(ARCHIVO);
    expect(migraciones.some((f) => f.startsWith('0030'))).toBe(false);
  });

  it('es UNA sola transacción explícita: begin; ... commit;', () => {
    expect(flat).toMatch(/^\s*begin;/);
    expect(flat.trimEnd()).toMatch(/commit;$/);
    expect(bajo.match(/\bbegin;/g) ?? []).toHaveLength(1);
    expect(bajo.match(/\bcommit;/g) ?? []).toHaveLength(1);
    expect(bajo).not.toContain('rollback');
  });
});

describe('0029 — la columna: trece tablas, nullable, sin default', () => {
  it.each(OBJETIVO)('añade tenant_id uuid a %s', (tabla) => {
    expect(flat).toContain(`alter table public.${tabla} add column tenant_id uuid;`);
  });

  it('son EXACTAMENTE trece add column, ni uno más', () => {
    expect(bajo.match(/add column tenant_id uuid;/g) ?? []).toHaveLength(13);
    expect(bajo.match(/add column /g) ?? []).toHaveLength(13);
  });

  it.each(NO_OBJETIVO)('NO añade tenant_id a %s (nucleo de 0027)', (tabla) => {
    expect(flat).not.toContain(`alter table public.${tabla} add column`);
  });

  /**
   * Un default al tenant legacy haría que cada fila nueva naciera con dueño sin
   * que nadie lo hubiera resuelto. El día del segundo restaurante, sus pedidos
   * se escribirían con el tenant del primero, en silencio.
   */
  it('NINGUNA columna lleva default, ni literal ni expresión', () => {
    expect(bajo).not.toMatch(/add column tenant_id uuid[^;]*default/);
    expect(bajo).not.toMatch(/alter column tenant_id set default/);
    expect(bajo).not.toContain('default');
  });

  it('ninguna columna nace NOT NULL en el add column', () => {
    expect(bajo).not.toMatch(/add column tenant_id uuid[^;]*not null/);
  });
});

describe('0029 — resolución del tenant legacy', () => {
  it('resuelve por slug estable la-fija, y exige status active', () => {
    expect(flat).toContain("where t.slug = 'la-fija'");
    expect(flat).toContain("and t.status = 'active'");
  });

  /** Cero filas o más de una y la transacción entera revierte. */
  it('usa INTO STRICT: sin él, cero filas dejaría el tenant a NULL y seguiría', () => {
    expect(bajo).toContain('into strict');
    expect(bajo.match(/into strict/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it('NO usa limit 1, min(id), max(id) ni «el único tenant»', () => {
    expect(bajo).not.toMatch(/from public\.tenants[^;]*limit 1/);
    expect(bajo).not.toMatch(/min\(\s*id\s*\)/);
    expect(bajo).not.toMatch(/max\(\s*id\s*\)/);
  });

  it('NO hardcodea ningún UUID', () => {
    expect(code).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    expect(bajo).not.toContain('gen_random_uuid');
  });
});

describe('0029 — backfill', () => {
  it('backfillea menu_items al tenant resuelto', () => {
    expect(flat).toContain('update public.menu_items set tenant_id = v_tenant where tenant_id is null;');
  });

  /**
   * Se exige la sentencia ENTERA, no fragmentos: `update public.order_items` y
   * `oi.order_id` sueltos también aparecen en los asserts, así que comprobarlos
   * por separado deja pasar un backfill que asigne el legacy a la hija. Lo
   * detectó la mutación 18.
   */
  it.each([
    ['order_items', 'oi', 'orders', 'o', 'o.id = oi.order_id'],
    ['order_notifications', 'nt', 'orders', 'o', 'o.id = nt.order_id'],
    ['payment_attempts', 'pa', 'orders', 'o', 'o.id = pa.order_id'],
    ['agent_messages', 'am', 'agent_conversations', 'ac', 'ac.id = am.agent_conversation_id'],
    ['agent_runs', 'ar', 'agent_conversations', 'ac', 'ac.id = ar.agent_conversation_id'],
    ['agent_control_events', 'ace', 'agent_conversations', 'ac', 'ac.id = ace.agent_conversation_id'],
  ])('%s hereda el tenant de %s, no del legacy', (hija, ah, padre, ap, union) => {
    expect(flat).toContain(
      `update public.${hija} ${ah} set tenant_id = ${ap}.tenant_id ` +
        `from public.${padre} ${ap} where ${union} and ${ah}.tenant_id is null;`,
    );
  });

  /** Ninguna hija recibe el tenant legacy a bulto: eso es adivinar. */
  it.each(['order_items', 'order_notifications', 'payment_attempts', 'agent_messages',
    'agent_runs', 'agent_control_events'])('%s NO se backfillea con v_tenant a bulto', (hija) => {
    expect(flat).not.toContain(`update public.${hija} set tenant_id = v_tenant`);
  });

  it('payment_proofs hereda del pedido; solo la raíz sin pedido cae al legacy', () => {
    expect(flat).toContain('update public.payment_proofs pp set tenant_id = o.tenant_id');
    expect(flat).toContain(
      'where tenant_id is null and order_id is null and duplicate_of_id is null;',
    );
  });

  /**
   * Un duplicado pertenece a quien pertenece su original, no al legacy: si el
   * original es de otro restaurante, el duplicado también. La propagación es
   * acotada porque `duplicate_of_id` no impide un ciclo.
   */
  it('los payment_proofs duplicados heredan del original, en cadena y acotada', () => {
    expect(flat).toContain('for v_pasada in 1 .. 16 loop');
    expect(flat).toContain('set tenant_id = orig.tenant_id');
    expect(flat).toContain('where orig.id = pp.duplicate_of_id');
    expect(flat).toContain('exit when v_n = 0;');
    expect(flat).toContain('from public.payment_proofs where tenant_id is null');
  });

  /**
   * El inbox durable persiste el evento crudo ANTES de parsear el payload,
   * que es donde viaja el phone_number_id. Rellenarlo sería inventarlo.
   */
  it('webhook_events NO se backfillea', () => {
    expect(flat).not.toMatch(/update public\.webhook_events/);
  });

  it('los asserts abortan de verdad: raise exception, no solo notice', () => {
    expect((bajo.match(/raise exception/g) ?? []).length).toBeGreaterThanOrEqual(16);
  });

  it('comprueba menu_items: 11 filas, cero NULL, un solo tenant', () => {
    expect(flat).toMatch(/v_n <> 11/);
    expect(flat).toContain('from public.menu_items where tenant_id is null');
    expect(flat).toContain('count(distinct tenant_id)');
  });

  it('comprueba cero desajuste hija/padre en las doce relaciones', () => {
    const desajustes = flat.match(/tenant_id is distinct from/g) ?? [];
    expect(desajustes.length).toBeGreaterThanOrEqual(12);
  });

  it('comprueba que todo tenant_id escrito apunta a un tenant existente', () => {
    expect(flat).toContain('where not exists (select 1 from public.tenants x where x.id = t.tenant_id)');
  });
});

describe('0029 — FK simples a tenants', () => {
  it.each(OBJETIVO)('%s tiene FK simple a tenants con on delete restrict', (tabla) => {
    expect(flat).toContain(
      `add constraint ${tabla}_tenant_id_fkey foreign key (tenant_id) ` +
        'references public.tenants (id) on delete restrict;',
    );
  });

  it('son EXACTAMENTE trece', () => {
    expect(bajo.match(/_tenant_id_fkey/g) ?? []).toHaveLength(13);
  });

  /** Borrar un tenant no puede llevarse por delante sus pedidos y sus pagos. */
  it('ninguna FK a tenants es cascade', () => {
    expect(bajo).not.toMatch(/references public\.tenants \(id\) on delete cascade/);
  });
});

describe('0029 — UNIQUE(tenant_id, id) técnicos', () => {
  it.each(PADRES_UNIQUE)('%s recibe UNIQUE (tenant_id, id)', (tabla) => {
    expect(flat).toContain(
      `add constraint ${tabla}_tenant_id_unique unique (tenant_id, id);`,
    );
  });

  it('son EXACTAMENTE siete: solo los padres de una FK compuesta', () => {
    expect(bajo.match(/_tenant_id_unique unique \(tenant_id, id\);/g) ?? []).toHaveLength(7);
  });

  it('ninguno se llama como un contrato natural de 2E', () => {
    for (const natural of DEFERRED_TO_PHASE_2E) {
      expect(flat).not.toContain(`add constraint ${natural}`);
    }
  });
});

describe('0029 — FK compuestas cross-tenant', () => {
  it.each(COMPUESTAS)('%s: %s (%s) → %s, on delete %s', (nombre, hija, cols, padre, onDelete) => {
    expect(flat).toContain(
      `alter table public.${hija} add constraint ${nombre} foreign key (${cols}) ` +
        `references public.${padre} (tenant_id, id) on delete ${onDelete};`,
    );
  });

  it('son EXACTAMENTE doce', () => {
    expect(bajo.match(/references public\.\w+ \(tenant_id, id\)/g) ?? []).toHaveLength(12);
  });

  /**
   * MATCH FULL exigiría que ambas columnas fueran nulas o ninguna, y
   * menu_item_id, menu_session_id y order_id son legítimamente nulos hoy.
   */
  it('no usa MATCH FULL', () => {
    expect(bajo).not.toContain('match full');
  });

  /** Cambiar un cascade por un restrict sería un cambio de comportamiento. */
  it('conserva las FK simples existentes: no elimina ninguna constraint', () => {
    expect(bajo).not.toContain('drop constraint');
    expect(bajo).not.toContain('drop index');
  });
});

describe('0029 V2 — payment_proofs.duplicate_of_id: la autorreferencia', () => {
  it('payment_proofs recibe UNIQUE (tenant_id, id) para poder ser su propio padre', () => {
    expect(flat).toContain(
      'add constraint payment_proofs_tenant_id_unique unique (tenant_id, id);',
    );
  });

  it('la FK va de (tenant_id, duplicate_of_id) a payment_proofs (tenant_id, id)', () => {
    expect(flat).toContain(
      'alter table public.payment_proofs add constraint payment_proofs_tenant_duplicate_fk ' +
        'foreign key (tenant_id, duplicate_of_id) references public.payment_proofs (tenant_id, id) ' +
        'on delete restrict;',
    );
  });

  /** La simple `payment_proofs_duplicate_of_id_fkey` es restrict: se copia. */
  it('conserva ON DELETE RESTRICT, como la FK simple que acompaña', () => {
    expect(flat).not.toMatch(
      /add constraint payment_proofs_tenant_duplicate_fk[^;]*on delete (cascade|set null|set default)/,
    );
  });

  it('las columnas van en el orden tenant-primero, no invertidas', () => {
    expect(flat).not.toContain('foreign key (duplicate_of_id, tenant_id)');
    expect(flat).not.toContain('references public.payment_proofs (id, tenant_id)');
  });

  /** No existe hoy ningún índice sobre payment_proofs (duplicate_of_id). */
  it('crea el índice del lado hijo', () => {
    expect(flat).toContain(
      'create index ix_payment_proofs_tenant_duplicate on public.payment_proofs ' +
        '(tenant_id, duplicate_of_id);',
    );
  });
});

describe('0029 V2 — agent_runs → agent_messages: SET NULL sin perder el tenant', () => {
  it('agent_messages recibe UNIQUE (tenant_id, id)', () => {
    expect(flat).toContain(
      'add constraint agent_messages_tenant_id_unique unique (tenant_id, id);',
    );
  });

  it.each([
    ['agent_runs_tenant_response_message_fk', 'response_message_id'],
    ['agent_runs_tenant_source_message_fk', 'source_agent_message_id'],
  ])('%s ata (tenant_id, %s) a agent_messages (tenant_id, id)', (nombre, columna) => {
    expect(flat).toContain(
      `alter table public.agent_runs add constraint ${nombre} ` +
        `foreign key (tenant_id, ${columna}) references public.agent_messages (tenant_id, id) ` +
        `on delete set null (${columna});`,
    );
  });

  /**
   * El punto entero de esta decisión. `on delete set null` a secas anularía LAS
   * DOS columnas de la FK —`tenant_id` incluido— y dejaría la ejecución sin
   * dueño: justo el agujero que la migración viene a tapar. La lista de columnas
   * (PostgreSQL 15+, el servidor es 17.6) anula solo el puntero al mensaje.
   */
  it('NINGÚN set null va sin lista explícita de columnas', () => {
    expect(bajo).not.toMatch(/on delete set null(?! \()/);
    expect(bajo.match(/on delete set null \(/g) ?? []).toHaveLength(2);
  });

  it('la lista de columnas NUNCA incluye tenant_id', () => {
    for (const m of flat.match(/on delete set null \(([^)]*)\)/g) ?? []) {
      expect(m).not.toContain('tenant_id');
    }
  });

  it.each([
    ['ix_agent_runs_tenant_response_message', 'tenant_id, response_message_id'],
    ['ix_agent_runs_tenant_source_message', 'tenant_id, source_agent_message_id'],
  ])('crea el índice hijo %s', (nombre, cols) => {
    expect(flat).toContain(`create index ${nombre} on public.agent_runs (${cols});`);
  });
});

describe('0029 V2 — asserts cross-tenant de las tres relaciones nuevas', () => {
  it('aborta si un comprobante es duplicado de otro de OTRO tenant', () => {
    expect(flat).toContain('join public.payment_proofs orig on orig.id = pp.duplicate_of_id');
    expect(flat).toContain(
      "raise exception '0029: % payment_proofs marcados duplicados de un comprobante de OTRO tenant'",
    );
  });

  it.each([
    ['response_message_id', 'cuya respuesta es un mensaje de OTRO tenant'],
    ['source_agent_message_id', 'cuyo mensaje de origen es de OTRO tenant'],
  ])('aborta si agent_runs.%s apunta a un mensaje de otro tenant', (columna, mensaje) => {
    expect(flat).toContain(`join public.agent_messages am on am.id = ar.${columna}`);
    expect(flat).toContain(`raise exception '0029: % agent_runs ${mensaje}'`);
  });

  /** No se apoya en que Production esté vacía: el SQL comprueba, no supone. */
  it('los asserts cuentan filas reales, no asumen tablas vacías', () => {
    expect(flat).not.toMatch(/if\s+true\s+then/);
    expect((flat.match(/select count\(\*\) into v_n/g) ?? []).length).toBeGreaterThanOrEqual(16);
  });
});

describe('0029 — NOT NULL: una sola columna', () => {
  it('menu_items.tenant_id pasa a NOT NULL', () => {
    expect(flat).toContain('alter table public.menu_items alter column tenant_id set not null;');
  });

  it('es el ÚNICO set not null de toda la migración', () => {
    expect(bajo.match(/set not null/g) ?? []).toHaveLength(1);
  });

  it.each(OBJETIVO.filter((t) => t !== 'menu_items'))('%s sigue nullable', (tabla) => {
    expect(flat).not.toContain(`alter table public.${tabla} alter column tenant_id set not null`);
  });

  /** Raw-first: la fila nace antes de poder resolver el tenant. */
  it('webhook_events queda nullable, y sin default', () => {
    expect(flat).not.toMatch(/webhook_events alter column tenant_id/);
  });
});

describe('0029 — índices', () => {
  it.each(INDICES)('%s sobre %s (%s)', (nombre, tabla, cols) => {
    expect(flat).toContain(`create index ${nombre} on public.${tabla} (${cols});`);
  });

  it('son EXACTAMENTE catorce, y ninguno es único', () => {
    const indices = flat.match(/create (unique )?index [^;]*;/g) ?? [];
    expect(indices).toHaveLength(14);
    for (const i of indices) expect(i).not.toContain('unique');
  });

  /**
   * `menu_items`, `menu_sessions` y `agent_conversations` ya reciben
   * UNIQUE(tenant_id, id), un btree que EMPIEZA por tenant_id. Un índice
   * adicional sobre (tenant_id) sería su prefijo: espacio y escrituras más
   * lentas a cambio de nada.
   */
  it.each(['ix_menu_items_tenant', 'ix_menu_sessions_tenant', 'ix_agent_conversations_tenant'])(
    'NO crea %s: seria prefijo redundante de su UNIQUE(tenant_id, id)',
    (nombre) => {
      expect(flat).not.toContain(`create index ${nombre} `);
    },
  );

  it('ningún índice lleva `if not exists`: una colisión debe fallar, no callar', () => {
    expect(bajo).not.toContain('if not exists');
  });
});

describe('0029 — DEFERRED_TO_PHASE_2E: los UNIQUE naturales no se tocan', () => {
  it.each(DEFERRED_TO_PHASE_2E)('no menciona %s', (nombre) => {
    expect(flat).not.toContain(nombre);
  });

  it('no convierte ningún contrato natural a tenant-scoped', () => {
    for (const col of ['code', 'order_number', 'customer_phone', 'source_message_id',
      'token_hash', 'flow_token', 'event_id', 'provider_message_id']) {
      expect(flat).not.toContain(`unique (tenant_id, ${col})`);
    }
  });
});

describe('0029 — lo que tiene prohibido tocar', () => {
  it.each(['create or replace function', 'drop function', 'alter function', 'create function'])(
    'no contiene `%s`: las 43 funciones de public quedan intactas',
    (patron) => {
      expect(bajo).not.toContain(patron);
    },
  );

  it.each(['create_order_web', 'route_and_claim_payment_proof', 'initialize_order_notifications',
    'decide_payment_attempt', 'claim_webhook_event', 'next_order_number', 'set_updated_at'])(
    'no menciona la RPC %s',
    (rpc) => {
      expect(bajo).not.toContain(rpc);
    },
  );

  it('no crea tablas, ni vistas, ni policies, ni toca grants', () => {
    for (const p of ['create table', 'create view', 'create policy', 'create trigger',
      'grant ', 'revoke ', 'truncate', 'drop table', 'alter policy']) {
      expect(bajo).not.toContain(p);
    }
  });

  it('no crea location, whatsapp_connection ni usuarios de auth', () => {
    expect(bajo).not.toContain('locations');
    expect(bajo).not.toContain('whatsapp_connections');
    expect(bajo).not.toContain('auth.users');
    expect(bajo).not.toMatch(/insert into public\.(tenants|locations|whatsapp_connections|profiles|memberships)/);
  });

  it('el único DML son los update del backfill: ni un insert ni un delete', () => {
    expect(bajo).not.toMatch(/insert\s+into/);
    expect(bajo).not.toMatch(/delete\s+from/);
  });
});
