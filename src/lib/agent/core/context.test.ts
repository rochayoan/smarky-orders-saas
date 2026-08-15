import { describe, it, expect } from 'vitest';
import {
  actorToModelRole,
  buildWorkingContext,
  contextWindowStart,
  CONTEXT_MAX_MESSAGES,
  CONTEXT_WINDOW_HOURS,
  type ContextMessage,
} from './context';

/**
 * Ventana de contexto (Fase 6D.2F.3).
 *
 * Principio congelado: la base guarda TODO, el modelo ve una ventana.
 */

function msg(over: Partial<ContextMessage> = {}): ContextMessage {
  return {
    actor: 'customer',
    role: 'user',
    content: 'hola',
    messageTimestamp: '2026-08-15T10:00:00.000Z',
    ...over,
  };
}

describe('context — orden y recorte', () => {
  it('conserva el orden cronológico que entrega el repositorio', () => {
    const history = [
      msg({ actor: 'customer', content: 'primero' }),
      msg({ actor: 'ai', content: 'segundo' }),
      msg({ actor: 'customer', content: 'tercero' }),
    ];

    expect(buildWorkingContext(history)).toEqual([
      { role: 'user', content: 'primero' },
      { role: 'assistant', content: 'segundo' },
      { role: 'user', content: 'tercero' },
    ]);
  });

  it('se queda con los ÚLTIMOS mensajes, no con los primeros', () => {
    const history = Array.from({ length: 40 }, (_, i) =>
      msg({ content: `m${i}` }),
    );

    const context = buildWorkingContext(history, { maxMessages: 5 });

    expect(context).toHaveLength(5);
    expect(context[0].content).toBe('m35');
    expect(context[4].content).toBe('m39'); // el más reciente cierra el contexto
  });

  it('respeta el tope por defecto', () => {
    const history = Array.from({ length: 100 }, (_, i) => msg({ content: `m${i}` }));

    expect(buildWorkingContext(history)).toHaveLength(CONTEXT_MAX_MESSAGES);
  });

  it('con 100 mensajes entrega los 24 ÚLTIMOS (#77..#100), no los primeros', () => {
    // Numerados 1..100 para que el fallo clásico —quedarse con la cabeza en vez
    // de la cola— sea visible de un vistazo.
    const history = Array.from({ length: 100 }, (_, i) =>
      msg({ content: `#${i + 1}`, messageTimestamp: `2026-08-15T10:${String(i).padStart(2, '0')}:00.000Z` }),
    );

    const context = buildWorkingContext(history);

    expect(context).toHaveLength(24);
    expect(context[0].content).toBe('#77');
    expect(context[23].content).toBe('#100');
    // Y en orden ascendente, no invertido.
    expect(context.map((m) => m.content)).toEqual(
      Array.from({ length: 24 }, (_, i) => `#${77 + i}`),
    );
  });

  it('un tope de cero deja el contexto vacío', () => {
    expect(buildWorkingContext([msg()], { maxMessages: 0 })).toEqual([]);
    expect(buildWorkingContext([msg()], { maxMessages: -1 })).toEqual([]);
  });

  it('historial vacío produce contexto vacío', () => {
    expect(buildWorkingContext([])).toEqual([]);
  });
});

describe('context — actor vs role', () => {
  it('el actor se CONSERVA en el contexto; el rol del modelo se PROYECTA', () => {
    // `role` por sí solo NO distingue ai/human/automation: los tres son
    // 'assistant'. Por eso ContextMessage guarda el actor real.
    expect(actorToModelRole('customer')).toBe('user');
    expect(actorToModelRole('ai')).toBe('assistant');
    expect(actorToModelRole('human')).toBe('assistant');
    expect(actorToModelRole('automation')).toBe('assistant');
  });

  it('los tres actores salientes colapsan en assistant para el modelo', () => {
    const history = [
      msg({ actor: 'customer', content: 'quiero pedir' }),
      msg({ actor: 'ai', content: 'respuesta de la IA' }),
      msg({ actor: 'human', content: 'te atiendo yo' }),
      msg({ actor: 'automation', content: 'recibí tu pedido' }),
    ];

    expect(buildWorkingContext(history).map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'assistant',
      'assistant',
    ]);
  });

  it('el rol se deriva del ACTOR, no se copia de role', () => {
    // Fila incoherente a propósito: manda el actor.
    const history = [msg({ actor: 'customer', role: 'assistant', content: 'soy el cliente' })];

    expect(buildWorkingContext(history)[0].role).toBe('user');
  });

  it('lo que dijo un humano llega al modelo: así no repite lo ya contestado', () => {
    const history = [
      msg({ actor: 'customer', content: 'a que hora abren?' }),
      msg({ actor: 'human', content: 'abrimos a las 11, te espero' }),
    ];

    expect(buildWorkingContext(history)).toContainEqual({
      role: 'assistant',
      content: 'abrimos a las 11, te espero',
    });
  });
});

describe('context — mensajes sin texto', () => {
  it('descarta los que no tienen contenido, sin inventar marcadores', () => {
    const history = [
      msg({ content: 'texto real' }),
      msg({ content: null }), // ubicación, sticker, audio sin transcripción
      msg({ content: '   ' }), // en blanco no es contenido
      msg({ content: 'otro texto' }),
    ];

    const context = buildWorkingContext(history);

    expect(context).toHaveLength(2);
    const dump = JSON.stringify(context);
    for (const marcador of ['[LOCATION]', '[IMAGE]', '[MEDIA_SENT]', '[PRODUCT_CONTEXT]']) {
      expect(dump).not.toContain(marcador);
    }
  });

  it('el recorte se aplica DESPUÉS de descartar, para no desperdiciar la ventana', () => {
    const history = [
      msg({ content: null }),
      msg({ content: null }),
      msg({ content: 'a' }),
      msg({ content: 'b' }),
    ];

    expect(buildWorkingContext(history, { maxMessages: 2 })).toEqual([
      { role: 'user', content: 'a' },
      { role: 'user', content: 'b' },
    ]);
  });
});

describe('context — higiene: solo rol y texto', () => {
  it('el mensaje del modelo no arrastra timestamps ni ningún otro campo', () => {
    const context = buildWorkingContext([msg({ content: 'hola' })]);

    expect(Object.keys(context[0]).sort()).toEqual(['content', 'role']);
  });

  it('nada del proveedor puede colarse: el tipo de entrada no lo contempla', () => {
    // `ContextMessage` no tiene metadata, ni provider ids, ni payload. El
    // repositorio tampoco los SELECCIONA. Lo que no se lee no se filtra.
    const context = buildWorkingContext([
      msg({ content: 'texto', messageTimestamp: '2026-08-15T10:00:00.000Z' }),
    ]);
    const dump = JSON.stringify(context);

    expect(dump).not.toContain('2026-08-15');
    expect(dump).not.toContain('wamid');
    expect(dump).not.toContain('metadata');
  });
});

describe('context — ventana temporal', () => {
  it('retrocede exactamente las horas configuradas', () => {
    expect(contextWindowStart('2026-08-15T12:00:00.000Z')).toBe('2026-08-14T12:00:00.000Z');
    expect(CONTEXT_WINDOW_HOURS).toBe(24);
  });

  it('admite una ventana explícita', () => {
    expect(contextWindowStart('2026-08-15T12:00:00.000Z', 2)).toBe('2026-08-15T10:00:00.000Z');
  });
});
