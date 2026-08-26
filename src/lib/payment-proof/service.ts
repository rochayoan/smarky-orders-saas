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
  memoryWriteBudgetMs,
  noticeSendBudgetMs,
} from './decision-budget';
import { createBudgetedNoticeClient } from './notice-store';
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
import { createTelegramMediaSender, TELEGRAM_MEDIA_TIMEOUT_MS } from '@/lib/alerts/telegram';
import type { TelegramInlineKeyboard } from '@/lib/alerts/telegram';
import { readCallbackConfig, type CallbackConfig } from '@/lib/telegram/callback-config';
import { initialKeyboard } from '@/lib/telegram/decision-flow';
import {
  createInvocationDeadline,
  orderSummaryTimeoutMs,
  readWithinBudget,
  type InvocationDeadline,
} from './notice-budget';
import {
  buildStaffProofMessage,
  deliverStaffNotice,
  staffNoticeKind,
  type StaffProofNoticePort,
  type StaffProofOrder,
} from './staff-notice';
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

/**
 * ¿Lleva botones este aviso? (Fase 6D.3.D) — PURA, sin entorno y sin red.
 *
 * ── Por qué `attemptId` y NO `kind === 'associated'` ────────────────────────
 *
 * Porque son cosas distintas y confundirlas quitaría botones a pagos que sí se
 * pueden decidir. Un comprobante que llega tarde pero identificado sale con
 * formato de revisión manual —`notifyLateAttempt` fuerza `manual_review`— y aun
 * así tiene un episodio real detrás. Lo que hace decidible a un aviso es que
 * exista el intento, no cómo se titule el mensaje.
 *
 * No abre ninguna consulta: `attemptId` ya viene en los hechos del intake.
 *
 * Devuelve `null` —y por tanto ningún botón— en cuanto falte cualquier cosa:
 * sin episodio, sin configuración completa, o con un `attemptId` que no sea un
 * UUID canónico. Nunca lanza: un aviso sin botones es infinitamente mejor que
 * una captura rota por un teclado.
 */
export function staffNoticeKeyboard(
  attemptId: string | null,
  config: CallbackConfig | null,
): TelegramInlineKeyboard | null {
  if (attemptId === null || config === null) return null;
  // El teclado y su firma salen de `decision-flow`, el mismo módulo que lee el
  // webhook. Un segundo formato o un segundo firmador aquí serían dos verdades
  // sobre lo que significa un botón.
  return initialKeyboard(attemptId, config.callbackSecret);
}

/**
 * Notificador del MOSTRADOR por Telegram (Fase 6D.2F.5D.9L.2) — server-only.
 *
 * `undefined` si faltan credenciales: en ese caso no se avisa a nadie, no se
 * hace fetch, y la captura se comporta EXACTAMENTE como antes de esta fase.
 *
 * ── Comparte transporte con las alertas técnicas, nada más ─────────────────
 *
 * Y por ahora también el destino: `TELEGRAM_CHAT_ID` es el mismo hasta que el
 * grupo del personal esté creado. Lo que NO comparte es la maquinaria de
 * alertas: ni las columnas `alert_*` de 0007, ni su backoff, ni su presupuesto
 * de un envío por tick. Un comprobante compitiendo por ese cupo llegaría tarde.
 *
 * ── La cadena de fallbacks, y por qué termina donde termina ────────────────
 *
 *   sin bytes                → texto, diciendo que el archivo no se adjuntó
 *   sendPhoto → permanent    → sendDocument   (Telegram rechazó ESE formato)
 *   sendDocument → permanent → texto
 *   timeout / transient / invalid → NADA MÁS
 *
 * La última regla es la que importa. Un timeout no significa que Telegram no
 * recibiera el archivo: significa que no sabemos si lo recibió. Mandar un
 * segundo mensaje «por si acaso» convertiría una incertidumbre en un duplicado
 * seguro, y este aviso existe justamente para que el mostrador confíe en que
 * cada mensaje es un comprobante distinto.
 */
export function createStaffProofNotice(): StaffProofNoticePort | undefined {
  let env: ReturnType<typeof getServerEnv>;
  try {
    env = getServerEnv();
  } catch {
    // Entorno incompleto: no es motivo para tocar la captura.
    return undefined;
  }
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return undefined;

  // Una sola vez, al construir el puerto: `readCallbackConfig` es pura y no
  // toca red, pero validar cinco variables por cada comprobante sería trabajo
  // repetido para un resultado que no puede cambiar dentro de la invocación.
  //
  // `null` aquí NO impide avisar. Significa exactamente una cosa: el aviso sale
  // como salía antes de esta fase, sin botones. Por eso se lee aparte de las
  // dos credenciales de arriba, que sí son condición para avisar.
  const callbackConfig = readCallbackConfig(env);

  const sender = createTelegramMediaSender({
    botToken: env.TELEGRAM_BOT_TOKEN,
    chatId: env.TELEGRAM_CHAT_ID,
    timeoutMs: TELEGRAM_MEDIA_TIMEOUT_MS,
  });

  return {
    async notify({ facts, file, deadline }) {
      // ── Resumen del pedido, ACOTADO (5D.9L.2) ────────────────────────────
      //
      // Best-effort de verdad, y ahora también con techo. Si Supabase falla, si
      // tarda de más o si el comprobante no tiene pedido, el aviso SALE IGUAL
      // con el formato de revisión manual — que además es lo honesto: hay un
      // pago y no sabemos decir de qué pedido.
      //
      // Los tres desenlaces se distinguen en el log porque significan cosas
      // distintas para quien diagnostica: `skipped` es una decisión nuestra
      // sobre el presupuesto, `failed` es la base contestando mal o tarde.
      const resumen = await readWithinBudget<StaffProofOrder>(
        orderSummaryTimeoutMs(deadline),
        (signal) =>
          createSupabasePaymentProofRepository(getSupabaseAdmin()).readOrderSummary(facts.proofId, {
            signal,
          }),
      );

      const texto = buildStaffProofMessage(facts, resumen.value, Date.now());

      // El teclado se construye UNA vez, con datos que ya están en memoria: el
      // `attemptId` viene en los hechos y el secreto en la configuración leída
      // arriba. Cero consultas, cero descargas, cero escrituras.
      const teclado = staffNoticeKeyboard(facts.attemptId, callbackConfig);

      // La cadena de degradación vive en el módulo puro y está probada allí:
      // aquí solo se le da un transporte real y el mismo deadline, que ella
      // revalida antes de cada POST.
      const entrega = await deliverStaffNotice(
        sender,
        texto,
        file,
        facts.proofId,
        deadline,
        teclado ?? undefined,
      );

      // Observabilidad sin nada que pueda filtrar: ni teléfono, ni chat_id, ni
      // token, ni storage key, ni el texto, ni los bytes. El `proof_id` es
      // nuestro y no identifica a nadie por sí solo.
      log.info('payment_proof_staff_notice', {
        proof_id: facts.proofId,
        kind: staffNoticeKind(facts),
        order_summary: resumen.status,
        via: entrega.via,
        attempts: entrega.attempts,
        result: entrega.outcome.kind,
        // Un booleano, nunca el teclado ni el token. Es lo que permite ver en
        // producción si esta fase está inerte sin mirar las variables.
        buttons: teclado !== null,
      });
    },
  };
}

/**
 * Opciones del cableado del intake (Fase 6D.2F.5D.9L.2).
 *
 * `startedAt` lo pasa la RUTA, no este archivo, y siempre desde dentro de su
 * handler. Esa es la garantía de que el deadline es por invocación: un valor
 * fijado al cargar el módulo se congelaría en el arranque de la lambda, y en la
 * segunda invocación el aviso se vería vencido desde el primer milisegundo — se
 * apagaría solo, en silencio y para siempre.
 *
 * El default existe para que un llamador que no reserva presupuesto siga
 * funcionando; se evalúa AQUÍ, en la llamada a la fábrica, que las tres rutas
 * hacen dentro de su `POST`.
 */
export interface PaymentProofIntakeOptions {
  /** `Date.now()` tomado al empezar la invocación. */
  startedAt?: number;
  /** `maxDuration` de la ruta, en segundos. */
  maxDurationSeconds?: number;
  /** Solo pruebas: deadline ya construido. */
  deadline?: InvocationDeadline;
}

export function createPaymentProofIntake(
  options: PaymentProofIntakeOptions = {},
): PaymentProofIntakePort {
  const repository = createSupabasePaymentProofRepository(getSupabaseAdmin());
  const storage = storagePort();
  const download = downloadPort();
  const staffNotice = createStaffProofNotice();
  const deadline =
    options.deadline ??
    createInvocationDeadline(options.startedAt ?? Date.now(), options.maxDurationSeconds);

  return {
    async capture(message) {
      const outcome = await capturePaymentProof(message, {
        repository,
        storage,
        download,
        // Reloj OPERATIVO: solo decide si un claim sigue vivo. La asociación usa
        // el instante del proveedor y no pasa por aquí.
        clock: () => new Date(),
        // 5D.9L.2: techo de la invocación. Solo lo mira el aviso; la captura no
        // lo consulta nunca y un deadline vencido no cancela nada de lo de
        // arriba. Es el MISMO para todos los mensajes de esta invocación, que es
        // justamente lo que hace que un tick con varias filas no se pase.
        deadline,
        // 5D.9L.2: aviso al mostrador tras guardar el archivo. Best-effort por
        // contrato — no puede alterar el desenlace de arriba.
        staffNotice,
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
/**
 * El almacén de historial de un aviso (Fase 6D.3.E.1).
 *
 * SIN deadline —el panel— devuelve EXACTAMENTE el cliente de siempre: mismo
 * singleton, mismo comportamiento, mismo diff vacío. El presupuesto solo existe
 * cuando alguien lo pasa, y hoy solo lo pasa el webhook de Telegram.
 */
function noticeStore(deadline: InvocationDeadline | undefined) {
  return createAgentStore(
    deadline === undefined
      ? getSupabaseAdmin()
      : createBudgetedNoticeClient(() => memoryWriteBudgetMs(deadline)),
  );
}

/**
 * Manda el aviso al cliente, como MUCHO una vez.
 *
 * Sin deadline se llama igual que siempre. Con deadline, el techo es el menor
 * entre el de Kapso y lo que quede de invocación, y un `null` significa que NO
 * se inicia la petición: se devuelve el mismo desenlace observable que un envío
 * fallido —el grupo verá la advertencia ya diseñada— sin tocar la red.
 *
 * No hay reintento en ninguna rama. Kapso no ofrece clave de idempotencia, así
 * que repetir un envío ambiguo es arriesgar un segundo WhatsApp sobre dinero.
 */
async function enviarAviso(
  customerPhone: string,
  text: string,
  deadline: InvocationDeadline | undefined,
): Promise<{ ok: boolean; wamid: string | null }> {
  if (deadline !== undefined) {
    const techo = noticeSendBudgetMs(deadline);
    if (techo === null) return { ok: false, wamid: null };

    const conTecho = await getKapsoClient().sendText(customerPhone, text, {
      timeoutMs: techo,
    });
    return conTecho.ok ? { ok: true, wamid: conTecho.wamid } : { ok: false, wamid: null };
  }

  const res = await getKapsoClient().sendText(customerPhone, text);
  return res.ok ? { ok: true, wamid: res.wamid } : { ok: false, wamid: null };
}

/**
 * ¿Queda presupuesto para UNA escritura auxiliar más?
 *
 * Se pregunta antes de cada una, no una vez: lo que gastó la primera es lo que
 * ya no tiene la segunda. Sin deadline siempre hay presupuesto, que es el
 * comportamiento del panel.
 */
function hayPresupuestoDeMemoria(deadline: InvocationDeadline | undefined): boolean {
  return deadline === undefined || memoryWriteBudgetMs(deadline) !== null;
}

export interface PaymentProofAcceptedNoticePort {
  notify(customerPhone: string): Promise<AcceptedNoticeOutcome>;
}

export function createPaymentProofAcceptedNotice(
  deadline?: InvocationDeadline,
): PaymentProofAcceptedNoticePort {
  const store = noticeStore(deadline);

  const send: AcceptedNoticeSendPort = {
    send: ({ customerPhone, text }) => enviarAviso(customerPhone, text, deadline),
  };

  const memory: AcceptedNoticeMemoryPort = {
    async record({ customerPhone, providerMessageId, sentAt }) {
      // El aviso YA salió. Estas dos escrituras son historial: si no caben, se
      // omiten en silencio y el desenlace sigue siendo `sent`.
      if (!hayPresupuestoDeMemoria(deadline)) return;

      const conversation = await store.upsertConversation({
        customerPhone,
        providerConversationId: null,
        providerPhoneNumberId: null,
      });

      // Se revalida: lo que gastó el `upsert` es lo que ya no tiene el `insert`.
      if (!hayPresupuestoDeMemoria(deadline)) return;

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

export function createPaymentProofRejectedNotice(
  deadline?: InvocationDeadline,
): PaymentProofRejectedNoticePort {
  const store = noticeStore(deadline);

  const send: RejectedNoticeSendPort = {
    send: ({ customerPhone, text }) => enviarAviso(customerPhone, text, deadline),
  };

  const memory: RejectedNoticeMemoryPort = {
    async record({ customerPhone, providerMessageId, sentAt }) {
      // Mismo criterio que el gemelo: el aviso ya salió, esto es historial.
      if (!hayPresupuestoDeMemoria(deadline)) return;

      const conversation = await store.upsertConversation({
        customerPhone,
        providerConversationId: null,
        providerPhoneNumberId: null,
      });

      if (!hayPresupuestoDeMemoria(deadline)) return;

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
