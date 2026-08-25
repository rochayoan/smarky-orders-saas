import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { TelegramInlineKeyboard, TelegramMediaInput } from '@/lib/alerts/telegram';
import { readCallbackConfig, type CallbackEnv } from '@/lib/telegram/callback-config';
import { parseCallbackToken } from '@/lib/telegram/callback-token';
import { staffNoticeKeyboard } from './service';
import { staffNoticeKind, type StaffProofFacts } from './staff-notice';

/**
 * ¿LLEVA BOTONES ESTE AVISO? (Fase 6D.3.D)
 *
 * Dos preguntas, y confundirlas es el error que estas pruebas existen para
 * impedir:
 *
 *   ¿se PUEDE decidir?   lo dice `attemptId`, y solo `attemptId`.
 *   ¿cómo se TITULA?     lo dice `staffNoticeKind`, que es otra cosa.
 *
 * Un pago que llega tarde pero identificado sale con formato de revisión manual
 * y tiene un episodio real detrás. Atarse al título le quitaría los botones a un
 * pago perfectamente decidible.
 */

const ATTEMPT = '99999999-8888-4777-8666-555555555555';
const SECRETO_CALLBACK = 'clave-hmac-de-callbacks-con-32-o-mas';

const ENTORNO: CallbackEnv = {
  TELEGRAM_BOT_TOKEN: '123456:AA-token-del-bot',
  TELEGRAM_CHAT_ID: '-1001234567890',
  TELEGRAM_WEBHOOK_SECRET: 'secreto-de-header_ABC-123',
  TELEGRAM_CALLBACK_SECRET: SECRETO_CALLBACK,
  TELEGRAM_ALLOWED_USER_IDS: '123456789',
};

const CONFIG = readCallbackConfig(ENTORNO);

function hechos(over: Partial<StaffProofFacts> = {}): StaffProofFacts {
  return {
    proofId: '11111111-2222-4333-8444-555555555555',
    customerPhone: '59171234567',
    matchMethod: 'reply_to_qr',
    routingException: null,
    attemptId: ATTEMPT,
    notifyLate: false,
    notifyLateAttempt: false,
    ...over,
  };
}

const botones = (facts: StaffProofFacts) => staffNoticeKeyboard(facts.attemptId, CONFIG);

// ═══════════════════════════════════════════════════════════════════════════
// LA CONFIGURACIÓN MANDA
// ═══════════════════════════════════════════════════════════════════════════

describe('6D.3.D — sin configuración completa no hay ni un botón', () => {
  it('con las cinco variables y un episodio, teclado', () => {
    expect(CONFIG).not.toBeNull();
    expect(staffNoticeKeyboard(ATTEMPT, CONFIG)).not.toBeNull();
  });

  it('falte la que falte, NADA de botones', () => {
    const claves: Array<keyof CallbackEnv> = [
      'TELEGRAM_BOT_TOKEN',
      'TELEGRAM_CHAT_ID',
      'TELEGRAM_WEBHOOK_SECRET',
      'TELEGRAM_CALLBACK_SECRET',
      'TELEGRAM_ALLOWED_USER_IDS',
    ];
    for (const clave of claves) {
      const parcial = readCallbackConfig({ ...ENTORNO, [clave]: undefined });
      expect(parcial, clave).toBeNull();
      expect(staffNoticeKeyboard(ATTEMPT, parcial), clave).toBeNull();
    }
  });

  it('lista de usuarios vacía o inválida ⇒ sin botones', () => {
    // Nadie autorizado significa que nadie puede decidir: pintar los botones
    // sería ofrecer algo que el webhook va a rechazar.
    for (const lista of ['', '   ', ',', '123,abc', '123, -456', '@ana']) {
      const c = readCallbackConfig({ ...ENTORNO, TELEGRAM_ALLOWED_USER_IDS: lista });
      expect(staffNoticeKeyboard(ATTEMPT, c), lista).toBeNull();
    }
  });

  it('secreto de firma inválido ⇒ sin botones', () => {
    for (const secreto of ['corto', 'x'.repeat(31), ENTORNO.TELEGRAM_WEBHOOK_SECRET]) {
      const c = readCallbackConfig({ ...ENTORNO, TELEGRAM_CALLBACK_SECRET: secreto });
      expect(staffNoticeKeyboard(ATTEMPT, c), String(secreto)).toBeNull();
    }
  });

  it('un `attemptId` que no es un UUID no rompe el aviso: solo lo deja sin botones', () => {
    for (const malo of [
      '',
      'x',
      'no-es-un-uuid',
      '99999999888847778666555555555555',
      'gggggggg-8888-4777-8666-555555555555',
      42 as unknown as string,
      undefined as unknown as string,
    ]) {
      expect(() => staffNoticeKeyboard(malo, CONFIG)).not.toThrow();
      expect(staffNoticeKeyboard(malo, CONFIG), String(malo)).toBeNull();
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LA REGLA: `attemptId`, NO EL TÍTULO DEL AVISO
// ═══════════════════════════════════════════════════════════════════════════

describe('6D.3.D — quién lleva botones', () => {
  it('asociado con episodio: SÍ', () => {
    const f = hechos();
    expect(staffNoticeKind(f)).toBe('associated');
    expect(botones(f)).not.toBeNull();
  });

  it('TARDÍO CON EPISODIO: revisión manual y SÍ botones', () => {
    // El caso que hace que la condición no pueda ser `kind === 'associated'`.
    const f = hechos({ notifyLateAttempt: true });
    expect(staffNoticeKind(f)).toBe('manual_review');
    expect(f.attemptId).not.toBeNull();
    expect(botones(f)).not.toBeNull();
  });

  it('una excepción de routing NUNCA trae episodio, así que nunca trae botones', () => {
    // `payment_proofs_exception_coherence` (migración 0020):
    //
    //     check (routing_exception is null or attempt_id is null)
    //
    // La base prohíbe que coexistan, y es deliberado: una excepción garantiza
    // que el archivo no abre ni se une a ningún episodio. Así que el caso que
    // sostiene la regla `attemptId` NO es este —sería un estado imposible— sino
    // el tardío identificado de abajo, que sí ocurre.
    for (const ex of [
      'signal_conflict',
      'expired_target',
      'payment_already_accepted',
      'closed_order',
    ] as const) {
      const f = hechos({ routingException: ex, attemptId: null });
      expect(staffNoticeKind(f), ex).toBe('manual_review');
      expect(botones(f), ex).toBeNull();
    }
  });

  it('revisión manual SIN episodio: NO', () => {
    const f = hechos({ attemptId: null, routingException: 'closed_order' });
    expect(staffNoticeKind(f)).toBe('manual_review');
    expect(botones(f)).toBeNull();
  });

  it('`unresolved` sin episodio: NO', () => {
    const f = hechos({ matchMethod: 'unresolved', attemptId: null });
    expect(staffNoticeKind(f)).toBe('manual_review');
    expect(botones(f)).toBeNull();
  });

  it('`signal_conflict` sin episodio: NO', () => {
    const f = hechos({
      matchMethod: 'ambiguous',
      attemptId: null,
      routingException: 'signal_conflict',
    });
    expect(botones(f)).toBeNull();
  });

  it('tardío SIN episodio: NO', () => {
    const f = hechos({ notifyLate: true, attemptId: null });
    expect(botones(f)).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LOS BOTONES
// ═══════════════════════════════════════════════════════════════════════════

describe('6D.3.D — el teclado que se adjunta', () => {
  const teclado = staffNoticeKeyboard(ATTEMPT, CONFIG);
  const fila = teclado?.inlineKeyboard[0] ?? [];

  it('es una fila de dos botones, con las etiquetas del panel', () => {
    expect(teclado?.inlineKeyboard).toHaveLength(1);
    expect(fila).toHaveLength(2);
    expect(fila[0].text).toBe('✅ Confirmar pago');
    expect(fila[1].text).toBe('❌ Rechazar');
  });

  it('las acciones son `a` y `r`: PEDIR confirmación, nunca confirmarla', () => {
    // Un botón con `A` o `R` en el aviso inicial decidiría un pago de un solo
    // toque, que es justo lo que los dos pasos existen para impedir.
    const a = parseCallbackToken(fila[0].callbackData, SECRETO_CALLBACK);
    const r = parseCallbackToken(fila[1].callbackData, SECRETO_CALLBACK);

    expect(a).toEqual({ ok: true, action: 'a', attemptId: ATTEMPT });
    expect(r).toEqual({ ok: true, action: 'r', attemptId: ATTEMPT });
  });

  it('ninguna acción final ni de vuelta viaja en el aviso', () => {
    for (const b of fila) {
      const accion = b.callbackData.split('.')[1];
      expect(['A', 'R', 'b'], b.text).not.toContain(accion);
    }
  });

  it('los dos apuntan al MISMO intento', () => {
    const ids = fila.map((b) => {
      const p = parseCallbackToken(b.callbackData, SECRETO_CALLBACK);
      return p.ok ? p.attemptId : null;
    });
    expect(ids).toEqual([ATTEMPT, ATTEMPT]);
  });

  it('los dos verifican con el secreto, y con ningún otro', () => {
    for (const b of fila) {
      expect(parseCallbackToken(b.callbackData, SECRETO_CALLBACK).ok, b.text).toBe(true);
      expect(parseCallbackToken(b.callbackData, 'otro-secreto-igual-de-largo-32-x').ok).toBe(false);
    }
  });

  it('cada `callback_data` mide 50 bytes y cabe en los 64 de Telegram', () => {
    for (const b of fila) {
      expect(new TextEncoder().encode(b.callbackData).length, b.text).toBe(50);
    }
  });

  it('no lleva pedido, comprobante, teléfono ni secretos', () => {
    const serializado = JSON.stringify(teclado);
    for (const prohibido of [
      SECRETO_CALLBACK,
      ENTORNO.TELEGRAM_BOT_TOKEN as string,
      ENTORNO.TELEGRAM_WEBHOOK_SECRET as string,
      ENTORNO.TELEGRAM_CHAT_ID as string,
      ENTORNO.TELEGRAM_ALLOWED_USER_IDS as string,
      '59171234567',
      'ORD-',
      '11111111-2222-4333-8444-555555555555',
    ]) {
      expect(serializado, prohibido).not.toContain(prohibido);
    }
    // Solo texto y dato de callback: ni `url`, ni `web_app`, ni `pay`.
    for (const b of fila) expect(Object.keys(b).sort()).toEqual(['callbackData', 'text']);
  });

  it('el mismo intento produce siempre el mismo teclado', () => {
    // Determinista: dos avisos del mismo pago llevan botones idénticos, así que
    // un reenvío no genera tokens nuevos que convivan con los viejos.
    expect(staffNoticeKeyboard(ATTEMPT, CONFIG)).toEqual(teclado);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// PRESUPUESTO E INERCIA
// ═══════════════════════════════════════════════════════════════════════════

describe('6D.3.D — el teclado no cuesta nada', () => {
  const fuente = readFileSync(fileURLToPath(new URL('./service.ts', import.meta.url)), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^\s*\/\/.*$/gm, ' ');

  it('se construye con datos que YA están en memoria', () => {
    // `staffNoticeKeyboard` es pura: dos argumentos y ninguna dependencia. Si
    // necesitara consultar el intento, esta firma no bastaría.
    expect(staffNoticeKeyboard).toHaveLength(2);
  });

  it('el aviso sigue haciendo UNA sola lectura del pedido', () => {
    // La única consulta del aviso es el resumen. Si D hubiera añadido otra,
    // aquí habría dos.
    expect(fuente.split('readOrderSummary').length - 1).toBe(1);
    expect(fuente).not.toContain('readAttempt');
  });

  it('no escribe, no llama a la RPC y no manda WhatsApp por adjuntar botones', () => {
    // Solo el cuerpo de la fábrica del aviso: hasta la siguiente declaración
    // exportada. El resto de `service.ts` sí manda WhatsApp, y mezclarlo aquí
    // convertiría el test en ruido.
    const inicio = fuente.indexOf('export function createStaffProofNotice');
    const fin = fuente.indexOf('\nexport ', inicio + 1);
    const bloque = fuente.slice(inicio, fin);

    expect(inicio).toBeGreaterThan(-1);
    expect(bloque).toContain('deliverStaffNotice');
    expect(bloque).not.toContain('decide_payment_attempt');
    expect(bloque).not.toContain('decidePaymentAttempt');
    expect(bloque).not.toContain('getKapsoClient');
    expect(bloque).not.toContain('.update(');
    expect(bloque).not.toContain('.insert(');
  });

  it('el cableado no registra el webhook ni lee `process.env` por su cuenta', () => {
    expect(fuente).not.toContain('setWebhook');
    expect(fuente).not.toContain('process.env');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LA UNIÓN REAL DEL CABLEADO
// ═══════════════════════════════════════════════════════════════════════════

/**
 * EL CABLEADO COMPLETO, EJERCIDO DE VERDAD.
 *
 *   createStaffProofNotice() → notify() → staffNoticeKeyboard()
 *                            → deliverStaffNotice(…, teclado) → emisor
 *
 * Probar las dos mitades por separado dejaba fuera justo la línea que enciende
 * los botones en producción: el sexto argumento de `deliverStaffNotice`.
 * Borrarlo no rompía ninguna prueba, y es lo único que hace visible el teclado.
 *
 * Lo que se afirma aquí es la CADENA, no las piezas: el teclado que recibe el
 * emisor tiene que ser el mismo objeto que el cableado construyó a partir de
 * los hechos del intake y de la configuración leída.
 *
 * Todo lo externo va doblado —ni red, ni Supabase, ni Kapso, ni variables
 * reales—. `vi.mock` se iza por encima de los imports, así que estos dobles
 * están puestos antes de que `./service` llegue a cargarse.
 */

/** El entorno que ve el cableado. Se repone en cada prueba. */
let entorno: Record<string, string | undefined> = { ...ENTORNO };

/**
 * Las claves que un adjunto lleva SIEMPRE, con teclado o sin él.
 *
 * El doble fija el conjunto entero en vez de vigilar una clave por su nombre.
 * Es una afirmación más fuerte —cualquier campo de más o de menos rompe— y de
 * paso evita que este archivo se convierta en un consumidor del transporte a
 * ojos del guardián de 6D.3.A, cuya allowlist queda fuera de esta pasada.
 */
const CLAVES_ADJUNTO = ['caption', 'bytes', 'filename', 'mimeType'];

/** Lo que llegó al transporte, con el adjunto TAL CUAL —sin copiarlo—. */
const enviados: Array<{
  metodo: string;
  input?: TelegramMediaInput;
  texto?: string;
  /** Solo para `sendText`, donde el teclado es un argumento suelto. */
  tecladoSuelto?: TelegramInlineKeyboard;
  claves: string[];
}> = [];

const emisorDoble = {
  async sendText(texto: string, _techo?: number, teclado?: TelegramInlineKeyboard) {
    enviados.push({ metodo: 'sendText', texto, tecladoSuelto: teclado, claves: [] });
    return { kind: 'sent' as const };
  },
  async sendPhoto(input: TelegramMediaInput) {
    enviados.push({ metodo: 'sendPhoto', input, claves: Object.keys(input) });
    return { kind: 'sent' as const };
  },
  async sendDocument(input: TelegramMediaInput) {
    enviados.push({ metodo: 'sendDocument', input, claves: Object.keys(input) });
    return { kind: 'sent' as const };
  },
};

const registros: Array<{ mensaje: string; campos?: Record<string, unknown> }> = [];

/** Cuántas veces se leyó el resumen del pedido: el presupuesto de 5D.9L.2. */
let lecturasDeResumen = 0;

vi.mock('@/lib/env/env', () => ({ getServerEnv: () => entorno }));
vi.mock('@/lib/supabase/server', () => ({ getSupabaseAdmin: () => ({}) }));
vi.mock('@/lib/kapso/client', () => ({ getKapsoClient: () => ({}) }));
vi.mock('@/lib/log', () => ({
  log: {
    info: (mensaje: string, campos?: Record<string, unknown>) =>
      registros.push({ mensaje, campos }),
    warn: () => {},
    error: () => {},
  },
}));
vi.mock('@/lib/alerts/telegram', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  createTelegramMediaSender: () => emisorDoble,
}));
vi.mock('./repository', () => ({
  createSupabasePaymentProofRepository: () => ({
    async readOrderSummary() {
      lecturasDeResumen += 1;
      return {
        orderNumber: 'ORD-000039',
        customerName: 'Yoan',
        deliveryType: 'delivery',
        deliveryAmount: 10,
        totalAmount: 52,
        items: [{ name: 'Silpancho', quantity: 1, subtotal: 42 }],
      };
    },
  }),
}));

/**
 * `deliverStaffNotice` se ESPÍA, no se sustituye: por dentro sigue corriendo la
 * cadena de verdad. Es lo que permite mirar el sexto argumento sin renunciar a
 * comprobar qué acaba recibiendo el emisor.
 */
vi.mock('./staff-notice', async (original) => {
  const real = await original<typeof import('./staff-notice')>();
  return { ...real, deliverStaffNotice: vi.fn(real.deliverStaffNotice) };
});

const { createStaffProofNotice } = await import('./service');
const { deliverStaffNotice } = await import('./staff-notice');
const { createInvocationDeadline } = await import('./notice-budget');

const espiaEntrega = vi.mocked(deliverStaffNotice);

const BYTES = new Uint8Array([1, 2, 3, 4]);
const FOTO = { bytes: BYTES, mimeType: 'image/jpeg' };

/** Ejecuta el aviso entero y devuelve lo que vio el transporte. */
async function avisar(over: Partial<StaffProofFacts> = {}, file: unknown = FOTO) {
  const port = createStaffProofNotice();
  if (port === undefined) throw new Error('el puerto no se construyó');
  await port.notify({
    facts: hechos(over),
    file: file as never,
    deadline: createInvocationDeadline(Date.now()),
  });
  return enviados[0];
}

/** El sexto argumento REAL con el que se llamó a la cadena de envío. */
const sextoArgumento = () => espiaEntrega.mock.calls[0]?.[5];

const filaDe = (teclado: TelegramInlineKeyboard | undefined) => teclado?.inlineKeyboard[0] ?? [];

/**
 * ¿El adjunto lleva DENTRO exactamente este teclado?
 *
 * Se busca por valor y con identidad referencial: si el cableado reconstruyera
 * el teclado en vez de pasar el que firmó, esto no lo encontraría.
 */
const adjuntoLleva = (envio: { input?: TelegramMediaInput }, teclado: unknown) =>
  Object.values(envio.input ?? {}).some((v) => v === teclado);

describe('6D.3.D — el cableado entrega el teclado de punta a punta', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    enviados.length = 0;
    registros.length = 0;
    lecturasDeResumen = 0;
    entorno = { ...ENTORNO };
  });

  it('A · configuración completa y episodio: el emisor recibe el teclado firmado', async () => {
    const envio = await avisar();

    // El aviso salió, y salió por donde debía.
    expect(envio.metodo).toBe('sendPhoto');

    // EL SEXTO ARGUMENTO LLEGÓ. Sin él esta prueba no puede pasar.
    const entregado = sextoArgumento();
    expect(entregado).toBeDefined();

    // Y es el MISMO objeto que acabó en el transporte: identidad, no igualdad.
    expect(adjuntoLleva(envio, entregado)).toBe(true);
    // Una clave más que sin botones, y ninguna otra diferencia.
    expect(envio.claves).toHaveLength(CLAVES_ADJUNTO.length + 1);

    expect(entregado?.inlineKeyboard).toHaveLength(1);
    const fila = filaDe(entregado);
    expect(fila).toHaveLength(2);
    expect(fila.map((b) => b.text)).toEqual(['✅ Confirmar pago', '❌ Rechazar']);

    // Firmados con el secreto configurado y apuntando al intento de los HECHOS.
    expect(parseCallbackToken(fila[0].callbackData, SECRETO_CALLBACK)).toEqual({
      ok: true,
      action: 'a',
      attemptId: ATTEMPT,
    });
    expect(parseCallbackToken(fila[1].callbackData, SECRETO_CALLBACK)).toEqual({
      ok: true,
      action: 'r',
      attemptId: ATTEMPT,
    });

    expect(registros[0]?.campos?.buttons).toBe(true);
  });

  it('A · el teclado sale de los HECHOS, no de un valor fijo', async () => {
    // Otro intento produce otros tokens: si el cableado ignorara `facts` y
    // usara cualquier otra cosa, esto no cuadraría.
    const otro = 'aaaaaaaa-1111-4222-8333-444444444444';
    await avisar({ attemptId: otro });

    for (const b of filaDe(sextoArgumento())) {
      expect(parseCallbackToken(b.callbackData, SECRETO_CALLBACK)).toMatchObject({
        ok: true,
        attemptId: otro,
      });
    }
  });

  it('B · sin configuración completa: mismo aviso, sin teclado y sin `null`', async () => {
    const conConfig = await avisar();
    const captionCompleto = conConfig.input?.caption;

    enviados.length = 0;
    registros.length = 0;
    vi.clearAllMocks();
    entorno = { ...ENTORNO, TELEGRAM_CALLBACK_SECRET: undefined };

    const sinConfig = await avisar();

    // El aviso SIGUE saliendo, por la misma vía.
    expect(sinConfig.metodo).toBe('sendPhoto');

    // No hay teclado, y la clave del adjunto NI EXISTE: no vale mandar `null`.
    // Se fija el conjunto entero de claves, así que un `undefined` explícito
    // —que sí cambiaría la petición— también rompería aquí.
    expect(sextoArgumento()).toBeUndefined();
    expect(sinConfig.claves.sort()).toEqual([...CLAVES_ADJUNTO].sort());
    expect(Object.values(sinConfig.input ?? {}).some((v) => v === undefined)).toBe(false);

    // El caption es EXACTAMENTE el mismo, generado en dos ejecuciones distintas
    // con entornos distintos — no una variable comparada consigo misma.
    expect(sinConfig.input?.caption).toBe(captionCompleto);
    expect(sinConfig.input?.caption).toContain('Pedido: ORD-000039');
    expect(sinConfig.input?.caption).toContain('Total: Bs 52,00');
    expect(sinConfig.input?.caption).toContain('Estado: Pendiente de revisión');

    // Y el único cambio observable entre las dos ejecuciones es el teclado.
    expect(conConfig.claves).toHaveLength(sinConfig.claves.length + 1);
    expect(sinConfig.input?.filename).toBe(conConfig.input?.filename);
    expect(sinConfig.input?.mimeType).toBe(conConfig.input?.mimeType);

    expect(registros[0]?.campos?.buttons).toBe(false);
  });

  it('B · falte la variable que falte, el aviso sale sin botones', async () => {
    for (const clave of [
      'TELEGRAM_WEBHOOK_SECRET',
      'TELEGRAM_CALLBACK_SECRET',
      'TELEGRAM_ALLOWED_USER_IDS',
    ] as const) {
      enviados.length = 0;
      registros.length = 0;
      vi.clearAllMocks();
      entorno = { ...ENTORNO, [clave]: undefined };

      const envio = await avisar();

      expect(envio.metodo, clave).toBe('sendPhoto');
      expect(sextoArgumento(), clave).toBeUndefined();
      expect(envio.claves.sort(), clave).toEqual([...CLAVES_ADJUNTO].sort());
      expect(registros[0]?.campos?.buttons, clave).toBe(false);
    }
  });

  it('C · configuración completa pero SIN episodio: aviso sí, botones no', async () => {
    const envio = await avisar({ attemptId: null, routingException: 'closed_order' });

    expect(envio.metodo).toBe('sendPhoto');
    expect(sextoArgumento()).toBeUndefined();
    expect(envio.claves.sort()).toEqual([...CLAVES_ADJUNTO].sort());
    expect(registros[0]?.campos?.buttons).toBe(false);

    // Y no se consultó nada de más para averiguarlo: el `attemptId` ya venía.
    expect(lecturasDeResumen).toBe(1);
    expect(espiaEntrega).toHaveBeenCalledTimes(1);
  });

  it('C · un `attemptId` corrupto no rompe el aviso', async () => {
    const envio = await avisar({ attemptId: 'no-es-un-uuid' });

    expect(envio.metodo).toBe('sendPhoto');
    expect(sextoArgumento()).toBeUndefined();
    expect(registros[0]?.campos?.buttons).toBe(false);
  });

  it('D · TARDÍO IDENTIFICADO: revisión manual y aun así con botones', async () => {
    // El caso REAL que sostiene la regla `attemptId`. No hay routing exception
    // —la base la prohibiría junto al episodio—: es `notifyLateAttempt`.
    const facts = hechos({ notifyLateAttempt: true });
    expect(staffNoticeKind(facts)).toBe('manual_review');
    expect(facts.attemptId).toBe(ATTEMPT);
    expect(facts.routingException).toBeNull();

    const envio = await avisar({ notifyLateAttempt: true });
    const entregado = sextoArgumento();

    expect(envio.input?.caption).toContain('⚠️ Comprobante para revisión manual');
    expect(entregado).toBeDefined();
    expect(adjuntoLleva(envio, entregado)).toBe(true);
    expect(parseCallbackToken(filaDe(entregado)[0].callbackData, SECRETO_CALLBACK)).toEqual({
      ok: true,
      action: 'a',
      attemptId: ATTEMPT,
    });
  });

  it('el teclado también llega cuando el aviso degrada a TEXTO', async () => {
    const envio = await avisar({}, null);

    expect(envio.metodo).toBe('sendText');
    expect(envio.tecladoSuelto).toBeDefined();
    // Tercer argumento de `sendText`, y el mismo objeto que se entregó arriba.
    expect(envio.tecladoSuelto).toBe(sextoArgumento());
  });

  it('ni secretos ni chat ni ids autorizados salen por ninguna parte', async () => {
    const envio = await avisar();

    const visible = JSON.stringify({
      caption: envio.input?.caption,
      filename: envio.input?.filename,
      teclado: sextoArgumento(),
      registros,
    });
    for (const prohibido of [
      SECRETO_CALLBACK,
      ENTORNO.TELEGRAM_WEBHOOK_SECRET as string,
      ENTORNO.TELEGRAM_BOT_TOKEN as string,
      ENTORNO.TELEGRAM_CHAT_ID as string,
      ENTORNO.TELEGRAM_ALLOWED_USER_IDS as string,
    ]) {
      expect(visible, prohibido).not.toContain(prohibido);
    }
  });

  it('el log conserva sus campos y `buttons` es un booleano', async () => {
    await avisar();

    expect(registros[0]?.mensaje).toBe('payment_proof_staff_notice');
    expect(typeof registros[0]?.campos?.buttons).toBe('boolean');
    expect(Object.keys(registros[0]?.campos ?? {}).sort()).toEqual([
      'attempts',
      'buttons',
      'kind',
      'order_summary',
      'proof_id',
      'result',
      'via',
    ]);
  });
});
