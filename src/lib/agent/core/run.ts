import { buildWorkingContext, contextWindowStart, CONTEXT_MAX_MESSAGES } from './context';
import { evaluateAgentEligibility, type AgentEligibilityConfig } from './eligibility';
import type { AgentModel, AgentModelMessage } from './model';
import type {
  AgentRunStore,
  AgentSendPort,
  AgentSendResult,
  AgentStore,
  AgentTurnResult,
} from './types';
import type { ProvenanceMessage } from '@/lib/kapso/channel/provenance';

/**
 * AGENT CORE — ejecución de un turno (Fase 6D.2F.3). Módulo PURO.
 *
 * Orden, y el porqué de cada paso:
 *
 *   1. ELEGIBILIDAD — flags y teléfono. Un `no` no toca la base ni crea run.
 *   2. DATOS MÍNIMOS — sin teléfono o sin WAMID no hay identidad ni idempotencia.
 *   3. CONVERSACIÓN — debe existir ya: la creó la persistencia del entrante.
 *   4. CLAIM DEL RUN — barrera de idempotencia ANTES de gastar un solo token.
 *   5. PAUSA — si un humano tiene el control, el run muere en `skipped_paused`.
 *   6. CONTEXTO — ventana corta, no el historial entero.
 *   7. MODELO — una sola llamada, sin herramientas.
 *   8. `sending` — se marca ANTES de enviar, para que un crash no parezca éxito.
 *   9. ENVÍO y persistencia del saliente de IA.
 *
 * Lo que este módulo NO hace y no debe hacer nunca: crear pedidos, calcular
 * precios, cotizar delivery, tocar GPS, generar QR, confirmar pagos, cambiar
 * estados de pedido ni enviar el menú. Todo eso vive en las rutas
 * determinísticas y el agente ni siquiera las puede alcanzar desde aquí: sus
 * únicas dependencias son un store, un modelo y un `sendText`.
 *
 * Este turno solo se invoca cuando el pipeline determinístico YA declinó el
 * mensaje. La decisión de cuándo llamar es del webhook, no del agente.
 */

export interface AgentTurnDeps {
  store: AgentStore;
  runs: AgentRunStore;
  model: AgentModel;
  send: AgentSendPort;
  config: AgentEligibilityConfig;
  /** Identidad del negocio. Viene del Business Adapter, no del core. */
  systemPrompt: string;
  maxOutputTokens?: number;
  now?: () => string;
}

/**
 * ¿Consta que el mensaje NO salió, o simplemente no lo sabemos?
 *
 * La diferencia importa: `failed` significa "consta que no se dijo nada" y algún
 * día podrá reintentarse; `send_unknown` significa "desde aquí no hay certeza" y
 * NUNCA debe reenviarse a ciegas, porque duplicar un mensaje en el WhatsApp del
 * cliente es peor que quedarse callado.
 *
 * Evidencia real que da la API de Kapso: en éxito devuelve `messages[0].id` (el
 * WAMID). Sin esa respuesta no hay forma de saber si el mensaje entró, y desde
 * el cliente HTTP no se puede afirmar en qué punto falló el servidor.
 *   · invalid_phone / invalid_text → rechazado ANTES del fetch: no salió.
 *   · http_error 4xx              → rechazo determinista de la petición: no salió.
 *   · http_error 5xx              → sin certeza suficiente sobre el resultado.
 *   · invalid_response            → 2xx ilegible: sin certeza.
 *   · timeout / network_error     → sin respuesta: sin certeza.
 */
export function classifySendFailure(
  result: Extract<AgentSendResult, { ok: false }>,
): 'failed' | 'send_unknown' {
  switch (result.error) {
    case 'invalid_phone':
    case 'invalid_text':
    case 'invalid_body_text':
    case 'invalid_image':
      return 'failed';
    case 'http_error':
      return result.status !== undefined && result.status < 500 ? 'failed' : 'send_unknown';
    default:
      // invalid_response, timeout, network_error y cualquier error nuevo del
      // transporte: sin certeza, se asume que PUDO salir.
      return 'send_unknown';
  }
}

export async function runAgentTurn(
  message: ProvenanceMessage,
  deps: AgentTurnDeps,
): Promise<AgentTurnResult> {
  const now = deps.now ?? (() => new Date().toISOString());

  // 1. Elegibilidad. Antes de la base: un mensaje no elegible no deja rastro.
  const eligibility = evaluateAgentEligibility(message.customerPhone, deps.config);
  if (eligibility !== 'eligible') {
    return { result: 'skipped', reason: eligibility };
  }

  // 2. Datos mínimos.
  if (message.customerPhone === '') {
    return { result: 'skipped', reason: 'missing_phone' };
  }
  if (message.providerMessageId === null) {
    // Sin WAMID no hay clave de idempotencia: se prefiere no responder antes
    // que arriesgar responder dos veces al mismo mensaje.
    return { result: 'skipped', reason: 'missing_message_id' };
  }
  const sourceMessageId = message.providerMessageId;

  // 2b. SOLO TEXTO. Esta fase no es multimodal: no hay visión, ni transcripción
  // de audio, ni lectura de documentos. Un audio o una foto llegan aquí con
  // `content = null` (jamás con un marcador inventado), así que dejarlos pasar
  // significaría llamar al modelo con la conversación anterior y responder como
  // si el cliente no hubiera mandado nada — o peor, adivinando qué mandó.
  //
  // Nota: `location` e `interactive` ni siquiera llegan hasta aquí, porque el
  // pipeline determinístico los atiende antes. El gate cubre el resto.
  if (message.contentType !== 'text' || message.content === null || message.content.trim() === '') {
    return { result: 'skipped', reason: 'unsupported_content' };
  }

  // 3. La conversación ya existe: la creó la persistencia del entrante, que
  // corre antes y es fail-closed. Si no está, algo se saltó y no se inventa.
  const conversation = await deps.store.findPauseStateByPhone(message.customerPhone);
  if (conversation === null) {
    return { result: 'skipped', reason: 'no_conversation' };
  }

  // 4. Claim. Es la barrera de idempotencia y va ANTES del modelo: una
  // reentrega de Kapso encuentra el run ya reclamado y no gasta otra llamada.
  const sourceAgentMessageId =
    await deps.runs.findMessageIdByProviderMessageId(sourceMessageId);

  const claim = await deps.runs.claimRun({
    agentConversationId: conversation.conversationId,
    sourceMessageId,
    sourceAgentMessageId,
    model: deps.model.model,
  });

  if (claim.result === 'exists') {
    // Ya sea terminal (`completed`, `failed`, …) o en curso (`processing`,
    // `sending`), aquí se para. La recuperación de runs colgados es una fase
    // aparte: reintentar un `sending` a ciegas duplicaría el mensaje.
    return { result: 'duplicate', runId: claim.runId, status: claim.status };
  }
  const runId = claim.runId;

  // 5. Barrera de pausa. El entrante ya quedó persistido antes de llegar aquí:
  // la pausa impide que hable la IA, nunca que se registre la conversación.
  if (conversation.state === 'paused') {
    await deps.runs.finishRun({
      runId,
      status: 'skipped_paused',
      completedAt: now(),
      skippedAtBarrier: 'pre_openai', // no se gastó nada
    });
    return { result: 'skipped', reason: 'paused', runId };
  }

  // 6. Ventana de contexto.
  const history = await deps.runs.loadRecentMessages(
    conversation.conversationId,
    contextWindowStart(now()),
    CONTEXT_MAX_MESSAGES,
  );
  const messages: AgentModelMessage[] = [
    { role: 'system', content: deps.systemPrompt },
    ...buildWorkingContext(history),
  ];

  // 7. Modelo. Una llamada, sin herramientas, sin streaming.
  const completion = await deps.model.complete(messages, {
    maxOutputTokens: deps.maxOutputTokens,
  });

  if (!completion.ok) {
    // El status del HTTP se conserva en el código (429, 503…): distinguir un
    // límite de cuota de una caída del proveedor sin abrir los logs.
    const errorCode =
      completion.error === 'http_error' && completion.status !== undefined
        ? `model.http_error.${completion.status}`
        : `model.${completion.error}`;
    await deps.runs.finishRun({
      runId,
      status: 'failed',
      completedAt: now(),
      errorCode,
    });
    // Sin respuesta del modelo NO se persiste ningún mensaje de IA: inventar uno
    // sería escribir en el historial algo que el cliente nunca recibió.
    return { result: 'failed', runId, error: errorCode };
  }

  // 8. `sending` antes del envío: si la invocación muere justo después, el run
  // queda en un estado que dice "pudo haber salido", no en uno que invite a
  // reenviar.
  await deps.runs.markRunSending(runId);

  // 9. Envío.
  const sent = await deps.send.sendText(
    message.customerPhone,
    completion.text,
    message.providerPhoneNumberId,
  );

  if (!sent.ok) {
    const status = classifySendFailure(sent);
    const errorCode = `send.${sent.error}`;
    await deps.runs.finishRun({ runId, status, completedAt: now(), errorCode });
    // En `send_unknown` tampoco se persiste el mensaje de IA: no consta que el
    // cliente lo recibiera. Si de verdad salió, llegará su `whatsapp.message.sent`
    // con origin=cloud_api y se reconciliará cuando exista esa microfase.
    return status === 'failed'
      ? { result: 'failed', runId, error: errorCode }
      : { result: 'send_unknown', runId, error: errorCode };
  }

  // ── A partir de AQUÍ Kapso YA aceptó el envío y devolvió un WAMID real ────
  //
  // El mensaje está en el teléfono del cliente. Todo lo que sigue es
  // contabilidad nuestra, y ningún fallo de contabilidad puede desembocar en un
  // segundo envío. Por eso la persistencia va dentro de un try: si la base
  // falla, el run se cierra en un estado TERMINAL (nunca se queda en `sending`
  // ni vuelve a `processing`), y una reentrega chocará con el claim y parará en
  // `duplicate`.
  const messageTimestamp = now();
  try {
    await deps.store.insertMessage({
      agentConversationId: conversation.conversationId,
      providerMessageId: sent.wamid,
      providerConversationId: message.providerConversationId,
      direction: 'outbound',
      role: 'assistant',
      actor: 'ai',
      content: completion.text,
      contentType: 'text',
      metadata: null,
      messageTimestamp,
    });
    await deps.runs.touchAiMessageAt(conversation.conversationId, messageTimestamp);
  } catch {
    // El envío SÍ ocurrió; lo que no consta es nuestro registro. `send_unknown`
    // es el único terminal que el esquema actual admite sin mentir: describe
    // "no hay certeza del desenlace", y aquí la incertidumbre es sobre la
    // PERSISTENCIA local, no sobre el envío. Se distingue por el error_code.
    //
    // El WAMID se pierde para la base —`agent_runs` no tiene columna para un
    // wamid saliente y `source_message_id` es el del ENTRANTE— pero no se
    // pierde del todo: Kapso emitirá su `whatsapp.message.sent` con
    // origin=cloud_api y ese evento permitirá reconciliar cuando exista la
    // microfase de persistencia `actor=automation`.
    await deps.runs.finishRun({
      runId,
      status: 'send_unknown',
      completedAt: now(),
      errorCode: 'persist.ai_message_failed',
      model: completion.model,
    });
    return { result: 'send_unknown', runId, error: 'persist.ai_message_failed' };
  }

  const responseMessageId = await deps.runs.findMessageIdByProviderMessageId(sent.wamid);

  await deps.runs.finishRun({
    runId,
    status: 'completed',
    completedAt: now(),
    responseMessageId,
    model: completion.model,
  });

  return { result: 'replied', runId };
}
