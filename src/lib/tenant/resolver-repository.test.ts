import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createTenantResolverRepository } from './resolver-repository';
import { TenantResolverUnavailableError } from './resolver';

/**
 * Adaptador Supabase del resolver (Fase 2C.1).
 *
 * Se prueba con un cliente FALSO que anota la cadena de llamadas. Nunca contra
 * Production: lo que hay que fijar es la FORMA de la consulta —qué tabla, qué
 * columna, qué límite— y que el módulo no sepa escribir.
 */

type Llamada = { metodo: string; args: unknown[] };

/** Cliente falso: registra la cadena y devuelve la respuesta programada. */
function clienteFalso(respuesta: { data?: unknown; error?: unknown }) {
  const llamadas: Llamada[] = [];
  const cadena: Record<string, unknown> = {};

  // Los métodos de escritura existen a propósito: si el adaptador los llamara,
  // quedaría registrado en vez de reventar con "no es una función".
  for (const metodo of ['select', 'eq', 'limit', 'insert', 'update', 'upsert', 'delete', 'rpc']) {
    cadena[metodo] = (...args: unknown[]) => {
      llamadas.push({ metodo, args });
      return cadena;
    };
  }
  // `limit` cierra la cadena: es lo último que llama el adaptador.
  cadena.limit = (...args: unknown[]) => {
    llamadas.push({ metodo: 'limit', args });
    return Promise.resolve({ data: respuesta.data ?? null, error: respuesta.error ?? null });
  };

  const client = {
    from: (tabla: string) => {
      llamadas.push({ metodo: 'from', args: [tabla] });
      return cadena;
    },
    rpc: (...args: unknown[]) => {
      llamadas.push({ metodo: 'rpc', args });
      return cadena;
    },
  } as unknown as SupabaseClient;

  return { client, llamadas };
}

const FILA = {
  id: 'conn-1',
  tenant_id: 'tenant-1',
  location_id: 'loc-1',
  status: 'connected',
  tenant: { status: 'active' },
};

describe('2C.1 — forma de la consulta', () => {
  it('consulta whatsapp_connections, y ninguna otra tabla', async () => {
    const { client, llamadas } = clienteFalso({ data: [FILA] });
    await createTenantResolverRepository(client).findByPhoneNumberId('123');

    const tablas = llamadas.filter((l) => l.metodo === 'from').map((l) => l.args[0]);
    expect(tablas).toEqual(['whatsapp_connections']);
  });

  it('filtra por phone_number_id con igualdad exacta', async () => {
    const { client, llamadas } = clienteFalso({ data: [FILA] });
    await createTenantResolverRepository(client).findByPhoneNumberId('123456789012345');

    const eq = llamadas.filter((l) => l.metodo === 'eq');
    expect(eq).toHaveLength(1);
    expect(eq[0].args).toEqual(['phone_number_id', '123456789012345']);
  });

  /** Ninguna de estas columnas es la clave del enrutado. */
  it.each(['display_phone_number', 'provider_customer_id', 'customer_phone', 'slug'])(
    'NO filtra por %s',
    async (columna) => {
      const { client, llamadas } = clienteFalso({ data: [FILA] });
      await createTenantResolverRepository(client).findByPhoneNumberId('123');
      const columnas = llamadas.filter((l) => l.metodo === 'eq').map((l) => l.args[0]);
      expect(columnas).not.toContain(columna);
    },
  );

  it('proyecta las cuatro columnas propias y el estado del tenant', async () => {
    const { client, llamadas } = clienteFalso({ data: [FILA] });
    await createTenantResolverRepository(client).findByPhoneNumberId('123');

    const select = llamadas.find((l) => l.metodo === 'select')!.args[0] as string;
    for (const columna of ['id', 'tenant_id', 'location_id', 'status']) {
      expect(select).toContain(columna);
    }
    expect(select).toContain('tenants');
  });

  /**
   * `whatsapp_connections` tiene DOS claves foráneas —a `tenants` y a
   * `locations`—. Nombrar la que se usa evita que PostgREST adivine y que un
   * cambio de esquema vuelva ambigua esta consulta sin que nadie se entere.
   */
  it('nombra la FK del embed explícitamente', async () => {
    const { client, llamadas } = clienteFalso({ data: [FILA] });
    await createTenantResolverRepository(client).findByPhoneNumberId('123');
    const select = llamadas.find((l) => l.metodo === 'select')!.args[0] as string;
    expect(select).toContain('whatsapp_connections_tenant_id_fkey');
  });

  /**
   * Con `.single()` o `.maybeSingle()` una violación de integridad llegaría
   * como un error genérico de PostgREST, indistinguible de otros. Con dos
   * filas, el resolver ve `length > 1` y puede decir qué pasó.
   */
  it('pide DOS filas para que la cardinalidad sea detectable', async () => {
    const { client, llamadas } = clienteFalso({ data: [FILA] });
    await createTenantResolverRepository(client).findByPhoneNumberId('123');

    const limit = llamadas.filter((l) => l.metodo === 'limit');
    expect(limit).toHaveLength(1);
    expect(limit[0].args).toEqual([2]);
  });
});

describe('2C.1 — el adaptador SOLO lee', () => {
  it.each(['insert', 'update', 'upsert', 'delete', 'rpc'])(
    'nunca llama a %s',
    async (metodo) => {
      const { client, llamadas } = clienteFalso({ data: [FILA] });
      await createTenantResolverRepository(client).findByPhoneNumberId('123');
      expect(llamadas.map((l) => l.metodo)).not.toContain(metodo);
    },
  );

  it('tampoco escribe cuando la consulta falla', async () => {
    const { client, llamadas } = clienteFalso({ error: { code: 'PGRST301' } });
    await expect(
      createTenantResolverRepository(client).findByPhoneNumberId('123'),
    ).rejects.toThrow(TenantResolverUnavailableError);
    for (const metodo of ['insert', 'update', 'upsert', 'delete']) {
      expect(llamadas.map((l) => l.metodo)).not.toContain(metodo);
    }
  });

  /** Auditoría del fuente: que la escritura no exista, no solo que no se use. */
  const fuente = readFileSync(
    fileURLToPath(new URL('./resolver-repository.ts', import.meta.url)),
    'utf8',
  );
  const codigo = fuente.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

  it.each(['.insert(', '.update(', '.upsert(', '.delete(', '.rpc('])(
    'el código no contiene %s',
    (patron) => {
      expect(codigo).not.toContain(patron);
    },
  );

  it('el código contiene exactamente un .select( y un .from(', () => {
    expect(codigo.match(/\.select\(/g) ?? []).toHaveLength(1);
    expect(codigo.match(/\.from\(/g) ?? []).toHaveLength(1);
  });

  it('no lee el entorno ni menciona el canal por defecto', () => {
    expect(codigo).not.toMatch(/KAPSO_PHONE_NUMBER_ID/);
    expect(codigo).not.toMatch(/process\s*\.\s*env/);
    expect(codigo).not.toMatch(/la-fija/i);
  });

  it('no toca RLS ni grants', () => {
    for (const patron of ['grant', 'revoke', 'row level security', 'policy']) {
      expect(codigo.toLowerCase()).not.toContain(patron);
    }
  });
});

describe('2C.1 — mapeo de filas', () => {
  it('traduce la fila cruda al registro del resolver', async () => {
    const { client } = clienteFalso({ data: [FILA] });
    const filas = await createTenantResolverRepository(client).findByPhoneNumberId('123');

    expect(filas).toEqual([
      {
        connectionId: 'conn-1',
        tenantId: 'tenant-1',
        locationId: 'loc-1',
        connectionStatus: 'connected',
        tenantStatus: 'active',
      },
    ]);
  });

  /** PostgREST devuelve array cuando no puede inferir la cardinalidad. */
  it('acepta el embed del tenant como array', async () => {
    const { client } = clienteFalso({ data: [{ ...FILA, tenant: [{ status: 'active' }] }] });
    const filas = await createTenantResolverRepository(client).findByPhoneNumberId('123');
    expect(filas[0].tenantStatus).toBe('active');
  });

  /**
   * Fail-closed: sin embed no se asume `active`. El resolver rechazará la
   * cadena vacía como `tenant_not_active`, que es la lectura segura.
   */
  it.each([
    ['null', null],
    ['array vacío', []],
    ['objeto sin status', {}],
  ])('sin estado de tenant (%s) devuelve cadena vacía, nunca active', async (_n, tenant) => {
    const { client } = clienteFalso({ data: [{ ...FILA, tenant }] });
    const filas = await createTenantResolverRepository(client).findByPhoneNumberId('123');
    expect(filas[0].tenantStatus).toBe('');
    expect(filas[0].tenantStatus).not.toBe('active');
  });

  it('los dos estados viajan crudos, sin interpretar', async () => {
    const { client } = clienteFalso({
      data: [{ ...FILA, status: 'pending', tenant: { status: 'suspended' } }],
    });
    const filas = await createTenantResolverRepository(client).findByPhoneNumberId('123');
    expect(filas[0].connectionStatus).toBe('pending');
    expect(filas[0].tenantStatus).toBe('suspended');
  });

  it('locationId null se conserva', async () => {
    const { client } = clienteFalso({ data: [{ ...FILA, location_id: null }] });
    const filas = await createTenantResolverRepository(client).findByPhoneNumberId('123');
    expect(filas[0].locationId).toBeNull();
  });

  it('cero filas devuelve array vacío, no null', async () => {
    const { client } = clienteFalso({ data: [] });
    expect(await createTenantResolverRepository(client).findByPhoneNumberId('123')).toEqual([]);
  });

  it('data null devuelve array vacío', async () => {
    const { client } = clienteFalso({ data: null });
    expect(await createTenantResolverRepository(client).findByPhoneNumberId('123')).toEqual([]);
  });

  it('devuelve las dos filas cuando hay duplicado, sin elegir', async () => {
    const { client } = clienteFalso({ data: [FILA, { ...FILA, id: 'conn-2' }] });
    const filas = await createTenantResolverRepository(client).findByPhoneNumberId('123');
    expect(filas).toHaveLength(2);
  });
});

describe('2C.1 — errores de la consulta', () => {
  it('cualquier error es reintentable: no se puede distinguir red de esquema', async () => {
    const { client } = clienteFalso({ error: { code: 'PGRST301', message: 'boom' } });
    await expect(
      createTenantResolverRepository(client).findByPhoneNumberId('123'),
    ).rejects.toBeInstanceOf(TenantResolverUnavailableError);
  });

  it('propaga el código corto, nunca el message del proveedor', async () => {
    const { client } = clienteFalso({
      error: { code: 'PGRST116', message: 'select whatsapp_connections where secreto=42' },
    });
    try {
      await createTenantResolverRepository(client).findByPhoneNumberId('123');
      throw new Error('debería haber lanzado');
    } catch (e) {
      expect((e as Error).message).toBe('tenant_resolution:resolver_unavailable:PGRST116');
      expect((e as Error).message).not.toContain('secreto');
    }
  });

  it('un error sin código sigue siendo reintentable', async () => {
    const { client } = clienteFalso({ error: { message: 'sin code' } });
    try {
      await createTenantResolverRepository(client).findByPhoneNumberId('123');
      throw new Error('debería haber lanzado');
    } catch (e) {
      expect((e as Error).message).toBe('tenant_resolution:resolver_unavailable');
    }
  });
});
