import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Verificación ESTÁTICA del contrato de 0030_channel_provenance.sql (Fase 2C.P1).
 *
 * 0030 da a cinco raíces la capacidad de recordar POR QUÉ CANAL nacieron. Lo
 * que este test fija son sus dos mitades peligrosas: que instale TODAS las
 * guardas (dos FK por tabla, y el CHECK que impide media provenance) y que NO
 * haga nada de lo que todavía no toca —ni backfill, ni NOT NULL, ni defaults,
 * ni tocar una sola función—.
 *
 * Cada aserción compara la SENTENCIA COMPLETA aplanada, no fragmentos sueltos.
 * Un fragmento como `foreign key (tenant_id, whatsapp_connection_id)` aparece
 * también en los comentarios y en otras sentencias, así que buscarlo suelto
 * dejaría pasar una FK que referencie la tabla equivocada.
 *
 * Lo que este test NO puede decir: si la migración se aplica sin error. Eso lo
 * responden el preflight y el postflight contra la base.
 */

const RAIZ_MIGRACIONES = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const ARCHIVO = '0030_channel_provenance.sql';

const sql = readFileSync(join(RAIZ_MIGRACIONES, ARCHIVO), 'utf8');
/** Sin comentarios de línea: se verifica el DDL, no la documentación. */
const code = sql.replace(/--[^\n]*/g, '');
/** Espacios colapsados: inmune al formato y a CRLF/LF. */
const flat = code.replace(/\s+/g, ' ').toLowerCase();

/**
 * Las sentencias reales, una a una, ya aplanadas. Es lo que permite exigir la
 * forma ENTERA de cada FK en vez de que aparezcan sus piezas por separado.
 */
const sentencias = code
  .split(';')
  .map((s) => s.replace(/\s+/g, ' ').trim().toLowerCase())
  .filter((s) => s !== '');

/** ¿Existe EXACTAMENTE esta sentencia? */
function hay(sentencia: string): boolean {
  return sentencias.includes(sentencia.replace(/\s+/g, ' ').trim().toLowerCase());
}

const cuenta = (re: RegExp) => (flat.match(re) ?? []).length;

/** Las CINCO raíces que reciben provenance. Ni una más, ni una menos. */
const RAICES = [
  'orders',
  'payment_proofs',
  'payment_attempts',
  'menu_sessions',
  'agent_conversations',
] as const;

/** Las TRES que reciben además el snapshot del número. */
const CON_SNAPSHOT = ['orders', 'payment_proofs', 'payment_attempts'] as const;

/** Las DOS que ya tienen columna de teléfono propia y NO reciben otra. */
const SIN_SNAPSHOT = ['menu_sessions', 'agent_conversations'] as const;

describe('0030 — el archivo y su transacción', () => {
  it('existe en supabase/migrations', () => {
    expect(existsSync(join(RAIZ_MIGRACIONES, ARCHIVO))).toBe(true);
    expect(sql.length).toBeGreaterThan(0);
  });

  it('no está corrupto: sin bytes NUL', () => {
    expect(sql).not.toContain('\0');
  });

  /** Todo o nada: un apply parcial dejaría columnas sin sus guardas. */
  it('es una única transacción: un begin y un commit', () => {
    expect((code.match(/^\s*begin;/gm) ?? []).length).toBe(1);
    expect((code.match(/^\s*commit;/gm) ?? []).length).toBe(1);
    expect(code.indexOf('begin;')).toBeLessThan(code.indexOf('commit;'));
  });

  /** Si algo ya existiera, debe fallar y mirarlo una persona. */
  it('no usa if not exists en ninguna forma', () => {
    expect(flat).not.toContain('if not exists');
  });

  it('no hace rollback ni deja savepoints', () => {
    expect(flat).not.toContain('rollback');
    expect(flat).not.toContain('savepoint');
  });
});

describe('0030 — las ocho columnas', () => {
  /** `alter table public.X add column y ...` → [tabla, columna] */
  const añadidas = [...code.matchAll(/alter\s+table\s+public\.(\w+)\s+add\s+column\s+(\w+)/gi)].map(
    (m) => [m[1].toLowerCase(), m[2].toLowerCase()] as const,
  );

  it('son exactamente ocho', () => {
    expect(añadidas).toHaveLength(8);
    expect(cuenta(/add column /g)).toBe(8);
  });

  it('las cinco raíces reciben whatsapp_connection_id, y nadie más', () => {
    const conId = añadidas
      .filter(([, col]) => col === 'whatsapp_connection_id')
      .map(([t]) => t)
      .sort();
    expect(conId).toEqual([...RAICES].sort());
  });

  it('solo orders, payment_proofs y payment_attempts reciben el snapshot', () => {
    const conSnapshot = añadidas
      .filter(([, col]) => col === 'channel_phone_number_id')
      .map(([t]) => t)
      .sort();
    expect(conSnapshot).toEqual([...CON_SNAPSHOT].sort());
  });

  /**
   * `menu_sessions.phone_number_id` y `agent_conversations.provider_phone_number_id`
   * ya existen con nullability y semántica propias. Un segundo snapshot crearía
   * dos fuentes del mismo dato que pueden discrepar.
   */
  it.each(SIN_SNAPSHOT)('%s NO recibe una segunda columna de teléfono', (tabla) => {
    const suyas = añadidas.filter(([t]) => t === tabla).map(([, c]) => c);
    expect(suyas).toEqual(['whatsapp_connection_id']);
    expect(suyas).not.toContain('channel_phone_number_id');
  });

  it('no toca ninguna tabla fuera de las cinco raíces', () => {
    const tablas = [...new Set(añadidas.map(([t]) => t))].sort();
    expect(tablas).toEqual([...RAICES].sort());
  });

  it('los tipos son uuid para el id y text para el snapshot', () => {
    for (const t of RAICES) {
      expect(hay(`alter table public.${t} add column whatsapp_connection_id uuid`)).toBe(true);
    }
    for (const t of CON_SNAPSHOT) {
      expect(hay(`alter table public.${t} add column channel_phone_number_id text`)).toBe(true);
    }
  });

  /** No se convierte en number: es un identificador del proveedor. */
  it('el snapshot nunca es numérico', () => {
    expect(flat).not.toMatch(/channel_phone_number_id\s+(bigint|integer|numeric|int8|int4)/);
  });

  /** Ninguna ruta de escritura aporta canal todavía: NOT NULL rompería la primera. */
  it('ninguna columna nueva nace NOT NULL', () => {
    const conNotNull = [...code.matchAll(/add\s+column[^;]*/gi)].filter((m) =>
      /not\s+null/i.test(m[0]),
    );
    expect(conNotNull).toEqual([]);
    expect(cuenta(/set not null/g)).toBe(0);
  });

  /** Un default sería un tenant/canal inventado por omisión. */
  it('ninguna columna nueva nace con default', () => {
    const conDefault = [...code.matchAll(/add\s+column[^;]*/gi)].filter((m) =>
      /default/i.test(m[0]),
    );
    expect(conDefault).toEqual([]);
    expect(flat).not.toContain('default');
  });
});

describe('0030 — la clave referenciable del padre', () => {
  /** Sin ella, cada FK compuesta fallaría con 42830. */
  it('crea whatsapp_connections_tenant_id_unique sobre (tenant_id, id)', () => {
    expect(
      hay(
        'alter table public.whatsapp_connections ' +
          'add constraint whatsapp_connections_tenant_id_unique unique (tenant_id, id)',
      ),
    ).toBe(true);
  });

  it('es la única unique técnica que se crea', () => {
    expect(cuenta(/add constraint \w+ unique/g)).toBe(1);
  });

  /** Invertida referenciaría otra cosa y las compuestas dejarían de encajar. */
  it('no usa las columnas invertidas', () => {
    expect(flat).not.toContain('unique (id, tenant_id)');
  });

  /** Es el índice del que depende la resolución inversa del tenant (0027). */
  it('no toca uq_whatsapp_connections_phone_number_id', () => {
    expect(flat).not.toContain('uq_whatsapp_connections_phone_number_id');
  });

  it('whatsapp_connections no recibe columnas nuevas', () => {
    expect(flat).not.toMatch(/alter table public\.whatsapp_connections add column/);
  });
});

describe('0030 — FK simples: la conexión tiene que existir', () => {
  /**
   * Cubren el hueco de MATCH SIMPLE: mientras `tenant_id` sea NULL la compuesta
   * no comprueba nada, y sin esto un id inventado entraría sin resistencia.
   */
  it.each(RAICES)('%s → whatsapp_connections(id) on delete restrict', (tabla) => {
    expect(
      hay(
        `alter table public.${tabla} add constraint ${tabla}_whatsapp_connection_fk ` +
          'foreign key (whatsapp_connection_id) references public.whatsapp_connections (id) ' +
          'on delete restrict',
      ),
    ).toBe(true);
  });

  it('son exactamente cinco', () => {
    expect(cuenta(/foreign key \(whatsapp_connection_id\)/g)).toBe(5);
  });
});

describe('0030 — FK compuestas: el canal tiene que ser del mismo dueño', () => {
  it.each(RAICES)(
    '%s (tenant_id, whatsapp_connection_id) → whatsapp_connections(tenant_id, id)',
    (tabla) => {
      expect(
        hay(
          `alter table public.${tabla} add constraint ${tabla}_tenant_whatsapp_connection_fk ` +
            'foreign key (tenant_id, whatsapp_connection_id) ' +
            'references public.whatsapp_connections (tenant_id, id) ' +
            'on delete restrict',
        ),
      ).toBe(true);
    },
  );

  it('son exactamente cinco', () => {
    expect(cuenta(/foreign key \(tenant_id, whatsapp_connection_id\)/g)).toBe(5);
  });

  /** Referenciar solo `id` perdería la comprobación cross-tenant entera. */
  it('ninguna compuesta referencia solo (id)', () => {
    const compuestas = sentencias.filter((s) =>
      s.includes('foreign key (tenant_id, whatsapp_connection_id)'),
    );
    expect(compuestas).toHaveLength(5);
    for (const s of compuestas) {
      expect(s).toContain('references public.whatsapp_connections (tenant_id, id)');
      expect(s).not.toMatch(/references public\.whatsapp_connections \(id\)/);
    }
  });

  /** Invertido compilaría —ambos son uuid— y compararía tenant contra id. */
  it('ningún lado está invertido', () => {
    expect(flat).not.toContain('foreign key (whatsapp_connection_id, tenant_id)');
    expect(flat).not.toContain('references public.whatsapp_connections (id, tenant_id)');
  });

  /**
   * MATCH FULL exigiría las dos columnas a NULL o ninguna, y rechazaría filas
   * con tenant pero todavía sin canal — legítimas durante toda la transición.
   */
  it('ninguna usa MATCH FULL', () => {
    expect(flat).not.toContain('match full');
    expect(flat).not.toContain('match partial');
  });
});

describe('0030 — el borrado nunca destruye la evidencia', () => {
  it('las diez FK son on delete restrict', () => {
    expect(cuenta(/on delete restrict/g)).toBe(10);
  });

  /** Cascade se llevaría pedidos y comprobantes de pago por delante. */
  it('no hay cascade en ninguna forma', () => {
    expect(flat).not.toContain('cascade');
  });

  /** `set null` borraría media provenance y violaría el CHECK atómico. */
  it('no hay on delete set null ni on update', () => {
    expect(flat).not.toContain('on delete set null');
    expect(flat).not.toContain('on delete no action');
    expect(flat).not.toContain('on update');
  });
});

describe('0030 — CHECK de provenance atómica', () => {
  it.each(CON_SNAPSHOT)('%s no puede tener media provenance', (tabla) => {
    expect(
      hay(
        `alter table public.${tabla} add constraint ${tabla}_channel_provenance_atomic ` +
          'check ((whatsapp_connection_id is null) = (channel_phone_number_id is null))',
      ),
    ).toBe(true);
  });

  it('son exactamente tres', () => {
    expect(cuenta(/_channel_provenance_atomic/g)).toBe(3);
  });

  /**
   * `menu_sessions` y `agent_conversations` no lo reciben: sus columnas de
   * teléfono son anteriores y con nullability propia. Atarlas cambiaría un
   * contrato vigente (0002 NOT NULL, 0014 nullable a propósito).
   */
  it.each(SIN_SNAPSHOT)('%s NO recibe CHECK atómico', (tabla) => {
    expect(flat).not.toContain(`${tabla}_channel_provenance_atomic`);
  });
});

describe('0030 — CHECK de snapshot no vacío', () => {
  it.each(CON_SNAPSHOT)('%s rechaza cadena vacía y solo-espacios', (tabla) => {
    expect(
      hay(
        `alter table public.${tabla} add constraint ${tabla}_channel_phone_number_not_empty ` +
          "check (channel_phone_number_id is null or btrim(channel_phone_number_id) <> '')",
      ),
    ).toBe(true);
  });

  it('son exactamente tres', () => {
    expect(cuenta(/_channel_phone_number_not_empty/g)).toBe(3);
  });

  /**
   * Sin `btrim` un `'   '` pasaría, y el transporte lo trataría como ausente
   * con `phoneNumberId || cfg.phoneNumberId` → número del entorno.
   */
  it('el recorte es obligatorio: no basta con <> ""', () => {
    const checks = sentencias.filter((s) => s.includes('_channel_phone_number_not_empty'));
    expect(checks).toHaveLength(3);
    for (const s of checks) {
      expect(s).toContain('btrim(channel_phone_number_id)');
    }
  });

  it('el check existente de menu_sessions no se toca', () => {
    expect(flat).not.toContain('check_phone_number_id_not_empty');
  });
});

describe('0030 — los cinco índices del lado hijo', () => {
  it.each(RAICES)('ix_%s_whatsapp_connection es parcial', (tabla) => {
    expect(
      hay(
        `create index ix_${tabla}_whatsapp_connection on public.${tabla} ` +
          '(whatsapp_connection_id) where whatsapp_connection_id is not null',
      ),
    ).toBe(true);
  });

  it('son exactamente cinco y ninguno es unique', () => {
    expect(cuenta(/create index /g)).toBe(5);
    expect(flat).not.toContain('create unique index');
  });

  /** Un índice completo guardaría sobre todo NULLs que nadie consulta. */
  it('los cinco llevan la cláusula where', () => {
    const idx = sentencias.filter((s) => s.startsWith('create index'));
    expect(idx).toHaveLength(5);
    for (const s of idx) {
      expect(s).toContain('where whatsapp_connection_id is not null');
    }
  });

  /** Concurrently no puede vivir dentro de una transacción. */
  it('no usa concurrently', () => {
    expect(flat).not.toContain('concurrently');
  });
});

describe('0030 — lo que NO hace', () => {
  /**
   * El canal de origen o nunca se persistió (Flow) o solo vive en un jsonb.
   * Inventarlo produciría filas que AFIRMAN una procedencia que nadie comprobó.
   */
  it('no hace backfill: cero DML', () => {
    expect(flat).not.toMatch(/\bupdate\s+public\./);
    expect(flat).not.toMatch(/\binsert\s+into\b/);
    expect(flat).not.toMatch(/\bdelete\s+from\b/);
    expect(flat).not.toMatch(/\bmerge\s+into\b/);
    expect(flat).not.toMatch(/\bselect\b/);
  });

  it('no menciona ningún tenant, canal ni slug concreto', () => {
    expect(flat).not.toContain('la-fija');
    expect(flat).not.toContain('la_fija');
    expect(flat).not.toContain('kapso_phone_number_id');
    expect(flat).not.toMatch(/'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'/);
    expect(flat).not.toMatch(/where\s+slug\s*=/);
  });

  it('no borra nada', () => {
    expect(flat).not.toMatch(/\bdrop\b/);
    expect(flat).not.toMatch(/\btruncate\b/);
  });

  /** Las RPC de pago son 2C.P2. */
  it('no toca funciones ni RPC', () => {
    expect(flat).not.toMatch(/create\s+(or\s+replace\s+)?function/);
    expect(flat).not.toMatch(/create\s+(or\s+replace\s+)?procedure/);
    expect(flat).not.toContain('route_and_claim_payment_proof');
    expect(flat).not.toContain('assign_payment_proof_to_order_v2');
    expect(flat).not.toContain('decide_payment_attempt');
    expect(flat).not.toContain('create_order_web_v3');
  });

  it('no toca RLS, policies ni grants', () => {
    expect(flat).not.toContain('row level security');
    expect(flat).not.toContain('policy');
    expect(flat).not.toMatch(/\bgrant\b/);
    expect(flat).not.toMatch(/\brevoke\b/);
  });

  it('no crea tablas ni triggers', () => {
    expect(flat).not.toMatch(/create\s+table/);
    expect(flat).not.toMatch(/create\s+trigger/);
  });

  /**
   * Los UNIQUE naturales siguen siendo globales: son identificadores DEL
   * PROVEEDOR y su revisión es 2E (DEFERRED_PROVIDER_ID_UNIQUENESS_REVIEW).
   */
  it('no cambia ningún UNIQUE natural', () => {
    for (const clave of [
      'flow_token',
      'source_message_id',
      'provider_message_id',
      'location_request_message_id',
      'token_hash',
      'order_number',
    ]) {
      expect(flat).not.toContain(clave);
    }
  });

  /** 2C.0 crea las filas; 0030 solo abre el hueco donde apuntarán. */
  it('no crea locations ni whatsapp_connections', () => {
    expect(flat).not.toMatch(/insert\s+into\s+public\.(locations|whatsapp_connections|tenants)/);
  });

  it('no altera tablas fuera de las seis implicadas', () => {
    const alteradas = [
      ...new Set(
        [...code.matchAll(/alter\s+table\s+public\.(\w+)/gi)].map((m) => m[1].toLowerCase()),
      ),
    ].sort();
    expect(alteradas).toEqual(
      [...RAICES, 'whatsapp_connections'].map((t) => t.toLowerCase()).sort(),
    );
  });
});

describe('0030 — inventario exacto', () => {
  it('los conteos son los aprobados', () => {
    expect({
      addColumn: cuenta(/add column /g),
      uniqueTecnica: cuenta(/add constraint \w+ unique/g),
      fkSimples: cuenta(/foreign key \(whatsapp_connection_id\)/g),
      fkCompuestas: cuenta(/foreign key \(tenant_id, whatsapp_connection_id\)/g),
      checkAtomico: cuenta(/_channel_provenance_atomic/g),
      checkNoVacio: cuenta(/_channel_phone_number_not_empty/g),
      indices: cuenta(/create index /g),
      restrict: cuenta(/on delete restrict/g),
    }).toEqual({
      addColumn: 8,
      uniqueTecnica: 1,
      fkSimples: 5,
      fkCompuestas: 5,
      checkAtomico: 3,
      checkNoVacio: 3,
      indices: 5,
      restrict: 10,
    });
  });

  /** 1 unique + 8 columnas + 6 checks + 10 FK. */
  it('hay veinticinco ALTER TABLE y ninguno más', () => {
    expect(cuenta(/alter table /g)).toBe(25);
  });
});
