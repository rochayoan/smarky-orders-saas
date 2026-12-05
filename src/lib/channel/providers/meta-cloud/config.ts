/**
 * CONFIGURACIÓN de WhatsApp Cloud API directa (Meta) — fail-closed.
 *
 * Módulo PURO: recibe el entorno ya validado (`getServerEnv()`), no lee
 * `process.env`.
 *
 * ── Apagado salvo que se encienda EXPLÍCITAMENTE ────────────────────────────
 *
 * Solo la cadena exacta `META_CLOUD_ENABLED=true` enciende el módulo. Ausente,
 * vacía, `TRUE`, `1`, `yes`: apagado. Production no define ninguna variable
 * `META_*`, así que en Production este módulo está apagado por construcción,
 * aunque su código viaje en el mismo build.
 *
 * Encendido pero mal configurado NO es «apagado»: es un error explícito que
 * nombra las variables (nunca sus valores). Un sandbox encendido a medias que
 * se comportara como apagado escondería el fallo hasta el día del App Review.
 *
 * ── Lo que NO es configurable ───────────────────────────────────────────────
 *
 * El HOST de la Graph API. Igual que el de OpenAI en `env.ts`: si fuera una
 * variable, un valor mal puesto enviaría el Bearer del System User a un host
 * arbitrario. Solo la VERSIÓN es configurable, y con formato cerrado.
 *
 * El token de envío tampoco está aquí: es por conexión, y se resuelve con
 * `credential_ref` (ver `../../credentials.ts`).
 */

import type { ServerEnv } from '@/lib/env/env';
import { Secret } from '../../secret';

export const META_GRAPH_HOST = 'https://graph.facebook.com';

/** `v24.0`, `v25.1`… Ni rutas, ni hosts, ni espacios. */
export const GRAPH_API_VERSION_PATTERN = /^v[1-9][0-9]\.[0-9]$/;

/** Longitud mínima del verify token: lo genera quien configura, no Meta. */
export const MIN_VERIFY_TOKEN_LENGTH = 24;

/** Longitud mínima razonable del app secret (Meta entrega 32 hex). */
export const MIN_APP_SECRET_LENGTH = 16;

export type MetaCloudEnv = Partial<
  Pick<
    ServerEnv,
    'META_CLOUD_ENABLED' | 'META_APP_SECRET' | 'META_WEBHOOK_VERIFY_TOKEN' | 'META_GRAPH_API_VERSION'
  >
>;

export type MetaCloudConfig =
  | { readonly enabled: false }
  | {
      readonly enabled: true;
      readonly appSecret: Secret;
      readonly verifyToken: Secret;
      readonly graphApiVersion: string;
      /** `https://graph.facebook.com/v24.0` — sin barra final. */
      readonly graphBaseUrl: string;
    };

export class MetaCloudConfigError extends Error {
  readonly code = 'meta_cloud_misconfigured';
  /** Nombres de variables con problema. Nunca valores. */
  readonly variables: readonly string[];

  constructor(variables: readonly string[]) {
    super(`meta_cloud: configuración inválida o incompleta en ${variables.join(', ')}`);
    this.name = 'MetaCloudConfigError';
    this.variables = variables;
  }
}

function presente(valor: string | undefined): valor is string {
  return typeof valor === 'string' && valor.trim() !== '';
}

/**
 * Lee la configuración. Apagado → `{ enabled: false }`. Encendido y completo →
 * la configuración. Encendido e incompleto → `MetaCloudConfigError`.
 */
export function readMetaCloudConfig(env: MetaCloudEnv): MetaCloudConfig {
  if (env.META_CLOUD_ENABLED !== 'true') return { enabled: false };

  const malas: string[] = [];

  const appSecret = env.META_APP_SECRET;
  if (!presente(appSecret) || appSecret.trim().length < MIN_APP_SECRET_LENGTH) {
    malas.push('META_APP_SECRET');
  }

  const verifyToken = env.META_WEBHOOK_VERIFY_TOKEN;
  if (!presente(verifyToken) || verifyToken.trim().length < MIN_VERIFY_TOKEN_LENGTH) {
    malas.push('META_WEBHOOK_VERIFY_TOKEN');
  }

  const version = env.META_GRAPH_API_VERSION;
  if (!presente(version) || !GRAPH_API_VERSION_PATTERN.test(version)) {
    malas.push('META_GRAPH_API_VERSION');
  }

  // Las tres comprobaciones de presencia repiten lo ya validado arriba, pero
  // estrechan los tipos sin aserciones `!`.
  if (malas.length > 0 || !presente(appSecret) || !presente(verifyToken) || !presente(version)) {
    throw new MetaCloudConfigError(malas);
  }

  return {
    enabled: true,
    appSecret: new Secret(appSecret.trim()),
    verifyToken: new Secret(verifyToken.trim()),
    graphApiVersion: version,
    graphBaseUrl: `${META_GRAPH_HOST}/${version}`,
  };
}
