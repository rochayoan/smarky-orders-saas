import { log } from '@/lib/log';
import { classifyKapsoSendFailure, type SendOutcome } from '@/lib/kapso/send-outcome';
import { buildWorkingContext, contextWindowStart, CONTEXT_MAX_MESSAGES } from './context';
import { evaluateAgentEligibility, type AgentEligibilityConfig } from './eligibility';
import type { AgentModel, AgentModelInput, AgentModelResult } from './model';
import {
  executeToolCall,
  producesUserVisibleEffect,
  type AgentTool,
} from '@/lib/agent/tools/registry';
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
  /**
   * Herramientas disponibles (Fase 6D.2F.5B). Ausentes = el modelo solo
   * escribe, exactamente como antes de esta fase. Es el interruptor de apagado.
   */
  tools?: readonly AgentTool[];
  /** Tope de rondas de herramientas. Por defecto `MAX_TOOL_STEPS`. */
  maxToolSteps?: number;
  now?: () => string;
}

/**
 * Rondas de herramientas por turno.
 *
 * Tres alcanzan para lo que hay: consultar el menú, mandarlo, y contestar. Es
 * política y vive en TypeScript, no en la base — el CHECK de
 * `agent_runs.tool_rounds` solo exige que no sea negativo.
 */
export const MAX_TOOL_STEPS = 3;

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
 *
 * El criterio vive en `@/lib/kapso/send-outcome` desde 6D.2F.5A: el envío del
 * menú hace exactamente la misma pregunta, y tener dos copias de "cuándo es
 * seguro reintentar" sería tener dos criterios.
 */
export function classifySendFailure(
  result: Extract<AgentSendResult, { ok: false }>,
): SendOutcome {
  return classifyKapsoSendFailure(result.error, result.status);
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
  const messages: AgentModelInput[] = [
    { role: 'system', content: deps.systemPrompt },
    ...buildWorkingContext(history),
  ];

  // 7. Modelo, con tool loop acotado (Fase 6D.2F.5B).
  //
  // El ciclo es: el modelo pide herramientas → el backend las ejecuta → el
  // resultado vuelve como `function_call_output` → el modelo responde. El tope
  // no es una precaución teórica: sin él, dos herramientas que se llaman en
  // círculo gastarían tokens hasta el timeout.
  const tools = deps.tools ?? [];
  const maxToolSteps = deps.maxToolSteps ?? MAX_TOOL_STEPS;
  let toolRounds = 0;
  let finalText = '';
  let resolvedModel = deps.model.model;
  const toolsUsed: string[] = [];
  /**
   * ¿Alguna herramienta de este turno produjo un efecto que el cliente VE, ya
   * confirmado por el backend? Lo ponen las herramientas desde su resultado
   * real; el core no sabe cuáles son ni mira sus nombres.
   *
   * Solo sirve para una decisión: si el modelo acaba sin decir nada, ¿el
   * cliente se queda sin respuesta, o ya recibió algo?
   */
  let userVisibleEffectConfirmed = false;

  /** Observabilidad saneada del turno. Se emite en todos los cierres con tools. */
  const logToolsUsed = (): void => {
    if (toolsUsed.length === 0) return;
    // La forma que pide 6D.2F.5B §8: ["get_menu_items", "send_menu"]. Solo
    // nombres, sin argumentos ni resultados.
    log.info('agent_tools_used', { runId, tools: [...new Set(toolsUsed)], rounds: toolRounds });
  };

  /**
   * El modelo se calló DESPUÉS de un efecto confirmado.
   *
   * No es un fallo: el cliente ya recibió algo real en su WhatsApp y el propio
   * mensaje del automatismo es la evidencia. No se envía nada, no se fabrica
   * texto y no se persiste un `agent_message` de IA vacío — un mensaje sin
   * contenido en el historial sería peor que no tenerlo.
   */
  const finishSilently = async (): Promise<AgentTurnResult> => {
    await deps.runs.finishRun({
      runId,
      status: 'completed',
      completedAt: now(),
      model: resolvedModel,
      toolRounds,
    });
    logToolsUsed();
    return { result: 'completed_silent', runId };
  };

  /**
   * BARRERA PRE-SEND. ¿Sigue activa la conversación AHORA MISMO?
   *
   * La del paso 5 se comprobó antes del modelo. Desde 5C.1 el procesamiento es
   * asíncrono, así que entre aceptar el mensaje y producir un efecto pueden
   * pasar segundos —o minutos, si el turno entró por el recovery— y en ese
   * hueco cabe perfectamente que una persona tome la conversación desde
   * WhatsApp Business App. Un trabajo aceptado no otorga permiso permanente
   * para hablar.
   *
   * Se relee del estado actual porque el takeover se aplica de forma SÍNCRONA
   * en la aceptación del webhook: cuando llega aquí, si ocurrió, ya está escrito.
   *
   * ── Carrera residual, reconocida ────────────────────────────────────────────
   *
   * Entre esta consulta y la llamada HTTP al proveedor quedan milisegundos en
   * los que la pausa podría escribirse. No se cierra en esta fase: haría falta
   * un lock distribuido o un envío condicionado por la base, y ambos son
   * infraestructura considerable para una ventana de milisegundos cuyo peor
   * caso es un mensaje de más — el mismo que ocurre si la persona escribe una
   * décima después. Lo que sí se hace es dejar la comprobación lo más pegada
   * posible al efecto.
   */
  const pausedNow = async (): Promise<boolean> => {
    const current = await deps.store.findPauseStateByPhone(message.customerPhone);
    return current?.state === 'paused';
  };

  /**
   * Cierre del turno cuando la pausa aparece a mitad.
   *
   * Depende de si el cliente ya vio algo:
   *
   *   · nada visible aún  → `skipped_paused` / `pre_send`. El barrier ya existía
   *     en el esquema de 0014 sin que nadie lo escribiera.
   *   · un efecto ya confirmado (un CTA que salió en una ronda anterior) →
   *     `completed` en silencio. Es el mismo cierre de 5B, y por la misma razón:
   *     decir `skipped` sería mentir cuando el cliente ya tiene el menú.
   *
   * No hay estados nuevos. Lo que se suprime es lo que faltaba por hacer, nunca
   * lo que ya ocurrió.
   */
  const finishForPause = async (): Promise<AgentTurnResult> => {
    if (userVisibleEffectConfirmed) return finishSilently();

    await deps.runs.finishRun({
      runId,
      status: 'skipped_paused',
      completedAt: now(),
      skippedAtBarrier: 'pre_send',
    });
    logToolsUsed();
    return { result: 'skipped', reason: 'paused', runId };
  };

  for (;;) {
    const completion: AgentModelResult = await deps.model.complete(messages, {
      maxOutputTokens: deps.maxOutputTokens,
      // Sin herramientas cableadas el modelo solo escribe: el turno se comporta
      // exactamente como antes de esta fase.
      ...(tools.length > 0 ? { tools: tools.map((t) => t.definition) } : {}),
    });

    if (!completion.ok) {
      // "El modelo no dijo nada" deja de ser un error cuando este turno ya
      // produjo un efecto confirmado: mandar el menú y callarse es una
      // respuesta completa, y el prompt la autoriza expresamente.
      //
      // La decisión vive AQUÍ y no en el adaptador a propósito: para el
      // transporte, una respuesta sin texto y sin herramientas sigue siendo una
      // anomalía. Si es aceptable o no depende de lo que pasó antes en el
      // turno, y eso solo lo sabe el core.
      if (completion.error === 'empty_response' && userVisibleEffectConfirmed) {
        return finishSilently();
      }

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
        toolRounds,
      });
      // Sin respuesta del modelo NO se persiste ningún mensaje de IA: inventar
      // uno sería escribir en el historial algo que el cliente nunca recibió.
      return { result: 'failed', runId, error: errorCode };
    }

    // El snapshot real del modelo se conserva desde la PRIMERA respuesta buena,
    // incluida la que solo pidió herramientas: si el turno acaba en silencio,
    // `agent_runs.model` sigue diciendo con qué se ejecutó.
    resolvedModel = completion.model;

    const calls = completion.toolCalls ?? [];
    if (calls.length === 0) {
      finalText = completion.text;
      break;
    }

    if (toolRounds >= maxToolSteps) {
      // Terminal seguro: se corta SIN volver a llamar al modelo. Nada de seguir
      // gastando tokens con la esperanza de que la próxima vez conteste.
      await deps.runs.finishRun({
        runId,
        status: 'failed',
        completedAt: now(),
        errorCode: 'tool.max_steps_exceeded',
        toolRounds,
      });
      return { result: 'failed', runId, error: 'tool.max_steps_exceeded' };
    }

    for (const call of calls) {
      // BARRERA PRE-SEND (A): antes de una herramienta con efecto visible.
      //
      // `send_menu` manda un mensaje al WhatsApp del cliente y ocurre DENTRO
      // del bucle, antes del texto final: comprobar la pausa solo al final
      // dejaría escapar el CTA. La pregunta se hace por la declaración de la
      // herramienta, no por su nombre — el core no sabe cuál es cuál.
      if (producesUserVisibleEffect(call.name, tools) && (await pausedNow())) {
        return finishForPause();
      }

      const executed = await executeToolCall(call, tools, {
        customerPhone: message.customerPhone,
        sourceMessageId,
        phoneNumberId: message.providerPhoneNumberId,
        // El entrante REAL del turno. El paso 2b ya garantizó que es texto no
        // vacío. Va aquí, y no como argumento de la tool, para que ninguna
        // decisión de política pueda salir de lo que el modelo escriba.
        inboundText: message.content,
      });
      toolsUsed.push(executed.name);
      // Una sola confirmación en todo el turno basta, y ninguna la deshace.
      userVisibleEffectConfirmed = userVisibleEffectConfirmed || executed.userVisibleEffectConfirmed;
      // Observabilidad saneada: NOMBRES de herramientas y si se ejecutaron.
      // Nunca los argumentos ni el resultado — ahí viven la URL y el token.
      log.info('agent_tool_call', { runId, tool: executed.name, ok: executed.ok, round: toolRounds });
      // La llamada del modelo se devuelve tal cual junto a su resultado: la
      // Responses API necesita ver las dos mitades para casar el `call_id`.
      messages.push(
        { type: 'function_call', call_id: call.callId, name: call.name, arguments: call.arguments },
        { type: 'function_call_output', call_id: executed.callId, output: executed.output },
      );
    }
    toolRounds += 1;
  }

  // Red de seguridad: el adaptador ya convierte "sin texto y sin herramientas"
  // en `empty_response`, así que esto no debería ocurrir. Si algún día ocurre,
  // que sea un run cerrado y no un mensaje en blanco en el WhatsApp de alguien.
  // La misma regla del silencio se aplica aquí, para que las dos puertas de
  // "texto vacío" no puedan discrepar.
  if (finalText.trim() === '') {
    if (userVisibleEffectConfirmed) {
      return finishSilently();
    }
    await deps.runs.finishRun({
      runId,
      status: 'failed',
      completedAt: now(),
      errorCode: 'model.empty_response',
      toolRounds,
    });
    return { result: 'failed', runId, error: 'model.empty_response' };
  }

  // BARRERA PRE-SEND (B): el texto final. Va lo más TARDE posible —después de
  // decidir que hay algo que enviar y antes de marcar `sending`— para que la
  // ventana entre comprobar y enviar sea la mínima posible.
  if (await pausedNow()) {
    return finishForPause();
  }

  // 8. `sending` antes del envío: si la invocación muere justo después, el run
  // queda en un estado que dice "pudo haber salido", no en uno que invite a
  // reenviar.
  await deps.runs.markRunSending(runId);

  // 9. Envío.
  const sent = await deps.send.sendText(
    message.customerPhone,
    finalText,
    message.providerPhoneNumberId,
  );

  if (!sent.ok) {
    const status = classifySendFailure(sent);
    const errorCode = `send.${sent.error}`;
    await deps.runs.finishRun({ runId, status, completedAt: now(), errorCode, toolRounds });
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
      content: finalText,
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
      model: resolvedModel,
      toolRounds,
    });
    return { result: 'send_unknown', runId, error: 'persist.ai_message_failed' };
  }

  const responseMessageId = await deps.runs.findMessageIdByProviderMessageId(sent.wamid);

  await deps.runs.finishRun({
    runId,
    status: 'completed',
    completedAt: now(),
    responseMessageId,
    model: resolvedModel,
    toolRounds,
  });

  logToolsUsed();

  return { result: 'replied', runId };
}
