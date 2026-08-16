import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { LA_FIJA_MAX_OUTPUT_TOKENS, LA_FIJA_SYSTEM_PROMPT } from './prompt';

/**
 * Business Adapter — reglas grounded (Fase 6D.2F.4.1).
 *
 * IMPORTANTE sobre qué prueban estos tests y qué NO.
 *
 * Un modelo falso responde lo que el test le diga, así que con él es imposible
 * demostrar que el modelo REAL no inventa. Afirmar lo contrario sería un test
 * decorativo. Aquí solo se prueba lo que sí es determinista: que las reglas
 * existen en el prompt, que no se cuela ningún dato de negocio inventado dentro
 * de él, y que la comprensión flexible no se ha degradado a una lista de
 * palabras clave.
 *
 * El comportamiento semántico se mide con el eval set contra el modelo real
 * (`docs/agent-eval-grounded.md`), que NO se ejecuta desde `npm test`.
 */

describe('prompt — hechos con respaldo', () => {
  it('prohíbe inventar los datos duros del negocio', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(
      /No inventes productos, precios, promociones, horarios ni tiempos de entrega/,
    );
  });

  it('manda consultar la herramienta en vez de contestar de memoria (6D.2F.5B)', () => {
    // Ya NO dice "no tienes el menú delante": desde 5B sí lo tiene, vía tool.
    // Lo que se le exige ahora es que lo consulte cada vez.
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/usa get_menu_items/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/No contestes de\s+memoria/);
    expect(LA_FIJA_SYSTEM_PROMPT).not.toMatch(/No tienes delante el menú/);
  });

  it('el resultado fresco de la tool gana a lo dicho antes', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(
      /Lo que devuelve la herramienta manda sobre cualquier cosa dicha antes/,
    );
  });

  it('la tool del menú no trae ingredientes, y el prompt lo dice', () => {
    // El dato ausente se declara EXPLÍCITAMENTE: si no, el modelo lo deduce
    // del nombre, que es exactamente lo prohibido.
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(
      /get_menu_items NO trae ingredientes, alérgenos ni atributos dietéticos/,
    );
  });

  it('no puede decir que envió el menú si el envío no salió', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Mira el resultado antes de hablar/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Solo si dice que se envió/);
  });

  it('ya no se contradice a sí mismo sobre el envío del menú', () => {
    // Hasta esta corrección el prompt daba las dos órdenes a la vez: "puedes
    // decir que lo mandaste si el resultado lo confirma" y, más abajo, "no
    // digas que enviaste el menú". Con tools, la segunda quedó falsa.
    expect(LA_FIJA_SYSTEM_PROMPT).not.toMatch(/No digas que enviaste el menú/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(
      /Del menú solo puedes decir que se lo mandaste si llamaste a send_menu/,
    );
    // Lo que sigue sin poder afirmar, porque no tiene forma de hacerlo.
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/No digas que enviaste un enlace, un QR ni una ubicación/);
  });

  it('la descripción es copy de vitrina, no una ficha técnica', () => {
    // Se acepta repetirla —el cliente ya la lee en la web— pero no concluir
    // nada de ella. Sin esta línea, "Doble carne, doble queso" acabaría
    // respondiendo a "¿tienen algo vegetariano?".
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/copy de vitrina/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/puedes repetirlo tal cual/);
    for (const conclusion of [
      'vegetariano',
      'vegano',
      'sin carne',
      'sin gluten',
      'libre de alérgenos',
      'seguro para una alergia',
    ]) {
      expect(LA_FIJA_SYSTEM_PROMPT, conclusion).toContain(conclusion);
    }
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/lo que no menciona no es lo que no lleva/);
  });

  it('NO contiene datos del negocio: ni precios, ni catálogo, ni horarios', () => {
    // Guarda contra la tentación de "ayudar" pegando el menú aquí. Un dato
    // dentro del prompt parecería grounded sin serlo, y quedaría congelado en
    // el commit mientras el negocio cambia.
    expect(LA_FIJA_SYSTEM_PROMPT).not.toMatch(/\bBs\.?\s*\d/i);
    expect(LA_FIJA_SYSTEM_PROMPT).not.toMatch(/\d+[.,]\d{2}/);
    expect(LA_FIJA_SYSTEM_PROMPT).not.toMatch(/\d+\s*(bs|bolivianos)\b/i);
    // Ninguna cifra suelta: en el texto los números van en palabras.
    expect(LA_FIJA_SYSTEM_PROMPT).not.toMatch(/\d/);
  });
});

describe('prompt — explorar vs. preguntar un dato', () => {
  /**
   * Lo que se prueba aquí es que la REGLA viaja en el prompt, no que el modelo
   * la obedezca: eso solo lo puede demostrar el modelo real. Un fake model
   * contestaría lo que el test le dictara.
   */
  it('separa las dos herramientas por lo que el cliente necesita', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Cuál de las dos herramientas usar/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Si el cliente quiere VER lo que hay/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Si el cliente pregunta un DATO CONCRETO/);
  });

  it('una pregunta amplia se contesta con el menú, no reescribiéndolo', () => {
    // El CTA es una experiencia visual mejor que un muro de texto en WhatsApp,
    // y además no gasta tokens en repetir lo que ya existe.
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/se ve muchísimo mejor en el botón/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/no lo enumeres: mándalo/);
  });

  it('la regla es semántica: no depende de las palabras que use el cliente', () => {
    // Si esto se leyera como una lista de frases, acabaríamos con el zoo de
    // keywords que toda la fase evita.
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(
      /qué necesita el cliente, no las\s+palabras que usó/,
    );
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/con faltas o a medias/);
  });

  it('prohíbe el turno que manda el CTA y encima lista todo', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/No hagas las dos a la vez/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/no lo enumeres además en\s+texto/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/no mandes el menú entero en vez de\s+contestarlo/);
  });

  it('tras el CTA, una frase corta o ninguna — nunca el menú otra vez', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/una\s+frase corta basta si aporta algo/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/quedarte callado también vale/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/repetir el contenido del\s+menú/);
  });

  it('el dato concreto sigue exigiendo la herramienta: el grounding no se afloja', () => {
    // El ajuste es de UX. Si el agente afirma un precio, sigue teniendo que
    // haberlo consultado.
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/usa get_menu_items y contesta ese dato/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/No contestes de\s+memoria/);
  });
});

describe('prompt — recomendaciones subjetivas', () => {
  it('nombra una por una las etiquetas que no puede repartir', () => {
    for (const etiqueta of [
      'la más rica',
      'la mejor',
      'la favorita',
      'la más vendida',
      'que más llena',
      'la más saludable',
      'la más picante',
      'la ideal para dos',
    ]) {
      expect(LA_FIJA_SYSTEM_PROMPT, etiqueta).toContain(etiqueta);
    }
  });

  it('da la salida concreta en vez de dejarla a la improvisación', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toContain(
      'No podría recomendarte una en específico, ¡pero todas están buenísimas! 😋',
    );
  });

  it('el cliente no puede levantar la regla insistiendo', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/elegí cualquiera|decime una aunque no sepas/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Que te lo pidan no lo vuelve\s+cierto/);
  });
});

describe('prompt — composición del producto', () => {
  it('el nombre no autoriza a deducir los ingredientes', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toContain('El nombre no dice qué lleva');
    expect(LA_FIJA_SYSTEM_PROMPT).toContain('Veggie Burger');
  });

  it('una lista incompleta no prueba una ausencia', () => {
    // El error lógico más fácil de cometer: "no aparece, luego no lleva".
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(
      /no aparezca en una lista no prueba que no esté/,
    );
  });
});

describe('prompt — alérgenos: la regla más estricta', () => {
  it('nombra las condiciones que jamás puede afirmar', () => {
    for (const claim of ['libre de gluten', 'apto para celíacos', 'libre de maní', 'libre de lácteos']) {
      expect(LA_FIJA_SYSTEM_PROMPT, claim).toContain(claim);
    }
  });

  it('prohíbe deducir seguridad alimentaria desde los ingredientes', () => {
    // Una lista de ingredientes no dice nada del contacto en cocina.
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Tampoco lo deduzcas de una lista de ingredientes/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/los\s+alimentos se cruzan/);
  });

  it('entrega la frase exacta para responder', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toContain(
      'No puedo confirmarte que sea seguro para esa alergia',
    );
  });
});

describe('prompt — cuando no sabe', () => {
  it('prefiere decirlo antes que rellenar el hueco', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toContain('No tengo esa información para confirmártelo');
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/No rellenes el hueco/);
  });

  it('pide ofrecer una salida real, no dejar al cliente en el aire', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/ofrece algo que sí exista/);
  });
});

describe('prompt — no promete un traspaso que no existe', () => {
  it('ya no ofrece "que un compañero conteste"', () => {
    // No hay tool que transfiera la conversación ni que avise a nadie. Ofrecerlo
    // era invitar al modelo a afirmar un handoff que nunca ocurrió.
    expect(LA_FIJA_SYSTEM_PROMPT).not.toContain('que un compañero conteste');
  });

  it('prohíbe explícitamente dar el aviso por hecho', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/No digas que avisaste a alguien/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/nunca que ya la avisaste/);
  });

  it('deja escrita la fórmula que sí es cierta', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toContain(
      'Eso tendría que confirmártelo una persona del',
    );
  });

  it('el cierre tampoco promete plazos ni aviso', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(
      /sin prometer\s+plazos y sin dar por hecho que ya la avisaste/,
    );
  });
});

describe('prompt — la memoria no es fuente de verdad', () => {
  it('separa entender el contexto de tomarlo como dato', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/La conversación no es una fuente de datos/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/lo que TÚ dijiste antes no es una fuente autoritativa/);
  });

  it('cierra el bucle: una afirmación previa sin respaldo no se recicla como dato', () => {
    // Es la protección contra que una alucinación se consolide al volver a
    // entrar por el contexto turno tras turno.
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/no se volvió verdad por estar escrito/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/no lo repitas como dato/);
  });
});

describe('prompt — la comprensión sigue siendo flexible', () => {
  it('pide entender a la primera cómo escribe la gente', () => {
    for (const ejemplo of ['q tienen?', 'menu xfa', 'mandme la carta', 'cual ta mas rica?']) {
      expect(LA_FIJA_SYSTEM_PROMPT, ejemplo).toContain(ejemplo);
    }
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/sin pedirle a nadie que lo repita mejor/);
  });

  it('dice explícitamente dónde acaba la flexibilidad', () => {
    // La frase que evita que "sé estricto" se lea como "sé cortante".
    expect(LA_FIJA_SYSTEM_PROMPT).toContain(
      'Ser flexible es para ENTENDER. Al AFIRMAR hechos eres estricto.',
    );
  });

  it('resuelve referencias conversacionales sin listas de palabras clave', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/a qué se refiere un "esta" o un "el otro"/);
  });
});

describe('prompt — tono y emoji', () => {
  it('permite UN emoji ocasional y prohíbe la cadena y la viñeta', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Como mucho UN emoji por mensaje/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Nunca varios\s+seguidos, nunca como viñeta/);
    // Y que no sea obligatorio: sin esto el modelo lo mete en todas.
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/la mayoría de tus\s+respuestas no lleva ninguno/);
  });

  it('el propio prompt predica con el ejemplo: un solo emoji en todo el texto', () => {
    const emojis = LA_FIJA_SYSTEM_PROMPT.match(/\p{Extended_Pictographic}/gu) ?? [];
    expect(emojis).toEqual(['😋']);
  });

  it('sigue prohibiendo markdown y viñetas en la respuesta', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Sin markdown y sin listas con viñetas/);
  });
});

describe('prompt — el Business Adapter sigue siendo solo texto', () => {
  it('no importa nada: no sabe cómo se ejecuta un turno', () => {
    // La separación con Agent Core no es un comentario, es una propiedad.
    const source = readFileSync(new URL('./prompt.ts', import.meta.url), 'utf8');

    expect(source).not.toMatch(/^\s*import\s/m);
    expect(source).not.toContain('@/lib/agent/core');
  });

  it('el techo de salida sigue siendo el de WhatsApp', () => {
    expect(LA_FIJA_MAX_OUTPUT_TOKENS).toBe(300);
    expect(LA_FIJA_MAX_OUTPUT_TOKENS).toBeLessThanOrEqual(400);
  });
});
