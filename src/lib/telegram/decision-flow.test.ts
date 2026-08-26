import { describe, it, expect } from 'vitest';
import { TELEGRAM_CAPTION_MAX_CHARS, TELEGRAM_KEYBOARD_REMOVED } from '@/lib/alerts/telegram';
import type { DecideAttemptOutcome } from '@/lib/payment-proof/decide-attempt';
import { parseCallbackToken } from './callback-token';
import {
  ACK_ACCION_INVALIDA,
  ACK_PROCESANDO,
  applyDecisionToCaption,
  AVISO_WHATSAPP_FALLIDO,
  BOTON_CONFIRMAR,
  BOTON_RECHAZAR,
  BOTON_SI_CONFIRMAR,
  BOTON_SI_RECHAZAR,
  BOTON_VOLVER,
  confirmKeyboard,
  decisionForAction,
  describeOutcome,
  ESTADO_ETIQUETA,
  ESTADO_NO_VERIFICADO,
  initialKeyboard,
  keyboardAfterOutcome,
  NOTA_REINTENTO,
  stepForAction,
  TELEGRAM_TEXT_MAX_CHARS,
} from './decision-flow';

/**
 * LA MÁQUINA DE DOS PASOS Y LA REESCRITURA DEL AVISO.
 *
 * Dos propiedades mandan aquí. Que el estado que se muestra salga del RESULTADO
 * y no del botón —si otra persona decidió lo contrario hace dos segundos, el
 * mensaje tiene que decir la verdad— y que reescribir el caption no se lleve por
 * delante el total, la hora ni el enlace, que es lo único accionable.
 */

const SECRETO = 'secreto-hmac-de-callbacks-con-mas-de-32';
const ATTEMPT = 'bbbbbbbb-2222-4333-8444-555555555555';
const AHORA = Date.parse('2026-08-25T18:30:00.000Z');

/** Un aviso real, con la forma exacta que produce `buildStaffProofMessage`. */
const CAPTION = [
  '🧾 Comprobante recibido',
  '',
  'Pedido: ORD-000042',
  'Cliente: Juan García',
  'Modalidad: Delivery',
  'Productos:',
  '• 1 × Doble o Nada — Bs 32,00',
  '• 1 × Hat Trick — Bs 42,00',
  '• 1 × Lomito Jackpot — Bs 25,00',
  'Envío: Bs 10,00',
  'Total: Bs 109,00',
  'Estado: Pendiente de revisión',
  'Hora: 25/08/2026, 14:30',
  '',
  '💬 Abrir chat: https://wa.me/59171234567',
].join('\n');

const ganado = (over: Partial<Extract<DecideAttemptOutcome, { ok: true }>> = {}) =>
  ({
    ok: true,
    reviewStatus: 'accepted',
    reviewedAt: '2026-08-25T18:29:00.000Z',
    repeated: false,
    notification: 'sent',
    ...over,
  }) as DecideAttemptOutcome;

describe('acciones y pasos', () => {
  it('minúscula pide confirmación, mayúscula decide, `b` vuelve', () => {
    expect(stepForAction('a')).toBe('prompt');
    expect(stepForAction('r')).toBe('prompt');
    expect(stepForAction('A')).toBe('commit');
    expect(stepForAction('R')).toBe('commit');
    expect(stepForAction('b')).toBe('back');
  });

  it('cada acción sabe qué decisión representa', () => {
    expect(decisionForAction('a')).toBe('accepted');
    expect(decisionForAction('A')).toBe('accepted');
    expect(decisionForAction('r')).toBe('rejected');
    expect(decisionForAction('R')).toBe('rejected');
    expect(decisionForAction('b')).toBeNull();
  });
});

describe('teclados', () => {
  it('el inicial lleva los dos botones del panel, firmados con `a` y `r`', () => {
    const k = initialKeyboard(ATTEMPT, SECRETO);
    const fila = k?.inlineKeyboard[0] ?? [];

    expect(fila).toHaveLength(2);
    expect(fila[0].text).toBe(BOTON_CONFIRMAR);
    expect(fila[1].text).toBe(BOTON_RECHAZAR);
    expect(BOTON_CONFIRMAR).toContain('Confirmar pago');
    expect(BOTON_RECHAZAR).toContain('Rechazar');

    expect(parseCallbackToken(fila[0].callbackData, SECRETO)).toEqual({
      ok: true,
      action: 'a',
      attemptId: ATTEMPT,
    });
    expect(parseCallbackToken(fila[1].callbackData, SECRETO)).toEqual({
      ok: true,
      action: 'r',
      attemptId: ATTEMPT,
    });
  });

  it('el de confirmación lleva la acción en MAYÚSCULA y un `Volver`', () => {
    const aceptar = confirmKeyboard('accepted', ATTEMPT, SECRETO)?.inlineKeyboard[0] ?? [];
    expect(aceptar[0].text).toBe(BOTON_SI_CONFIRMAR);
    expect(aceptar[1].text).toBe(BOTON_VOLVER);
    expect(parseCallbackToken(aceptar[0].callbackData, SECRETO)).toMatchObject({ action: 'A' });
    expect(parseCallbackToken(aceptar[1].callbackData, SECRETO)).toMatchObject({ action: 'b' });

    const rechazar = confirmKeyboard('rejected', ATTEMPT, SECRETO)?.inlineKeyboard[0] ?? [];
    expect(rechazar[0].text).toBe(BOTON_SI_RECHAZAR);
    expect(parseCallbackToken(rechazar[0].callbackData, SECRETO)).toMatchObject({ action: 'R' });
  });

  it('todos los callback_data caben en 64 bytes', () => {
    const teclados = [
      initialKeyboard(ATTEMPT, SECRETO),
      confirmKeyboard('accepted', ATTEMPT, SECRETO),
      confirmKeyboard('rejected', ATTEMPT, SECRETO),
    ];
    for (const k of teclados) {
      for (const b of k?.inlineKeyboard[0] ?? []) {
        expect(new TextEncoder().encode(b.callbackData).length).toBeLessThanOrEqual(64);
      }
    }
  });

  it('sin poder firmar no se pinta teclado', () => {
    expect(initialKeyboard('no-es-uuid', SECRETO)).toBeNull();
    expect(confirmKeyboard('accepted', ATTEMPT, '')).toBeNull();
  });
});

describe('describeOutcome — el estado sale del RESULTADO, no del botón', () => {
  it('ganado y avisado: estado real, fecha y sin advertencia', () => {
    const d = describeOutcome(ganado(), AHORA);
    expect(d.estado).toBe(ESTADO_ETIQUETA.accepted);
    expect(d.final).toBe(true);
    expect(d.extras.some((l) => l.startsWith('Decidido: '))).toBe(true);
    expect(d.extras).not.toContain(AVISO_WHATSAPP_FALLIDO);
  });

  it('ganado con WhatsApp fallido: la advertencia EXACTA', () => {
    const d = describeOutcome(ganado({ notification: 'failed' }), AHORA);
    expect(d.extras).toContain(AVISO_WHATSAPP_FALLIDO);
    expect(AVISO_WHATSAPP_FALLIDO).toBe(
      '⚠️ No se pudo avisar al cliente por WhatsApp. Contactar manualmente.',
    );
  });

  it('rechazo ganado dice «Pago rechazado»', () => {
    const d = describeOutcome(ganado({ reviewStatus: 'rejected' }), AHORA);
    expect(d.estado).toBe(ESTADO_ETIQUETA.rejected);
  });

  it('repetido: estado real, SIN advertencia, y cerrado', () => {
    const d = describeOutcome(
      ganado({ repeated: true, notification: undefined, reviewedAt: '2026-08-01T10:00:00.000Z' }),
      AHORA,
    );
    expect(d.estado).toBe(ESTADO_ETIQUETA.accepted);
    expect(d.final).toBe(true);
    expect(d.extras).not.toContain(AVISO_WHATSAPP_FALLIDO);
  });

  it('CONFLICTO: se muestra lo que HAY, no lo que se pulsó', () => {
    // Se pulsó rechazar y ganó una aceptación de otra persona.
    const d = describeOutcome({ ok: false, reason: 'conflict', current: 'accepted' }, AHORA);
    expect(d.estado).toBe(ESTADO_ETIQUETA.accepted);
    expect(d.extras[0]).toContain('Otra persona ya decidió');
    expect(d.final).toBe(true);
  });

  it('conflicto sin estado conocido no inventa uno', () => {
    const d = describeOutcome({ ok: false, reason: 'conflict', current: null }, AHORA);
    expect(d.estado).toBe(ESTADO_ETIQUETA.pending_review);
  });

  it('not_found y already_settled cierran el mensaje', () => {
    const nf = describeOutcome({ ok: false, reason: 'not_found', current: null }, AHORA);
    expect(nf.estado).toBe('Pago no disponible');
    expect(nf.final).toBe(true);

    const as = describeOutcome({ ok: false, reason: 'already_settled', current: null }, AHORA);
    expect(as.estado).toBe('Pedido con pago resuelto');
    expect(as.final).toBe(true);
  });

  it('error: NO afirma NINGÚN estado, porque no se conoce (M1)', () => {
    const d = describeOutcome({ ok: false, reason: 'error' }, AHORA);

    expect(d.final).toBe(false);
    // El texto exacto, no un `toContain` complaciente.
    expect(d.estado).toBe('No se pudo verificar la decisión');
    expect(d.estado).toBe(ESTADO_NO_VERIFICADO);

    // Los TRES estados posibles están prohibidos aquí: un timeout pudo llegar
    // después del commit, así que cualquiera de los tres podría ser mentira.
    expect(d.estado).not.toBe(ESTADO_ETIQUETA.pending_review);
    expect(d.estado).not.toBe(ESTADO_ETIQUETA.accepted);
    expect(d.estado).not.toBe(ESTADO_ETIQUETA.rejected);

    expect(d.extras).toEqual([`Nota: ${NOTA_REINTENTO}`]);
    expect(NOTA_REINTENTO).toBe(
      'Vuelve a intentarlo. Si la decisión ya fue registrada, el sistema mostrará el estado real sin duplicar el aviso.',
    );
    // El texto del panel afirmaría que no se escribió. No se sabe.
    expect(d.extras.join(' ')).not.toContain('No se pudo registrar la decisión');
  });

  it('el caption del error no contiene NINGUNA de las tres etiquetas de estado', () => {
    const nuevo = applyDecisionToCaption(
      CAPTION,
      describeOutcome({ ok: false, reason: 'error' }, AHORA),
    );

    expect(nuevo).toContain('Estado: No se pudo verificar la decisión');
    // La original decía «Pendiente de revisión»: se sustituyó, no se conservó.
    expect(nuevo).not.toContain('Estado: Pendiente de revisión');
    expect(nuevo).not.toContain('Estado: Pago confirmado');
    expect(nuevo).not.toContain('Estado: Pago rechazado');
    expect(nuevo).toContain(
      'Vuelve a intentarlo. Si la decisión ya fue registrada, el sistema mostrará el estado real sin duplicar el aviso.',
    );
    // Y nada de esto se lleva por delante lo que importa.
    expect(nuevo).toContain('Total: Bs 109,00');
    expect(nuevo).toContain('Hora: 25/08/2026, 14:30');
    expect(nuevo).toContain('💬 Abrir chat: https://wa.me/59171234567');
    expect(nuevo.length).toBeLessThanOrEqual(TELEGRAM_CAPTION_MAX_CHARS);
  });

  it('reformatear un error dos veces no duplica la nota ni el estado', () => {
    const d = describeOutcome({ ok: false, reason: 'error' }, AHORA);
    const una = applyDecisionToCaption(CAPTION, d);
    const dos = applyDecisionToCaption(una, d);

    expect(dos).toBe(una);
    expect(dos.split('\n').filter((l) => l.startsWith('Nota: '))).toHaveLength(1);
    expect(dos.split('\n').filter((l) => l.startsWith('Estado: '))).toHaveLength(1);
  });

  it('un reviewedAt ilegible cae a la hora actual sin romper nada', () => {
    const d = describeOutcome(ganado({ reviewedAt: null }), AHORA);
    expect(d.extras[0]).toMatch(/^Decidido: .+/);
  });
});

describe('keyboardAfterOutcome', () => {
  it('un desenlace final retira los botones', () => {
    const d = describeOutcome(ganado(), AHORA);
    expect(keyboardAfterOutcome(d, ATTEMPT, SECRETO)).toEqual(TELEGRAM_KEYBOARD_REMOVED);
    expect(TELEGRAM_KEYBOARD_REMOVED.inlineKeyboard).toEqual([]);
  });

  it('un error repone el teclado INICIAL, no el de confirmación', () => {
    // Reintentar vuelve a pedir los dos toques: un dedo torcido sobre un
    // mensaje ya abierto no puede decidir un pago sin confirmarlo.
    const d = describeOutcome({ ok: false, reason: 'error' }, AHORA);
    const k = keyboardAfterOutcome(d, ATTEMPT, SECRETO);
    expect(k?.inlineKeyboard[0][0].text).toBe(BOTON_CONFIRMAR);
    expect(parseCallbackToken(k?.inlineKeyboard[0][0].callbackData ?? '', SECRETO)).toMatchObject({
      action: 'a',
    });
  });
});

describe('applyDecisionToCaption — con ancla', () => {
  const d = describeOutcome(ganado(), AHORA);
  const nuevo = applyDecisionToCaption(CAPTION, d);

  it('sustituye la línea de estado EN SU SITIO', () => {
    expect(nuevo).toContain('Estado: Pago confirmado');
    expect(nuevo).not.toContain('Estado: Pendiente de revisión');

    const lineas = nuevo.split('\n');
    expect(lineas.indexOf('Estado: Pago confirmado')).toBeGreaterThan(
      lineas.indexOf('Total: Bs 109,00'),
    );
    expect(lineas.indexOf('Estado: Pago confirmado')).toBeLessThan(
      lineas.findIndex((l) => l.startsWith('Hora: ')),
    );
  });

  it('conserva pedido, cliente, modalidad, productos, envío, total, hora y enlace', () => {
    for (const linea of [
      'Pedido: ORD-000042',
      'Cliente: Juan García',
      'Modalidad: Delivery',
      'Productos:',
      '• 1 × Doble o Nada — Bs 32,00',
      '• 1 × Hat Trick — Bs 42,00',
      '• 1 × Lomito Jackpot — Bs 25,00',
      'Envío: Bs 10,00',
      'Total: Bs 109,00',
      'Hora: 25/08/2026, 14:30',
      '💬 Abrir chat: https://wa.me/59171234567',
    ]) {
      expect(nuevo, linea).toContain(linea);
    }
  });

  it('añade la fecha de decisión debajo del estado', () => {
    const lineas = nuevo.split('\n');
    const i = lineas.indexOf('Estado: Pago confirmado');
    expect(lineas[i + 1]).toMatch(/^Decidido: /);
  });

  it('no añade parse_mode ni marcado', () => {
    expect(nuevo).not.toContain('*');
    expect(nuevo).not.toContain('_');
    expect(nuevo).not.toContain('```');
  });
});

describe('applyDecisionToCaption — idempotencia', () => {
  it('reintentar no duplica «Decidido», ni la nota, ni la advertencia', () => {
    const fallido = describeOutcome(ganado({ notification: 'failed' }), AHORA);
    const uno = applyDecisionToCaption(CAPTION, fallido);
    const dos = applyDecisionToCaption(uno, fallido);
    const tres = applyDecisionToCaption(dos, fallido);

    const cuenta = (t: string, aguja: string) => t.split('\n').filter((l) => l.includes(aguja)).length;

    expect(cuenta(tres, 'Decidido: ')).toBe(1);
    expect(cuenta(tres, AVISO_WHATSAPP_FALLIDO)).toBe(1);
    expect(cuenta(tres, 'Estado: ')).toBe(1);
    expect(dos).toBe(uno);
    expect(tres).toBe(uno);
  });

  it('un segundo desenlace REEMPLAZA al primero, no se acumula', () => {
    const primero = applyDecisionToCaption(
      CAPTION,
      describeOutcome(ganado({ notification: 'failed' }), AHORA),
    );
    const segundo = applyDecisionToCaption(
      primero,
      describeOutcome({ ok: false, reason: 'conflict', current: 'rejected' }, AHORA),
    );

    expect(segundo).toContain('Estado: Pago rechazado');
    expect(segundo).not.toContain('Estado: Pago confirmado');
    // La advertencia del intento anterior desaparece: ya no aplica.
    expect(segundo).not.toContain(AVISO_WHATSAPP_FALLIDO);
    expect(segundo.split('\n').filter((l) => l.startsWith('Nota: '))).toHaveLength(1);
  });
});

describe('applyDecisionToCaption — sin ancla', () => {
  it('añade el estado ANTES del enlace cuando no hay línea `Estado:`', () => {
    const sinEstado = [
      '⚠️ Comprobante para revisión manual',
      '',
      'Motivo: no se pudo identificar el pedido',
      'Hora: 25/08/2026, 14:30',
      '',
      '💬 Abrir chat: https://wa.me/59171234567',
    ].join('\n');

    const nuevo = applyDecisionToCaption(sinEstado, describeOutcome(ganado(), AHORA));
    const lineas = nuevo.split('\n');

    expect(nuevo).toContain('Estado: Pago confirmado');
    expect(lineas.indexOf('Estado: Pago confirmado')).toBeLessThan(
      lineas.findIndex((l) => l.startsWith('💬')),
    );
    expect(lineas[lineas.length - 1]).toContain('wa.me');
  });

  it('sin enlace tampoco falla: el estado va al final', () => {
    const nuevo = applyDecisionToCaption('Solo una línea', describeOutcome(ganado(), AHORA));
    expect(nuevo).toContain('Solo una línea');
    expect(nuevo).toContain('Estado: Pago confirmado');
  });

  it('un cuerpo vacío no rompe nada', () => {
    const nuevo = applyDecisionToCaption('', describeOutcome(ganado(), AHORA));
    expect(nuevo).toContain('Estado: Pago confirmado');
  });
});

describe('applyDecisionToCaption — el tope de 1024', () => {
  /** Un aviso con el máximo de líneas de producto que permite el formato. */
  const largo = [
    '🧾 Comprobante recibido',
    '',
    'Pedido: ORD-000099',
    'Cliente: Un Nombre Bastante Largo De Cliente',
    'Modalidad: Delivery',
    'Productos:',
    ...Array.from({ length: 10 }, (_, i) => `• 3 × Producto de nombre larguísimo ${i} — Bs 123,45`),
    '• … y 7 productos más',
    'Envío: Bs 10,00',
    'Total: Bs 1.234,50',
    'Estado: Pendiente de revisión',
    'Hora: 25/08/2026, 14:30',
    '',
    '💬 Abrir chat: https://wa.me/59171234567',
  ].join('\n');

  it('el resultado NUNCA pasa de 1024 caracteres', () => {
    const fallido = describeOutcome(ganado({ notification: 'failed' }), AHORA);
    const nuevo = applyDecisionToCaption(largo, fallido);
    expect(nuevo.length).toBeLessThanOrEqual(TELEGRAM_CAPTION_MAX_CHARS);
  });

  it('lo que se sacrifica son PRODUCTOS, nunca lo protegido', () => {
    // Se fuerza el recorte con un tope pequeño: lo que sobreviva es lo que el
    // diseño considera irrenunciable.
    const fallido = describeOutcome(ganado({ notification: 'failed' }), AHORA);
    const nuevo = applyDecisionToCaption(largo, fallido, 400);

    expect(nuevo.length).toBeLessThanOrEqual(400);
    expect(nuevo).toContain('Estado: Pago confirmado');
    expect(nuevo).toContain(AVISO_WHATSAPP_FALLIDO);
    expect(nuevo).toContain('Total: Bs 1.234,50');
    expect(nuevo).toContain('Hora: 25/08/2026, 14:30');
    expect(nuevo).toContain('💬 Abrir chat: https://wa.me/59171234567');
    // Y quedó marca de que falta algo.
    expect(nuevo).toContain('…');
  });

  it('no parte pares sustitutos: se sueltan líneas ENTERAS', () => {
    const conEmojis = [
      '🧾 Comprobante recibido',
      '',
      'Pedido: ORD-000100',
      'Productos:',
      ...Array.from({ length: 12 }, (_, i) => `• 1 × 👨‍👩‍👧 Combo familiar 😀🍟🍗 número ${i}`),
      'Total: Bs 500,00',
      'Estado: Pendiente de revisión',
      'Hora: 25/08/2026, 14:30',
      '',
      '💬 Abrir chat: https://wa.me/59171234567',
    ].join('\n');

    const nuevo = applyDecisionToCaption(conEmojis, describeOutcome(ganado(), AHORA), 300);

    expect(nuevo.length).toBeLessThanOrEqual(300);
    expect(nuevo).not.toContain('�');
    // Ninguna línea de producto quedó a medias: o está entera o no está.
    for (const l of nuevo.split('\n').filter((x) => x.startsWith('• '))) {
      expect(l).toMatch(/número \d+$/);
    }
  });

  it('para TEXTO el tope es el de editMessageText', () => {
    expect(TELEGRAM_TEXT_MAX_CHARS).toBe(4096);
    const nuevo = applyDecisionToCaption(largo, describeOutcome(ganado(), AHORA), TELEGRAM_TEXT_MAX_CHARS);
    // Con 4096 de margen no se recorta nada.
    expect(nuevo).toContain('• 3 × Producto de nombre larguísimo 9 — Bs 123,45');
  });
});

describe('indicadores de recorte del aviso ORIGINAL (B1)', () => {
  const d = describeOutcome(ganado(), AHORA);

  /** Un aviso que `fitCaption` ya recortó al enviarlo: dejó un `…` suelto. */
  const conMarcaSuelta = [
    '🧾 Comprobante recibido',
    '',
    'Pedido: ORD-000077',
    'Productos:',
    '• 1 × Doble o Nada — Bs 32,00',
    '…',
    'Total: Bs 109,00',
    'Estado: Pendiente de revisión',
    'Hora: 25/08/2026, 14:30',
    '',
    '💬 Abrir chat: https://wa.me/59171234567',
  ].join('\n');

  /** Un aviso con más de diez productos: el propio `itemLines` lo resume. */
  const conResumen = [
    '🧾 Comprobante recibido',
    '',
    'Pedido: ORD-000078',
    'Productos:',
    '• 1 × Doble o Nada — Bs 32,00',
    '• 1 × Hat Trick — Bs 42,00',
    '• … y 3 productos más',
    'Total: Bs 109,00',
    'Estado: Pendiente de revisión',
    'Hora: 25/08/2026, 14:30',
    '',
    '💬 Abrir chat: https://wa.me/59171234567',
  ].join('\n');

  it('un `…` del aviso original SOBREVIVE a la decisión', () => {
    // Borrarlo dejaría un mensaje que parece completo y no lo está.
    const nuevo = applyDecisionToCaption(conMarcaSuelta, d);

    expect(nuevo.split('\n').filter((l) => l === '…')).toHaveLength(1);
    expect(nuevo).toContain('Estado: Pago confirmado');
    expect(nuevo).toContain('Total: Bs 109,00');
    expect(nuevo).toContain('💬 Abrir chat: https://wa.me/59171234567');
  });

  it('`• … y 3 productos más` se conserva EXACTAMENTE una vez', () => {
    const nuevo = applyDecisionToCaption(conResumen, d);

    expect(nuevo.split('\n').filter((l) => l === '• … y 3 productos más')).toHaveLength(1);
    // Y no se le añade otra marca al lado: ya avisa de lo que falta.
    expect(nuevo.split('\n').filter((l) => l === '…')).toHaveLength(0);
  });

  it('tres pasadas no duplican el indicador ni nada de lo añadido', () => {
    const fallido = describeOutcome(ganado({ notification: 'failed' }), AHORA);

    let cuerpo = conResumen;
    for (let i = 0; i < 3; i++) cuerpo = applyDecisionToCaption(cuerpo, fallido);

    const lineas = cuerpo.split('\n');
    expect(lineas.filter((l) => l === '• … y 3 productos más')).toHaveLength(1);
    expect(lineas.filter((l) => l.startsWith('Estado: '))).toHaveLength(1);
    expect(lineas.filter((l) => l.startsWith('Decidido: '))).toHaveLength(1);
    expect(lineas.filter((l) => l === AVISO_WHATSAPP_FALLIDO)).toHaveLength(1);
    expect(cuerpo).toContain('Total: Bs 109,00');
    expect(cuerpo).toContain('Hora: 25/08/2026, 14:30');
    expect(cuerpo).toContain('💬 Abrir chat: https://wa.me/59171234567');
  });

  it('si el recorte se lleva el resumen, se repone una marca en su lugar', () => {
    // `• … y 3 productos más` empieza por `• `, así que el recortador puede
    // soltarlo. Cuando eso pasa, el mensaje se quedaría SIN aviso de omisión.
    // El tope se calibra solo: uno menos de lo que ocupa sin recortar, para que
    // el recorte tenga que actuar sí o sí y el test no dependa de contar a mano.
    const sinRecortar = applyDecisionToCaption(conResumen, d, TELEGRAM_CAPTION_MAX_CHARS);
    const apretado = sinRecortar.length - 1;

    const nuevo = applyDecisionToCaption(conResumen, d, apretado);
    const lineas = nuevo.split('\n');

    expect(nuevo.length).toBeLessThanOrEqual(apretado);
    // El resumen se fue…
    expect(lineas).not.toContain('• … y 3 productos más');
    // …y en su lugar quedó la marca. Exactamente una.
    expect(lineas.filter((l) => l === '…')).toHaveLength(1);
    expect(nuevo).toContain('Estado: Pago confirmado');
    expect(nuevo).toContain('Total: Bs 109,00');
    expect(nuevo).toContain('💬 Abrir chat: https://wa.me/59171234567');
  });
});

describe('el tope REAL de 1024, con un cuerpo que de verdad lo cruza (B5)', () => {
  /**
   * Un aviso que ya llega al límite: 22 productos de nombre largo.
   *
   * Es más de lo que emite `itemLines` hoy —diez y un resumen—, y ese es el
   * punto: la garantía no puede depender de que el productor se porte bien.
   */
  const enorme = [
    '🧾 Comprobante recibido',
    '',
    'Pedido: ORD-000123',
    'Cliente: María Fernanda de las Nieves Quispe Villarroel',
    'Modalidad: Delivery',
    'Productos:',
    ...Array.from(
      { length: 22 },
      (_, i) => `• 2 × Hamburguesa doble con papas y bebida grande ${i} — Bs 145,50`,
    ),
    'Envío: Bs 10,00',
    'Total: Bs 3.201,00',
    'Estado: Pendiente de revisión',
    'Hora: 25/08/2026, 14:30',
    '',
    '💬 Abrir chat: https://wa.me/59171234567',
  ].join('\n');

  const fallido = describeOutcome(ganado({ notification: 'failed' }), AHORA);

  it('PRIMERO: el cuerpo con la decisión añadida excedería 1024', () => {
    // Sin esta comprobación el test siguiente sería vacuo: pasaría sin que el
    // recorte llegara a ejecutarse nunca.
    expect(enorme.length).toBeGreaterThan(TELEGRAM_CAPTION_MAX_CHARS);

    const añadido =
      `Estado: ${ESTADO_ETIQUETA.accepted}\nDecidido: 25/08/2026, 14:29\n${AVISO_WHATSAPP_FALLIDO}`
        .length;
    expect(enorme.length + añadido).toBeGreaterThan(TELEGRAM_CAPTION_MAX_CHARS);
  });

  it('DESPUÉS: el resultado cabe y conserva todo lo irrenunciable', () => {
    const nuevo = applyDecisionToCaption(enorme, fallido);

    expect(nuevo.length).toBeLessThanOrEqual(TELEGRAM_CAPTION_MAX_CHARS);
    expect(nuevo).toContain('Estado: Pago confirmado');
    expect(nuevo).toContain(AVISO_WHATSAPP_FALLIDO);
    expect(nuevo).toMatch(/^Decidido: .+$/m);
    expect(nuevo).toContain('Total: Bs 3.201,00');
    expect(nuevo).toContain('Hora: 25/08/2026, 14:30');
    expect(nuevo).toContain('💬 Abrir chat: https://wa.me/59171234567');
    // El recorte ocurrió de verdad: quedan menos productos de los 22.
    const productos = nuevo.split('\n').filter((l) => l.startsWith('• '));
    expect(productos.length).toBeLessThan(22);
    // Y queda dicho que falta algo.
    expect(nuevo.split('\n').filter((l) => l === '…')).toHaveLength(1);
  });

  it('lo que se suelta son LÍNEAS ENTERAS, con emojis de por medio', () => {
    const conEmojis = enorme.replace(/Hamburguesa/g, '🍔👨‍👩‍👧 Hamburguesa');
    expect(conEmojis.length).toBeGreaterThan(TELEGRAM_CAPTION_MAX_CHARS);

    const nuevo = applyDecisionToCaption(conEmojis, fallido);

    expect(nuevo.length).toBeLessThanOrEqual(TELEGRAM_CAPTION_MAX_CHARS);
    expect(nuevo).not.toContain('�');
    for (const l of nuevo.split('\n').filter((x) => x.startsWith('• '))) {
      // O está la línea completa —termina en su precio— o no está.
      expect(l).toMatch(/— Bs 145,50$/);
    }
    // Ningún par sustituto partido: recodificar no cambia nada.
    expect([...nuevo].join('')).toBe(nuevo);
  });
});

describe('saneado y textos', () => {
  it('un estado con controles no descuadra el caption', () => {
    const hostil = describeOutcome(
      { ok: false, reason: 'conflict', current: 'accepted' },
      AHORA,
    );
    const nuevo = applyDecisionToCaption(
      CAPTION.replace('Cliente: Juan García', 'Cliente: Ana Quispe‮'),
      hostil,
    );
    // El saneado del cuerpo original es cosa del aviso; lo que esta función
    // garantiza es que lo que ELLA añade sale en una sola línea.
    const estado = nuevo.split('\n').filter((l) => l.startsWith('Estado: '));
    expect(estado).toHaveLength(1);
  });

  it('el ACK de proceso es corto y no promete nada', () => {
    expect(ACK_PROCESANDO).toBe('Procesando…');
    expect(ACK_PROCESANDO.length).toBeLessThanOrEqual(200);
  });

  it('el ACK de acción inválida no menciona la firma (M2)', () => {
    expect(ACK_ACCION_INVALIDA).toBe(
      'Esta acción ya no es válida. Actualiza el mensaje o usa el dashboard.',
    );
    // Cabe en la alerta de Telegram.
    expect(ACK_ACCION_INVALIDA.length).toBeLessThanOrEqual(200);
    // Y no le dice a quien prueba tokens por dónde va bien.
    for (const filtracion of ['firma', 'HMAC', 'secreto', 'token', 'signature']) {
      expect(ACK_ACCION_INVALIDA.toLowerCase()).not.toContain(filtracion.toLowerCase());
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LA UBICACIÓN SOBREVIVE A LA DECISIÓN
//
// El bloque `📍` es nuevo en el caption. Esto fija que decidir sobre el
// comprobante NO se lo lleva por delante: el recorte solo suelta líneas de
// producto, y el ancla de la decisión sigue siendo `Estado:`.
// ═══════════════════════════════════════════════════════════════════════════

describe('el bloque de ubicación frente al flujo de decisión', () => {
  const CON_UBICACION = [
    '🧾 Comprobante recibido',
    '',
    'Pedido: ORD-000042',
    'Cliente: Juan García',
    'Modalidad: Delivery',
    'Productos:',
    '• 1 × Doble o Nada — Bs 32,00',
    'Envío: Bs 10,00',
    'Total: Bs 42,00',
    '',
    '📍 Ubicación del delivery:',
    'https://www.google.com/maps/search/?api=1&query=-17.8405,-63.1818',
    '',
    'Estado: Pendiente de revisión',
    'Hora: 25/08/2026, 14:30',
    '',
    '💬 Abrir chat: https://wa.me/59171234567',
  ].join('\n');

  it('confirmar el pago conserva la ubicación intacta', () => {
    const nuevo = applyDecisionToCaption(CON_UBICACION, describeOutcome(ganado(), AHORA));
    expect(nuevo).toContain('📍 Ubicación del delivery:');
    expect(nuevo).toContain('https://www.google.com/maps/search/?api=1&query=-17.8405,-63.1818');
    // Y el estado sí se sustituyó en su sitio.
    expect(nuevo).not.toContain('Estado: Pendiente de revisión');
  });

  it('reintentar la decisión no duplica la ubicación', () => {
    const d = describeOutcome(ganado(), AHORA);
    const una = applyDecisionToCaption(CON_UBICACION, d);
    const dos = applyDecisionToCaption(una, d);
    expect(dos).toBe(una);
    expect(dos.split('\n').filter((l) => l.startsWith('📍'))).toHaveLength(1);
  });

  it('el enlace del mapa NO se confunde con el enlace de chat del final', () => {
    const nuevo = applyDecisionToCaption(CON_UBICACION, describeOutcome(ganado(), AHORA));
    const lineas = nuevo.split('\n');
    const ultima = [...lineas].reverse().find((l) => l !== '') as string;
    expect(ultima.startsWith('💬')).toBe(true);
  });

  it('cuando hay que recortar, se sueltan PRODUCTOS y no la ubicación', () => {
    const muchos = [
      '🧾 Comprobante recibido',
      '',
      'Pedido: ORD-000042',
      'Modalidad: Delivery',
      'Productos:',
      ...Array.from({ length: 60 }, (_, i) => `• 1 × Producto larguísimo número ${i} — Bs 32,00`),
      'Total: Bs 109,00',
      '',
      '📍 Ubicación del delivery:',
      'https://www.google.com/maps/search/?api=1&query=-17.8405,-63.1818',
      '',
      'Estado: Pendiente de revisión',
      'Hora: 25/08/2026, 14:30',
      '',
      '💬 Abrir chat: https://wa.me/59171234567',
    ].join('\n');

    const nuevo = applyDecisionToCaption(muchos, describeOutcome(ganado(), AHORA));
    expect(nuevo.length).toBeLessThanOrEqual(TELEGRAM_CAPTION_MAX_CHARS);
    expect(nuevo).toContain('📍 Ubicación del delivery:');
    expect(nuevo).toContain('https://www.google.com/maps/search/?api=1&query=-17.8405,-63.1818');
    expect(nuevo).toContain('💬 Abrir chat: https://wa.me/59171234567');
  });
});
