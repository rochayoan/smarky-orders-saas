'use server';

import { redirect } from 'next/navigation';
import { refresh } from 'next/cache';
import type { ConsoleSendResult } from '@/lib/channel-console/service';
import type { CreateTemplateResult, TemplateStatusResult } from '@/lib/channel-console/templates';
import type { TemplateDraft } from '@/lib/channel/templates';
import {
  consoleLogin,
  consoleLogout,
  createConsoleTemplate,
  getConsoleAccess,
  getConsoleTemplateStatus,
  sendConsoleMessage,
} from '@/lib/channel-console/server';

/**
 * Acciones de la consola. Cada una es un punto de entrada POST público: TODAS
 * verifican la sesión por su cuenta (la comprobación del layout no las cubre)
 * y toman el tenant de la sesión, nunca del formulario.
 */

export type ConsoleLoginState = { error: string | null };

export async function consoleLoginAction(_prev: ConsoleLoginState, formData: FormData): Promise<ConsoleLoginState> {
  const r = await consoleLogin(String(formData.get('email') ?? ''), String(formData.get('password') ?? ''));
  if (!r.ok) {
    // Credenciales malas y usuario sin membresía se distinguen solo para
    // quien YA demostró la contraseña; el resto ve un mensaje genérico.
    return { error: r.reason === 'invalid_input' ? 'invalid_credentials' : r.reason };
  }
  redirect('/conversaciones');
}

export async function consoleLogoutAction(): Promise<void> {
  await consoleLogout();
  redirect('/conversaciones/login');
}

export type ConsoleSendState = { result: ConsoleSendResult | null; submittedRequestId: string | null };

export async function consoleSendAction(_prev: ConsoleSendState, formData: FormData): Promise<ConsoleSendState> {
  const access = await getConsoleAccess();
  const requestId = String(formData.get('clientRequestId') ?? '');
  if (!access.ok) {
    return { result: { ok: false, reason: 'unavailable', detail: 'unauthorized' }, submittedRequestId: requestId };
  }

  const result = await sendConsoleMessage(access.tenantId, {
    conversationId: String(formData.get('conversationId') ?? ''),
    clientRequestId: requestId,
    kind: String(formData.get('kind') ?? ''),
    body: String(formData.get('body') ?? ''),
    templateName: String(formData.get('templateName') ?? ''),
    templateLanguage: String(formData.get('templateLanguage') ?? ''),
    templateParams: variablesDePlantilla(formData),
    acknowledgeUnknown: formData.get('acknowledgeUnknown') === 'yes',
  });

  // El hilo se vuelve a leer con el mensaje nuevo y su estado.
  refresh();
  return { result, submittedRequestId: requestId };
}

/** Campos `tv:<clave>` del compositor → valores de variables (acotado). */
function variablesDePlantilla(formData: FormData): Record<string, string> {
  const out: Record<string, string> = {};
  let n = 0;
  for (const [k, v] of formData.entries()) {
    if (!k.startsWith('tv:') || typeof v !== 'string') continue;
    // Más de las que puede tener una plantilla: el servicio lo rechaza.
    if (++n > 60) break;
    out[k.slice(3)] = v;
  }
  return out;
}

// ── Plantillas (F6) ──────────────────────────────────────────────────────────

const campo = (formData: FormData, k: string): string => {
  const v = formData.get(k);
  return typeof v === 'string' ? v : '';
};

export type CreateTemplateState = { result: CreateTemplateResult | null };

export async function createTemplateAction(
  _prev: CreateTemplateState,
  formData: FormData,
): Promise<CreateTemplateState> {
  const access = await getConsoleAccess();
  if (!access.ok) return { result: { ok: false, reason: 'unavailable' } };

  const ejemplos: string[] = [];
  for (let i = 1; i <= 20; i++) {
    if (!formData.has(`bodyExample:${i}`)) break;
    ejemplos.push(campo(formData, `bodyExample:${i}`));
  }
  const draft: TemplateDraft = {
    name: campo(formData, 'name'),
    language: campo(formData, 'language'),
    category: campo(formData, 'category'),
    headerText: campo(formData, 'headerText'),
    headerExample: campo(formData, 'headerExample'),
    body: campo(formData, 'body'),
    bodyExamples: ejemplos,
    footer: campo(formData, 'footer'),
    quickReplies: [1, 2, 3].map((i) => campo(formData, `quickReply:${i}`)),
    urlButton: { text: campo(formData, 'urlText'), url: campo(formData, 'urlValue'), example: campo(formData, 'urlExample') },
  };

  // El rol sale de la sesión; `createConsoleTemplate` rechaza a staff.
  const result = await createConsoleTemplate({ tenantId: access.tenantId, role: access.role }, draft);
  if (result.ok) refresh();
  return { result };
}

export type TemplateStatusState = { result: TemplateStatusResult | null; key: string | null };

export async function templateStatusAction(
  _prev: TemplateStatusState,
  formData: FormData,
): Promise<TemplateStatusState> {
  const name = campo(formData, 'name');
  const language = campo(formData, 'language');
  const key = `${name}|${language}`;
  const access = await getConsoleAccess();
  if (!access.ok) return { result: { ok: false, reason: 'unavailable' }, key };
  return { result: await getConsoleTemplateStatus(access.tenantId, name, language), key };
}
