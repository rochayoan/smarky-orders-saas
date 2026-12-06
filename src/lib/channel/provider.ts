/**
 * CONTRATO DE PROVEEDOR — lo que cada proveedor de WhatsApp tiene que cumplir.
 *
 * Solo TIPOS. Implementaciones: F3 (recibir, `providers/meta-cloud/inbound.ts`),
 * F4 (enviar) del plan de Meta Cloud API, y en 2C.P2 la de Kapso.
 *
 * ── El orden de una entrada, que este contrato fija ──────────────────────────
 *
 *   1. verifyWebhook(rawBody, headers)   firma sobre los BYTES del cuerpo, antes
 *                                        de decodificar o interpretar uno solo
 *   2. parseWebhook(json)                sobre del proveedor → eventos internos
 *   3. resolver de 2C.1                  event.phoneNumberId → TenantContext
 *                                        (y el provider de la conexión tiene
 *                                        que ser el de este adaptador)
 *   4. motor                             solo ve ChannelEvent + TenantContext
 *
 * Por eso `verifyWebhook` y `parseWebhook` NO reciben tenant: todavía no se
 * sabe de quién es el evento, y no se puede saber hasta haberlo autenticado.
 * Y por eso `send` SÍ lo recibe, y obligatorio: no hay envío sin dueño ni
 * número por defecto (ver `TenantContext.phoneNumberId`).
 */

import type { TenantContext } from '@/lib/tenant/context';
import type { DeliveryStatus, MessageType, WhatsAppProviderId } from './providers';
import type { Secret } from './secret';

// ── Entrada ──────────────────────────────────────────────────────────────────

export type WebhookHeaders = Readonly<Record<string, string | null | undefined>>;

export type WebhookVerification =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: 'missing_signature' | 'malformed_signature' | 'invalid_signature';
    };

/** Un mensaje entrante, ya normalizado. */
export interface InboundMessageEvent {
  readonly kind: 'message';
  /** Canal por el que llegó: la clave del resolver de tenant. */
  readonly phoneNumberId: string;
  /** WAMID: la clave de deduplicación. */
  readonly providerMessageId: string;
  readonly contactWaId: string;
  readonly contactName: string | null;
  readonly messageType: MessageType;
  readonly body: string | null;
  readonly timestamp: Date;
  /** El mensaje tal como lo entregó el proveedor, para diagnóstico. */
  readonly payload: Readonly<Record<string, unknown>>;
}

/** Cambio de estado de un mensaje SALIENTE. */
export interface DeliveryStatusEvent {
  readonly kind: 'status';
  readonly phoneNumberId: string;
  readonly providerMessageId: string;
  readonly status: DeliveryStatus;
  readonly timestamp: Date;
  readonly error: { readonly code: string; readonly title: string | null } | null;
}

/** Cambio de estado de una plantilla (aprobada, rechazada, pausada…). */
export interface TemplateStatusEvent {
  readonly kind: 'template_status';
  readonly wabaId: string;
  readonly templateName: string;
  readonly language: string | null;
  readonly status: string;
  readonly reason: string | null;
}

export type ChannelEvent = InboundMessageEvent | DeliveryStatusEvent | TemplateStatusEvent;

/**
 * Un elemento del sobre que no se pudo normalizar (sin WAMID, remitente con
 * formato imposible…). Se descarta ESE elemento, no el sobre entero: un
 * mensaje raro no puede tumbar los demás del mismo lote.
 *
 * `reason` es un código corto. Nunca lleva datos del payload.
 */
export interface RejectedWebhookItem {
  readonly reason: string;
}

export type WebhookParseResult =
  | {
      readonly ok: true;
      readonly events: readonly ChannelEvent[];
      readonly rejected: readonly RejectedWebhookItem[];
    }
  | { readonly ok: false; readonly reason: string };

// ── Salida ───────────────────────────────────────────────────────────────────

export type OutboundMessage =
  | { readonly kind: 'text'; readonly to: string; readonly body: string }
  | {
      readonly kind: 'template';
      readonly to: string;
      readonly name: string;
      readonly language: string;
      /** Componentes con variables, en el formato de la Graph API. */
      readonly components?: readonly Readonly<Record<string, unknown>>[];
      /**
       * Texto final ya sustituido, SOLO para el historial (`whatsapp_messages.body`).
       * Nunca se envía al proveedor: lo que llega al cliente lo arma Meta con
       * la plantilla aprobada y los componentes.
       */
      readonly preview?: string;
    };

/** Todo lo que un envío necesita, y nada que pueda caer a un valor del entorno. */
export interface SendTarget {
  readonly context: TenantContext;
  readonly credential: Secret;
}

/**
 * Desenlace de un envío. La distinción que importa es SI SALIÓ:
 *
 *   ok          el proveedor lo aceptó y dio su id (WAMID)
 *   rejected    el proveedor dijo que NO, de forma definitiva (4xx). No salió.
 *   unknown     no se sabe: timeout, red, 5xx, respuesta ilegible. PUEDE haber
 *               salido. Reenviar podría duplicarlo en el teléfono del cliente,
 *               así que NUNCA se reintenta solo.
 */
export type SendResult =
  | { readonly ok: true; readonly providerMessageId: string }
  | {
      readonly ok: false;
      readonly outcome: 'rejected';
      /** HTTP; 0 si el envío ni se intentó (petición inválida). */
      readonly status: number;
      /** Código de error del proveedor, si lo dio. Nunca el cuerpo entero. */
      readonly providerErrorCode: string | null;
      /** Título corto del error, acotado. Se guarda; no se registra en logs. */
      readonly providerErrorTitle: string | null;
    }
  | {
      readonly ok: false;
      readonly outcome: 'unknown';
      readonly cause: 'timeout' | 'network_error' | 'server_error' | 'invalid_response';
      readonly status?: number;
    };

// ── El contrato ──────────────────────────────────────────────────────────────

/**
 * La mitad que RECIBE. Separada de la que envía para que el webhook no tenga
 * en la mano nada capaz de hacer red: verificar y normalizar son funciones
 * puras sobre lo que ya llegó.
 */
export interface WhatsAppInboundProvider {
  readonly id: WhatsAppProviderId;
  /** `rawBody` son los BYTES recibidos: la firma se calcula sobre ellos. */
  verifyWebhook(rawBody: Uint8Array, headers: WebhookHeaders): WebhookVerification;
  parseWebhook(body: unknown): WebhookParseResult;
}

/** La mitad que ENVÍA (F4). */
export interface WhatsAppOutboundProvider {
  readonly id: WhatsAppProviderId;
  send(target: SendTarget, message: OutboundMessage): Promise<SendResult>;
}

export interface WhatsAppProvider extends WhatsAppInboundProvider, WhatsAppOutboundProvider {}
