/**
 * SERVICIO DE PLANTILLAS — listar, consultar estado y crear, por WABA.
 *
 * Módulo PURO: API, credenciales, caché, reloj y logger inyectados.
 *
 * ── Quién pide qué ──────────────────────────────────────────────────────────
 *
 * Este servicio NO autoriza: recibe una `TemplateAccount` que el llamador ya
 * resolvió DENTRO del tenant autenticado (la consola la saca de
 * `whatsapp_connections` filtrando por `tenant_id`). La caché se indexa por
 * tenant **y** WABA: dos negocios nunca comparten una entrada.
 *
 * ── Fuente de verdad ────────────────────────────────────────────────────────
 *
 * La Graph API. No hay tabla de plantillas: el listado se cachea unos segundos
 * para no llamar a Meta en cada refresco de la bandeja, y la consulta de estado
 * (`fresh`) siempre va a Meta. Crear invalida la caché de esa WABA.
 */

import type { ServerEnv } from '@/lib/env/env';
import { resolveCredential, type EnvCredentialName } from './credentials';
import type { ChannelLogger } from './logger';
import type { MetaTemplatesApi } from './providers/meta-cloud/templates-api';
import { parseTemplate, validateTemplateDraft, type DraftError, type TemplateDefinition, type TemplateDraft } from './templates';

export const TEMPLATE_CACHE_TTL_MS = 60_000;
export const MAX_TEMPLATE_PAGES = 5;

/** La WABA de un tenant, ya autorizada por el llamador. */
export interface TemplateAccount {
  readonly tenantId: string;
  readonly wabaId: string;
  readonly credentialRef: string | null;
}

export interface TemplateCache {
  get(key: string): { readonly atMs: number; readonly templates: readonly TemplateDefinition[]; readonly truncated: boolean } | undefined;
  set(key: string, value: { atMs: number; templates: readonly TemplateDefinition[]; truncated: boolean }): void;
  delete(key: string): void;
}

export type TemplateFailure =
  | { readonly ok: false; readonly error: 'credential_unavailable'; readonly detail: string }
  | { readonly ok: false; readonly error: 'provider_rejected'; readonly detail: string | null; readonly message: string | null }
  | { readonly ok: false; readonly error: 'unavailable'; readonly detail: string };

export type TemplateListOutcome =
  | {
      readonly ok: true;
      readonly templates: readonly TemplateDefinition[];
      /** Había más páginas de las que se leen: la lista está cortada. */
      readonly truncated: boolean;
      readonly fetchedAtMs: number;
    }
  | TemplateFailure;

export type TemplateFindOutcome = { readonly ok: true; readonly template: TemplateDefinition | null } | TemplateFailure;

export type TemplateCreateOutcome =
  | { readonly ok: true; readonly id: string; readonly status: string }
  | { readonly ok: false; readonly error: 'invalid_draft'; readonly errors: readonly DraftError[] }
  /** Timeout/5xx al crear: puede existir. Mirar la lista antes de repetir. */
  | { readonly ok: false; readonly error: 'outcome_unknown'; readonly detail: string }
  | TemplateFailure;

export interface TemplateServiceDeps {
  readonly api: MetaTemplatesApi;
  readonly credentials: Partial<Pick<ServerEnv, EnvCredentialName>>;
  readonly cache: TemplateCache;
  readonly nowMs: () => number;
  readonly logger: ChannelLogger;
  readonly ttlMs?: number;
}

export interface TemplateService {
  list(account: TemplateAccount, options?: { readonly fresh?: boolean }): Promise<TemplateListOutcome>;
  find(
    account: TemplateAccount,
    name: string,
    language: string,
    options?: { readonly fresh?: boolean },
  ): Promise<TemplateFindOutcome>;
  create(account: TemplateAccount, draft: TemplateDraft): Promise<TemplateCreateOutcome>;
}

const clave = (a: TemplateAccount) => `${a.tenantId}:${a.wabaId}`;

export function createMemoryTemplateCache(): TemplateCache {
  const m = new Map<string, { atMs: number; templates: readonly TemplateDefinition[]; truncated: boolean }>();
  return {
    get: (k) => m.get(k),
    set: (k, v) => {
      // Tope duro: la caché no crece sin límite en un proceso largo.
      if (m.size >= 200 && !m.has(k)) m.delete(m.keys().next().value as string);
      m.set(k, v);
    },
    delete: (k) => m.delete(k),
  };
}

export function createTemplateService(deps: TemplateServiceDeps): TemplateService {
  const ttl = deps.ttlMs ?? TEMPLATE_CACHE_TTL_MS;

  function credencial(account: TemplateAccount) {
    const r = resolveCredential(account.credentialRef, deps.credentials);
    if (!r.ok) {
      deps.logger.warn('channel_templates.credential_unavailable', { reason: r.reason });
      return { ok: false as const, error: 'credential_unavailable' as const, detail: r.reason };
    }
    return r;
  }

  async function leerTodas(
    account: TemplateAccount,
    query: { name?: string; language?: string },
  ): Promise<{ ok: true; templates: TemplateDefinition[]; truncated: boolean } | TemplateFailure> {
    const c = credencial(account);
    if (!c.ok) return c;
    const templates: TemplateDefinition[] = [];
    let after: string | null = null;
    for (let pagina = 0; pagina < MAX_TEMPLATE_PAGES; pagina++) {
      const r = await deps.api.listPage(account.wabaId, c.secret, { ...query, after });
      if (!r.ok) {
        deps.logger.warn('channel_templates.list_failed', {
          outcome: r.outcome,
          status: r.status,
          ...(r.outcome === 'rejected' ? { code: r.code } : { cause: r.cause }),
        });
        return r.outcome === 'rejected'
          ? { ok: false, error: 'provider_rejected', detail: r.code, message: r.userMessage }
          : { ok: false, error: 'unavailable', detail: r.cause };
      }
      for (const item of r.items) {
        const t = parseTemplate(item);
        if (t) templates.push(t);
      }
      after = r.after;
      if (!after) return { ok: true, templates, truncated: false };
    }
    return { ok: true, templates, truncated: true };
  }

  async function list(account: TemplateAccount, options: { readonly fresh?: boolean } = {}): Promise<TemplateListOutcome> {
      const ahora = deps.nowMs();
      const enCache = deps.cache.get(clave(account));
      if (!options.fresh && enCache && ahora - enCache.atMs < ttl) {
        return { ok: true, templates: enCache.templates, truncated: enCache.truncated, fetchedAtMs: enCache.atMs };
      }
      const r = await leerTodas(account, {});
      if (!r.ok) return r;
      deps.cache.set(clave(account), { atMs: ahora, templates: r.templates, truncated: r.truncated });
      return { ok: true, templates: r.templates, truncated: r.truncated, fetchedAtMs: ahora };
  }

  return {
    list,

    async find(account, name, language, options = {}) {
      if (!options.fresh) {
        const l = await list(account);
        if (!l.ok) return l;
        const t = l.templates.find((x) => x.name === name && x.language === language) ?? null;
        // Una lista cortada puede no contener la plantilla: se busca en Meta.
        if (t || !l.truncated) return { ok: true, template: t };
      }
      const r = await leerTodas(account, { name, language });
      if (!r.ok) return r;
      // El filtro `name` de Meta es «contiene»: se exige igualdad exacta.
      return { ok: true, template: r.templates.find((x) => x.name === name && x.language === language) ?? null };
    },

    async create(account, draft) {
      const v = validateTemplateDraft(draft);
      if (!v.ok) return { ok: false, error: 'invalid_draft', errors: v.errors };
      const c = credencial(account);
      if (!c.ok) return c;
      const r = await deps.api.create(account.wabaId, c.secret, v.payload);
      // Creada o quizá creada: la próxima lista tiene que ir a Meta.
      if (r.ok || r.outcome === 'unknown') deps.cache.delete(clave(account));
      if (r.ok) {
        deps.logger.info('channel_templates.created', { status: r.status });
        return { ok: true, id: r.id, status: r.status };
      }
      if (r.outcome === 'unknown') {
        deps.logger.warn('channel_templates.create_unknown', { cause: r.cause, status: r.status });
        return { ok: false, error: 'outcome_unknown', detail: r.cause };
      }
      deps.logger.warn('channel_templates.create_rejected', { status: r.status, code: r.code, subcode: r.subcode });
      return { ok: false, error: 'provider_rejected', detail: r.code, message: r.userMessage };
    },
  };
}
