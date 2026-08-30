import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Verificación ESTÁTICA del contrato de 0027_tenant_core.sql (Fase 2A).
 *
 * Aquí se comprueba lo que el ARCHIVO dice: que crea EXACTAMENTE las cinco
 * tablas del eje tenant, que no roza ninguna de las trece heredadas de
 * 0001–0026, que la FK compuesta tenant/location existe de verdad, que
 * `phone_number_id` es único GLOBAL, y que ninguna columna guarda una
 * credencial.
 *
 * Lo que hace el MOTOR con ese texto —que la FK compuesta rechace de verdad una
 * sucursal de otro tenant, que el índice parcial admita cero primarias y
 * rechace dos— no se puede sostener leyendo un archivo, y este test no lo
 * intenta. Eso es un eval contra PostgreSQL real, y llega cuando 0027 se
 * aplique.
 */

const RAIZ_MIGRACIONES = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const ARCHIVO = '0027_tenant_core.sql';

const sql = readFileSync(join(RAIZ_MIGRACIONES, ARCHIVO), 'utf8');
/** Sin comentarios de línea: se verifica el DDL, no la documentación. */
const code = sql.replace(/--[^\n]*/g, '');
/** Espacios colapsados: inmune al formato y a CRLF/LF. */
const flat = code.replace(/\s+/g, ' ');

/** Las cinco tablas del eje tenant, en el orden en que 0027 las crea. */
const TABLAS = [
  'tenants',
  'profiles',
  'memberships',
  'locations',
  'whatsapp_connections',
] as const;

/**
 * Las trece tablas que ya existen en producción (0001–0026). 0027 no puede
 * crearlas, alterarlas, ni siquiera nombrarlas en su DDL.
 */
const TABLAS_HEREDADAS = [
  'menu_items',
  'orders',
  'order_items',
  'webhook_events',
  'menu_sessions',
  'order_notifications',
  'agent_conversations',
  'agent_messages',
  'agent_runs',
  'agent_control_events',
  'menu_send_deliveries',
  'payment_proofs',
  'payment_attempts',
] as const;

const ROLES_REVOCADOS = ['public', 'anon', 'authenticated', 'service_role'] as const;

/** Sentencias `create [unique] index ...` reales del archivo. */
const indices = flat.match(/create (unique )?index [^;]*;/g) ?? [];
/** Sentencias `grant ...` reales del archivo. */
const grants = flat.match(/grant [^;]*;/g) ?? [];

describe('0027 — forma y alcance del archivo', () => {
  it('existe exactamente un archivo 0027_ y es este', () => {
    const todas = readdirSync(RAIZ_MIGRACIONES).filter((f) => f.endsWith('.sql'));
    expect(todas.filter((f) => f.startsWith('0027_'))).toEqual([ARCHIVO]);
    expect(todas).toContain(ARCHIVO);
  });

  it('es UNA sola transacción explícita: begin; ... commit;', () => {
    expect(code).toMatch(/^\s*begin;/);
    expect(code.trimEnd()).toMatch(/commit;$/);
    expect(flat.match(/\bbegin;/g) ?? []).toHaveLength(1);
    expect(flat.match(/\bcommit;/g) ?? []).toHaveLength(1);
  });

  it('documenta que NO se ejecuta automáticamente y que va después de 0026', () => {
    expect(sql).toContain('NO ejecutar automáticamente');
    expect(sql).toMatch(/0026/);
  });

  it('crea exactamente las cinco tablas del eje tenant, en orden', () => {
    const creadas = [...code.matchAll(/create table if not exists public\.(\w+)/g)].map(
      (m) => m[1],
    );
    expect(creadas).toEqual([...TABLAS]);
  });

  it('no inserta ni actualiza un solo dato: cero seed, cero backfill', () => {
    expect(code).not.toMatch(/\binsert\s+into\b/i);
    expect(code).not.toMatch(/\bupdate\s+public\./i);
    expect(code).not.toMatch(/\bdelete\s+from\b/i);
  });

  it('no crea ninguna función ni RPC: solo reutiliza set_updated_at()', () => {
    expect(code).not.toMatch(/create (or replace )?function/i);
    expect(code).not.toMatch(/grant execute/i);
    expect(flat).toContain('execute function public.set_updated_at()');
  });

  it('no crea vistas ni secuencias', () => {
    expect(code).not.toMatch(/create (or replace )?view/i);
    expect(code).not.toMatch(/create sequence/i);
  });
});

describe('0027 — cero cambios sobre el motor heredado', () => {
  it('todo `alter table` apunta a una tabla NUEVA (y solo para RLS)', () => {
    const alteradas = [...code.matchAll(/alter table public\.(\w+)/g)].map((m) => m[1]);
    expect(alteradas.length).toBeGreaterThan(0);
    for (const tabla of alteradas) {
      expect(TABLAS).toContain(tabla as (typeof TABLAS)[number]);
    }
    // Los únicos ALTER son de RLS: ni add/drop column, ni add/drop constraint.
    expect(code).not.toMatch(/alter table[\s\S]*?(add|drop) (column|constraint)/i);
  });

  it('NINGUNA tabla heredada aparece en el DDL ejecutable', () => {
    for (const tabla of TABLAS_HEREDADAS) {
      expect(code).not.toContain(`public.${tabla}`);
      expect(code).not.toMatch(new RegExp(`alter table\\s+(public\\.)?${tabla}\\b`, 'i'));
    }
  });

  it('no añade `tenant_id` a nada que no sea una tabla nueva', () => {
    // `tenant_id` aparece muchas veces, pero SIEMPRE dentro de las tablas
    // nuevas. Si alguien lo colara en un ALTER, el test de arriba ya falla;
    // este fija la otra mitad: no hay ningún `add column`.
    expect(code).not.toMatch(/add column/i);
  });

  it('no redefine set_updated_at(): la migración 0001 sigue siendo su dueña', () => {
    expect(code).not.toMatch(/create (or replace )?function (public\.)?set_updated_at/i);
  });

  it('no crea ninguna policy: RLS queda cerrado, no abierto a medias', () => {
    expect(code).not.toMatch(/create policy/i);
  });

  it('no toca el esquema auth: solo lo referencia', () => {
    expect(code).not.toMatch(/create table auth\./i);
    expect(code).not.toMatch(/alter table auth\./i);
    expect(flat).toContain('references auth.users (id)');
  });
});

describe('0027 — tenants: identidad pública del negocio', () => {
  it('PK uuid generada por la base', () => {
    expect(flat).toContain('id uuid primary key default gen_random_uuid()');
  });

  it('`slug` es NOT NULL y UNIQUE', () => {
    expect(flat).toContain('slug text not null');
    expect(flat).toContain('constraint tenants_slug_unique unique (slug)');
  });

  it('el CHECK del slug exige minúsculas/dígitos/guiones sin guion inicial ni final', () => {
    expect(flat).toContain(
      "constraint tenants_slug_format check (slug ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$')",
    );
  });

  /**
   * El regex se ejecuta aquí en JavaScript, no en Postgres. No es lo mismo
   * —Postgres usa ARE— pero para esta clase (literales, rango, cuantificador y
   * anclas) las dos implementaciones coinciden, y esto documenta la INTENCIÓN
   * con ejemplos en vez de con prosa: qué slug queremos y cuál rechazamos.
   */
  it('la forma del slug acepta y rechaza lo que debe', () => {
    const patron = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

    for (const bueno of ['lafija', 'la-fija', 'burger-33', 'a', '7', 'a-b-c']) {
      expect(patron.test(bueno)).toBe(true);
    }
    for (const malo of [
      '-lafija', // guion inicial
      'lafija-', // guion final
      'La-Fija', // mayúsculas
      'la fija', // espacio
      'la_fija', // guion bajo
      'lafijá', // no ASCII
      '', // vacío
      'a'.repeat(64), // 64 > 63
    ]) {
      expect(patron.test(malo)).toBe(false);
    }
    expect(patron.test('a'.repeat(63))).toBe(true);
  });

  it('`status` es active|suspended con default active', () => {
    expect(flat).toContain("status text not null default 'active'");
    expect(flat).toContain(
      "constraint tenants_status_check check (status in ('active', 'suspended'))",
    );
  });

  it('`name` no puede ser una cadena en blanco', () => {
    expect(flat).toContain("constraint tenants_name_not_empty check (btrim(name) <> '')");
  });
});

describe('0027 — profiles: extensión de auth.users, no su copia', () => {
  it('`user_id` es a la vez PK y FK a auth.users, con CASCADE', () => {
    expect(flat).toContain(
      'user_id uuid primary key references auth.users (id) on delete cascade',
    );
  });

  it('NO duplica identidad de auth: sin email, sin password, sin confirmación', () => {
    for (const prohibido of ['email', 'password', 'encrypted', 'confirmed_at']) {
      expect(code.toLowerCase()).not.toContain(prohibido);
    }
  });

  it('`display_name` es nullable pero nunca una cadena en blanco', () => {
    expect(flat).toContain(
      "constraint profiles_display_name_not_empty check (display_name is null or btrim(display_name) <> '')",
    );
  });
});

describe('0027 — memberships: la tabla de autorización', () => {
  it('ata usuario y tenant, cada uno a su tabla', () => {
    expect(flat).toContain('user_id uuid not null references auth.users (id) on delete cascade');
    expect(flat).toContain(
      'tenant_id uuid not null references public.tenants (id) on delete cascade',
    );
  });

  it('una persona tiene UN rol por negocio: UNIQUE(user_id, tenant_id)', () => {
    expect(flat).toContain(
      'constraint memberships_user_tenant_unique unique (user_id, tenant_id)',
    );
  });

  it('los roles son exactamente owner y staff', () => {
    expect(flat).toContain(
      "constraint memberships_role_check check (role in ('owner', 'staff'))",
    );
  });

  it('`platform_admin` NO es un rol de esta tabla', () => {
    // El plano de administración de la plataforma es separado. Colarlo aquí
    // obligaría a inventar una membresía falsa en cada tenant.
    expect(code).not.toContain('platform_admin');
  });

  it('indexa el sentido contrario al del UNIQUE (miembros de un tenant)', () => {
    expect(flat).toContain('create index if not exists ix_memberships_tenant');
    expect(flat).toContain('on public.memberships (tenant_id, role)');
  });
});

describe('0027 — locations: la sucursal y su clave referenciable', () => {
  it('cuelga del tenant con RESTRICT, no con CASCADE', () => {
    expect(flat).toContain(
      'tenant_id uuid not null references public.tenants (id) on delete restrict',
    );
  });

  it('expone la clave COMPUESTA (tenant_id, id) para que otra tabla la ate', () => {
    expect(flat).toContain('constraint locations_tenant_id_unique unique (tenant_id, id)');
  });

  it('`is_primary` es booleano no nulo con default false', () => {
    expect(flat).toContain('is_primary boolean not null default false');
  });

  it('`status` es active|inactive con default active', () => {
    expect(flat).toContain(
      "constraint locations_status_check check (status in ('active', 'inactive'))",
    );
  });

  it('COMO MUCHO una primaria ACTIVA por tenant: índice único parcial', () => {
    expect(flat).toContain('create unique index if not exists uq_locations_primary_active');
    expect(flat).toContain('on public.locations (tenant_id)');
    // Las DOS condiciones en el predicado. Solo `is_primary` dejaría que una
    // sucursal inactiva bloqueara el hueco para siempre.
    expect(flat).toContain("where is_primary and status = 'active'");
  });
});

describe('0027 — whatsapp_connections: la resolución del webhook', () => {
  it('cuelga del tenant con RESTRICT: un número conectado no se borra en silencio', () => {
    const bloque = flat.slice(flat.indexOf('create table if not exists public.whatsapp_connections'));
    expect(bloque).toContain(
      'tenant_id uuid not null references public.tenants (id) on delete restrict',
    );
  });

  it('`location_id` es nullable: la conexión puede nacer sin sucursal', () => {
    expect(flat).toContain('location_id uuid,');
  });

  it('FK COMPUESTA (tenant_id, location_id) → locations(tenant_id, id)', () => {
    expect(flat).toContain(
      'constraint whatsapp_connections_location_fk foreign key (tenant_id, location_id) ' +
        'references public.locations (tenant_id, id) on delete restrict',
    );
  });

  it('`provider` solo admite kapso', () => {
    expect(flat).toContain("provider text not null default 'kapso'");
    expect(flat).toContain(
      "constraint whatsapp_connections_provider_check check (provider in ('kapso'))",
    );
  });

  it('`phone_number_id` es UNIQUE GLOBAL, no por tenant', () => {
    expect(flat).toContain(
      'create unique index if not exists uq_whatsapp_connections_phone_number_id ' +
        'on public.whatsapp_connections (phone_number_id) where phone_number_id is not null',
    );
    // Lo que NO debe existir: una unicidad acotada al tenant. El espacio de
    // nombres del número lo define Meta, no nosotros.
    expect(flat).not.toContain('unique (tenant_id, phone_number_id)');
    expect(flat).not.toContain('(tenant_id, phone_number_id)');
  });

  it('`status` cubre las cuatro fases del onboarding, con default pending', () => {
    expect(flat).toContain("status text not null default 'pending'");
    expect(flat).toContain(
      "constraint whatsapp_connections_status_check check (status in " +
        "('pending', 'connected', 'disconnected', 'failed'))",
    );
  });

  it('los identificadores opcionales nunca son cadena en blanco', () => {
    for (const columna of ['provider_customer_id', 'phone_number_id', 'display_phone_number']) {
      expect(flat).toContain(
        `constraint whatsapp_connections_${columna}_not_empty ` +
          `check (${columna} is null or btrim(${columna}) <> '')`,
      );
    }
  });

  it('NO guarda ninguna credencial: ni api key, ni secreto de webhook, ni token', () => {
    // Se mira el DDL EJECUTABLE, no los comentarios: la cabecera sí explica por
    // qué no hay credenciales, y prohibir la palabra borraría esa explicación.
    for (const prohibido of [
      'api_key',
      'apikey',
      'secret',
      'token',
      'password',
      'credential',
      'access_key',
      'bearer',
    ]) {
      expect(code.toLowerCase()).not.toContain(prohibido);
    }
  });
});

describe('0027 — integridad referencial declarada', () => {
  it('seis FKs, ni una más', () => {
    expect(flat.match(/references /g) ?? []).toHaveLength(6);
  });

  it('cada FK declara explícitamente su ON DELETE', () => {
    const refs = flat.match(/references [^,)]*\([^)]*\)( on delete \w+)?/g) ?? [];
    expect(refs).toHaveLength(6);
    for (const ref of refs) {
      expect(ref).toMatch(/on delete (cascade|restrict)/);
    }
  });

  it('lo que es del USUARIO cascadea; lo que es vínculo externo, RESTRICT', () => {
    // auth.users → profiles / memberships: borrar la cuenta se lleva lo suyo.
    expect(flat.match(/references auth\.users \(id\) on delete cascade/g) ?? []).toHaveLength(2);
    // tenants → locations / whatsapp_connections: RESTRICT (dos apariciones),
    // tenants → memberships: CASCADE (una).
    expect(
      flat.match(/references public\.tenants \(id\) on delete restrict/g) ?? [],
    ).toHaveLength(2);
    expect(
      flat.match(/references public\.tenants \(id\) on delete cascade/g) ?? [],
    ).toHaveLength(1);
  });
});

describe('0027 — índices y timestamps', () => {
  it('4 sentencias CREATE [UNIQUE] INDEX, 2 de ellas únicas', () => {
    expect(indices).toHaveLength(4);
    expect(indices.filter((s) => s.startsWith('create unique index'))).toHaveLength(2);
  });

  it('los dos índices únicos son PARCIALES', () => {
    const unicos = indices.filter((s) => s.startsWith('create unique index'));
    for (const idx of unicos) {
      expect(idx).toMatch(/ where /);
    }
  });

  it('todos los índices explícitos son idempotentes', () => {
    for (const idx of indices) {
      expect(idx).toContain('if not exists');
    }
  });

  it('las cinco tablas llevan created_at y updated_at', () => {
    expect(flat.match(/created_at timestamptz not null default now\(\)/g) ?? []).toHaveLength(5);
    expect(flat.match(/updated_at timestamptz not null default now\(\)/g) ?? []).toHaveLength(5);
  });

  it('las cinco tienen su trigger de updated_at: ninguna columna que mienta', () => {
    for (const tabla of TABLAS) {
      expect(flat).toContain(`drop trigger if exists trg_${tabla}_updated_at on public.${tabla};`);
      expect(flat).toContain(
        `create trigger trg_${tabla}_updated_at before update on public.${tabla} ` +
          'for each row execute function public.set_updated_at();',
      );
    }
    expect(flat.match(/create trigger /g) ?? []).toHaveLength(5);
  });
});

describe('0027 — RLS y permisos', () => {
  it('habilita RLS en las cinco tablas', () => {
    for (const tabla of TABLAS) {
      expect(flat).toContain(`alter table public.${tabla} enable row level security;`);
    }
    expect(flat.match(/enable row level security/g) ?? []).toHaveLength(5);
  });

  it('revoca de public, anon, authenticated Y service_role en las cinco', () => {
    for (const tabla of TABLAS) {
      for (const rol of ROLES_REVOCADOS) {
        expect(flat).toContain(`revoke all on table public.${tabla} from ${rol};`);
      }
    }
    expect(flat.match(/revoke all on table/g) ?? []).toHaveLength(20);
  });

  it('service_role recibe select/insert/update en las cinco, y nada más', () => {
    for (const tabla of TABLAS) {
      expect(flat).toContain(
        `grant select, insert, update on table public.${tabla} to service_role;`,
      );
    }
    expect(grants).toHaveLength(5);
  });

  it('ninguna tabla concede DELETE, ni a service_role ni a nadie', () => {
    for (const stmt of grants) {
      expect(stmt).not.toContain('delete');
      expect(stmt).toContain('to service_role');
    }
  });

  it('anon y authenticated no reciben NINGÚN grant', () => {
    for (const stmt of grants) {
      expect(stmt).not.toContain('anon');
      expect(stmt).not.toContain('authenticated');
    }
  });
});
