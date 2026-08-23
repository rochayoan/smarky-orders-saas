import 'server-only';
import { getServerEnv } from '@/lib/env/env';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { log } from '@/lib/log';
import { readPaymentProofStorageConfig } from '@/lib/storage/config';
import { putPaymentProof } from '@/lib/storage/payment-proof-storage';
import type { ProvenanceMessage } from '@/lib/kapso/channel/provenance';
import { getKapsoClient } from '@/lib/kapso/client';
import { createAgentStore } from '@/lib/agent/memory/repository';
import { getConversationPauseState, isPauseActive } from '@/lib/agent/control/pause-gate';
import {
  PAYMENT_ACCEPTED_NOTICE_TEXT,
  sendPaymentAcceptedNotice,
  type AcceptedNoticeMemoryPort,
  type AcceptedNoticeOutcome,
  type AcceptedNoticeSendPort,
} from './accepted-notice';
import {
  PAYMENT_REJECTED_NOTICE_TEXT,
  sendPaymentRejectedNotice,
  type RejectedNoticeMemoryPort,
  type RejectedNoticeOutcome,
  type RejectedNoticeSendPort,
} from './rejected-notice';
import {
  PAYMENT_PROOF_ACK_TEXT,
  sendPaymentProofAck,
  type AckMemoryPort,
  type AckPausePort,
  type AckSendPort,
  type PaymentProofAckOutcome,
} from './ack';
import {
  PAYMENT_PROOF_NOTICE_TEXT,
  sendPaymentProofLateNotice,
  type LateNoticeMemoryPort,
  type LateNoticeOutcome,
  type LateNoticeSendPort,
  type PaymentProofNoticeKind,
} from './late-notice';
import { createSupabasePaymentProofRepository } from './repository';
import { downloadPaymentProofMedia } from './media';
import {
  capturePaymentProof,
  type IntakeOutcome,
  type PaymentProofDownloadPort,
  type PaymentProofStoragePort,
} from './intake';

/**
 * CABLEADO DEL INTAKE — server-only (Fase 6D.2F.5D.5).
 *
 * Une los puertos reales con la lógica de `intake.ts`, que no conoce Supabase,
 * ni R2, ni Kapso. Aquí no hay ninguna decisión de negocio: solo construcción.
 *
 * Como todo lo que se inyecta en el webhook, el puerto es OPCIONAL. Sin él, el
 * pipeline se comporta exactamente como antes de esta fase — ése es el
 * interruptor de apagado.
 */

export interface PaymentProofIntakePort {
  capture(message: ProvenanceMessage): Promise<IntakeOutcome>;
}

/** Adaptador del almacenamiento. Traduce el resultado tipado a lo que pide el intake. */
function storagePort(): PaymentProofStoragePort {
  return {
    isConfigured: () => readPaymentProofStorageConfig() !== null,
    async put(input) {
      const resultado = await putPaymentProof({
        proofId: input.proofId,
        createdAt: input.createdAt,
        mimeType: input.mimeType,
        bytes: input.bytes,
      });

      if (!resultado.ok) return { ok: false, error: resultado.error };

      return {
        ok: true,
        key: resultado.key,
        provider: resultado.provider,
        namespace: resultado.namespace,
        storedAt: resultado.storedAt,
        expiresAt: resultado.expiresAt,
      };
    },
  };
}

/** Adaptador de la descarga. La clave de Kapso se lee aquí, nunca en el dominio. */
function downloadPort(): PaymentProofDownloadPort {
  return {
    async download(input) {
      const apiKey = getServerEnv().KAPSO_API_KEY ?? null;
      const resultado = await downloadPaymentProofMedia({
        attachment: input.attachment,
        apiKey,
      });

      if (!resultado.ok) return { ok: false, error: resultado.error };
      return { ok: true, bytes: resultado.bytes, mimeType: resultado.mimeType };
    },
  };
}

export function createPaymentProofIntake(): PaymentProofIntakePort {
  const repository = createSupabasePaymentProofRepository(getSupabaseAdmin());
  const storage = storagePort();
  const download = downloadPort();

  return {
    async capture(message) {
      const outcome = await capturePaymentProof(message, {
        repository,
        storage,
        download,
        // Reloj OPERATIVO: solo decide si un claim sigue vivo. La asociación usa
        // el instante del proveedor y no pasa por aquí.
        clock: () => new Date(),
      });

      // Observabilidad sin nada que pueda filtrar: ni teléfono, ni WAMID, ni
      // URL, ni nombre de archivo. El `proof_id` es nuestro y no identifica a
      // nadie por sí solo.
      log.info('payment_proof_intake', {
        result: outcome.result,
        ...('proofId' in outcome ? { proof_id: outcome.proofId } : {}),
        ...('reason' in outcome ? { reason: outcome.reason } : {}),
        ...('errorCode' in outcome ? { error_code: outcome.errorCode } : {}),
      });

      return outcome;
    },
  };
}

/**
 * Puerto que consume el webhook para mandar el acuse (Fase 6D.2F.5D.8).
 *
 * Propio, como `PaymentProofIntakePort` y por el mismo motivo: colgarlo del
 * canal del agente ataría un mensaje de negocio al estado de la IA. Aquí ese
 * riesgo tiene una vuelta de tuerca — el acuse SÍ consulta la pausa, pero solo
 * para callarse; la captura, que es el dato que importa, ya ocurrió antes y no
 * consulta nada.
 */
export interface PaymentProofAckPort {
  sendReceipt(message: ProvenanceMessage): Promise<PaymentProofAckOutcome>;
}

/**
 * Lectura del takeover humano. Lanza si la consulta falla, y esa distinción es
 * el contrato: `sendPaymentProofAck` trata «no se pudo leer» distinto de «no
 * está pausada», y solo puede hacerlo si el error llega hasta él.
 */
function pausePort(): AckPausePort {
  const store = createAgentStore(getSupabaseAdmin());

  return {
    async isPaused(customerPhone) {
      const estado = await getConversationPauseState(customerPhone, store);
      // `isPauseActive` y no `state === 'paused'`: una pausa vencida ya no
      // retiene a nadie, y tratarla como activa nos callaría para siempre.
      return isPauseActive(estado, new Date().toISOString());
    },
  };
}

function ackSendPort(): AckSendPort {
  return {
    async send({ customerPhone, text, phoneNumberId }) {
      try {
        const res = await getKapsoClient().sendText(customerPhone, text, { phoneNumberId });
        return res.ok ? { ok: true, wamid: res.wamid } : { ok: false, wamid: null };
      } catch {
        // Sin `error.message`: podría traer detalle del cliente HTTP.
        return { ok: false, wamid: null };
      }
    },
  };
}

/**
 * Memoria conversacional del acuse, con `actor='automation'`.
 *
 * No lo generó un modelo, así que no es `ai`; y no lo escribió una persona, así
 * que no es `human`. Mismo patrón exacto que `createMenuAutomationMemory` de
 * 6D.2F.5A — sin refactor y sin columnas nuevas.
 *
 * Importa por una razón concreta: si el cliente escribe justo después, el
 * agente miraría el historial y vería dos mensajes suyos seguidos, como si en
 * medio no le hubiéramos contestado nada.
 */
function ackMemoryPort(): AckMemoryPort {
  const store = createAgentStore(getSupabaseAdmin());

  return {
    async record({ customerPhone, providerMessageId, phoneNumberId, sentAt }) {
      const conversation = await store.upsertConversation({
        customerPhone,
        providerConversationId: null,
        providerPhoneNumberId: phoneNumberId,
      });

      await store.insertMessage({
        agentConversationId: conversation.id,
        providerMessageId,
        providerConversationId: null,
        direction: 'outbound',
        role: 'assistant',
        actor: 'automation',
        content: PAYMENT_PROOF_ACK_TEXT,
        contentType: 'text',
        metadata: { action: 'payment_proof_ack' },
        messageTimestamp: sentAt,
      });
    },
  };
}

export function createPaymentProofAck(): PaymentProofAckPort {
  const pause = pausePort();
  const send = ackSendPort();
  const memory = ackMemoryPort();

  return {
    async sendReceipt(message) {
      const outcome = await sendPaymentProofAck(message, {
        pause,
        send,
        memory,
        clock: () => new Date(),
      });

      // Ni teléfono, ni WAMID, ni texto, ni cuerpo de la respuesta de Kapso.
      log.info('payment_proof_ack', { result: outcome });

      return outcome;
    },
  };
}

/**
 * Aviso al cliente tras confirmar el pago desde el panel (Fase 6D.2F.5D.9H).
 *
 * Sin puerto de pausa, a diferencia del acuse de recepción: detrás de esto hay
 * una persona que pulsó «Confirmar pago». Ver `accepted-notice.ts`.
 *
 * Sin `phoneNumberId`: no venimos de un evento entrante, así que no hay número
 * por el que «responder». El transporte cae a `KAPSO_PHONE_NUMBER_ID`, que es
 * su valor por defecto documentado y el número del negocio.
 */
export interface PaymentProofAcceptedNoticePort {
  notify(customerPhone: string): Promise<AcceptedNoticeOutcome>;
}

export function createPaymentProofAcceptedNotice(): PaymentProofAcceptedNoticePort {
  const store = createAgentStore(getSupabaseAdmin());

  const send: AcceptedNoticeSendPort = {
    async send({ customerPhone, text }) {
      const res = await getKapsoClient().sendText(customerPhone, text);
      return res.ok ? { ok: true, wamid: res.wamid } : { ok: false, wamid: null };
    },
  };

  const memory: AcceptedNoticeMemoryPort = {
    async record({ customerPhone, providerMessageId, sentAt }) {
      const conversation = await store.upsertConversation({
        customerPhone,
        providerConversationId: null,
        providerPhoneNumberId: null,
      });

      await store.insertMessage({
        agentConversationId: conversation.id,
        providerMessageId,
        providerConversationId: null,
        direction: 'outbound',
        role: 'assistant',
        actor: 'automation',
        content: PAYMENT_ACCEPTED_NOTICE_TEXT,
        contentType: 'text',
        metadata: { action: 'payment_proof_accepted' },
        messageTimestamp: sentAt,
      });
    },
  };

  return {
    async notify(customerPhone) {
      const outcome = await sendPaymentAcceptedNotice(customerPhone, {
        send,
        memory,
        clock: () => new Date(),
      });

      // Ni teléfono, ni WAMID, ni texto, ni cuerpo de la respuesta de Kapso.
      log.info('payment_proof_accepted_notice', { result: outcome });

      return outcome;
    },
  };
}

/**
 * Aviso al cliente tras RECHAZAR el pago desde el panel (Fase 6D.2F.5D.9K).
 *
 * Gemelo del de arriba y con las mismas dos ausencias deliberadas: sin puerto
 * de pausa —detrás hay una persona que pulsó «Rechazar»— y sin `phoneNumberId`,
 * porque no venimos de un evento entrante y el transporte cae a
 * `KAPSO_PHONE_NUMBER_ID`, el número del negocio.
 *
 * `action` propio en el historial: quien lea la conversación dentro de un mes
 * tiene que poder distinguir «le confirmamos el pago» de «le pedimos que
 * reenviara el comprobante». Son mensajes opuestos y el cliente actuó sobre uno
 * de los dos.
 */
export interface PaymentProofRejectedNoticePort {
  notify(customerPhone: string): Promise<RejectedNoticeOutcome>;
}

export function createPaymentProofRejectedNotice(): PaymentProofRejectedNoticePort {
  const store = createAgentStore(getSupabaseAdmin());

  const send: RejectedNoticeSendPort = {
    async send({ customerPhone, text }) {
      const res = await getKapsoClient().sendText(customerPhone, text);
      return res.ok ? { ok: true, wamid: res.wamid } : { ok: false, wamid: null };
    },
  };

  const memory: RejectedNoticeMemoryPort = {
    async record({ customerPhone, providerMessageId, sentAt }) {
      const conversation = await store.upsertConversation({
        customerPhone,
        providerConversationId: null,
        providerPhoneNumberId: null,
      });

      await store.insertMessage({
        agentConversationId: conversation.id,
        providerMessageId,
        providerConversationId: null,
        direction: 'outbound',
        role: 'assistant',
        actor: 'automation',
        content: PAYMENT_REJECTED_NOTICE_TEXT,
        contentType: 'text',
        metadata: { action: 'payment_proof_rejected' },
        messageTimestamp: sentAt,
      });
    },
  };

  return {
    async notify(customerPhone) {
      const outcome = await sendPaymentRejectedNotice(customerPhone, {
        send,
        memory,
        clock: () => new Date(),
      });

      // Ni teléfono, ni WAMID, ni texto, ni cuerpo de la respuesta de Kapso.
      log.info('payment_proof_rejected_notice', { result: outcome });

      return outcome;
    },
  };
}

/**
 * Aviso de pago fuera de plazo (Fase 6D.2F.5D.9J).
 *
 * Gemelo de `createPaymentProofAck` y no una variante suya: comparte los tres
 * puertos —pausa, envío y memoria— porque la situación es la misma (lo dispara
 * un mensaje del cliente y lo redacta el sistema), y cambia solo el texto y la
 * etiqueta con la que queda en el historial.
 *
 * Quién lo llama y cuándo lo decide `paymentProofReply`, no este archivo. Aquí
 * no hay ninguna regla de negocio: solo construcción.
 */
export interface PaymentProofLateNoticePort {
  sendLateNotice(
    message: ProvenanceMessage,
    kind: PaymentProofNoticeKind,
  ): Promise<LateNoticeOutcome>;
}

/**
 * Etiqueta con la que cada aviso queda en el historial.
 *
 * Separadas a propósito: quien lea la conversación dentro de un mes tiene que
 * poder distinguir «le dijimos que rehiciera el pedido» de «le dijimos que
 * esperara», porque son consejos opuestos y el cliente actuó sobre uno de los
 * dos.
 */
const NOTICE_ACTION: Readonly<Record<PaymentProofNoticeKind, string>> = Object.freeze({
  expired_target: 'payment_proof_late_notice',
  late_attempt: 'payment_proof_late_attempt_notice',
});

function lateNoticeSendPort(): LateNoticeSendPort {
  return {
    async send({ customerPhone, text, phoneNumberId }) {
      try {
        const res = await getKapsoClient().sendText(customerPhone, text, { phoneNumberId });
        return res.ok ? { ok: true, wamid: res.wamid } : { ok: false, wamid: null };
      } catch {
        // Sin `error.message`: podría traer detalle del cliente HTTP.
        return { ok: false, wamid: null };
      }
    },
  };
}

/**
 * Memoria del aviso tardío. `action` propio: quien lea el historial dentro de un
 * mes tiene que poder distinguir un acuse normal de un aviso de plazo vencido,
 * y compartir etiqueta los volvería indistinguibles justo en los casos que más
 * se van a revisar.
 */
function lateNoticeMemoryPort(): LateNoticeMemoryPort {
  const store = createAgentStore(getSupabaseAdmin());

  return {
    async record({ customerPhone, providerMessageId, phoneNumberId, sentAt, kind }) {
      const conversation = await store.upsertConversation({
        customerPhone,
        providerConversationId: null,
        providerPhoneNumberId: phoneNumberId,
      });

      await store.insertMessage({
        agentConversationId: conversation.id,
        providerMessageId,
        providerConversationId: null,
        direction: 'outbound',
        role: 'assistant',
        actor: 'automation',
        content: PAYMENT_PROOF_NOTICE_TEXT[kind],
        contentType: 'text',
        metadata: { action: NOTICE_ACTION[kind] },
        messageTimestamp: sentAt,
      });
    },
  };
}

export function createPaymentProofLateNotice(): PaymentProofLateNoticePort {
  const pause = pausePort();
  const send = lateNoticeSendPort();
  const memory = lateNoticeMemoryPort();

  return {
    async sendLateNotice(message, kind) {
      const outcome = await sendPaymentProofLateNotice(
        message,
        { pause, send, memory, clock: () => new Date() },
        kind,
      );

      // Ni teléfono, ni WAMID, ni texto, ni cuerpo de la respuesta de Kapso.
      log.info('payment_proof_late_notice', { result: outcome, kind });

      return outcome;
    },
  };
}
