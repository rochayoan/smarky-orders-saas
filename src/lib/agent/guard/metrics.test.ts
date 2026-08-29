import { describe, it, expect } from 'vitest';
import type { ContextMessage } from '@/lib/agent/core/context';
import type { AgentRunSummary } from '@/lib/agent/core/types';
import type { AgentRunStatus } from '@/types';
import {
  computeGuardMetrics,
  GUARD_RUNS_LIMIT,
  guardRunsWindowStart,
  isGuardCountableRun,
  normalizeForCompare,
} from './metrics';

const AHORA = '2026-08-18T12:00:00.000Z';

function hace(minutos: number): string {
  return new Date(Date.parse(AHORA) - minutos * 60_000).toISOString();
}

function run(
  status: AgentRunStatus,
  toolRounds: number,
  minutosAtras: number,
  id = `run-${status}-${minutosAtras}-${toolRounds}`,
): AgentRunSummary {
  return { id, status, toolRounds, createdAt: hace(minutosAtras) };
}

function cliente(content: string | null, minutosAtras = 0): ContextMessage {
  return {
    actor: 'customer',
    role: 'user',
    content,
    contentType: content === null ? 'unknown' : 'text',
    messageTimestamp: hace(minutosAtras),
  };
}

function reaccion(minutosAtras = 0): ContextMessage {
  // Así se persiste de verdad: `content_type='unknown'` y `content = NULL`. La
  // frase que redacta Kapso NUNCA se guarda como contenido del cliente.
  return {
    actor: 'customer',
    role: 'user',
    content: null,
    contentType: 'unknown',
    messageTimestamp: hace(minutosAtras),
  };
}

function ia(content: string, minutosAtras = 0): ContextMessage {
  return {
    actor: 'ai',
    role: 'assistant',
    content,
    contentType: 'text',
    messageTimestamp: hace(minutosAtras),
  };
}

function metricas(
  history: ContextMessage[],
  runs: AgentRunSummary[] = [],
  currentRunId = 'run-actual',
) {
  return computeGuardMetrics({
    history,
    runs,
    currentRunId,
    nowIso: AHORA,
    historyLimit: 24,
    runsLimit: GUARD_RUNS_LIMIT,
  });
}

// ── isGuardCountableRun ──────────────────────────────────────────────────────

describe('isGuardCountableRun — un fallo NUESTRO no acumula volumen', () => {
  it('completed cuenta siempre', () => {
    expect(isGuardCountableRun(run('completed', 1, 1))).toBe(true);
    // También el cierre en silencio tras un efecto confirmado: el cliente
    // recibió algo real aunque no hubiera texto.
    expect(isGuardCountableRun(run('completed', 0, 1))).toBe(true);
  });

  it('skipped_paused NUNCA cuenta', () => {
    expect(isGuardCountableRun(run('skipped_paused', 0, 1))).toBe(false);
    // Ni siquiera con el barrier pre_send, donde sí se gastó modelo: el turno
    // murió en una pausa y no fue una interacción con nadie.
    expect(isGuardCountableRun(run('skipped_paused', 1, 1))).toBe(false);
  });

  it('failed con tool_rounds=0 NO cuenta: el modelo ni llegó a responder', () => {
    // Es el caso de `model.http_error.503` en la ronda de decisión.
    expect(isGuardCountableRun(run('failed', 0, 1))).toBe(false);
  });

  it('failed con tool_rounds>=1 SÍ cuenta: hubo turno real', () => {
    // `selection.no_action`, o un fallo del modelo en la ronda de redacción.
    expect(isGuardCountableRun(run('failed', 1, 1))).toBe(true);
  });

  it('send_unknown con tool_rounds>=1 cuenta; sin evidencia, no', () => {
    expect(isGuardCountableRun(run('send_unknown', 1, 1))).toBe(true);
    expect(isGuardCountableRun(run('send_unknown', 0, 1))).toBe(false);
  });

  it('processing y sending no cuentan: un run colgado contaría para siempre', () => {
    expect(isGuardCountableRun(run('processing', 0, 1))).toBe(false);
    expect(isGuardCountableRun(run('sending', 1, 1))).toBe(false);
  });
});

describe('turnos contables', () => {
  it('40 fallos de infraestructura NO llegan a 40 turnos', () => {
    const runs = Array.from({ length: 40 }, (_, i) =>
      run('failed', 0, 1, `infra-${i}`),
    );
    // Solo el turno actual.
    expect(metricas([], runs).turns30m).toBe(1);
  });

  it('actividad real del Agent Core sí cuenta', () => {
    const runs = Array.from({ length: 40 }, (_, i) => run('completed', 1, 1, `real-${i}`));
    expect(metricas([], runs).turns30m).toBe(41);
  });

  it('el run ACTUAL se cuenta exactamente una vez', () => {
    const actual: AgentRunSummary = {
      id: 'run-actual',
      status: 'processing',
      toolRounds: 0,
      createdAt: hace(0),
    };
    // Está en la lista (ya se reclamó) y aun así solo suma uno.
    expect(metricas([], [actual], 'run-actual').turns30m).toBe(1);

    // Y si por lo que fuera llegase ya en un estado contable, tampoco se
    // duplica: se excluye por id, no por estado.
    const contable: AgentRunSummary = { ...actual, status: 'completed', toolRounds: 1 };
    expect(metricas([], [contable], 'run-actual').turns30m).toBe(1);
  });

  it('las dos ventanas se derivan de UNA sola lectura', () => {
    const runs = [
      run('completed', 1, 2, 'a'),
      run('completed', 1, 3, 'b'),
      run('completed', 1, 20, 'c'),
      run('completed', 1, 25, 'd'),
    ];
    const m = metricas([], runs);
    expect(m.turns5m).toBe(3); // a, b + actual
    expect(m.turns30m).toBe(5); // los cuatro + actual
  });

  it('una fecha ilegible no cuenta', () => {
    const roto: AgentRunSummary = {
      id: 'roto',
      status: 'completed',
      toolRounds: 1,
      createdAt: 'no-es-una-fecha',
    };
    expect(metricas([], [roto]).turns30m).toBe(1);
  });
});

// ── Repetición ───────────────────────────────────────────────────────────────

describe('normalizeForCompare', () => {
  it('recorta, baja a minúsculas y colapsa espacios', () => {
    expect(normalizeForCompare('  Hola   Mundo \n')).toBe('hola mundo');
  });

  it('NO quita tildes: son palabras distintas', () => {
    expect(normalizeForCompare('papa')).not.toBe(normalizeForCompare('papá'));
  });
});

describe('repetición del cliente', () => {
  it('dos preguntas legítimas iguales dan 2, no 3', () => {
    const m = metricas([cliente('tienen hamburguesas?', 4), cliente('Tienen hamburguesas?', 1)]);
    expect(m.customerRepeatRun).toBe(2);
  });

  it('cuenta sobre la SUBSECUENCIA del cliente, ignorando lo que respondimos', () => {
    const m = metricas([
      cliente('hola', 6),
      ia('¡Hola! ¿En qué te ayudo?', 5),
      cliente('hola', 4),
      ia('Contame qué necesitás', 3),
      cliente('HOLA', 2),
    ]);
    expect(m.customerRepeatRun).toBe(3);
  });

  it('un mensaje distinto rompe la racha', () => {
    const m = metricas([cliente('hola', 3), cliente('hola', 2), cliente('y la papa?', 1)]);
    expect(m.customerRepeatRun).toBe(1);
  });

  it('las REACCIONES no cuentan como repetición ni como mensaje', () => {
    const m = metricas([
      cliente('hola', 5),
      reaccion(4),
      reaccion(3),
      reaccion(2),
      reaccion(1),
      reaccion(0),
    ]);
    // Solo queda el "hola": las cinco reacciones no tienen texto que repetir.
    expect(m.customerRepeatRun).toBe(1);
  });
});

describe('repetición nuestra', () => {
  it('detecta dos salientes de IA idénticos', () => {
    const m = metricas([ia('No te entendí', 3), cliente('?', 2), ia('no te entendí', 1)]);
    expect(m.aiRepeatRun).toBe(2);
    expect(m.lastAiNormalized).toBe('no te entendí');
  });

  it('sin salientes de IA no hay nada contra lo que comparar', () => {
    const m = metricas([cliente('hola', 1)]);
    expect(m.aiRepeatRun).toBe(0);
    expect(m.lastAiNormalized).toBeNull();
  });
});

// ── Saturación ───────────────────────────────────────────────────────────────

describe('saturación', () => {
  it('se declara cuando alguna lectura llega a su tope', () => {
    const history = Array.from({ length: 24 }, (_, i) => cliente(`m${i}`, i));
    expect(metricas(history).saturated).toBe(true);

    const runs = Array.from({ length: GUARD_RUNS_LIMIT }, (_, i) =>
      run('completed', 1, 1, `r${i}`),
    );
    expect(metricas([], runs).saturated).toBe(true);
  });

  it('una conversación normal no satura', () => {
    expect(metricas([cliente('hola', 1)], [run('completed', 1, 5, 'x')]).saturated).toBe(false);
  });
});

describe('guardRunsWindowStart', () => {
  it('mira 30 minutos hacia atrás', () => {
    expect(guardRunsWindowStart(AHORA)).toBe('2026-08-18T11:30:00.000Z');
  });
});

// ── Señales de HANDOFF (Fase 6D.2F.7) ───────────────────────────────────────

/** Una fila de automatismo, tal como la escribe `createMenuAutomationMemory`. */
function menuEnviado(minutosAtras = 0): ContextMessage {
  return {
    actor: 'automation',
    role: 'assistant',
    // El texto REAL del CTA, que es lo que se persiste. Las métricas no deben
    // mirarlo: si lo miraran, cambiar el copy pondría el contador a cero.
    content: '🍔 Armá tu pedido acá: elegís tus productos…',
    contentType: 'interactive',
    messageTimestamp: hace(minutosAtras),
    automationAction: 'send_menu',
  };
}

describe('computeGuardMetrics — menuSends', () => {
  it('cuenta los envíos del menú por su ACCIÓN, no por su texto', () => {
    const history = [cliente('hola', 9), menuEnviado(8), cliente('quiero una triple', 5), menuEnviado(4)];
    const m = computeGuardMetrics({
      history,
      runs: [],
      currentRunId: 'r',
      nowIso: AHORA,
      historyLimit: 24,
      runsLimit: GUARD_RUNS_LIMIT,
    });
    expect(m.menuSends).toBe(2);
  });

  it('una conversación sin menú cuenta cero', () => {
    const m = computeGuardMetrics({
      history: [cliente('hola')],
      runs: [],
      currentRunId: 'r',
      nowIso: AHORA,
      historyLimit: 24,
      runsLimit: GUARD_RUNS_LIMIT,
    });
    expect(m.menuSends).toBe(0);
  });
});

describe('computeGuardMetrics — abusiveMessages', () => {
  it('cuenta MENSAJES del cliente con agresión, no aciertos', () => {
    const history = [
      cliente('hola', 9),
      cliente('sos una verga y una mierda', 5),
      ia('¿en qué te ayudo?', 4),
      cliente('ia pedorra', 3),
      cliente('puta que no sirve', 2),
    ];
    const m = computeGuardMetrics({
      history,
      runs: [],
      currentRunId: 'r',
      nowIso: AHORA,
      historyLimit: 24,
      runsLimit: GUARD_RUNS_LIMIT,
    });
    // Dos: el de "verga y mierda" (un mensaje, no dos) y el de "puta".
    // "ia pedorra" no está en la lista y no cuenta.
    expect(m.abusiveMessages).toBe(2);
  });

  it('lo que decimos NOSOTROS nunca cuenta contra el cliente', () => {
    const m = computeGuardMetrics({
      history: [ia('no digas mierda', 2), ia('sos una verga', 1)],
      runs: [],
      currentRunId: 'r',
      nowIso: AHORA,
      historyLimit: 24,
      runsLimit: GUARD_RUNS_LIMIT,
    });
    expect(m.abusiveMessages).toBe(0);
  });
});

// ── La ventana de SESIÓN (Fase 6D.2F.7.1) ───────────────────────────────────

describe('las señales de handoff no cruzan días', () => {
  function metricas(history: ContextMessage[]) {
    return computeGuardMetrics({
      history,
      runs: [],
      currentRunId: 'r',
      nowIso: AHORA,
      historyLimit: 24,
      runsLimit: GUARD_RUNS_LIMIT,
    });
  }

  it('EL CLIENTE FRECUENTE: los menús de ayer no cuentan', () => {
    // Pidió ayer por la tarde —dos menús— y hoy vuelve a escribir. El tercer
    // menú es de hoy y es el primero de esta conversación: no es alguien
    // atascado, es alguien que compra seguido.
    const AYER = 20 * 60; // veinte horas atrás, dentro de la ventana de contexto
    const m = metricas([
      cliente('buenas, quiero pedir', AYER + 5),
      menuEnviado(AYER + 4),
      cliente('y para hoy tienen?', AYER + 2),
      menuEnviado(AYER + 1),
      cliente('hola', 3),
      cliente('estan abiertos', 2),
      cliente('queria pedir', 1),
      menuEnviado(1),
    ]);

    expect(m.menuSends).toBe(1);
  });

  it('tres saludos seguidos no son ninguna señal', () => {
    // El patrón normalísimo de WhatsApp: se escribe como se habla, a tirones.
    const m = metricas([
      cliente('hola', 3),
      cliente('estan abiertos', 2),
      cliente('queria pedir', 1),
    ]);

    expect(m.menuSends).toBe(0);
    expect(m.abusiveMessages).toBe(0);
    // Y ni siquiera se repiten entre sí: son tres mensajes distintos.
    expect(m.customerRepeatRun).toBe(1);
  });

  it('tres menús en la MISMA media hora sí cuentan: eso es estar atascado', () => {
    const m = metricas([
      cliente('quiero una triple', 10),
      menuEnviado(9),
      cliente('me la mandas a casa?', 7),
      menuEnviado(6),
      cliente('ya te pase la ubicacion', 4),
      menuEnviado(3),
    ]);

    expect(m.menuSends).toBe(3);
  });

  it('un exabrupto de ayer no se suma a uno de hoy', () => {
    const m = metricas([
      cliente('que mierda de demora', 20 * 60),
      cliente('sigue sin llegar, puta', 2),
    ]);

    expect(m.abusiveMessages).toBe(1);
  });

  it('una fecha ilegible no cuenta: ante la duda, no se pausa', () => {
    const roto: ContextMessage = {
      actor: 'automation',
      role: 'assistant',
      content: 'menu',
      contentType: 'interactive',
      messageTimestamp: 'no-es-una-fecha',
      automationAction: 'send_menu',
    };
    expect(metricas([roto, roto, roto]).menuSends).toBe(0);
  });
});

describe('computeGuardMetrics — customerMessagesAfterLastMenu (6D.2F.7.2)', () => {
  function metricas(history: ContextMessage[]) {
    return computeGuardMetrics({
      history,
      runs: [],
      currentRunId: 'r',
      nowIso: AHORA,
      historyLimit: 24,
      runsLimit: GUARD_RUNS_LIMIT,
    });
  }

  it('cuenta solo lo escrito DESPUÉS del último botón', () => {
    const m = metricas([
      cliente('quiero dos burguesas', 10),
      menuEnviado(9),
      cliente('donde pido?', 8),
      menuEnviado(7),
      cliente('no entendi', 6),
      cliente('me lo mandas por aca?', 5),
    ]);
    expect(m.menuSends).toBe(2);
    expect(m.customerMessagesAfterLastMenu).toBe(2);
  });

  it('el flujo del 28-08-2026: un solo mensaje después del último botón', () => {
    const m = metricas([
      cliente('hola que pasa', 8),
      menuEnviado(8),
      cliente('eso es un boton o que', 7),
      menuEnviado(7),
      cliente('donde pido', 6),
      menuEnviado(6),
      cliente('ahh perdon, ya lo abro', 5),
    ]);
    expect(m.menuSends).toBe(3);
    expect(m.customerMessagesAfterLastMenu).toBe(1);
  });

  it('sin ningún menú en la ventana no hay insistencia que medir', () => {
    const m = metricas([cliente('hola', 3), cliente('estan abiertos', 2), cliente('queria pedir', 1)]);
    expect(m.customerMessagesAfterLastMenu).toBe(0);
  });

  it('lo que escribió ANTES del menú no cuenta', () => {
    const m = metricas([
      cliente('hola', 9),
      cliente('estan?', 8),
      cliente('quiero pedir', 7),
      menuEnviado(6),
    ]);
    expect(m.customerMessagesAfterLastMenu).toBe(0);
  });

  it('un pin de GPS después del menú no es insistir', () => {
    const ubicacion: ContextMessage = {
      actor: 'customer',
      role: 'user',
      content: null,
      contentType: 'location',
      messageTimestamp: hace(2),
    };
    const m = metricas([menuEnviado(4), ubicacion, ubicacion]);
    expect(m.customerMessagesAfterLastMenu).toBe(0);
  });
});
