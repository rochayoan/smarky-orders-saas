/**
 * PLANTILLAS desde la consola — autorización por tenant sobre el servicio del
 * canal. Módulo PURO: repositorio y servicio inyectados.
 *
 * ── De la sesión a la WABA ──────────────────────────────────────────────────
 *
 * El cliente nunca nombra una WABA ni una conexión. La WABA sale de las
 * conexiones Meta CONECTADAS del tenant de la sesión (`listMetaConnections`,
 * filtrada por `tenant_id`). Si el tenant tuviera conexiones en dos WABA
 * distintas, elegir una en silencio podría mostrar o crear plantillas en la
 * cuenta equivocada: se rechaza (`multiple_wabas`) hasta que haya un selector.
 *
 * ── Roles ───────────────────────────────────────────────────────────────────
 *
 * Ver y usar plantillas: owner y staff. CREAR: solo owner (0027: owner
 * «configura el negocio (… WhatsApp)», staff «opera»).
 */

import type { TemplateAccount, TemplateFailure, TemplateService } from '@/lib/channel/template-service';
import { templateShape, type DraftError, type TemplateDefinition, type TemplateDraft, type TemplateSlot } from '@/lib/channel/templates';
import { ConsoleRepositoryError, type ConsoleRepository, type MetaConnection } from './repository';

export type AccountResolution =
  | { readonly ok: true; readonly account: TemplateAccount; readonly connections: readonly MetaConnection[] }
  | { readonly ok: false; readonly reason: 'no_connection' | 'multiple_wabas' | 'unavailable' };

function cuenta(tenantId: string, c: MetaConnection): TemplateAccount {
  return { tenantId, wabaId: c.wabaId, credentialRef: c.credentialRef };
}

/** La única WABA del tenant (página de plantillas). */
export async function resolveTenantAccount(repo: ConsoleRepository, tenantId: string): Promise<AccountResolution> {
  let conns: MetaConnection[];
  try {
    conns = await repo.listMetaConnections(tenantId);
  } catch (error) {
    if (error instanceof ConsoleRepositoryError) return { ok: false, reason: 'unavailable' };
    throw error;
  }
  if (conns.length === 0) return { ok: false, reason: 'no_connection' };
  if (new Set(conns.map((c) => c.wabaId)).size > 1) return { ok: false, reason: 'multiple_wabas' };
  return { ok: true, account: cuenta(tenantId, conns[0]), connections: conns };
}

/** La WABA de UNA conexión del tenant (envío desde una conversación). */
export async function accountForConnection(
  repo: ConsoleRepository,
  tenantId: string,
  connectionId: string,
): Promise<{ ok: true; account: TemplateAccount } | { ok: false; reason: 'no_connection' | 'unavailable' }> {
  try {
    const c = (await repo.listMetaConnections(tenantId)).find((x) => x.id === connectionId);
    return c ? { ok: true, account: cuenta(tenantId, c) } : { ok: false, reason: 'no_connection' };
  } catch (error) {
    if (error instanceof ConsoleRepositoryError) return { ok: false, reason: 'unavailable' };
    throw error;
  }
}

// ── Vistas ───────────────────────────────────────────────────────────────────

export interface TemplateRow extends TemplateDefinition {
  readonly sendable: boolean;
  readonly unsupportedReason: string | null;
}

export interface ComposerSlot {
  readonly key: string;
  readonly label: string;
  readonly kind: TemplateSlot['kind'];
  readonly maxLength: number;
}

/** Lo que el compositor necesita de una plantilla aprobada. Serializable. */
export interface ComposerTemplate {
  readonly name: string;
  readonly language: string;
  readonly category: string;
  readonly header: string | null;
  readonly body: string;
  readonly footer: string | null;
  readonly slots: readonly ComposerSlot[];
}

function etiquetaSlot(s: TemplateSlot): string {
  if (s.component === 'button') return `Botón ${Number(s.name) + 1} · final de la URL`;
  return `${s.component === 'header' ? 'Cabecera' : 'Cuerpo'} · {{${s.name}}}`;
}

export function toTemplateRows(defs: readonly TemplateDefinition[]): TemplateRow[] {
  return [...defs]
    .sort((a, b) => a.name.localeCompare(b.name) || a.language.localeCompare(b.language))
    .map((d) => {
      const s = templateShape(d);
      return { ...d, sendable: s.sendable, unsupportedReason: s.sendable ? null : s.reason };
    });
}

/** Solo APROBADAS y enviables desde aquí. */
export function toComposerTemplates(defs: readonly TemplateDefinition[]): ComposerTemplate[] {
  return toTemplateRows(defs).flatMap((d) => {
    if (d.status !== 'APPROVED' || !d.body) return [];
    const s = templateShape(d);
    if (!s.sendable) return [];
    return [
      {
        name: d.name,
        language: d.language,
        category: d.category,
        header: d.header?.text ?? null,
        body: d.body,
        footer: d.footer,
        slots: s.slots.map((x) => ({ key: x.key, label: etiquetaSlot(x), kind: x.kind, maxLength: x.maxLength })),
      },
    ];
  });
}

// ── Operaciones ──────────────────────────────────────────────────────────────

export interface ConsoleTemplateDeps {
  readonly repo: ConsoleRepository;
  readonly templates: TemplateService;
}

type FalloCuenta = { readonly ok: false; readonly reason: 'no_connection' | 'multiple_wabas' | 'unavailable' };
type FalloServicio = {
  readonly ok: false;
  readonly reason: 'credential_unavailable' | 'provider_rejected' | 'unavailable';
  readonly message?: string | null;
};

function deServicio(f: TemplateFailure): FalloServicio {
  if (f.error === 'provider_rejected') return { ok: false, reason: 'provider_rejected', message: f.message };
  return { ok: false, reason: f.error };
}

export type TenantTemplatesResult =
  | { readonly ok: true; readonly templates: readonly TemplateRow[]; readonly truncated: boolean; readonly fetchedAtMs: number }
  | FalloCuenta
  | FalloServicio;

export async function listTenantTemplates(
  tenantId: string,
  options: { readonly fresh?: boolean },
  deps: ConsoleTemplateDeps,
): Promise<TenantTemplatesResult> {
  const a = await resolveTenantAccount(deps.repo, tenantId);
  if (!a.ok) return a;
  const r = await deps.templates.list(a.account, { fresh: options.fresh });
  if (!r.ok) return deServicio(r);
  return { ok: true, templates: toTemplateRows(r.templates), truncated: r.truncated, fetchedAtMs: r.fetchedAtMs };
}

export type ComposerTemplatesResult =
  | { readonly ok: true; readonly templates: readonly ComposerTemplate[] }
  | { readonly ok: false; readonly reason: string };

/** Plantillas aprobadas de la WABA de la conexión de una conversación. */
export async function composerTemplatesFor(
  tenantId: string,
  connectionId: string,
  deps: ConsoleTemplateDeps,
): Promise<ComposerTemplatesResult> {
  const a = await accountForConnection(deps.repo, tenantId, connectionId);
  if (!a.ok) return a;
  const r = await deps.templates.list(a.account);
  if (!r.ok) return { ok: false, reason: r.error };
  return { ok: true, templates: toComposerTemplates(r.templates) };
}

export type TemplateStatusResult =
  | {
      readonly ok: true;
      readonly status: string;
      readonly rejectedReason: string | null;
      readonly qualityScore: string | null;
    }
  | { readonly ok: false; readonly reason: 'not_found' | 'invalid_request' }
  | FalloCuenta
  | FalloServicio;

/** Estado ACTUAL en Meta (sin caché), buscado DENTRO de la WABA del tenant. */
export async function tenantTemplateStatus(
  tenantId: string,
  name: string,
  language: string,
  deps: ConsoleTemplateDeps,
): Promise<TemplateStatusResult> {
  if (!/^[a-z0-9_]{1,512}$/.test(name) || !/^[a-z]{2,3}(_[A-Z]{2})?$/.test(language)) {
    return { ok: false, reason: 'invalid_request' };
  }
  const a = await resolveTenantAccount(deps.repo, tenantId);
  if (!a.ok) return a;
  const r = await deps.templates.find(a.account, name, language, { fresh: true });
  if (!r.ok) return deServicio(r);
  if (!r.template) return { ok: false, reason: 'not_found' };
  return { ok: true, status: r.template.status, rejectedReason: r.template.rejectedReason, qualityScore: r.template.qualityScore };
}

export type CreateTemplateResult =
  | { readonly ok: true; readonly status: string }
  | { readonly ok: false; readonly reason: 'forbidden' }
  | { readonly ok: false; readonly reason: 'invalid_draft'; readonly errors: readonly DraftError[] }
  | { readonly ok: false; readonly reason: 'outcome_unknown' }
  | FalloCuenta
  | FalloServicio;

export async function createTenantTemplate(
  access: { readonly tenantId: string; readonly role: string },
  draft: TemplateDraft,
  deps: ConsoleTemplateDeps,
): Promise<CreateTemplateResult> {
  // Antes de tocar nada: staff no crea plantillas.
  if (access.role !== 'owner') return { ok: false, reason: 'forbidden' };
  const a = await resolveTenantAccount(deps.repo, access.tenantId);
  if (!a.ok) return a;
  const r = await deps.templates.create(a.account, draft);
  if (r.ok) return { ok: true, status: r.status };
  if (r.error === 'invalid_draft') return { ok: false, reason: 'invalid_draft', errors: r.errors };
  if (r.error === 'outcome_unknown') return { ok: false, reason: 'outcome_unknown' };
  return deServicio(r);
}
