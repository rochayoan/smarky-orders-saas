import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  TELEGRAM_CALLBACK_TIMEOUT_MS,
  TELEGRAM_MEDIA_TIMEOUT_MS,
  type TelegramMembership,
} from '@/lib/alerts/telegram';
import { PAYMENT_PROOF_MAX_DURATION_SECONDS } from '@/lib/payment-proof/notice-budget';

/**
 * LA RUTA DEL WEBHOOK DE CALLBACKS (6D.3.C, ampliada en 6D.3.E).
 *
 * Los módulos puros ya tienen sus pruebas. Lo que se verifica aquí es el ORDEN:
 * qué se comprueba antes de qué, y qué NO se toca mientras algo siga sin
 * comprobar. Un rechazo tardío funciona igual de cara al usuario y deja la base
 * tocada por una petición que no debería haber llegado tan lejos.
 *
 * Dos propiedades por encima de las demás:
 *
 *   · sin las cuatro variables, o con el secreto mal, el cuerpo NI SE PARSEA;
 *   · la membresía se pregunta en CADA pulsación, y nada se escribe antes.
 */

const SECRETO_HEADER = 'secreto-de-header_ABC-123';
const SECRETO_CALLBACK = 'clave-hmac-de-callbacks-con-32-o-mas';
const BOT_TOKEN = '123456:AA-token-del-bot';

/** Supergrupo: el `-100…` que Telegram asigna al convertir un grupo. */
const CHAT_ID = '-1001234567890';

const USER_OK = 123456789;
/** Otra persona del grupo. En 6D.3.E también puede decidir: manda la membresía. */
const USER_OTRO = 777777777;
const USER_AJENO = 999999999;
const ATTEMPT = 'bbbbbbbb-2222-4333-8444-555555555555';

/** Orden REAL de llamadas al transporte. Es la prueba del ACK temprano. */
const llamadas: string[] = [];

/**
 * RELOJ CONTROLABLE (6D.3.E.1).
 *
 * La ruta construye su deadline con `Date.now()`, así que moverlo desde aquí es
 * lo que permite simular que una operación tardó y observar cómo ENCOGE el
 * techo de la siguiente. Nada de `vi.useFakeTimers()`: interferiría con los
 * temporizadores reales de los transportes.
 */
const BASE_RELOJ = 1_800_000_000_000;
let ahora = BASE_RELOJ;

/**
 * La firma va en el GENÉRICO, no en la implementación.
 *
 * Sin firma, `mock.calls` es una tupla vacía para TypeScript y `calls[0][0]` no
 * compila —`vitest` no typechequea, así que eso solo se ve en `tsc`—. Y
 * declararla como parámetro sin usar deja un aviso de lint. Esta forma es la
 * que ya usa `actions.test.ts`.
 */
type RespuestaTelegram = Promise<{ kind: string; code?: string }>;

/**
 * Firma con el TECHO opcional (6D.3.E.1).
 *
 * Los cuatro emisores aceptan `timeoutMs` como segundo argumento desde 6D.3.A.
 * Declararlo aquí es lo que permite afirmar sobre él en las pruebas: sin esto,
 * `mock.calls[0][1]` no existe para TypeScript y solo se ve en `tsc`.
 */
type EmisorTelegram = (input: unknown, timeoutMs?: number) => RespuestaTelegram;

const answerCallbackQuery = vi.fn<EmisorTelegram>(async () => {
  llamadas.push('answer');
  return { kind: 'sent' };
});
const editMessageCaption = vi.fn<EmisorTelegram>(async () => {
  llamadas.push('editCaption');
  return { kind: 'sent' };
});
const editMessageText = vi.fn<EmisorTelegram>(async () => {
  llamadas.push('editText');
  return { kind: 'sent' };
});
const editMessageReplyMarkup = vi.fn<EmisorTelegram>(async () => {
  llamadas.push('editMarkup');
  return { kind: 'sent' };
});
const sendText = vi.fn<(text: string, timeoutMs?: number) => RespuestaTelegram>(async () => {
  llamadas.push('sendText');
  return { kind: 'sent' };
});
const crearCallbackSender = vi.fn(() => ({
  answerCallbackQuery,
  editMessageCaption,
  editMessageText,
  editMessageReplyMarkup,
}));
const crearMediaSender = vi.fn(() => ({ sendText }));

// ── El verificador de membresía (6D.3.E) ────────────────────────────────────

/** Lo que responde `getChatMember` cuando nadie dice otra cosa. */
const MIEMBRO: TelegramMembership = { kind: 'member', status: 'member' };

/**
 * Cola de veredictos, uno por pulsación. Vacía ⇒ miembro.
 *
 * Es una COLA y no un valor porque la propiedad central de la subfase solo se
 * puede escribir así: alguien que era miembro en el primer toque y ya no lo es
 * en el segundo.
 */
let colaMembresia: TelegramMembership[] = [];

/** Los ids por los que se preguntó, en orden. Prueba de que sale del callback. */
const usuariosVerificados: number[] = [];
/** Las configuraciones con las que se construyó el verificador. */
const configsVerificador: Array<{ botToken: string; chatId: string }> = [];

const check = vi.fn<(userId: number, timeoutMs?: number) => Promise<TelegramMembership>>(
  async (userId) => {
    llamadas.push('member');
    usuariosVerificados.push(userId);
    return colaMembresia.length > 0 ? (colaMembresia.shift() as TelegramMembership) : MIEMBRO;
  },
);

const crearVerificador = vi.fn((config: { botToken: string; chatId: string }) => {
  configsVerificador.push(config);
  return { check };
});

const decidePaymentAttempt = vi.fn<
  (input: { attemptId: string; decision: string }) => Promise<unknown>
>(async () => {
  llamadas.push('decide');
  return {
    ok: true,
    reviewStatus: 'accepted',
    reviewedAt: '2026-08-25T18:29:00.000Z',
    repeated: false,
    notification: 'sent',
  };
});

const logs: Array<{ nivel: string; mensaje: string; campos?: Record<string, unknown> }> = [];

let entorno: Record<string, string | undefined> = {};

vi.mock('@/lib/env/env', () => ({ getServerEnv: () => entorno }));

vi.mock('@/lib/alerts/telegram', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  createTelegramCallbackSender: () => crearCallbackSender(),
  createTelegramMediaSender: () => crearMediaSender(),
  // El transporte REAL de `getChatMember` tiene sus propias pruebas, con su
  // `fetch` inyectado, en `lib/alerts/telegram.test.ts`. Aquí se dobla porque
  // lo que se mide es otra cosa: cuándo se pregunta y qué se hace con la
  // respuesta. Ninguna prueba de este archivo habla con Telegram.
  createTelegramMembershipChecker: (config: { botToken: string; chatId: string }) =>
    crearVerificador(config),
}));

vi.mock('@/lib/payment-proof/decide-attempt', () => ({
  decidePaymentAttempt: (i: unknown) => decidePaymentAttempt(i as never),
}));

vi.mock('@/lib/log', () => ({
  log: {
    info: (mensaje: string, campos?: Record<string, unknown>) =>
      logs.push({ nivel: 'info', mensaje, campos }),
    warn: (mensaje: string, campos?: Record<string, unknown>) =>
      logs.push({ nivel: 'warn', mensaje, campos }),
    error: (mensaje: string, campos?: Record<string, unknown>) =>
      logs.push({ nivel: 'error', mensaje, campos }),
  },
}));

const { POST } = await import('./route');
const { buildCallbackToken } = await import('@/lib/telegram/callback-token');
const {
  ACK_PROCESANDO,
  ACK_NO_ES_MIEMBRO,
  ACK_SIN_CUERPO,
  ACK_SIN_VERIFICAR,
  AVISO_WHATSAPP_FALLIDO,
} = await import('@/lib/telegram/decision-flow');

const ENTORNO_COMPLETO = {
  TELEGRAM_BOT_TOKEN: BOT_TOKEN,
  TELEGRAM_CHAT_ID: CHAT_ID,
  TELEGRAM_WEBHOOK_SECRET: SECRETO_HEADER,
  TELEGRAM_CALLBACK_SECRET: SECRETO_CALLBACK,
};

const CAPTION = [
  '🧾 Comprobante recibido',
  '',
  'Pedido: ORD-000042',
  'Cliente: Juan García',
  'Total: Bs 109,00',
  'Estado: Pendiente de revisión',
  'Hora: 25/08/2026, 14:30',
  '',
  '💬 Abrir chat: https://wa.me/59171234567',
].join('\n');

const token = (accion: 'a' | 'r' | 'A' | 'R' | 'b') =>
  buildCallbackToken(accion, ATTEMPT, SECRETO_CALLBACK) as string;

/**
 * Un botón firmado con OTRO secreto: lo que queda en el grupo el día que se
 * rota `TELEGRAM_CALLBACK_SECRET`. Bien formado, verificación imposible.
 */
const otroToken = (accion: 'a' | 'r' | 'A' | 'R' | 'b') =>
  buildCallbackToken(accion, ATTEMPT, 'un-secreto-anterior-igual-de-largo-32') as string;

function update(over: { data?: string; userId?: number; chatId?: number; message?: unknown } = {}) {
  const mensaje =
    over.message !== undefined
      ? over.message
      : {
          message_id: 4242,
          date: 1_756_000_000,
          chat: { id: over.chatId ?? Number(CHAT_ID) },
          caption: CAPTION,
        };
  return {
    update_id: 1,
    callback_query: {
      id: '4382145677238913245',
      from: { id: over.userId ?? USER_OK },
      data: over.data ?? token('a'),
      message: mensaje,
    },
  };
}

/** Petición falsa que DELATA si alguien parsea el cuerpo antes de tiempo. */
function peticion(secreto: string | null, cuerpo: unknown, rompe = false) {
  const json = vi.fn(async () => {
    if (rompe) throw new SyntaxError('JSON roto');
    return cuerpo;
  });
  return {
    peticion: {
      headers: {
        get: (h: string) =>
          h === 'X-Telegram-Bot-Api-Secret-Token' ? secreto : null,
      },
      json,
    } as unknown as Request,
    json,
  };
}

/**
 * El ACK, comprobado en dos mitades (6D.3.E.1).
 *
 * El objeto es EXACTO: si cambia un campo, falla. El segundo argumento es el
 * techo derivado del deadline, y de él se afirma lo que de verdad importa —que
 * existe, que es positivo y que NUNCA supera el techo de la fase—, no un número
 * concreto que dependería del reloj y convertiría la prueba en frágil.
 */
function ackCon(indice: number, esperado: Record<string, unknown>) {
  const llamada = answerCallbackQuery.mock.calls[indice];
  expect(llamada?.[0]).toEqual(esperado);

  const techo = llamada?.[1] as number;
  expect(typeof techo).toBe('number');
  expect(techo).toBeGreaterThan(0);
  expect(techo).toBeLessThanOrEqual(TELEGRAM_CALLBACK_TIMEOUT_MS);
}

beforeEach(() => {
  vi.clearAllMocks();
  ahora = BASE_RELOJ;
  vi.spyOn(Date, 'now').mockImplementation(() => ahora);
  llamadas.length = 0;
  logs.length = 0;
  colaMembresia = [];
  usuariosVerificados.length = 0;
  configsVerificador.length = 0;
  entorno = { ...ENTORNO_COMPLETO };
});

// ═══════════════════════════════════════════════════════════════════════════
// 1 · EL SECRETO, ANTES DE TODO
// ═══════════════════════════════════════════════════════════════════════════

describe('401 — y el cuerpo NI SE PARSEA', () => {
  it('secreto incorrecto', async () => {
    const { peticion: req, json } = peticion('otro-secreto', update());

    const r = await POST(req);

    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: 'unauthorized' });
    expect(json).not.toHaveBeenCalled();
    expect(crearCallbackSender).not.toHaveBeenCalled();
    expect(decidePaymentAttempt).not.toHaveBeenCalled();
  });

  it('sin header', async () => {
    const { peticion: req, json } = peticion(null, update());
    expect((await POST(req)).status).toBe(401);
    expect(json).not.toHaveBeenCalled();
  });

  it('cada variable que falta cierra la puerta igual', async () => {
    for (const clave of Object.keys(ENTORNO_COMPLETO)) {
      vi.clearAllMocks();
      entorno = { ...ENTORNO_COMPLETO, [clave]: undefined };
      const { peticion: req, json } = peticion(SECRETO_HEADER, update());

      const r = await POST(req);

      expect(r.status, clave).toBe(401);
      expect(json, clave).not.toHaveBeenCalled();
      expect(crearCallbackSender, clave).not.toHaveBeenCalled();
    }
  });

  it('un entorno que LANZA se trata igual que uno incompleto', async () => {
    entorno = null as never;
    const { peticion: req, json } = peticion(SECRETO_HEADER, update());
    expect((await POST(req)).status).toBe(401);
    expect(json).not.toHaveBeenCalled();
  });

  it('el 401 es idéntico falte lo que falte: no dice qué pasó', async () => {
    const cuerpos: string[] = [];
    for (const clave of [...Object.keys(ENTORNO_COMPLETO), '__secreto_malo__']) {
      entorno =
        clave === '__secreto_malo__'
          ? { ...ENTORNO_COMPLETO }
          : { ...ENTORNO_COMPLETO, [clave]: undefined };
      const { peticion: req } = peticion(
        clave === '__secreto_malo__' ? 'malo' : SECRETO_HEADER,
        update(),
      );
      cuerpos.push(JSON.stringify(await (await POST(req)).json()));
    }
    expect(new Set(cuerpos).size).toBe(1);
  });

  it('ninguna respuesta ni log lleva secretos', async () => {
    entorno = { ...ENTORNO_COMPLETO };
    const { peticion: req } = peticion('malo', update());
    const r = await POST(req);
    const texto = JSON.stringify(await r.json()) + JSON.stringify(logs);

    for (const secreto of [SECRETO_HEADER, SECRETO_CALLBACK, BOT_TOKEN, CHAT_ID]) {
      expect(texto).not.toContain(secreto);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 2 · YA AUTENTICADO: SIEMPRE 200
// ═══════════════════════════════════════════════════════════════════════════

describe('200 — updates que se ignoran', () => {
  it('JSON inválido', async () => {
    const { peticion: req, json } = peticion(SECRETO_HEADER, null, true);

    const r = await POST(req);

    expect(r.status).toBe(200);
    expect(json).toHaveBeenCalledTimes(1);
    expect(decidePaymentAttempt).not.toHaveBeenCalled();
    expect(logs.at(-1)?.campos?.reason).toBe('invalid_json');
  });

  it('update que no es un callback', async () => {
    const { peticion: req } = peticion(SECRETO_HEADER, { update_id: 1, message: { text: 'hola' } });

    expect((await POST(req)).status).toBe(200);
    expect(answerCallbackQuery).not.toHaveBeenCalled();
    expect(decidePaymentAttempt).not.toHaveBeenCalled();
  });

  it('CHAT AJENO: cero efectos y ni se responde el callback', async () => {
    const { peticion: req } = peticion(SECRETO_HEADER, update({ chatId: -100999 }));

    const r = await POST(req);

    expect(r.status).toBe(200);
    // No se contesta: decirle algo a quien pulsa desde otro chat confirmaría
    // que el bot está vivo ahí.
    expect(answerCallbackQuery).not.toHaveBeenCalled();
    expect(editMessageReplyMarkup).not.toHaveBeenCalled();
    expect(decidePaymentAttempt).not.toHaveBeenCalled();
    // Y no se filtra cuál era el chat correcto.
    expect(JSON.stringify(logs)).not.toContain(CHAT_ID);
  });

  it('FIRMA INVÁLIDA: alerta genérica, cero base y cero edición (M2)', async () => {
    const casos: Array<[string, string]> = [
      ['firma mutada', token('a').slice(0, -1) + 'X'],
      ['acción alterada', token('a').replace('p1.a', 'p1.A')],
      ['firmado con OTRO secreto', otroToken('a')],
      ['token de otro intento', 'p1.A.AAAAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBB'],
      ['basura', 'basura'],
    ];

    for (const [nombre, data] of casos) {
      vi.clearAllMocks();
      const { peticion: req } = peticion(SECRETO_HEADER, update({ data }));

      const r = await POST(req);

      expect(r.status, nombre).toBe(200);
      // EXACTAMENTE una respuesta al callback, con el texto genérico.
      expect(answerCallbackQuery, nombre).toHaveBeenCalledTimes(1);
      expect(answerCallbackQuery.mock.calls[0][0], nombre).toEqual({
        callbackQueryId: '4382145677238913245',
        text: 'Esta acción ya no es válida. Actualiza el mensaje o usa el dashboard.',
        showAlert: true,
      });
      // Cero base, cero edición, cero WhatsApp.
      expect(decidePaymentAttempt, nombre).not.toHaveBeenCalled();
      expect(editMessageCaption, nombre).not.toHaveBeenCalled();
      expect(editMessageText, nombre).not.toHaveBeenCalled();
      expect(editMessageReplyMarkup, nombre).not.toHaveBeenCalled();
      expect(crearMediaSender, nombre).not.toHaveBeenCalled();
    }
  });

  it('la alerta no revela QUÉ falló, y el log no lleva token ni attemptId', async () => {
    for (const data of [token('a').slice(0, -1) + 'X', otroToken('R'), 'basura']) {
      vi.clearAllMocks();
      logs.length = 0;
      const { peticion: req } = peticion(SECRETO_HEADER, update({ data }));

      await POST(req);

      const alerta = (answerCallbackQuery.mock.calls[0][0] as { text: string }).text;
      for (const filtracion of ['firma', 'HMAC', 'signature', 'secreto']) {
        expect(alerta.toLowerCase(), filtracion).not.toContain(filtracion.toLowerCase());
      }

      const texto = JSON.stringify(logs);
      // Ni el callback_data, ni la firma, ni los secretos.
      expect(texto, data).not.toContain(data);
      expect(texto).not.toContain(SECRETO_CALLBACK);
      expect(texto).not.toContain(SECRETO_HEADER);
      expect(texto).not.toContain(BOT_TOKEN);
      // Y SIN attempt_id: la firma no se verificó, así que ese UUID no es
      // nuestro — es texto de quien pulsó.
      expect(texto).not.toContain(ATTEMPT);
      expect(logs.find((l) => l.campos?.reason === 'signature_invalid')?.campos).not.toHaveProperty(
        'attempt_id',
      );
    }
  });

  it('si el ACK de la firma inválida falla o LANZA, sigue siendo 200', async () => {
    const desenlaces = [
      { kind: 'permanent', code: 'bad_request' },
      { kind: 'transient', code: 'timeout' },
    ];

    for (const d of desenlaces) {
      vi.clearAllMocks();
      answerCallbackQuery.mockImplementationOnce(async () => {
        llamadas.push('answer');
        return d;
      });
      const { peticion: req } = peticion(SECRETO_HEADER, update({ data: 'basura' }));

      const r = await POST(req);

      expect(r.status, d.kind).toBe(200);
      expect(decidePaymentAttempt, d.kind).not.toHaveBeenCalled();
    }

    vi.clearAllMocks();
    logs.length = 0;
    answerCallbackQuery.mockImplementationOnce(async () => {
      throw new Error('red caída');
    });
    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: 'basura' }));

    const r = await POST(req);

    expect(r.status).toBe(200);
    expect(decidePaymentAttempt).not.toHaveBeenCalled();
    // Se absorbe en su sitio: sigue saliendo el log específico, no el genérico
    // de «algo se rompió».
    expect(logs.find((l) => l.campos?.reason === 'signature_invalid')?.campos?.transport).toBe(
      'threw',
    );
  });

  it('todas las respuestas llevan Cache-Control: no-store', async () => {
    const { peticion: ok } = peticion(SECRETO_HEADER, update());
    expect((await POST(ok)).headers.get('Cache-Control')).toBe('no-store');

    const { peticion: mal } = peticion('malo', update());
    expect((await POST(mal)).headers.get('Cache-Control')).toBe('no-store');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 2 bis · LA MEMBRESÍA DEL GRUPO (6D.3.E)
// ═══════════════════════════════════════════════════════════════════════════

describe('a quién se le pregunta, y sobre qué chat', () => {
  it('el chat sale de la CONFIGURACIÓN, jamás del update', async () => {
    // El update trae `message.chat.id`. Aunque coincida, el verificador se
    // construye con el chat configurado: si mañana alguien pasara el del
    // callback, esta prueba seguiría en verde por casualidad, así que abajo se
    // comprueba además el caso en el que NO coinciden.
    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('a') }));
    await POST(req);

    expect(configsVerificador).toEqual([{ botToken: BOT_TOKEN, chatId: CHAT_ID }]);
  });

  it('el user_id sale de `callback_query.from.id`', async () => {
    const { peticion: req } = peticion(
      SECRETO_HEADER,
      update({ userId: USER_OTRO, data: token('a') }),
    );
    await POST(req);

    expect(usuariosVerificados).toEqual([USER_OTRO]);
    // Y nunca el chat: un `-100…` como usuario sería la confusión clásica.
    expect(usuariosVerificados[0]).toBeGreaterThan(0);
  });

  it('se pregunta en el PRIMER toque, no solo al confirmar', async () => {
    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('a') }));
    await POST(req);

    // Y antes de tocar nada: la membresía encabeza la lista de llamadas.
    expect(llamadas).toEqual(['member', 'answer', 'editMarkup']);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('se pregunta también al confirmar, y ANTES del ACK y de la base', async () => {
    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('A') }));
    await POST(req);

    expect(llamadas[0]).toBe('member');
    expect(llamadas).toEqual(['member', 'answer', 'decide', 'editCaption']);
  });

  it('y en «volver» también: ninguna acción se salta la puerta', async () => {
    for (const accion of ['a', 'r', 'b', 'A', 'R'] as const) {
      vi.clearAllMocks();
      llamadas.length = 0;
      const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token(accion) }));
      await POST(req);
      expect(check, accion).toHaveBeenCalledTimes(1);
      expect(llamadas[0], accion).toBe('member');
    }
  });
});

describe('NO se gasta una consulta cuando ya se sabe que no procede', () => {
  it('firma inválida ⇒ CERO getChatMember', async () => {
    for (const data of [
      'basura',
      token('a').slice(0, -1) + 'X',
      otroToken('a'),
      token('a').replace('p1.a', 'p1.A'),
    ]) {
      vi.clearAllMocks();
      const { peticion: req } = peticion(SECRETO_HEADER, update({ data }));

      expect((await POST(req)).status, data).toBe(200);
      // Verificar cuesta una llamada saliente. Un token que ya sabemos falso no
      // la vale, y permitir lo contrario dejaría provocar tráfico con basura.
      expect(check, data).not.toHaveBeenCalled();
      expect(crearVerificador, data).not.toHaveBeenCalled();
      expect(decidePaymentAttempt, data).not.toHaveBeenCalled();
    }
  });

  it('chat ajeno ⇒ CERO getChatMember', async () => {
    const { peticion: req } = peticion(
      SECRETO_HEADER,
      update({ chatId: -100999, data: token('A') }),
    );

    expect((await POST(req)).status).toBe(200);
    expect(check).not.toHaveBeenCalled();
    expect(answerCallbackQuery).not.toHaveBeenCalled();
    expect(decidePaymentAttempt).not.toHaveBeenCalled();
  });

  it('configuración incompleta o secreto malo ⇒ CERO getChatMember', async () => {
    for (const clave of [...Object.keys(ENTORNO_COMPLETO), '__secreto_malo__']) {
      vi.clearAllMocks();
      entorno =
        clave === '__secreto_malo__'
          ? { ...ENTORNO_COMPLETO }
          : { ...ENTORNO_COMPLETO, [clave]: undefined };
      const { peticion: req } = peticion(
        clave === '__secreto_malo__' ? 'malo' : SECRETO_HEADER,
        update(),
      );

      expect((await POST(req)).status, clave).toBe(401);
      expect(check, clave).not.toHaveBeenCalled();
    }
  });
});

describe('quien ya NO está en el grupo', () => {
  const fuera: Array<Extract<TelegramMembership, { kind: 'not_member' }>> = [
    { kind: 'not_member', reason: 'left' },
    { kind: 'not_member', reason: 'kicked' },
    { kind: 'not_member', reason: 'restricted_not_member' },
    { kind: 'not_member', reason: 'unknown_status' },
  ];

  it('recibe un aviso claro y NO se toca la base, ni el mensaje, ni WhatsApp', async () => {
    for (const veredicto of fuera) {
      vi.clearAllMocks();
      llamadas.length = 0;
      usuariosVerificados.length = 0;
      colaMembresia = [veredicto];

      // Quien pulsa ya no pertenece al grupo: se le pregunta a Telegram por ÉL,
      // y la respuesta es la que cierra la puerta.
      const { peticion: req } = peticion(
        SECRETO_HEADER,
        update({ userId: USER_AJENO, data: token('A') }),
      );
      const r = await POST(req);

      expect(r.status, veredicto.reason).toBe(200);
      expect(usuariosVerificados, veredicto.reason).toEqual([USER_AJENO]);

      // Se responde UNA vez, con modal.
      expect(answerCallbackQuery, veredicto.reason).toHaveBeenCalledTimes(1);
      ackCon(0, {
        callbackQueryId: '4382145677238913245',
        text: ACK_NO_ES_MIEMBRO,
        showAlert: true,
      });

      // Y nada más: ni CAS, ni edición, ni el respaldo por `sendText`.
      expect(decidePaymentAttempt, veredicto.reason).not.toHaveBeenCalled();
      expect(editMessageCaption, veredicto.reason).not.toHaveBeenCalled();
      expect(editMessageText, veredicto.reason).not.toHaveBeenCalled();
      expect(editMessageReplyMarkup, veredicto.reason).not.toHaveBeenCalled();
      expect(sendText, veredicto.reason).not.toHaveBeenCalled();
      expect(llamadas, veredicto.reason).toEqual(['member', 'answer']);
    }
  });

  it('el texto nombra el grupo y no invita a reintentar en vano', async () => {
    expect(ACK_NO_ES_MIEMBRO).toBe(
      'Solo los miembros actuales de LA FIJA PEDIDOS pueden realizar esta acción.',
    );
    // Volver a pulsar no arregla nada: hay que volver al grupo.
    expect(ACK_NO_ES_MIEMBRO).not.toContain('ntenta');
  });

  it('tampoco en el primer toque: no se le cambia el teclado', async () => {
    colaMembresia = [{ kind: 'not_member', reason: 'left' }];
    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('a') }));

    expect((await POST(req)).status).toBe(200);
    expect(editMessageReplyMarkup).not.toHaveBeenCalled();
  });

  it('el log distingue el motivo, sin copiar nada de Telegram', async () => {
    colaMembresia = [{ kind: 'not_member', reason: 'kicked' }];
    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('A') }));
    await POST(req);

    const denegado = logs.find((l) => l.mensaje === 'telegram_callback_denied');
    expect(denegado?.campos?.reason).toBe('not_member_kicked');
    // La firma YA está verificada aquí, así que el intento sí es nuestro.
    expect(denegado?.campos?.attempt_id).toBe(ATTEMPT);
    expect(denegado?.campos?.telegram_user_id).toBe(USER_OK);
    expect(denegado?.campos?.transport).toBe('sent');
  });
});

describe('cuando NO se pudo verificar: fail closed', () => {
  const dudas: Array<Extract<TelegramMembership, { kind: 'unverified' }>> = [
    { kind: 'unverified', code: 'timeout' },
    { kind: 'unverified', code: 'network_error' },
    { kind: 'unverified', code: 'http_400' },
    { kind: 'unverified', code: 'http_403' },
    { kind: 'unverified', code: 'rate_limited' },
    { kind: 'unverified', code: 'http_500' },
    { kind: 'unverified', code: 'not_ok' },
    { kind: 'unverified', code: 'unreadable' },
    { kind: 'unverified', code: 'config_missing' },
  ];

  it('ningún fallo autoriza: cero decisión, cero edición, cero WhatsApp', async () => {
    for (const veredicto of dudas) {
      vi.clearAllMocks();
      llamadas.length = 0;
      colaMembresia = [veredicto];

      const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('A') }));
      const r = await POST(req);

      // 200 SIEMPRE: un 5xx haría que Telegram reintentara el mismo update en
      // bucle, y el desenlace sería idéntico cada vez.
      expect(r.status, veredicto.code).toBe(200);
      expect(await r.json(), veredicto.code).toEqual({ ok: true });

      expect(decidePaymentAttempt, veredicto.code).not.toHaveBeenCalled();
      expect(editMessageCaption, veredicto.code).not.toHaveBeenCalled();
      expect(editMessageReplyMarkup, veredicto.code).not.toHaveBeenCalled();
      expect(sendText, veredicto.code).not.toHaveBeenCalled();
      expect(llamadas, veredicto.code).toEqual(['member', 'answer']);
    }
  });

  it('el aviso es OTRO: no le dice a nadie que está fuera del grupo', async () => {
    colaMembresia = [{ kind: 'unverified', code: 'timeout' }];
    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('A') }));
    await POST(req);

    expect(answerCallbackQuery).toHaveBeenCalledTimes(1);
    ackCon(0, {
      callbackQueryId: '4382145677238913245',
      text: ACK_SIN_VERIFICAR,
      showAlert: true,
    });

    expect(ACK_SIN_VERIFICAR).toBe('No pudimos verificar tu acceso al grupo. Intenta nuevamente.');
    // Un fallo nuestro no puede afirmar un hecho sobre la persona.
    expect(ACK_SIN_VERIFICAR).not.toBe(ACK_NO_ES_MIEMBRO);
    expect(ACK_SIN_VERIFICAR).not.toContain('miembros actuales');
  });

  it('si el verificador LANZA, sigue siendo fail closed y con aviso', async () => {
    // Sin el `try` de la ruta, esto caería en el `catch` general: 200 sin
    // responder el callback, y el reloj girando para siempre en el móvil.
    check.mockImplementationOnce(async () => {
      llamadas.push('member');
      throw new Error('boom');
    });

    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('A') }));
    const r = await POST(req);

    expect(r.status).toBe(200);
    expect(decidePaymentAttempt).not.toHaveBeenCalled();
    expect(answerCallbackQuery).toHaveBeenCalledTimes(1);
    expect(logs.find((l) => l.mensaje === 'telegram_callback_denied')?.campos?.reason).toBe(
      'unverified_threw',
    );
  });

  it('si además falla el ACK, el desenlace no cambia: 200 y nada escrito', async () => {
    colaMembresia = [{ kind: 'unverified', code: 'timeout' }];
    answerCallbackQuery.mockImplementationOnce(async () => {
      llamadas.push('answer');
      throw new Error('sin red');
    });

    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('A') }));
    const r = await POST(req);

    expect(r.status).toBe(200);
    expect(decidePaymentAttempt).not.toHaveBeenCalled();
    expect(logs.find((l) => l.mensaje === 'telegram_callback_denied')?.campos?.transport).toBe(
      'threw',
    );
  });

  it('el log lleva el código, y ninguno filtra secretos ni el chat', async () => {
    for (const veredicto of dudas) {
      logs.length = 0;
      colaMembresia = [veredicto];
      const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('A') }));
      await POST(req);

      const denegado = logs.find((l) => l.mensaje === 'telegram_callback_denied');
      expect(denegado?.campos?.reason, veredicto.code).toBe(`unverified_${veredicto.code}`);

      const texto = JSON.stringify(logs);
      for (const prohibido of [SECRETO_HEADER, SECRETO_CALLBACK, BOT_TOKEN, CHAT_ID]) {
        expect(texto, `${veredicto.code}/${prohibido}`).not.toContain(prohibido);
      }
      expect(texto, veredicto.code).not.toContain(token('A'));
    }
  });
});

describe('el grupo entero decide, y el grupo actual', () => {
  it('CUALQUIER miembro puede completar los dos pasos', async () => {
    // La regla vieja era una lista con un id. Ahora quien esté dentro decide, y
    // `USER_OTRO` nunca estuvo en ninguna lista.
    const primero = peticion(SECRETO_HEADER, update({ userId: USER_OTRO, data: token('a') }));
    expect((await POST(primero.peticion)).status).toBe(200);
    expect(editMessageReplyMarkup).toHaveBeenCalledTimes(1);

    const segundo = peticion(SECRETO_HEADER, update({ userId: USER_OTRO, data: token('A') }));
    expect((await POST(segundo.peticion)).status).toBe(200);

    expect(decidePaymentAttempt).toHaveBeenCalledTimes(1);
    const entrada = decidePaymentAttempt.mock.calls[0][0] as {
      attemptId: string;
      decision: string;
      deadline?: { at: number; now(): number };
    };
    expect(entrada.attemptId).toBe(ATTEMPT);
    expect(entrada.decision).toBe('accepted');
    // El presupuesto viaja al flujo compartido, y es un deadline de verdad.
    expect(typeof entrada.deadline?.at).toBe('number');
    expect(typeof entrada.deadline?.now).toBe('function');
    expect(usuariosVerificados).toEqual([USER_OTRO, USER_OTRO]);
  });

  it('los cuatro estados que autorizan pasan igual', async () => {
    for (const status of ['creator', 'administrator', 'member', 'restricted'] as const) {
      vi.clearAllMocks();
      logs.length = 0;
      colaMembresia = [{ kind: 'member', status }];

      const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('A') }));
      await POST(req);

      expect(decidePaymentAttempt, status).toHaveBeenCalledTimes(1);
      expect(
        logs.find((l) => l.mensaje === 'telegram_callback')?.campos?.member_status,
        status,
      ).toBe(status);
    }
  });

  it('EXPULSADO ENTRE LOS DOS PASOS: el segundo toque ya no decide', async () => {
    // La razón de verificar en cada pulsación y no una sola vez. Alguien pide
    // confirmación estando dentro y, antes de confirmar, se le echa del grupo.
    colaMembresia = [MIEMBRO, { kind: 'not_member', reason: 'kicked' }];

    const primero = peticion(SECRETO_HEADER, update({ data: token('a') }));
    await POST(primero.peticion);
    expect(editMessageReplyMarkup).toHaveBeenCalledTimes(1);

    const segundo = peticion(SECRETO_HEADER, update({ data: token('A') }));
    const r = await POST(segundo.peticion);

    expect(r.status).toBe(200);
    // El teclado de confirmación estaba puesto y el token es válido: lo único
    // que lo para es la membresía, comprobada otra vez.
    expect(decidePaymentAttempt).not.toHaveBeenCalled();
    expect(editMessageCaption).not.toHaveBeenCalled();
    ackCon(answerCallbackQuery.mock.calls.length - 1, {
      callbackQueryId: '4382145677238913245',
      text: ACK_NO_ES_MIEMBRO,
      showAlert: true,
    });
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('dos miembros distintos participan, y el CAS deja UNA sola decisión', async () => {
    // Lo que esto comprueba es que la ruta no añade una segunda puerta: los dos
    // llegan a `decidePaymentAttempt`. Que solo una decisión gane lo garantiza
    // el CAS de la base, que aquí está doblado — esta prueba NO es una prueba de
    // concurrencia real; la del CAS vive en `decide-attempt.test.ts`.
    decidePaymentAttempt
      .mockImplementationOnce(async () => {
        llamadas.push('decide');
        return {
          ok: true,
          reviewStatus: 'accepted',
          reviewedAt: '2026-08-25T18:29:00.000Z',
          repeated: false,
          notification: 'sent',
        } as never;
      })
      .mockImplementationOnce(async () => {
        llamadas.push('decide');
        return {
          ok: true,
          reviewStatus: 'accepted',
          reviewedAt: '2026-08-25T18:29:00.000Z',
          repeated: true,
          notification: undefined,
        } as never;
      });

    const ana = peticion(SECRETO_HEADER, update({ userId: USER_OK, data: token('A') }));
    await POST(ana.peticion);

    const beto = peticion(SECRETO_HEADER, update({ userId: USER_OTRO, data: token('A') }));
    await POST(beto.peticion);

    expect(usuariosVerificados).toEqual([USER_OK, USER_OTRO]);
    expect(decidePaymentAttempt).toHaveBeenCalledTimes(2);

    // Y el segundo no manda un segundo WhatsApp: sale por `repeated`.
    const desenlaces = logs
      .filter((l) => l.mensaje === 'telegram_callback')
      .map((l) => l.campos?.outcome);
    expect(desenlaces).toEqual(['accepted', 'accepted_repeated']);
  });

  it('el flujo de un miembro es EXACTAMENTE el de antes de 6D.3.E', async () => {
    // La subfase añade una puerta delante; no cambia nada de lo que hay detrás.
    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('A') }));
    await POST(req);

    expect(llamadas).toEqual(['member', 'answer', 'decide', 'editCaption']);
    expect(answerCallbackQuery).toHaveBeenCalledTimes(1);
    ackCon(0, { callbackQueryId: '4382145677238913245', text: ACK_PROCESANDO });
    expect(decidePaymentAttempt).toHaveBeenCalledTimes(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 3 · LOS DOS PASOS
// ═══════════════════════════════════════════════════════════════════════════

describe('primer toque y volver: cero base, cero WhatsApp', () => {
  it('`a` responde el callback y solo cambia el teclado', async () => {
    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('a') }));

    const r = await POST(req);

    expect(r.status).toBe(200);
    expect(llamadas).toEqual(['member', 'answer', 'editMarkup']);
    expect(decidePaymentAttempt).not.toHaveBeenCalled();
    expect(editMessageCaption).not.toHaveBeenCalled();

    const markup = editMessageReplyMarkup.mock.calls[0][0] as {
      replyMarkup: { inlineKeyboard: Array<Array<{ text: string }>> };
    };
    expect(markup.replyMarkup.inlineKeyboard[0][0].text).toContain('Sí, confirmar pago');
    expect(markup.replyMarkup.inlineKeyboard[0][1].text).toContain('Volver');
  });

  it('`r` ofrece confirmar el RECHAZO', async () => {
    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('r') }));
    await POST(req);

    const markup = editMessageReplyMarkup.mock.calls[0][0] as {
      replyMarkup: { inlineKeyboard: Array<Array<{ text: string }>> };
    };
    expect(markup.replyMarkup.inlineKeyboard[0][0].text).toContain('Sí, rechazar pago');
    expect(decidePaymentAttempt).not.toHaveBeenCalled();
  });

  it('`b` restaura el teclado inicial', async () => {
    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('b') }));
    await POST(req);

    const markup = editMessageReplyMarkup.mock.calls[0][0] as {
      replyMarkup: { inlineKeyboard: Array<Array<{ text: string }>> };
    };
    expect(markup.replyMarkup.inlineKeyboard[0][0].text).toContain('Confirmar pago');
    expect(markup.replyMarkup.inlineKeyboard[0][1].text).toContain('Rechazar');
    expect(decidePaymentAttempt).not.toHaveBeenCalled();
  });

  it('el primer toque NO reescribe el caption', async () => {
    for (const accion of ['a', 'r', 'b'] as const) {
      vi.clearAllMocks();
      const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token(accion) }));
      await POST(req);
      expect(editMessageCaption, accion).not.toHaveBeenCalled();
      expect(editMessageText, accion).not.toHaveBeenCalled();
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 4 · LA DECISIÓN
// ═══════════════════════════════════════════════════════════════════════════

describe('segundo toque: el ACK va PRIMERO', () => {
  it('answer(«Procesando…») antes de tocar la base, y UNA sola decisión', async () => {
    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('A') }));

    const r = await POST(req);

    expect(r.status).toBe(200);
    expect(llamadas).toEqual(['member', 'answer', 'decide', 'editCaption']);
    expect(answerCallbackQuery).toHaveBeenCalledTimes(1);
    expect(answerCallbackQuery.mock.calls[0][0]).toMatchObject({ text: ACK_PROCESANDO });
    expect(decidePaymentAttempt).toHaveBeenCalledTimes(1);
    expect(decidePaymentAttempt.mock.calls[0][0]).toMatchObject({
      attemptId: ATTEMPT,
      decision: 'accepted',
    });
  });

  it('NO se responde el callback una segunda vez', async () => {
    // Telegram no admite dos respuestas a la misma consulta: el desenlace se
    // comunica reescribiendo el mensaje, no con otro `answerCallbackQuery`.
    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('R') }));
    await POST(req);
    expect(answerCallbackQuery).toHaveBeenCalledTimes(1);
  });

  it('`R` decide `rejected`', async () => {
    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('R') }));
    await POST(req);
    expect(decidePaymentAttempt.mock.calls[0][0]).toMatchObject({
      attemptId: ATTEMPT,
      decision: 'rejected',
    });
  });
});

describe('mapeo de desenlaces al mensaje', () => {
  const caption = () =>
    (editMessageCaption.mock.calls[0][0] as { caption: string }).caption;
  const teclado = () =>
    (editMessageCaption.mock.calls[0][0] as {
      replyMarkup: { inlineKeyboard: unknown[] };
    }).replyMarkup;

  async function decidir(resultado: unknown, accion: 'A' | 'R' = 'A') {
    decidePaymentAttempt.mockImplementationOnce(async () => {
      llamadas.push('decide');
      return resultado as never;
    });
    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token(accion) }));
    return POST(req);
  }

  it('accepted ganado: estado real y botones fuera', async () => {
    await decidir({
      ok: true,
      reviewStatus: 'accepted',
      reviewedAt: '2026-08-25T18:29:00.000Z',
      repeated: false,
      notification: 'sent',
    });

    expect(caption()).toContain('Estado: Pago confirmado');
    expect(caption()).toContain('Decidido: ');
    expect(caption()).not.toContain(AVISO_WHATSAPP_FALLIDO);
    expect(teclado().inlineKeyboard).toEqual([]);
  });

  it('rejected ganado', async () => {
    await decidir(
      {
        ok: true,
        reviewStatus: 'rejected',
        reviewedAt: '2026-08-25T18:29:00.000Z',
        repeated: false,
        notification: 'sent',
      },
      'R',
    );
    expect(caption()).toContain('Estado: Pago rechazado');
    expect(teclado().inlineKeyboard).toEqual([]);
  });

  it('WhatsApp fallido: la decisión SIGUE y sale la advertencia', async () => {
    await decidir({
      ok: true,
      reviewStatus: 'accepted',
      reviewedAt: '2026-08-25T18:29:00.000Z',
      repeated: false,
      notification: 'failed',
    });

    expect(caption()).toContain('Estado: Pago confirmado');
    expect(caption()).toContain(AVISO_WHATSAPP_FALLIDO);
    expect(teclado().inlineKeyboard).toEqual([]);
    // Y no se vuelve a decidir para «arreglarlo».
    expect(decidePaymentAttempt).toHaveBeenCalledTimes(1);
  });

  it('repetido: estado real y fecha ORIGINAL', async () => {
    await decidir({
      ok: true,
      reviewStatus: 'accepted',
      reviewedAt: '2026-08-01T10:00:00.000Z',
      repeated: true,
      notification: undefined,
    });

    expect(caption()).toContain('Estado: Pago confirmado');
    expect(caption()).not.toContain(AVISO_WHATSAPP_FALLIDO);
    expect(teclado().inlineKeyboard).toEqual([]);
  });

  it('CONFLICTO: se pulsó rechazar y se muestra confirmado', async () => {
    await decidir({ ok: false, reason: 'conflict', current: 'accepted' }, 'R');

    expect(caption()).toContain('Estado: Pago confirmado');
    expect(caption()).toContain('Otra persona ya decidió');
    expect(teclado().inlineKeyboard).toEqual([]);
  });

  it('not_found y already_settled cierran el mensaje', async () => {
    await decidir({ ok: false, reason: 'not_found', current: null });
    expect(caption()).toContain('Pago no disponible');
    expect(teclado().inlineKeyboard).toEqual([]);

    vi.clearAllMocks();
    await decidir({ ok: false, reason: 'already_settled', current: null });
    expect(caption()).toContain('Pedido con pago resuelto');
  });

  it('error: NO afirma ningún estado y conserva el teclado (M1)', async () => {
    const r = await decidir({ ok: false, reason: 'error' });

    expect(r.status).toBe(200);

    // El texto exacto del estado desconocido…
    expect(caption()).toContain('Estado: No se pudo verificar la decisión');
    // …y NINGUNA de las tres etiquetas reales, porque cualquiera podría ser
    // mentira si el timeout llegó después del commit.
    expect(caption()).not.toContain('Estado: Pendiente de revisión');
    expect(caption()).not.toContain('Estado: Pago confirmado');
    expect(caption()).not.toContain('Estado: Pago rechazado');
    expect(caption()).not.toContain('No se pudo registrar la decisión');

    // La instrucción honesta, completa.
    expect(caption()).toContain(
      'Vuelve a intentarlo. Si la decisión ya fue registrada, el sistema mostrará el estado real sin duplicar el aviso.',
    );

    // Botones vivos: el reintento es seguro porque lo resuelve el CAS.
    const filas = teclado().inlineKeyboard as Array<Array<{ text: string }>>;
    expect(filas[0][0].text).toContain('Confirmar pago');
    expect(filas[0][1].text).toContain('Rechazar');

    // UNA sola RPC, sin reintento automático, y el callback contestado una vez.
    expect(decidePaymentAttempt).toHaveBeenCalledTimes(1);
    expect(answerCallbackQuery).toHaveBeenCalledTimes(1);
    expect(llamadas).toEqual(['member', 'answer', 'decide', 'editCaption']);

    // Ni WhatsApp adicional ni mensaje de respaldo.
    expect(crearMediaSender).not.toHaveBeenCalled();
    expect(caption().length).toBeLessThanOrEqual(1024);
  });

  it('error: reintentar decide otra vez y entonces sí muestra el estado real', async () => {
    // Primera pulsación: se pierde la respuesta de la base.
    await decidir({ ok: false, reason: 'error' });
    expect(caption()).toContain('Estado: No se pudo verificar la decisión');

    // Segunda pulsación sobre el caption que quedó. Si la primera SÍ había
    // escrito, la RPC lo resuelve por `repeated` sin mandar otro WhatsApp.
    const cuerpoTrasError = caption();
    vi.clearAllMocks();
    llamadas.length = 0;
    decidePaymentAttempt.mockImplementationOnce(async () => {
      llamadas.push('decide');
      return {
        ok: true,
        reviewStatus: 'accepted',
        reviewedAt: '2026-08-25T18:29:00.000Z',
        repeated: true,
      } as never;
    });
    const { peticion: req } = peticion(
      SECRETO_HEADER,
      update({ data: token('A'), message: { message_id: 4242, date: 1, chat: { id: Number(CHAT_ID) }, caption: cuerpoTrasError } }),
    );
    await POST(req);

    const segundo = (editMessageCaption.mock.calls[0][0] as { caption: string }).caption;
    expect(segundo).toContain('Estado: Pago confirmado');
    // La nota del error anterior se retiró: no se acumula.
    expect(segundo).not.toContain('No se pudo verificar la decisión');
    expect(segundo.split('\n').filter((l) => l.startsWith('Nota: '))).toHaveLength(0);
    expect(decidePaymentAttempt).toHaveBeenCalledTimes(1);
  });

  it('el estado mostrado NUNCA sale del botón pulsado', async () => {
    // Se pulsa confirmar y gana un rechazo ajeno.
    await decidir({ ok: false, reason: 'conflict', current: 'rejected' }, 'A');
    expect(caption()).toContain('Estado: Pago rechazado');
    expect(caption()).not.toContain('Estado: Pago confirmado');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 5 · MENSAJE, TRANSPORTE Y FALLOS
// ═══════════════════════════════════════════════════════════════════════════

describe('caption, texto y mensaje sin cuerpo', () => {
  it('un aviso de solo TEXTO se edita con editMessageText', async () => {
    const { peticion: req } = peticion(
      SECRETO_HEADER,
      update({
        data: token('A'),
        message: {
          message_id: 4242,
          date: 1_756_000_000,
          chat: { id: Number(CHAT_ID) },
          text: CAPTION,
        },
      }),
    );

    await POST(req);

    expect(editMessageText).toHaveBeenCalledTimes(1);
    expect(editMessageCaption).not.toHaveBeenCalled();
    expect((editMessageText.mock.calls[0][0] as { text: string }).text).toContain(
      'Estado: Pago confirmado',
    );
  });

  it('mensaje INACCESIBLE: no se decide, se avisa y punto', async () => {
    const { peticion: req } = peticion(
      SECRETO_HEADER,
      update({
        data: token('A'),
        message: { message_id: 4242, date: 0, chat: { id: Number(CHAT_ID) } },
      }),
    );

    const r = await POST(req);

    expect(r.status).toBe(200);
    ackCon(0, {
      callbackQueryId: '4382145677238913245',
      text: ACK_SIN_CUERPO,
      showAlert: true,
    });
    // Una decisión que nadie puede ver es peor que una decisión no tomada.
    expect(decidePaymentAttempt).not.toHaveBeenCalled();
    expect(editMessageCaption).not.toHaveBeenCalled();
  });

  it('el primer toque tampoco pasa si el mensaje no tiene cuerpo', async () => {
    const { peticion: req } = peticion(
      SECRETO_HEADER,
      update({
        data: token('a'),
        message: { message_id: 4242, date: 0, chat: { id: Number(CHAT_ID) } },
      }),
    );

    await POST(req);

    expect(editMessageReplyMarkup).not.toHaveBeenCalled();
    expect(decidePaymentAttempt).not.toHaveBeenCalled();
  });
});

describe('fallos de Telegram — la decisión jamás se revierte', () => {
  it('edición PERMANENTE: un mensaje corto de respaldo, sin re-decidir', async () => {
    editMessageCaption.mockImplementationOnce(async () => {
      llamadas.push('editCaption');
      return { kind: 'permanent', code: 'http_400' } as never;
    });
    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('A') }));

    const r = await POST(req);

    expect(r.status).toBe(200);
    expect(llamadas).toEqual(['member', 'answer', 'decide', 'editCaption', 'sendText']);
    expect(decidePaymentAttempt).toHaveBeenCalledTimes(1);

    const texto = sendText.mock.calls[0][0] as string;
    expect(texto).toContain('Pago confirmado');
    expect(texto).not.toContain(SECRETO_CALLBACK);
    expect(texto).not.toContain(BOT_TOKEN);
    expect(texto).not.toContain(token('A'));
  });

  it('edición TRANSITORIA: solo log, ni un segundo mensaje', async () => {
    for (const kind of ['transient', 'rate_limited', 'invalid'] as const) {
      vi.clearAllMocks();
      llamadas.length = 0;
      editMessageCaption.mockImplementationOnce(async () => {
        llamadas.push('editCaption');
        return { kind, code: 'x' } as never;
      });
      const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('A') }));

      const r = await POST(req);

      expect(r.status, kind).toBe(200);
      // No sabemos si la edición llegó: un segundo mensaje convertiría una
      // incertidumbre en un duplicado seguro.
      expect(sendText, kind).not.toHaveBeenCalled();
      expect(decidePaymentAttempt, kind).toHaveBeenCalledTimes(1);
    }
  });

  it('si el flujo LANZA después de autenticar, 200 y log sin detalle', async () => {
    decidePaymentAttempt.mockImplementationOnce(async () => {
      throw new Error('duplicate key value violates "payment_attempts_pkey"');
    });
    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('A') }));

    const r = await POST(req);

    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
    expect(JSON.stringify(logs)).not.toContain('payment_attempts_pkey');
    expect(JSON.stringify(logs)).not.toContain('duplicate key');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 6 · LOGS
// ═══════════════════════════════════════════════════════════════════════════

describe('logs — lo que puede salir y lo que no', () => {
  it('el log de una decisión lleva acción, intento, usuario y desenlace', async () => {
    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('A') }));
    await POST(req);

    const entrada = logs.find((l) => l.mensaje === 'telegram_callback');
    expect(entrada?.campos).toEqual({
      action: 'A',
      attempt_id: ATTEMPT,
      telegram_user_id: USER_OK,
      // 6D.3.E: de una unión CERRADA nuestra, no la cadena de Telegram.
      member_status: 'member',
      outcome: 'accepted',
      transport: 'sent',
    });
  });

  it('NUNCA salen secretos, chat, callback_data, caption ni el update', async () => {
    for (const data of [token('A'), token('a'), 'basura']) {
      logs.length = 0;
      const { peticion: req } = peticion(SECRETO_HEADER, update({ data }));
      await POST(req);

      const texto = JSON.stringify(logs);
      for (const prohibido of [
        BOT_TOKEN,
        SECRETO_HEADER,
        SECRETO_CALLBACK,
        CHAT_ID,
        data,
        'Juan García',
        'wa.me',
        'ORD-000042',
      ]) {
        expect(texto, prohibido).not.toContain(prohibido);
      }
    }
  });

  it('el desenlace del log distingue repetido y aviso fallido', async () => {
    decidePaymentAttempt.mockImplementationOnce(async () => {
      llamadas.push('decide');
      return {
        ok: true,
        reviewStatus: 'accepted',
        reviewedAt: '2026-08-01T10:00:00.000Z',
        repeated: true,
        notification: undefined,
      } as never;
    });
    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('A') }));
    await POST(req);

    expect(logs.find((l) => l.mensaje === 'telegram_callback')?.campos?.outcome).toBe(
      'accepted_repeated',
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 7 · EL PRESUPUESTO DE LA INVOCACIÓN (6D.3.E.1)
// ═══════════════════════════════════════════════════════════════════════════

describe('6D.3.E.1 · el límite de la ruta', () => {
  const fuente = () =>
    readFileSync(fileURLToPath(new URL('./route.ts', import.meta.url)), 'utf8');

  it('declara maxDuration = 60, como LITERAL', () => {
    // Literal y no una constante importada: Next analiza la configuración de
    // segmento de forma estática y un valor importado podría no aplicarse.
    expect(fuente()).toMatch(/^export const maxDuration = 60;$/m);
  });

  it('coincide con el presupuesto compartido del proyecto', () => {
    expect(PAYMENT_PROOF_MAX_DURATION_SECONDS).toBe(60);
    expect(fuente()).toContain(`export const maxDuration = ${PAYMENT_PROOF_MAX_DURATION_SECONDS};`);
  });

  it('ya NO declara los 15 s que desbordaban', () => {
    expect(fuente()).not.toContain('export const maxDuration = 15;');
  });
});

describe('6D.3.E.1 · UN solo deadline, compartido', () => {
  it('el que recibe el flujo compartido nace al empezar la invocación', async () => {
    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('A') }));
    await POST(req);

    const entrada = decidePaymentAttempt.mock.calls[0][0] as {
      deadline?: { at: number; now(): number };
    };
    // 60 s exactos desde el instante en que arrancó el handler.
    expect(entrada.deadline?.at).toBe(BASE_RELOJ + 60_000);
  });

  it('todas las operaciones beben del MISMO reloj: al avanzar, todas encogen', async () => {
    // La membresía es lo primero, así que ve el presupuesto entero. Después se
    // simula que la RPC tarda 50 s y la edición ya solo puede usar el remanente.
    decidePaymentAttempt.mockImplementationOnce(async () => {
      llamadas.push('decide');
      ahora += 50_000;
      return {
        ok: true,
        reviewStatus: 'accepted',
        reviewedAt: '2026-08-25T18:29:00.000Z',
        repeated: false,
        notification: 'sent',
      } as never;
    });

    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('A') }));
    await POST(req);

    const techoMembresia = check.mock.calls[0][1] as number;
    const techoEdicion = editMessageCaption.mock.calls[0][1] as number;

    expect(techoMembresia).toBe(3_000);
    // 55 000 − 50 000 − 250 de colchón.
    expect(techoEdicion).toBe(4_750);
    expect(techoEdicion).toBeLessThan(techoMembresia + 5_000);
  });

  it('cada operación de Telegram recibe un techo positivo y acotado', async () => {
    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('a') }));
    await POST(req);

    for (const [nombre, techo] of [
      ['ack', answerCallbackQuery.mock.calls[0][1]],
      ['markup', editMessageReplyMarkup.mock.calls[0][1]],
    ] as const) {
      expect(typeof techo, nombre).toBe('number');
      expect(techo as number, nombre).toBeGreaterThan(0);
      expect(techo as number, nombre).toBeLessThanOrEqual(TELEGRAM_CALLBACK_TIMEOUT_MS);
    }
  });
});

describe('6D.3.E.1 · sin presupuesto no se inicia nada', () => {
  it('la edición se OMITE si la decisión se comió la invocación', async () => {
    decidePaymentAttempt.mockImplementationOnce(async () => {
      llamadas.push('decide');
      ahora += 58_000; // pasado el margen de seguridad
      return {
        ok: true,
        reviewStatus: 'accepted',
        reviewedAt: '2026-08-25T18:29:00.000Z',
        repeated: false,
        notification: 'sent',
      } as never;
    });

    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('A') }));
    const r = await POST(req);

    // La decisión YA está escrita: no se revierte ni se reintenta.
    expect(r.status).toBe(200);
    expect(decidePaymentAttempt).toHaveBeenCalledTimes(1);
    // Pero no se empieza una edición que la plataforma cortaría a medias.
    expect(editMessageCaption).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
    expect(logs.find((l) => l.mensaje === 'telegram_callback')?.campos?.transport).toBe(
      'no_budget',
    );
  });

  it('el RESPALDO se omite cuando la edición permanente agotó el remanente', async () => {
    editMessageCaption.mockImplementationOnce(async () => {
      llamadas.push('editCaption');
      ahora += 56_000;
      return { kind: 'permanent', code: 'http_400' };
    });

    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('A') }));
    await POST(req);

    expect(editMessageCaption).toHaveBeenCalledTimes(1);
    // El respaldo es la última operación y la primera en caer.
    expect(sendText).not.toHaveBeenCalled();
  });

  it('con remanente, el respaldo SÍ sale y lleva su propio techo', async () => {
    editMessageCaption.mockImplementationOnce(async () => {
      llamadas.push('editCaption');
      return { kind: 'permanent', code: 'http_400' };
    });

    const { peticion: req } = peticion(SECRETO_HEADER, update({ data: token('A') }));
    await POST(req);

    expect(sendText).toHaveBeenCalledTimes(1);
    const techo = sendText.mock.calls[0][1] as number;
    expect(techo).toBeGreaterThan(0);
    expect(techo).toBeLessThanOrEqual(TELEGRAM_MEDIA_TIMEOUT_MS);
  });

  it('la membresía sin presupuesto NO autoriza: sale por `unverified`', async () => {
    // No preguntar nunca puede significar «adelante».
    //
    // El reloj se mueve DENTRO de `json()`, que es lo primero que corre después
    // de crear el deadline: adelantarlo antes de la petición solo desplazaría la
    // base y el presupuesto seguiría entero.
    const cuerpo = update({ data: token('A') });
    const req = {
      headers: {
        get: (h: string) => (h === 'X-Telegram-Bot-Api-Secret-Token' ? SECRETO_HEADER : null),
      },
      json: async () => {
        ahora += 58_000;
        return cuerpo;
      },
    } as unknown as Request;

    const r = await POST(req);

    expect(r.status).toBe(200);
    expect(check).not.toHaveBeenCalled();
    expect(decidePaymentAttempt).not.toHaveBeenCalled();
    expect(logs.find((l) => l.mensaje === 'telegram_callback_denied')?.campos?.reason).toBe(
      'unverified_no_budget',
    );
  });
});
