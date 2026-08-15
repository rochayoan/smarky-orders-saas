import 'server-only';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { getServerEnv } from '@/lib/env/env';
import { normalizePhone } from '@/lib/phone';
import { getKapsoClient } from '@/lib/kapso/client';
import { createAgentStore } from './memory/repository';
import { handleHumanTakeover } from './control/takeover';
import { resumeAgentConversation } from './control/resume';
import { persistCustomerInbound } from './memory/persist-inbound';
import { runAgentTurn } from './core/run';
import { createOpenAiModel, OPENAI_DEFAULT_MODEL } from './openai/adapter';
import { LA_FIJA_MAX_OUTPUT_TOKENS, LA_FIJA_SYSTEM_PROMPT } from './business/prompt';
import type { AgentEligibilityConfig } from './core/eligibility';
import type { AgentChannelPort, AgentSendPort, ResumeAgentResult } from './core/types';

/**
 * Cableado real del Agent Core (server-only, Fase 6D.2F.2B).
 *
 * Es el ÚNICO punto donde el core toca Supabase. El webhook recibe este puerto
 * inyectado y, si no se inyecta, conserva exactamente el comportamiento previo:
 * ese es el interruptor de apagado de toda la fase.
 *
 * No hay OpenAI, ni tools, ni envíos. Solo persistencia y control de pausa.
 *
 * REQUISITO OPERATIVO: la migración 0014 debe estar aplicada antes de desplegar
 * con este puerto conectado. Sin las tablas `agent_*`, tanto el takeover humano
 * como la persistencia del historial entrante fallarían y el evento quedaría
 * `failed` (reintentable) en vez de procesarse.
 */
export function createAgentChannel(): AgentChannelPort {
  const store = createAgentStore(getSupabaseAdmin());

  return {
    handleHumanTakeover: (message) => handleHumanTakeover(message, store),
    persistCustomerInbound: (message) => persistCustomerInbound(message, store),
    runAgentTurn: (message) =>
      runAgentTurn(message, {
        store,
        runs: store,
        model: createOpenAiModel({
          apiKey: readAgentEnv().apiKey ?? '',
          model: readAgentEnv().model,
        }),
        send: createKapsoSendPort(),
        config: readAgentEligibility(),
        // El prompt viene del Business Adapter: el core no sabe de La Fija.
        systemPrompt: LA_FIJA_SYSTEM_PROMPT,
        maxOutputTokens: LA_FIJA_MAX_OUTPUT_TOKENS,
      }),
  };
}

/** Configuración del agente leída del entorno. Nunca se registra ni se expone. */
function readAgentEnv(): {
  enabled: boolean;
  testPhone: string | null;
  apiKey: string | null;
  model: string;
} {
  const env = getServerEnv();
  return {
    // Fail-closed: solo la cadena exacta 'true' enciende el agente. Ausente,
    // vacía, 'TRUE', '1' o cualquier otra cosa lo dejan apagado.
    enabled: env.AI_ENABLED === 'true',
    testPhone: env.AI_TEST_PHONE ? normalizePhone(env.AI_TEST_PHONE) : null,
    apiKey: env.OPENAI_API_KEY ?? null,
    model: env.OPENAI_MODEL ?? OPENAI_DEFAULT_MODEL,
  };
}

function readAgentEligibility(): AgentEligibilityConfig {
  const cfg = readAgentEnv();
  return {
    enabled: cfg.enabled,
    testPhone: cfg.testPhone,
    hasApiKey: cfg.apiKey !== null && cfg.apiKey !== '',
  };
}

/**
 * Puerto de envío del agente: solo texto, por el mismo número por el que llegó
 * el mensaje. Es todo lo que el core puede hacer hacia fuera — no tiene acceso
 * a QR, ubicación, CTA del menú ni notificaciones de pedido.
 */
function createKapsoSendPort(): AgentSendPort {
  return {
    async sendText(customerPhone, text, phoneNumberId) {
      const result = await getKapsoClient().sendText(customerPhone, text, {
        phoneNumberId: phoneNumberId ?? undefined,
      });
      return result.ok
        ? { ok: true, wamid: result.wamid }
        : { ok: false, error: result.error, status: result.status };
    },
  };
}

/**
 * Resume real de una conversación pausada (server-only).
 *
 * Vía LEGÍTIMA y auditable para devolver el control al agente: deja un
 * `agent_control_events` con `action='resume'`. Sustituye al UPDATE manual en
 * Supabase, que no dejaría rastro de quién ni cuándo.
 *
 * `customerPhone` debe llegar ya normalizado a dígitos.
 */
export function resumeAgentConversationByPhone(
  customerPhone: string,
): Promise<ResumeAgentResult> {
  return resumeAgentConversation(customerPhone, createAgentStore(getSupabaseAdmin()));
}
