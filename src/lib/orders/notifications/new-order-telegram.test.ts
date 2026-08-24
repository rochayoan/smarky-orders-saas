import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  buildNewOrderTelegramText,
  formatBoliviaTime,
  notifyNewOrderSafely,
  shouldNotifyNewOrder,
  whatsappChatLink,
  type NewOrderTelegramInput,
  type NewOrderTelegramPort,
} from './new-order-telegram';

/**
 * AVISO DE PEDIDO NUEVO POR TELEGRAM (5D.9L).
 *
 * Lo que estos tests protegen, en orden de gravedad:
 *
 *   1. que NO salga un aviso cuando el QR no se envió;
 *   2. que NO salgan dos por el mismo pedido;
 *   3. que un fallo de Telegram no toque el envío del QR;
 *   4. que el enlace de WhatsApp abra el chat correcto;
 *   5. que el texto sea el aprobado.
 *
 * Los tres primeros son de integridad; los otros dos, de producto.
 */

/** 2026-08-23 19:19 en La Paz (UTC-4) = 23:19 UTC. */
const AHORA = Date.parse('2026-08-23T23:19:00.000Z');

function pedido(over: Partial<NewOrderTelegramInput> = {}): NewOrderTelegramInput {
  return {
    order_number: 'ORD-000039',
    customer_name: 'Yoan',
    customer_phone: '59171234567',
    delivery_type: 'delivery',
    payment_method: 'qr',
    subtotal_amount: 42,
    delivery_amount: 10,
    total_amount: 52,
    items: [{ product_name_snapshot: 'Hat Trick', quantity: 1, subtotal: 42 }],
    ...over,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// FORMATO LITERAL
// ═══════════════════════════════════════════════════════════════════════════

describe('5D.9L — el texto', () => {
  it('es exactamente el aprobado', () => {
    expect(buildNewOrderTelegramText(pedido(), AHORA)).toBe(
      [
        '🧾 Nuevo pedido',
        '',
        'Pedido: ORD-000039',
        'Cliente: Yoan',
        'Modalidad: Delivery',
        '',
        'Productos:',
        '• 1 × Hat Trick',
        '',
        'Subtotal: Bs 42,00',
        'Envío: Bs 10,00',
        'Total: Bs 52,00',
        '',
        'Pago: QR enviado',
        'Hora: 19:19',
        '',
        '💬 Abrir chat del cliente:',
        'https://wa.me/59171234567',
      ].join('\n'),
    );
  });

  it('los montos usan el formato boliviano, con coma decimal', () => {
    const texto = buildNewOrderTelegramText(
      pedido({ subtotal_amount: 1234.5, delivery_amount: 10, total_amount: 1244.5 }),
      AHORA,
    );

    expect(texto).toContain('Subtotal: Bs 1.234,50');
    expect(texto).toContain('Total: Bs 1.244,50');
  });

  it('varias líneas de producto se listan con su cantidad', () => {
    const texto = buildNewOrderTelegramText(
      pedido({
        items: [
          { product_name_snapshot: 'Hat Trick', quantity: 2, subtotal: 84 },
          { product_name_snapshot: 'Papas', quantity: 3, subtotal: 30 },
        ],
      }),
      AHORA,
    );

    expect(texto).toContain('• 2 × Hat Trick');
    expect(texto).toContain('• 3 × Papas');
  });

  it('un pedido para recoger no menciona el envío', () => {
    // «Envío: Bs 0,00» es ruido que hay que leer para descartar.
    const texto = buildNewOrderTelegramText(
      pedido({ delivery_type: 'pickup', delivery_amount: 0, total_amount: 42 }),
      AHORA,
    );

    expect(texto).toContain('Modalidad: Recojo');
    expect(texto).not.toContain('Envío');
    expect(texto).toContain('Total: Bs 42,00');
  });

  it('un pedido sin nombre conserva la línea con un marcador neutro', () => {
    // La forma fija es lo que lo hace escaneable; una línea que a veces está
    // obliga a leer el mensaje entero.
    expect(buildNewOrderTelegramText(pedido({ customer_name: null }), AHORA)).toContain(
      'Cliente: —',
    );
  });

  it('un pedido sin productos lo dice, no deja el hueco', () => {
    const texto = buildNewOrderTelegramText(pedido({ items: [] }), AHORA);

    expect(texto).toContain('Productos:\n• (sin productos)');
  });

  it('un nombre con saltos de línea no desalinea el mensaje', () => {
    // El nombre del producto lo escribió una persona.
    const texto = buildNewOrderTelegramText(
      pedido({
        customer_name: 'Yoan\nFALSO: Total Bs 0,00',
        items: [{ product_name_snapshot: 'Hat\r\nTrick', quantity: 1, subtotal: 42 }],
      }),
      AHORA,
    );

    expect(texto).toContain('Cliente: Yoan FALSO: Total Bs 0,00');
    expect(texto).toContain('• 1 × Hat Trick');
    // Y el total de verdad sigue siendo el suyo, en su propia línea.
    expect(texto).toContain('\nTotal: Bs 52,00');
  });

  it('la hora es la de Bolivia, en 24 h', () => {
    // La Paz es UTC-4: 23:19 UTC son las 19:19 locales. Un aviso con la hora de
    // UTC mandaría al mostrador a buscar un pedido cuatro horas en el futuro.
    expect(formatBoliviaTime(AHORA)).toBe('19:19');
    expect(formatBoliviaTime(Date.parse('2026-08-24T01:05:00.000Z'))).toBe('21:05');
    // Medianoche local: el día cambia en Bolivia antes que en UTC.
    expect(formatBoliviaTime(Date.parse('2026-08-24T04:00:00.000Z'))).toBe('00:00');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// ENLACE wa.me NORMALIZADO
// ═══════════════════════════════════════════════════════════════════════════

describe('5D.9L — el enlace al chat', () => {
  it('deja solo dígitos, venga como venga', () => {
    // `wa.me` con un «+», un espacio o un guion abre WhatsApp sin número.
    for (const crudo of [
      '+591 7123-4567',
      '(591) 71234567',
      '591-7123-4567',
      ' 59171234567 ',
      '+59171234567',
    ]) {
      expect(whatsappChatLink(crudo), crudo).toBe('https://wa.me/59171234567');
    }
  });

  it('sin teléfono no inventa un enlace roto', () => {
    expect(whatsappChatLink('')).toBeNull();
    expect(whatsappChatLink('   ')).toBeNull();
    expect(whatsappChatLink('sin-digitos')).toBeNull();
  });

  it('un pedido sin teléfono omite la sección entera', () => {
    const texto = buildNewOrderTelegramText(pedido({ customer_phone: '' }), AHORA);

    expect(texto).not.toContain('wa.me');
    expect(texto).not.toContain('Abrir chat');
    // El resto del aviso sigue siendo útil.
    expect(texto).toContain('Pedido: ORD-000039');
  });

  it('el enlace usa la MISMA normalización que el routing', () => {
    // Si divergieran, el enlace podría abrir un chat distinto del que el
    // sistema asocia al pedido.
    const src = readFileSync(
      fileURLToPath(new URL('./new-order-telegram.ts', import.meta.url)),
      'utf8',
    );

    expect(src).toContain("import { normalizePhone } from '@/lib/phone'");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// SOLO PEDIDOS CON QR
// ═══════════════════════════════════════════════════════════════════════════

describe('5D.9L — a quién se avisa', () => {
  it('solo los pedidos con pago por QR', () => {
    expect(shouldNotifyNewOrder({ payment_method: 'qr' })).toBe(true);
  });

  it('efectivo NO avisa: el mensaje afirma que el QR salió', () => {
    expect(shouldNotifyNewOrder({ payment_method: 'cash' })).toBe(false);
  });

  it('un pedido histórico sin método tampoco', () => {
    // `null` en pedidos del WhatsApp Flow y en los anteriores a 6D.1.
    expect(shouldNotifyNewOrder({ payment_method: null })).toBe(false);
  });

  it('la guarda se aplica en el envío, no solo en la redacción', async () => {
    const enviados: NewOrderTelegramInput[] = [];
    const port: NewOrderTelegramPort = {
      async notify(o) {
        enviados.push(o);
      },
    };

    await notifyNewOrderSafely(port, pedido({ payment_method: 'cash' }));
    await notifyNewOrderSafely(port, pedido({ payment_method: null }));
    await notifyNewOrderSafely(port, pedido({ payment_method: 'qr' }));

    expect(enviados).toHaveLength(1);
    expect(enviados[0].payment_method).toBe('qr');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// UN FALLO DE TELEGRAM NO ROMPE NADA
// ═══════════════════════════════════════════════════════════════════════════

describe('5D.9L — el aviso no puede alterar el envío del QR', () => {
  it('un puerto que LANZA no propaga', async () => {
    const port: NewOrderTelegramPort = {
      async notify() {
        throw new Error('telegram 500');
      },
    };

    await expect(notifyNewOrderSafely(port, pedido())).resolves.toBeUndefined();
  });

  it('un puerto que rechaza en cadena tampoco', async () => {
    const port: NewOrderTelegramPort = {
      notify: () => Promise.reject(new Error('network')),
    };

    await expect(notifyNewOrderSafely(port, pedido())).resolves.toBeUndefined();
  });

  it('sin puerto cableado no pasa nada: es el comportamiento previo a 5D.9L', async () => {
    await expect(notifyNewOrderSafely(undefined, pedido())).resolves.toBeUndefined();
  });

  it('el módulo NO puede tocar pagos, pedidos ni la base', () => {
    // Estructural, no una promesa. Cuando esto corre, el QR ya salió y la
    // confirmación ya está cerrada: aquí no entra nada que pueda escribir.
    const src = readFileSync(
      fileURLToPath(new URL('./new-order-telegram.ts', import.meta.url)),
      'utf8',
    )
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/^\s*\/\/.*$/gm, ' ');

    for (const prohibido of [
      'supabase',
      'payment_attempts',
      'payment_proofs',
      'decide_payment_attempt',
      'order_notifications',
      'kapso',
      'fetch(',
    ]) {
      expect(src, prohibido).not.toContain(prohibido);
    }
  });

  it('no lee variables de entorno: no puede filtrar un secreto', () => {
    const src = readFileSync(
      fileURLToPath(new URL('./new-order-telegram.ts', import.meta.url)),
      'utf8',
    );

    expect(src).not.toContain('process.env');
    expect(src).not.toContain('TELEGRAM_BOT_TOKEN');
    expect(src).not.toContain('TELEGRAM_CHAT_ID');
    expect(src).not.toContain('getServerEnv');
  });

  it('el texto generado no contiene nada que parezca una credencial', () => {
    const texto = buildNewOrderTelegramText(pedido(), AHORA);

    expect(texto).not.toMatch(/bot\d+:|Bearer |eyJ[A-Za-z0-9_-]{10,}/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// IDEMPOTENCIA: EL AVISO CUELGA DEL CAS QUE YA EXISTÍA
// ═══════════════════════════════════════════════════════════════════════════

/**
 * La deduplicación NO vive en este módulo: vive en `mark_order_notification_sent`,
 * que exige el `claim_token` del claim y por tanto solo puede devolver éxito una
 * vez por pedido. Lo que se comprueba aquí es que el punto de enganche sea ese
 * y no otro — un `if` sobre `outcome === 'sent'`, por ejemplo, también sería
 * cierto en `already_sent` y avisaría dos veces.
 */
/**
 * Lo que queda aquí es ESTRUCTURAL de verdad: propiedades del archivo entero
 * que ninguna ejecución puede demostrar. Cuándo avisa y cuándo no —camino
 * feliz, `unknown`, claim denegado, envío fallido, efectivo, repetición— se
 * comprueba ejecutando el orquestador en `web-notify.test.ts` (5D.9L.1). Los
 * tres tests que antes leían esas condiciones del código fuente se retiraron:
 * afirmaban sobre la forma del texto, no sobre el comportamiento.
 */
describe('5D.9L — de dónde sale «exactamente uno»', () => {
  const web = readFileSync(fileURLToPath(new URL('./web-notify.ts', import.meta.url)), 'utf8');
  const sinComentarios = web.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');

  it('se engancha UNA sola vez en todo el orquestador', () => {
    // Tres funciones llaman a `processConfirmation`; el aviso vive dentro de
    // ella, así que las tres lo heredan sin poder duplicarlo.
    expect([...sinComentarios.matchAll(/notifyNewOrderSafely\(/g)]).toHaveLength(1);
  });

  it('el puerto llega a las seis funciones de la cadena', () => {
    // Estructural legítimo: que la cadena entera lo propague no se puede
    // observar desde fuera, solo se ve mirando las seis firmas. Que SIN puerto
    // el resultado no cambie sí es comportamiento, y se prueba ejecutando.
    for (const fn of [
      'async function processConfirmation',
      'async function dispatchDynamic',
      'async function dispatch(',
      'export async function dispatchSingleNotification',
      'export async function initializeAndDispatch',
      'export function dispatchExisting',
    ]) {
      const i = sinComentarios.indexOf(fn);
      expect(i, fn).toBeGreaterThan(-1);
      expect(sinComentarios.slice(i, i + 500), fn).toContain('newOrderTelegram');
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// EL CABLEADO REAL
// ═══════════════════════════════════════════════════════════════════════════

describe('5D.9L — la fábrica del notificador', () => {
  const service = readFileSync(fileURLToPath(new URL('./service.ts', import.meta.url)), 'utf8');
  const i = service.indexOf('export function createNewOrderTelegramNotifier');
  const bloque = service.slice(i, service.indexOf('\nexport ', i + 1));

  it('existe y es fail-closed sin credenciales', () => {
    expect(i).toBeGreaterThan(-1);
    expect(bloque).toContain('if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return undefined');
  });

  it('un entorno incompleto no revienta el envío del QR', () => {
    expect(bloque).toContain('try {');
    expect(bloque).toContain('return undefined');
  });

  it('reutiliza el transporte existente: cero dependencias nuevas', () => {
    expect(bloque).toContain('createTelegramAlertSender');
    expect(service).not.toContain('node-telegram');
    expect(service).not.toContain('telegraf');
  });

  it('NO usa la maquinaria de alertas técnicas', () => {
    // Comparte transporte, nada más. Las columnas `alert_*` de 0007 están
    // indexadas a incidencias y tienen su propio presupuesto por tick.
    expect(bloque).not.toContain('alert_');
    expect(bloque).not.toContain('claimAlert');
    expect(bloque).not.toContain('AlertRunnerDeps');
  });

  it('el log lleva el número de pedido y el desenlace, jamás el teléfono', () => {
    // Acotado a la SENTENCIA del log: la fábrica sí nombra `chatId` al
    // construir el transporte, que es su trabajo. Lo que no puede es registrarlo.
    const j = bloque.indexOf("log.info('orders.new_order_telegram'");
    const sentencia = bloque.slice(j, bloque.indexOf('});', j) + 3);

    expect(j).toBeGreaterThan(-1);
    expect(sentencia).toContain('order_number: order.order_number');
    expect(sentencia).toContain('result: outcome.kind');
    expect(sentencia).not.toContain('customer_phone');
    expect(sentencia).not.toContain('chatId');
    expect(sentencia).not.toContain('botToken');
    expect(sentencia).not.toContain('text');
  });

  it('las cuatro rutas que confirman un QR lo reciben', () => {
    // checkout (initialize + dispatch), reintento interno (dispatchExisting),
    // worker (dispatchSingleNotification) y cotización dinámica.
    expect(service).toContain(
      'initializeAndDispatch(store, sender, orderId, createNewOrderTelegramNotifier())',
    );
    expect(service).toContain(
      'dispatchExisting(store, sender, orderId, createNewOrderTelegramNotifier())',
    );
    expect(service).toContain('createNewOrderTelegramNotifier(),');

    const quote = readFileSync(
      fileURLToPath(new URL('../../delivery/quote-service.ts', import.meta.url)),
      'utf8',
    );
    expect(quote).toContain('createNewOrderTelegramNotifier()');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 5D.9L.1 · EL FALLBACK DE HORA NUNCA PRESENTA UTC COMO HORA DE BOLIVIA
// ═══════════════════════════════════════════════════════════════════════════

describe('5D.9L.1 — la hora cuando Intl no está disponible', () => {
  /** Corre `fn` con `Intl.DateTimeFormat` reventando, y lo restaura siempre. */
  function sinIntl<T>(fn: () => T): T {
    const original = Intl.DateTimeFormat;
    // @ts-expect-error sustitución deliberada para forzar la rama de fallback
    Intl.DateTimeFormat = function () {
      throw new RangeError('Invalid time zone specified: America/La_Paz');
    };
    try {
      return fn();
    } finally {
      Intl.DateTimeFormat = original;
    }
  }

  it('el fallback da la MISMA hora que Intl, no la de UTC', () => {
    // 2026-08-23T23:19:00Z → 19:19 en Bolivia (UTC−4), no 23:19.
    const t = Date.UTC(2026, 7, 23, 23, 19);

    const conIntl = formatBoliviaTime(t);
    const sin = sinIntl(() => formatBoliviaTime(t));

    expect(conIntl).toBe('19:19');
    expect(sin).toBe('19:19');
    expect(sin).not.toBe('23:19');
  });

  it('cruzar la medianoche UTC no adelanta el aviso un día', () => {
    // 2026-08-24T02:30:00Z → 22:30 del día anterior en Bolivia.
    const t = Date.UTC(2026, 7, 24, 2, 30);
    expect(sinIntl(() => formatBoliviaTime(t))).toBe('22:30');
  });

  it('la rama se activa de verdad: sin el fallback esto lanzaría', () => {
    expect(() => sinIntl(() => new Intl.DateTimeFormat('es-BO'))).toThrow(RangeError);
    expect(() => sinIntl(() => formatBoliviaTime(Date.now()))).not.toThrow();
  });

  it('un instante inválido dice que no hay hora, no inventa una', () => {
    expect(sinIntl(() => formatBoliviaTime(Number.NaN))).toBe('no disponible');
  });

  it('el mensaje completo también sobrevive sin Intl', () => {
    const t = Date.UTC(2026, 7, 23, 23, 19);
    const texto = sinIntl(() => buildNewOrderTelegramText(pedido(), t));
    expect(texto).toContain('Hora: 19:19');
  });
});
