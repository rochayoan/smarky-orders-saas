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

function humano(content: string, minutosAtras = 0): ContextMessage {
  return {
    actor: 'human',
    role: 'assistant',
    content,
    contentType: 'text',
    messageTimestamp: hace(minutosAtras),
  };
}

function automation(minutosAtras = 0): ContextMessage {
  return {
    actor: 'automation',
    role: 'assistant',
    content: 'Mirá nuestra carta',
    contentType: 'interactive',
    messageTimestamp: hace(minutosAtras),
    automationAction: 'send_menu',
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

// ── Alternancia ──────────────────────────────────────────────────────────────

describe('alternancia customer↔ai', () => {
  it('seis pares alternando son seis pares', () => {
    const history: ContextMessage[] = [];
    for (let i = 12; i > 0; i -= 1) {
      history.push(i % 2 === 0 ? cliente(`m${i}`, i) : ia(`r${i}`, i));
    }
    expect(metricas(history).alternationPairs).toBe(6);
  });

  it('dos mensajes seguidos del cliente cortan la racha', () => {
    const m = metricas([
      cliente('a', 5),
      ia('b', 4),
      cliente('c', 3),
      cliente('d', 2), // dos del cliente seguidos
      ia('e', 1),
    ]);
    // Solo cuenta el tramo final: ia(1) ← cliente(2) = 1 par.
    expect(m.alternationPairs).toBe(1);
  });

  it('un mensaje HUMANO corta en seco: ya no es un bucle entre máquinas', () => {
    const history: ContextMessage[] = [humano('yo me encargo', 20)];
    for (let i = 12; i > 0; i -= 1) {
      history.push(i % 2 === 0 ? cliente(`m${i}`, i) : ia(`r${i}`, i));
    }
    // La alternancia posterior sigue contando, pero nada de antes del humano.
    expect(metricas(history).alternationPairs).toBe(6);

    const soloTrasHumano = metricas([
      cliente('a', 5),
      ia('b', 4),
      humano('perdón, sigo yo', 3),
      cliente('c', 2),
    ]);
    expect(soloTrasHumano.alternationPairs).toBe(0);
  });

  it('un automatismo es transparente', () => {
    const m = metricas([
      cliente('a', 5),
      ia('b', 4),
      automation(3), // el CTA del menú por la ruta determinística
      cliente('c', 2),
      ia('d', 1),
    ]);
    expect(m.alternationPairs).toBe(2);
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
