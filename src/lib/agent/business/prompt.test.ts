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
      /No inventes productos, precios, promociones ni tiempos de entrega/,
    );
  });

  it('el horario SÍ lo sabe, y es el único que puede decir (6D.2F.7.2)', () => {
    // Es el único dato del negocio que vive en el prompt, y entró por una
    // decisión explícita: se le pide que reencauce los desvíos con algo útil
    // ("armá tu pedido en el botón, atendemos de 18:00 a 23:00"), y eso exige
    // saber el horario. No abre la puerta a más datos duros: la regla que le
    // sigue le prohíbe deducir cualquier otro.
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/El horario es de 18:00 a 23:00/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Es el único horario que conoces/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/no inventes otros/);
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
    // Lo que sigue sin poder afirmar, porque no tiene forma de hacerlo: el QR
    // lo genera el sistema al confirmar el pedido, no el agente.
    //
    // La dirección salió de esta lista en 6D.2F.7.3 y no por relajar nada: el
    // enlace de Maps va escrito DENTRO de su propio mensaje, así que decirlo no
    // es afirmar un envío que no ocurrió. La regla anterior habría sido falsa.
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/No digas que enviaste un QR/);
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

  it('NO contiene datos del negocio: ni precios ni catálogo', () => {
    // Guarda contra la tentación de "ayudar" pegando el menú aquí. Un dato
    // dentro del prompt parecería grounded sin serlo, y quedaría congelado en
    // el commit mientras el negocio cambia.
    //
    // El horario es la ÚNICA excepción y entró por decisión explícita (ver el
    // caso de arriba). Se descuenta de forma LITERAL —las dos horas exactas— en
    // vez de relajar el patrón: así, cualquier OTRA cifra que aparezca sigue
    // poniendo este test en rojo, que es para lo que existe.
    // Los ÚNICOS datos del negocio que el prompt tiene permitido llevar, cada
    // uno por una decisión explícita: el horario, el enlace de Maps y la
    // referencia de la dirección. Se descuentan LITERALES —no se relaja el
    // patrón— para que cualquier OTRA cifra siga poniendo el test en rojo, que
    // es exactamente para lo que existe.
    const PERMITIDOS = [
      '18:00',
      '23:00',
      'https://maps.app.goo.gl/RswU1CdCKenA3B76A?g_st=ic',
      '5to anillo',
    ];
    const sinHorario = PERMITIDOS.reduce(
      (texto, literal) => texto.replaceAll(literal, ''),
      LA_FIJA_SYSTEM_PROMPT,
    );

    expect(sinHorario).not.toMatch(/\bBs\.?\s*\d/i);
    expect(sinHorario).not.toMatch(/\d+[.,]\d{2}/);
    expect(sinHorario).not.toMatch(/\d+\s*(bs|bolivianos)\b/i);
    // Ninguna otra cifra suelta: en el texto los números van en palabras.
    expect(sinHorario).not.toMatch(/\d/);
  });
});

describe('prompt — explorar vs. preguntar un dato', () => {
  /**
   * Lo que se prueba aquí es que la REGLA viaja en el prompt, no que el modelo
   * la obedezca: eso solo lo puede demostrar el modelo real. Un fake model
   * contestaría lo que el test le dictara.
   */
  it('el criterio es CUÁNTOS productos habría que nombrar, no la formulación', () => {
    // La versión anterior separaba "explorar" de "preguntar un dato", y
    // "¿qué hamburguesas tienen?" cae en los dos lados. Contar productos sí
    // tiene una respuesta única.
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/cuenta cuántos productos tendrías que/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(
      /VARIOS productos, una categoría entera o "lo que hay" ⇒ send_menu/,
    );
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/UNO o DOS productos concretos ⇒ get_menu_items/);
  });

  it('nombra las preguntas de categoría que fallaron en Production', () => {
    // "q hamburguesas tienen?" se contestó enumerando el catálogo. Estas
    // formulaciones quedan resueltas explícitamente del lado del menú.
    for (const pregunta of [
      'qué tienen?',
      'qué hamburguesas',
      'qué bebidas manejan?',
      'qué opciones hay?',
      'qué puedo pedir?',
    ]) {
      expect(LA_FIJA_SYSTEM_PROMPT, pregunta).toContain(pregunta);
    }
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/MANDANDO el menú, no escribiéndolo/);
  });

  it('la regla anti-enumeración es explícita y se puede autoaplicar', () => {
    // Redactada como algo que el modelo puede comprobar sobre su propio
    // borrador: "si te descubres enumerando, elegiste mal".
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/REGLA DURA: nunca reescribas el catálogo/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(
      /Si te descubres\s+enumerando productos, la respuesta correcta era mandar el menú/,
    );
  });

  it('una categoría no cuenta como pregunta puntual, aunque lo parezca', () => {
    // El error concreto que la versión anterior inducía: "qué extras hay"
    // estaba puesto como EJEMPLO de dato concreto, y el modelo generalizó a
    // "qué hamburguesas hay".
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(
      /Preguntar por una categoría NO es una pregunta puntual/,
    );
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/"qué extras hay" o "qué bebidas tienen"/);
  });

  it('el modelo no puede volver puntual una pregunta amplia eligiendo él', () => {
    // El hueco que dejaba "cuenta cuántos productos nombrarías": el modelo
    // decide cuántos nombra, así que podría contestar "qué hamburguesas
    // tienen?" mencionando dos y declararla puntual. Quien acota es el
    // cliente, no él.
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Los productos los acota el CLIENTE, no/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(
      /sigue siendo el menú aunque solo pensaras nombrar dos/,
    );
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Si el\s+cliente no dijo cuáles, no los eliges tú/);
  });

  it('la decisión sigue siendo semántica, no una lista de frases', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(
      /cuántos productos tendría que nombrar la respuesta, no las/,
    );
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/con faltas o a medias/);
  });

  it('prohíbe el turno que manda el CTA y encima lista todo', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/No hagas las dos a la vez/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/no lo enumeres además en\s+texto/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/no mandes el menú entero en vez de\s+contestarlo/);
  });

  it('YA NO sugiere ninguna frase para acompañar al CTA (6D.2F.5B.1)', () => {
    // Describía un momento que dejó de existir: un `send_menu` confirmado cierra
    // el turno en silencio y no hay redacción después. Mientras siguiera aquí,
    // era la plantilla exacta del CTA falso del 16-08-2026 —escrita por
    // nosotros— disponible en la ventana de cualquier otra redacción.
    expect(LA_FIJA_SYSTEM_PROMPT).not.toMatch(/una frase corta que empuje al botón/);
    expect(LA_FIJA_SYSTEM_PROMPT).not.toMatch(/te paso el menú/i);
    expect(LA_FIJA_SYSTEM_PROMPT).not.toMatch(/tocá Ver/i);
    expect(LA_FIJA_SYSTEM_PROMPT).not.toMatch(/quedarte callado también vale/i);
  });

  it('pero sigue prohibiendo afirmar un envío sin confirmación', () => {
    // Esto es lo que NO se quitó, y es lo que importa cuando el despacho falla:
    // ahí sí hay ronda de redacción, y ahí sí puede mentir.
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Solo si dice que se envió puedes decir/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Sin esa confirmación, no lo digas/);
  });

  it('prohíbe la coletilla exacta que apareció en Production', () => {
    // La respuesta real terminó en "¿Querés que te cuente precios o algo más?",
    // que después de mandar el menú deshace justo lo que se acaba de hacer.
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(
      /ni preguntar si quiere que le cuentes los precios/,
    );
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/volver a ofrecerlos deshace lo que acabas de/);
  });

  it('el dato concreto sigue exigiendo la herramienta: el grounding no se afloja', () => {
    // El ajuste es de UX. Si el agente afirma un precio, sigue teniendo que
    // haberlo consultado.
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/get_menu_items, y contestas ese dato/);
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

// ── Delivery, botón y provocaciones (Fase 6D.2F.7) ──────────────────────────

describe('prompt — el delivery se cotiza en el menú, no en el chat', () => {
  it('confirma que hay delivery pero prohíbe estimar el precio', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Sí hay delivery/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/no lo estimes, no lo aproximes/);
  });

  it('la pregunta por el envío se contesta MANDANDO el menú', () => {
    // Es la corrección del 20-08-2026: ante "precio del delivery" el agente
    // mandó a preguntarle al equipo un dato que el sistema calcula solo.
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/cuánto sale el delivery/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/manda el menú con send_menu/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Nunca le digas que consulte con el equipo por el/);
  });

  it('una ubicación compartida SIEMPRE llegó', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Jamás contestes que no la recibiste/);
  });

  it('el botón se REENVÍA en vez de explicarse con más palabras', () => {
    // El 28-08-2026 el cliente preguntó "eso es un botón o qué" y recibió una
    // explicación SIN botón: el botón quedó arriba y se perdió.
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/pregunte CÓMO o DÓNDE se pide/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Reenviarlo NO es pesado/);
  });

  it('si con el botón delante sigue sin poder, ofrece una persona', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/puede ayudarle a cerrar el pedido/);
  });
});

describe('prompt — provocaciones', () => {
  it('nunca devuelve un insulto ni discute', () => {
    // El 20-08-2026 el agente contestó "vos no servís" y "sos un pedorro gato".
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Nunca devuelvas un insulto/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/no discutes con nadie/);
  });

  it('no se va de tema aunque le insistan', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/No sigas el juego de temas que no son La Fija/);
  });

  it('ante un tema ajeno reencauza en UNA frase, sin opinar', () => {
    // El comentario del 28-08-2026 sobre un país es justo el material con el
    // que no se puede conversar: cualquier respuesta abierta invita a seguir.
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Ahí NO conversas: reencauzas/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Atendemos de/);
  });
});

// ── QR y ubicación (Fase 6D.2F.7.3) ─────────────────────────────────────────

describe('prompt — el QR no lo manda el agente', () => {
  it('explica que el QR sale al confirmar el pedido, con el total', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/TÚ no mandas el QR/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/ya viene con el TOTAL/);
  });

  it('sin menú en la conversación, primero el botón', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/todavía no le mandaste el menú/);
  });

  it('prohíbe pasar datos de pago por su cuenta, y dice por qué', () => {
    // Un pago sin pedido no se puede cruzar con nada: el comprobante cae a
    // revisión manual sin monto conocido (ver lib/payment-proof/association).
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Nunca le pases un QR ni datos de una cuenta/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/esa plata queda en el aire/);
  });
});

describe('prompt — la ubicación', () => {
  it('lleva el enlace real de Maps, entero', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toContain(
      'https://maps.app.goo.gl/RswU1CdCKenA3B76A?g_st=ic',
    );
  });

  it('exige copiarlo tal cual y prohíbe inventar otro', () => {
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/se copia TAL CUAL/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/no armes otro enlace de mapas/);
  });

  it('lleva la referencia del local, y prohíbe ampliarla', () => {
    // Una dirección a medias manda a alguien a dar vueltas, y una inventada lo
    // manda a otro lado. El agente solo sabe esta línea.
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/5to anillo/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/Santos Dumont, al lado del cajero del Banco Unión/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(
      /no\s+agregues calles, números ni puntos de referencia que no estén escritos/,
    );
  });

  it('la vieja regla ya no le prohíbe dar la dirección', () => {
    // Antes decía "no digas que enviaste un enlace, un QR ni una ubicación", y
    // eso ahora sería falso para la dirección: el enlace va DENTRO de su texto.
    expect(LA_FIJA_SYSTEM_PROMPT).not.toMatch(/No digas que enviaste un enlace/);
    expect(LA_FIJA_SYSTEM_PROMPT).toMatch(/No digas que enviaste un QR/);
  });
});
