import { describe, it, expect, vi } from 'vitest';
import type { MetaTemplatesApi, TemplatesPage } from './providers/meta-cloud/templates-api';
import { createMemoryTemplateCache, createTemplateService, MAX_TEMPLATE_PAGES, type TemplateAccount } from './template-service';
import type { TemplateDraft } from './templates';

const T_A = '11111111-1111-4111-8111-111111111111';
const T_B = '22222222-2222-4222-8222-222222222222';
const CUENTA: TemplateAccount = { tenantId: T_A, wabaId: '102030405060', credentialRef: 'env:META_SYSTEM_USER_TOKEN' };
const CREDS = { META_SYSTEM_USER_TOKEN: 'EAAG-token-de-prueba' };

const cruda = (name: string, status = 'APPROVED', id = String(1000 + name.length)) => ({
  id,
  name,
  language: 'es',
  status,
  category: 'UTILITY',
  components: [{ type: 'BODY', text: 'Hola.' }],
});

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function preparar(paginas: TemplatesPage[], create?: MetaTemplatesApi['create']) {
  let ahora = 1_000_000;
  let llamadas = 0;
  const listPage = vi.fn<MetaTemplatesApi['listPage']>(async (): Promise<TemplatesPage> => paginas[Math.min(llamadas++, paginas.length - 1)]);
  const api: MetaTemplatesApi = {
    listPage,
    create: create ?? vi.fn(async () => ({ ok: true as const, id: '9', status: 'PENDING', category: 'UTILITY' })),
  };
  const svc = createTemplateService({ api, credentials: CREDS, cache: createMemoryTemplateCache(), nowMs: () => ahora, logger });
  return { svc, listPage, api, avanzar: (ms: number) => (ahora += ms) };
}

const pagina = (items: unknown[], after: string | null = null): TemplatesPage => ({ ok: true, items, after });

describe('servicio de plantillas — listar', () => {
  it('lee, normaliza y cachea por tenant + WABA', async () => {
    const { svc, listPage, avanzar } = preparar([pagina([cruda('a'), { basura: true }])]);
    const r = await svc.list(CUENTA);
    expect(r.ok && r.templates.map((t) => t.name)).toEqual(['a']);
    await svc.list(CUENTA);
    expect(listPage).toHaveBeenCalledTimes(1);
    // Otro tenant con la misma WABA NO comparte la entrada.
    await svc.list({ ...CUENTA, tenantId: T_B });
    expect(listPage).toHaveBeenCalledTimes(2);
    avanzar(61_000);
    await svc.list(CUENTA);
    expect(listPage).toHaveBeenCalledTimes(3);
  });

  it('`fresh` ignora la caché', async () => {
    const { svc, listPage } = preparar([pagina([])]);
    await svc.list(CUENTA);
    await svc.list(CUENTA, { fresh: true });
    expect(listPage).toHaveBeenCalledTimes(2);
  });

  it('pagina con el cursor y corta en MAX_TEMPLATE_PAGES', async () => {
    const { svc, listPage } = preparar([pagina([cruda('a')], 'c1')]);
    const r = await svc.list(CUENTA);
    expect(listPage).toHaveBeenCalledTimes(MAX_TEMPLATE_PAGES);
    expect(listPage.mock.calls[1][2]).toEqual({ after: 'c1' });
    expect(r.ok && r.truncated).toBe(true);
  });

  it('credencial fuera de la lista blanca o ausente: no sale nada a Meta', async () => {
    const { svc, listPage } = preparar([pagina([])]);
    expect(await svc.list({ ...CUENTA, credentialRef: 'env:KAPSO_WEBHOOK_SECRET' })).toEqual({
      ok: false,
      error: 'credential_unavailable',
      detail: 'not_allowlisted',
    });
    expect(await svc.list({ ...CUENTA, credentialRef: null })).toMatchObject({ error: 'credential_unavailable' });
    expect(listPage).not.toHaveBeenCalled();
  });

  it('errores de Meta: rechazo con mensaje, caída como no disponible; no se cachean', async () => {
    const rechazo = preparar([{ ok: false, outcome: 'rejected', status: 403, code: '200', subcode: null, userMessage: 'Sin permiso' }]);
    expect(await rechazo.svc.list(CUENTA)).toEqual({ ok: false, error: 'provider_rejected', detail: '200', message: 'Sin permiso' });
    const caida = preparar([{ ok: false, outcome: 'unavailable', cause: 'timeout' }, pagina([])]);
    expect(await caida.svc.list(CUENTA)).toEqual({ ok: false, error: 'unavailable', detail: 'timeout' });
    expect((await caida.svc.list(CUENTA)).ok).toBe(true);
  });
});

describe('servicio de plantillas — consultar', () => {
  it('desde la caché si está; nombre E idioma exactos', async () => {
    const { svc, listPage } = preparar([pagina([cruda('pedido'), cruda('pedido_listo')])]);
    const r = await svc.find(CUENTA, 'pedido', 'es');
    expect(r.ok && r.template?.name).toBe('pedido');
    expect(await svc.find(CUENTA, 'pedido', 'en')).toEqual({ ok: true, template: null });
    expect(listPage).toHaveBeenCalledTimes(1);
  });

  it('`fresh` consulta Meta filtrando por nombre DENTRO de la WABA', async () => {
    const { svc, listPage } = preparar([pagina([cruda('pedido_listo', 'REJECTED'), cruda('pedido_listo_2')])]);
    const r = await svc.find(CUENTA, 'pedido_listo', 'es', { fresh: true });
    expect(r.ok && r.template?.status).toBe('REJECTED');
    expect(listPage.mock.calls[0][0]).toBe(CUENTA.wabaId);
    expect(listPage.mock.calls[0][2]).toEqual({ name: 'pedido_listo', language: 'es', after: null });
  });
});

describe('servicio de plantillas — crear', () => {
  const BORRADOR: TemplateDraft = {
    name: 'gracias',
    language: 'es',
    category: 'UTILITY',
    body: 'Gracias por tu compra.',
    bodyExamples: [],
    quickReplies: [],
  };

  it('un borrador inválido no llega a Meta', async () => {
    const { svc, api } = preparar([pagina([])]);
    const r = await svc.create(CUENTA, { ...BORRADOR, name: 'Mal Nombre' });
    expect(r).toMatchObject({ ok: false, error: 'invalid_draft' });
    expect(api.create).not.toHaveBeenCalled();
  });

  it('creada → invalida la caché de esa WABA', async () => {
    const { svc, listPage } = preparar([pagina([])]);
    await svc.list(CUENTA);
    expect(await svc.create(CUENTA, BORRADOR)).toEqual({ ok: true, id: '9', status: 'PENDING' });
    await svc.list(CUENTA);
    expect(listPage).toHaveBeenCalledTimes(2);
  });

  it('timeout → outcome_unknown (puede existir) y caché invalidada; 4xx → rechazo con el mensaje de Meta', async () => {
    const desconocido = preparar([pagina([])], vi.fn(async () => ({ ok: false as const, outcome: 'unknown' as const, cause: 'timeout' })));
    await desconocido.svc.list(CUENTA);
    expect(await desconocido.svc.create(CUENTA, BORRADOR)).toEqual({ ok: false, error: 'outcome_unknown', detail: 'timeout' });
    await desconocido.svc.list(CUENTA);
    expect(desconocido.listPage).toHaveBeenCalledTimes(2);

    const rechazo = preparar(
      [pagina([])],
      vi.fn(async () => ({ ok: false as const, outcome: 'rejected' as const, status: 400, code: '100', subcode: '2388023', userMessage: 'Ya existe' })),
    );
    expect(await rechazo.svc.create(CUENTA, BORRADOR)).toEqual({ ok: false, error: 'provider_rejected', detail: '100', message: 'Ya existe' });
  });

  it('los logs no llevan el mensaje de Meta ni el contenido', async () => {
    logger.warn.mockClear();
    const { svc } = preparar(
      [pagina([])],
      vi.fn(async () => ({ ok: false as const, outcome: 'rejected' as const, status: 400, code: '100', subcode: null, userMessage: 'Texto privado' })),
    );
    await svc.create(CUENTA, BORRADOR);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(/Texto privado|Gracias por tu compra|EAAG/);
  });
});
