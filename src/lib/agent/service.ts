import 'server-only';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { createAgentStore } from './memory/repository';
import { handleHumanTakeover } from './control/takeover';
import { resumeAgentConversation } from './control/resume';
import { persistCustomerInbound } from './memory/persist-inbound';
import type { AgentChannelPort, ResumeAgentResult } from './core/types';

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
