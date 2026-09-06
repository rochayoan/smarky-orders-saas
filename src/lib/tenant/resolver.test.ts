import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  buildTenantContext,
  TenantContextError,
  type TenantContext,
} from './context';
import {
  isRetryableTenantResolution,
  resolveTenantByPhoneNumberId,
  TENANT_RESOLUTION_ERROR_CODES,
  TenantResolutionError,
  TenantResolverUnavailableError,
  type TenantConnectionRecord,
  type TenantResolverRepository,
} from './resolver';

/**
 * Resolver canónico de tenant (Fase 2C.1).
 *
 * Lo que se fija aquí no es que la consulta funcione —eso lo prueba el test del
 * adaptador— sino la POLÍTICA: qué estados valen, qué pasa con cero y con dos
 * filas, y sobre todo que NO exista ningún camino por el que un canal
 * desconocido acabe resolviendo a un tenant.
 *
 * El resolver se prueba entero con repositorios falsos: no toca Supabase, ni el
 * entorno, ni la red.
 */

const CONEXION_OK: TenantConnectionRecord = {
  connectionId: 'conn-1',
  tenantId: 'tenant-1',
  locationId: 'loc-1',
  connectionStatus: 'connected',
  tenantStatus: 'active',
};

/** Repositorio falso que devuelve lo que se le diga y anota qué le preguntaron. */
function repoCon(
  filas: TenantConnectionRecord[],
): TenantResolverRepository & { consultas: string[] } {
  const consultas: string[] = [];
  return {
    consultas,
    async findByPhoneNumberId(phoneNumberId: string) {
      consultas.push(phoneNumberId);
      return filas;
    },
  };
}

/** Repositorio que simula una caída de infraestructura. */
const repoCaido: TenantResolverRepository = {
  async findByPhoneNumberId() {
    throw new TenantResolverUnavailableError('PGRST000');
  },
};

async function fallaCon(
  phoneNumberId: string | null | undefined,
  filas: TenantConnectionRecord[],
): Promise<TenantResolutionError> {
  try {
    await resolveTenantByPhoneNumberId(phoneNumberId, { repository: repoCon(filas) });
  } catch (e) {
    if (e instanceof TenantResolutionError) return e;
    throw e;
  }
  throw new Error('se esperaba un TenantResolutionError y la resolución tuvo éxito');
}

/**
 * Comprobaciones EN TIEMPO DE COMPILACIÓN.
 *
 * Vitest transpila sin verificar tipos: convertir `phoneNumberId` en opcional o
 * quitarle el `| null` a `locationId` no rompería ni un solo test de runtime.
 * Estas dos líneas son lo que hace fallar a `tsc --noEmit` si alguien lo hace.
 */
type TodosObligatorios<T> = T extends Required<T> ? true : never;
/** Falla al compilar si CUALQUIER campo de TenantContext pasa a ser opcional. */
const CAMPOS_OBLIGATORIOS: TodosObligatorios<TenantContext> = true;
/** Falla al compilar si `locationId` deja de admitir null. */
const LOCATION_ADMITE_NULL: TenantContext['locationId'] = null;

describe('2C.1 — TenantContext', () => {
  it('los cuatro campos son obligatorios y locationId admite null (compile-time)', () => {
    expect(CAMPOS_OBLIGATORIOS).toBe(true);
    expect(LOCATION_ADMITE_NULL).toBeNull();
  });

  it('construye un contexto completo con los cuatro campos', () => {
    const ctx = buildTenantContext({
      tenantId: 'tenant-1',
      phoneNumberId: '123456789012345',
      locationId: 'loc-1',
      connectionId: 'conn-1',
    });
    expect(ctx).toEqual<TenantContext>({
      tenantId: 'tenant-1',
      phoneNumberId: '123456789012345',
      locationId: 'loc-1',
      connectionId: 'conn-1',
    });
  });

  /**
   * TypeScript no distingue `string` de `''`. Sin esta comprobación en tiempo
   * de ejecución, un `tenantId: ''` compilaría y acabaría escrito en las trece
   * columnas del dominio como dueño de filas reales.
   */
  it.each(['tenantId', 'phoneNumberId', 'connectionId'] as const)(
    '%s es obligatorio: cadena vacía lanza',
    (campo) => {
      const base = {
        tenantId: 'tenant-1',
        phoneNumberId: '123',
        locationId: null,
        connectionId: 'conn-1',
      };
      expect(() => buildTenantContext({ ...base, [campo]: '' })).toThrow(TenantContextError);
      expect(() => buildTenantContext({ ...base, [campo]: '   ' })).toThrow(TenantContextError);
    },
  );

  it('el error nombra el campo pero NUNCA su valor', () => {
    try {
      buildTenantContext({
        tenantId: '',
        phoneNumberId: '123456789012345',
        locationId: null,
        connectionId: 'conn-1',
      });
      throw new Error('debería haber lanzado');
    } catch (e) {
      expect(e).toBeInstanceOf(TenantContextError);
      expect((e as Error).message).toBe('tenant_context:missing_tenantId');
      expect((e as Error).message).not.toContain('123456789012345');
    }
  });

  /** La columna `whatsapp_connections.location_id` es nullable. */
  it('locationId acepta null y lo conserva', () => {
    const ctx = buildTenantContext({
      tenantId: 'tenant-1',
      phoneNumberId: '123',
      locationId: null,
      connectionId: 'conn-1',
    });
    expect(ctx.locationId).toBeNull();
  });

  it('locationId vacío se normaliza a null, no a cadena vacía', () => {
    expect(
      buildTenantContext({
        tenantId: 't',
        phoneNumberId: '1',
        locationId: '   ',
        connectionId: 'c',
      }).locationId,
    ).toBeNull();
  });
});

describe('2C.1 — entrada inválida: no se consulta la base', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['cadena vacía', ''],
    ['solo espacios', '   '],
    ['tabulador y salto', '\t\n'],
  ])('%s → invalid_phone_number_id', async (_nombre, valor) => {
    const error = await fallaCon(valor as string | null | undefined, [CONEXION_OK]);
    expect(error.code).toBe('invalid_phone_number_id');
  });

  /**
   * Importa que NO se consulte: una consulta con la cadena vacía podría acertar
   * el día que alguien cargue una conexión con el campo mal puesto.
   */
  it('con entrada inválida el repositorio no recibe ninguna consulta', async () => {
    const repo = repoCon([CONEXION_OK]);
    await expect(resolveTenantByPhoneNumberId('  ', { repository: repo })).rejects.toThrow(
      TenantResolutionError,
    );
    expect(repo.consultas).toEqual([]);
  });
});

describe('2C.1 — normalización del phone_number_id', () => {
  it('recorta los extremos antes de consultar', async () => {
    const repo = repoCon([CONEXION_OK]);
    await resolveTenantByPhoneNumberId('  123456789012345  ', { repository: repo });
    expect(repo.consultas).toEqual(['123456789012345']);
  });

  it('el contexto lleva el valor normalizado, no el crudo', async () => {
    const ctx = await resolveTenantByPhoneNumberId('  123456789012345  ', {
      repository: repoCon([CONEXION_OK]),
    });
    expect(ctx.phoneNumberId).toBe('123456789012345');
  });

  /**
   * `phone_number_id` es un identificador, no una cantidad. `Number()` perdería
   * los ceros a la izquierda y, con 15+ dígitos, precisión: dos formas
   * distintas de resolver el tenant equivocado.
   */
  it('conserva los ceros a la izquierda: no hay coerción numérica', async () => {
    const repo = repoCon([CONEXION_OK]);
    await resolveTenantByPhoneNumberId('000123456789012', { repository: repo });
    expect(repo.consultas).toEqual(['000123456789012']);
  });

  it('conserva la precisión de un id de 18 dígitos', async () => {
    const largo = '123456789012345678';
    const repo = repoCon([CONEXION_OK]);
    await resolveTenantByPhoneNumberId(largo, { repository: repo });
    expect(repo.consultas).toEqual([largo]);
    expect(repo.consultas[0]).not.toBe(String(Number(largo)));
  });

  it('no toca los caracteres interiores', async () => {
    const repo = repoCon([]);
    await expect(
      resolveTenantByPhoneNumberId('12 34', { repository: repo }),
    ).rejects.toThrow(TenantResolutionError);
    expect(repo.consultas).toEqual(['12 34']);
  });
});

describe('2C.1 — cardinalidad', () => {
  it('cero filas → unknown_channel', async () => {
    const error = await fallaCon('123', []);
    expect(error.code).toBe('unknown_channel');
  });

  /**
   * `uq_whatsapp_connections_phone_number_id` lo hace imposible mientras el
   * índice exista. Se comprueba igual: un índice se puede dejar caer, y elegir
   * una fila al azar escribiría el pedido en el restaurante equivocado.
   */
  it('dos filas → integrity_error, NUNCA la primera', async () => {
    const otra: TenantConnectionRecord = { ...CONEXION_OK, connectionId: 'conn-2', tenantId: 'tenant-2' };
    const error = await fallaCon('123', [CONEXION_OK, otra]);
    expect(error.code).toBe('integrity_error');
  });

  it('con dos filas no devuelve contexto de ninguna de las dos', async () => {
    const otra: TenantConnectionRecord = { ...CONEXION_OK, connectionId: 'conn-2', tenantId: 'tenant-2' };
    await expect(
      resolveTenantByPhoneNumberId('123', { repository: repoCon([CONEXION_OK, otra]) }),
    ).rejects.toThrow(TenantResolutionError);
  });

  it('exactamente una fila válida resuelve', async () => {
    const ctx = await resolveTenantByPhoneNumberId('123', { repository: repoCon([CONEXION_OK]) });
    expect(ctx.tenantId).toBe('tenant-1');
  });
});

describe('2C.1 — estado de la conexión', () => {
  it.each(['pending', 'disconnected', 'failed'])(
    'status=%s → connection_not_connected',
    async (estado) => {
      const error = await fallaCon('123', [{ ...CONEXION_OK, connectionStatus: estado }]);
      expect(error.code).toBe('connection_not_connected');
    },
  );

  it('solo connected puede resolver', async () => {
    const ctx = await resolveTenantByPhoneNumberId('123', {
      repository: repoCon([{ ...CONEXION_OK, connectionStatus: 'connected' }]),
    });
    expect(ctx.connectionId).toBe('conn-1');
  });

  /** «No existe» y «existe pero está desconectada» se arreglan distinto. */
  it('no se confunde con unknown_channel', async () => {
    const error = await fallaCon('123', [{ ...CONEXION_OK, connectionStatus: 'pending' }]);
    expect(error.code).not.toBe('unknown_channel');
  });

  it('un estado desconocido tampoco resuelve', async () => {
    const error = await fallaCon('123', [{ ...CONEXION_OK, connectionStatus: 'CONNECTED' }]);
    expect(error.code).toBe('connection_not_connected');
  });
});

describe('2C.1 — estado del tenant', () => {
  /**
   * Obligatorio AUNQUE la conexión siga `connected`: nadie va a acordarse de
   * desconectar los canales uno a uno al suspender un negocio.
   */
  it.each(['suspended', 'inactive', 'cancelled', ''])(
    'tenant status=%s → tenant_not_active pese a la conexión connected',
    async (estado) => {
      const error = await fallaCon('123', [
        { ...CONEXION_OK, connectionStatus: 'connected', tenantStatus: estado },
      ]);
      expect(error.code).toBe('tenant_not_active');
    },
  );

  it('solo active resuelve', async () => {
    const ctx = await resolveTenantByPhoneNumberId('123', {
      repository: repoCon([{ ...CONEXION_OK, tenantStatus: 'active' }]),
    });
    expect(ctx.tenantId).toBe('tenant-1');
  });

  it('la conexión se comprueba antes que el tenant', async () => {
    const error = await fallaCon('123', [
      { ...CONEXION_OK, connectionStatus: 'pending', tenantStatus: 'suspended' },
    ]);
    expect(error.code).toBe('connection_not_connected');
  });
});

describe('2C.1 — el contexto resultante', () => {
  it('lleva exactamente los cuatro campos, con los valores de la fila', async () => {
    const ctx = await resolveTenantByPhoneNumberId('123456789012345', {
      repository: repoCon([
        {
          connectionId: 'conn-abc',
          tenantId: 'tenant-xyz',
          locationId: 'loc-def',
          connectionStatus: 'connected',
          tenantStatus: 'active',
        },
      ]),
    });
    expect(ctx).toEqual<TenantContext>({
      tenantId: 'tenant-xyz',
      phoneNumberId: '123456789012345',
      locationId: 'loc-def',
      connectionId: 'conn-abc',
    });
    expect(Object.keys(ctx).sort()).toEqual([
      'connectionId',
      'locationId',
      'phoneNumberId',
      'tenantId',
    ]);
  });

  it('conserva locationId null sin inventar sede', async () => {
    const ctx = await resolveTenantByPhoneNumberId('123', {
      repository: repoCon([{ ...CONEXION_OK, locationId: null }]),
    });
    expect(ctx.locationId).toBeNull();
  });

  /** El canal del contexto es el que se usará para responder. */
  it('phoneNumberId es el consultado, no el de la fila', async () => {
    const ctx = await resolveTenantByPhoneNumberId('999888777666555', {
      repository: repoCon([CONEXION_OK]),
    });
    expect(ctx.phoneNumberId).toBe('999888777666555');
  });

  it('una fila con tenantId vacío no produce contexto', async () => {
    await expect(
      resolveTenantByPhoneNumberId('123', {
        repository: repoCon([{ ...CONEXION_OK, tenantId: '' }]),
      }),
    ).rejects.toThrow(TenantContextError);
  });
});

describe('2C.1 — CERO fallback', () => {
  /**
   * El corazón de la fase. Ninguna entrada sin canal válido puede terminar en
   * un contexto, venga de donde venga.
   */
  it('un canal desconocido NUNCA devuelve un tenant', async () => {
    await expect(
      resolveTenantByPhoneNumberId('canal-que-no-existe', { repository: repoCon([]) }),
    ).rejects.toThrow(TenantResolutionError);
  });

  it('sin canal NUNCA devuelve un tenant, aunque el repositorio tenga filas', async () => {
    await expect(
      resolveTenantByPhoneNumberId(null, { repository: repoCon([CONEXION_OK]) }),
    ).rejects.toThrow(TenantResolutionError);
  });

  /**
   * Auditoría del FUENTE, no del comportamiento: comprueba que ni siquiera
   * existe el código que haría un fallback. Un test de comportamiento solo
   * cubre los casos que se le ocurrieron a quien lo escribió.
   */
  const fuenteResolver = readFileSync(
    fileURLToPath(new URL('./resolver.ts', import.meta.url)),
    'utf8',
  );
  const fuenteContexto = readFileSync(
    fileURLToPath(new URL('./context.ts', import.meta.url)),
    'utf8',
  );
  /** Sin comentarios: se audita el código, no la documentación. */
  const codigo = (fuenteResolver + fuenteContexto)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');

  it.each([
    ['la-fija', /la-fija/i],
    ['KAPSO_PHONE_NUMBER_ID', /KAPSO_PHONE_NUMBER_ID/],
    ['process.env', /process\s*\.\s*env/],
    ['getServerEnv', /getServerEnv/],
    ['customer_phone', /customer_phone|customerPhone/],
    ['slug', /\bslug\b/],
    ['tenant por defecto', /default[_A-Za-z]*[Tt]enant|fallback[_A-Za-z]*[Tt]enant/],
    ['limit(1)', /\.limit\(\s*1\s*\)/],
    ['first()', /\.first\(\)/],
    ['maybeSingle', /maybeSingle/],
    ['coerción numérica', /Number\s*\(|parseInt\s*\(/],
  ])('el código del resolver no contiene %s', (_nombre, patron) => {
    expect(codigo).not.toMatch(patron);
  });

  it('la firma no admite ningún parámetro de fallback', () => {
    for (const prohibido of [
      'fallbackTenantId',
      'defaultTenant',
      'envPhoneNumberId',
      'customerPhone',
      'tenantSlug',
    ]) {
      expect(codigo).not.toContain(prohibido);
    }
  });

  /** Módulo puro: no puede leer la base ni el entorno por su cuenta. */
  it('el resolver no importa Supabase ni el entorno', () => {
    expect(fuenteResolver).not.toContain('@/lib/supabase/server');
    expect(fuenteResolver).not.toContain('@/lib/env/env');
    expect(fuenteResolver).not.toContain('@supabase/supabase-js');
  });
});

describe('2C.1 — modelo de error', () => {
  it('declara los seis códigos', () => {
    expect([...TENANT_RESOLUTION_ERROR_CODES]).toEqual([
      'invalid_phone_number_id',
      'unknown_channel',
      'connection_not_connected',
      'tenant_not_active',
      'integrity_error',
      'resolver_unavailable',
    ]);
  });

  it.each([
    'invalid_phone_number_id',
    'unknown_channel',
    'connection_not_connected',
    'tenant_not_active',
    'integrity_error',
  ] as const)('%s es TERMINAL', (code) => {
    expect(isRetryableTenantResolution(code)).toBe(false);
  });

  it('resolver_unavailable es REINTENTABLE', () => {
    expect(isRetryableTenantResolution('resolver_unavailable')).toBe(true);
  });

  /** `integrity_error` requiere una persona, no un bucle de reintentos. */
  it('integrity_error no se reintenta solo', () => {
    expect(isRetryableTenantResolution('integrity_error')).toBe(false);
  });

  it('los errores terminales llevan retryable=false y los de infra true', async () => {
    const terminal = await fallaCon('123', []);
    expect(terminal.retryable).toBe(false);
    const infra = new TenantResolverUnavailableError();
    expect(infra.retryable).toBe(true);
    expect(infra.code).toBe('resolver_unavailable');
  });

  /**
   * `processClaimedEvent` guarda `error.message` en
   * `webhook_events.error_message`. Lo que se lanza aquí se PERSISTE.
   */
  it('el message es solo el código con prefijo: no filtra el canal', async () => {
    const error = await fallaCon('123456789012345', []);
    expect(error.message).toBe('tenant_resolution:unknown_channel');
    expect(error.message).not.toContain('123456789012345');
  });

  it('el canal queda accesible en la propiedad, para diagnosticar', async () => {
    const error = await fallaCon('123456789012345', []);
    expect(error.phoneNumberId).toBe('123456789012345');
  });

  it('sin canal, phoneNumberId del error es null', async () => {
    const error = await fallaCon(null, []);
    expect(error.phoneNumberId).toBeNull();
  });

  it('todos los mensajes llevan el prefijo tenant_resolution:', async () => {
    for (const filas of [
      [] as TenantConnectionRecord[],
      [CONEXION_OK, { ...CONEXION_OK, connectionId: 'c2' }],
      [{ ...CONEXION_OK, connectionStatus: 'pending' }],
      [{ ...CONEXION_OK, tenantStatus: 'suspended' }],
    ]) {
      const error = await fallaCon('123', filas);
      expect(error.message).toMatch(/^tenant_resolution:/);
    }
  });

  /** Un fallo de infraestructura NO puede disfrazarse de canal desconocido. */
  it('la caída del repositorio se propaga como reintentable', async () => {
    await expect(
      resolveTenantByPhoneNumberId('123', { repository: repoCaido }),
    ).rejects.toBeInstanceOf(TenantResolverUnavailableError);
  });

  it('la caída del repositorio NO se convierte en unknown_channel', async () => {
    await expect(
      resolveTenantByPhoneNumberId('123', { repository: repoCaido }),
    ).rejects.not.toBeInstanceOf(TenantResolutionError);
  });

  it('el detalle del proveedor es un código corto, no su mensaje', () => {
    expect(new TenantResolverUnavailableError('PGRST301').message).toBe(
      'tenant_resolution:resolver_unavailable:PGRST301',
    );
    expect(new TenantResolverUnavailableError().message).toBe(
      'tenant_resolution:resolver_unavailable',
    );
  });
});
