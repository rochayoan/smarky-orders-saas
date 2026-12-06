import 'server-only';
import { cookies } from 'next/headers';
import { createClient } from '@supabase/supabase-js';
import { getServerEnv } from '@/lib/env/env';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { readMetaCloudConfig } from '@/lib/channel/providers/meta-cloud/config';
import { getMetaTemplateService, sendViaMetaCloud } from '@/lib/channel-runtime/meta-cloud';
import type { TemplateDraft } from '@/lib/channel/templates';
import {
  authorizeConsoleSession,
  loginWithPassword,
  type ConsoleAccess,
  type ConsoleLoginOutcome,
  type PasswordSignIn,
} from './access';
import { createConsoleRepository, type ConsoleDb, type ConsoleRepository } from './repository';
import { sendFromConsole, type ConsoleSendInput, type ConsoleSendResult } from './service';
import {
  composerTemplatesFor,
  createTenantTemplate,
  listTenantTemplates,
  tenantTemplateStatus,
  type ComposerTemplatesResult,
  type CreateTemplateResult,
  type TemplateStatusResult,
  type TenantTemplatesResult,
} from './templates';
import {
  CONSOLE_COOKIE,
  CONSOLE_SESSION_TTL_MS,
  MIN_CONSOLE_SECRET_LENGTH,
  createConsoleSessionToken,
} from './session-token';

/**
 * Cableado de RUNTIME de la consola: cookies, Supabase y entorno.
 *
 * La consola EXISTE solo si el canal Meta está encendido
 * (`META_CLOUD_ENABLED=true`) y hay `CHANNEL_CONSOLE_SESSION_SECRET`. En
 * Production no hay `META_*`: las páginas responden 404 y las acciones
 * rechazan, sin tocar la base.
 */

type ConsoleConfig = { readonly enabled: false } | { readonly enabled: true; readonly secret: string };

export function getConsoleConfig(): ConsoleConfig {
  let env;
  try {
    env = getServerEnv();
  } catch {
    return { enabled: false };
  }
  let meta;
  try {
    meta = readMetaCloudConfig(env);
  } catch {
    // Meta encendido a medias: la consola no se abre sobre un canal roto.
    return { enabled: false };
  }
  const secret = env.CHANNEL_CONSOLE_SESSION_SECRET ?? '';
  if (!meta.enabled || secret.length < MIN_CONSOLE_SECRET_LENGTH) return { enabled: false };
  return { enabled: true, secret };
}

function repo(): ConsoleRepository {
  // El query builder de Supabase cumple la forma mínima que usa el
  // repositorio; el tipo exacto de supabase-js es más ancho que la interfaz.
  return createConsoleRepository(getSupabaseAdmin() as unknown as ConsoleDb);
}

/** Acceso de la petición actual. Fail-closed. */
export async function getConsoleAccess(): Promise<ConsoleAccess> {
  const config = getConsoleConfig();
  if (!config.enabled) return { ok: false, reason: 'no_session' };
  const store = await cookies();
  return authorizeConsoleSession(store.get(CONSOLE_COOKIE)?.value ?? null, {
    secret: config.secret,
    nowMs: Date.now(),
    repo: repo(),
  });
}

/**
 * Supabase Auth con un cliente DESECHABLE por intento. Nunca con el cliente
 * admin compartido: un `signIn` sobre él cambiaría la identidad con la que
 * hace todas las consultas el resto del proceso.
 */
const signInConSupabase: PasswordSignIn = async (email, password) => {
  const env = getServerEnv();
  const client = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error) {
    // 400 = credenciales inválidas; cualquier otra cosa es el servicio.
    if (error.status === 400) return null;
    throw new Error('auth_unavailable');
  }
  const userId = data.user?.id ?? null;
  // La sesión de Supabase no se usa: la consola tiene la suya. Se revoca.
  await client.auth.signOut().catch(() => undefined);
  return userId ? { userId } : null;
};

export async function consoleLogin(email: string, password: string): Promise<ConsoleLoginOutcome> {
  const config = getConsoleConfig();
  if (!config.enabled) return { ok: false, reason: 'unavailable' };
  const r = await loginWithPassword(email, password, { signIn: signInConSupabase, repo: repo() });
  if (!r.ok) return r;
  const store = await cookies();
  store.set(CONSOLE_COOKIE, createConsoleSessionToken(r, config.secret, Date.now()), {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/conversaciones',
    maxAge: Math.floor(CONSOLE_SESSION_TTL_MS / 1000),
  });
  return r;
}

export async function consoleLogout(): Promise<void> {
  const store = await cookies();
  store.set(CONSOLE_COOKIE, '', {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/conversaciones',
    maxAge: 0,
  });
}

export async function listConsoleConversations(tenantId: string) {
  return repo().listConversations(tenantId);
}

export async function getConsoleThread(tenantId: string, conversationId: string) {
  return repo().getThread(tenantId, conversationId);
}

export async function sendConsoleMessage(tenantId: string, input: ConsoleSendInput): Promise<ConsoleSendResult> {
  return sendFromConsole(tenantId, input, {
    repo: repo(),
    send: sendViaMetaCloud,
    templates: getMetaTemplateService(),
    nowMs: Date.now(),
  });
}

/** Reloj de la petición. Fuera de los componentes para que el render sea puro. */
export function consoleNowMs(): number {
  return Date.now();
}

// ── Plantillas (F6) ──────────────────────────────────────────────────────────

const templateDeps = () => ({ repo: repo(), templates: getMetaTemplateService() });

export async function listConsoleTemplates(tenantId: string, fresh: boolean): Promise<TenantTemplatesResult> {
  return listTenantTemplates(tenantId, { fresh }, templateDeps());
}

export async function getComposerTemplates(tenantId: string, connectionId: string): Promise<ComposerTemplatesResult> {
  return composerTemplatesFor(tenantId, connectionId, templateDeps());
}

export async function getConsoleTemplateStatus(
  tenantId: string,
  name: string,
  language: string,
): Promise<TemplateStatusResult> {
  return tenantTemplateStatus(tenantId, name, language, templateDeps());
}

export async function createConsoleTemplate(
  access: { tenantId: string; role: string },
  draft: TemplateDraft,
): Promise<CreateTemplateResult> {
  return createTenantTemplate(access, draft, templateDeps());
}
