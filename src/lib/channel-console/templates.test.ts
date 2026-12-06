import { describe, it, expect } from 'vitest';
import { createConsoleRepository } from './repository';
import {
  composerTemplatesFor,
  createTenantTemplate,
  listTenantTemplates,
  resolveTenantAccount,
  tenantTemplateStatus,
} from './templates';
import { CONN_A, CONN_B, T_A, T_B, WABA_A, WABA_B, createFakeDb, tablasBase, type Tablas } from './__fixtures__/fake-db';
import { createFakeTemplateService, PEDIDO_LISTO } from './__fixtures__/fake-templates';

function preparar(mutar?: (t: Tablas) => void, failOn?: string) {
  const t = tablasBase();
  mutar?.(t);
  const repo = createConsoleRepository(createFakeDb(t, { failOn }).db);
  const plantillas = createFakeTemplateService({ [WABA_A]: [PEDIDO_LISTO], [WABA_B]: [{ ...PEDIDO_LISTO, name: 'de_b' }] });
  return { deps: { repo, templates: plantillas.svc }, plantillas, repo };
}

const BORRADOR = { name: 'gracias', language: 'es', category: 'UTILITY', body: 'Gracias.', bodyExamples: [], quickReplies: [] };

describe('plantillas por tenant — la WABA sale de la sesión', () => {
  it('cada tenant ve SOLO las plantillas de su WABA', async () => {
    const a = preparar();
    const r = await listTenantTemplates(T_A, {}, a.deps);
    expect(r.ok && r.templates.map((x) => x.name)).toEqual(['pedido_listo']);
    expect(a.plantillas.cuentas.map((c) => [c.tenantId, c.wabaId])).toEqual([[T_A, WABA_A]]);

    const b = preparar();
    const rb = await listTenantTemplates(T_B, {}, b.deps);
    expect(rb.ok && rb.templates.map((x) => x.name)).toEqual(['de_b']);
  });

  it('sin conexión Meta, o con varias WABA, no se elige una en silencio', async () => {
    const sin = preparar((t) => {
      t.whatsapp_connections = t.whatsapp_connections.filter((c) => c.tenant_id !== T_A);
    });
    expect(await resolveTenantAccount(sin.repo, T_A)).toEqual({ ok: false, reason: 'no_connection' });
    const varias = preparar((t) => {
      t.whatsapp_connections.push({ ...t.whatsapp_connections[0], id: 'c0000000-0000-4000-8000-0000000000a2', waba_id: '555' });
    });
    expect(await listTenantTemplates(T_A, {}, varias.deps)).toEqual({ ok: false, reason: 'multiple_wabas' });
    expect(varias.plantillas.cuentas).toHaveLength(0);
  });

  it('base caída → unavailable', async () => {
    const { deps } = preparar(undefined, 'whatsapp_connections');
    expect(await listTenantTemplates(T_A, {}, deps)).toEqual({ ok: false, reason: 'unavailable' });
  });
});

describe('compositor', () => {
  it('solo aprobadas y enviables, con sus variables etiquetadas', async () => {
    const { deps } = preparar();
    expect(await composerTemplatesFor(T_A, CONN_A, deps)).toEqual({
      ok: true,
      templates: [
        {
          name: 'pedido_listo',
          language: 'es',
          category: 'UTILITY',
          header: null,
          body: 'Hola {{1}}, tu pedido {{2}} está listo.',
          footer: null,
          slots: [
            { key: 'body:1', label: 'Cuerpo · {{1}}', kind: 'text', maxLength: 1024 },
            { key: 'body:2', label: 'Cuerpo · {{2}}', kind: 'text', maxLength: 1024 },
          ],
        },
      ],
    });
  });

  it('la conexión de OTRO tenant no sirve para pedir plantillas', async () => {
    const { deps, plantillas } = preparar();
    expect(await composerTemplatesFor(T_A, CONN_B, deps)).toEqual({ ok: false, reason: 'no_connection' });
    expect(plantillas.cuentas).toHaveLength(0);
  });
});

describe('estado y creación', () => {
  it('el estado se consulta SIN caché y dentro de la WABA del tenant', async () => {
    const { deps, plantillas } = preparar();
    expect(await tenantTemplateStatus(T_A, 'pedido_listo', 'es', deps)).toEqual({
      ok: true,
      status: 'APPROVED',
      rejectedReason: null,
      qualityScore: null,
    });
    expect(plantillas.svc.find).toHaveBeenCalledWith(plantillas.cuentas[0], 'pedido_listo', 'es', { fresh: true });
    expect(plantillas.cuentas[0].wabaId).toBe(WABA_A);
    // La plantilla de B no existe para A.
    expect(await tenantTemplateStatus(T_A, 'de_b', 'es', deps)).toEqual({ ok: false, reason: 'not_found' });
  });

  it('filtros con formato inválido no llegan a Meta', async () => {
    const { deps, plantillas } = preparar();
    expect(await tenantTemplateStatus(T_A, 'a&b', 'es', deps)).toEqual({ ok: false, reason: 'invalid_request' });
    expect(plantillas.cuentas).toHaveLength(0);
  });

  it('solo owner crea; staff ni siquiera resuelve la cuenta', async () => {
    const { deps, plantillas } = preparar();
    expect(await createTenantTemplate({ tenantId: T_B, role: 'staff' }, BORRADOR, deps)).toEqual({ ok: false, reason: 'forbidden' });
    expect(plantillas.cuentas).toHaveLength(0);
    expect(await createTenantTemplate({ tenantId: T_A, role: 'owner' }, BORRADOR, deps)).toEqual({ ok: true, status: 'PENDING' });
    expect(plantillas.cuentas[0].wabaId).toBe(WABA_A);
  });
});
