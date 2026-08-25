import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * LA RUTA DEL WEBHOOK DE CALLBACKS (6D.3.C).
 *
 * Los módulos puros ya tienen sus pruebas. Lo que se verifica aquí es el ORDEN:
 * qué se comprueba antes de qué, y qué NO se toca mientras algo siga sin
 * comprobar. Un rechazo tardío funciona igual de cara al usuario y deja la base
 * tocada por una petición que no debería haber llegado tan lejos.
 *
 * La propiedad más importante: sin las cinco variables, o con el secreto mal,
 * el cuerpo de la petición NI SE PARSEA.
 */

const SECRETO_HEADER = 'secreto-de-header_ABC-123';
const SECRETO_CALLBACK = 'clave-hmac-de-callbacks-con-32-o-mas';
const BOT_TOKEN = '123456:AA-token-del-bot';
const CHAT_ID = '-1001234567890';
const USER_OK = 123456789;
const USER_AJENO = 999999999;
const ATTEMPT = 'bbbbbbbb-2222-4333-8444-555555555555';

/** Orden REAL de llamadas al transporte. Es la prueba del ACK temprano. */
const llamadas: string[] = [];

/**
 * La firma va en el GENÉRICO, no en la implementación.
 *
 * Sin firma, `mock.calls` es una tupla vacía para TypeScript y `calls[0][0]` no
 * compila —`vitest` no typechequea, así que eso solo se ve en `tsc`—. Y
 * declararla como parámetro sin usar deja un aviso de lint. Esta forma es la
 * que ya usa `actions.test.ts`.
 */
type RespuestaTelegram = Promise<{ kind: string; code?: string }>;

const answerCallbackQuery = vi.fn<(input: unknown) => RespuestaTelegram>(async () => {
  llamadas.push('answer');
  return { kind: 'sent' };
});
const editMessageCaption = vi.fn<(input: unknown) => RespuestaTelegram>(async () => {
  llamadas.push('editCaption');
  return { kind: 'sent' };
});
const editMessageText = vi.fn<(input: unknown) => RespuestaTelegram>(async () => {
  llamadas.push('editText');
  return { kind: 'sent' };
});
const editMessageReplyMarkup = vi.fn<(input: unknown) => RespuestaTelegram>(async () => {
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
const { ACK_PROCESANDO, ACK_NO_AUTORIZADO, ACK_SIN_CUERPO, AVISO_WHATSAPP_FALLIDO } =
  await import('@/lib/telegram/decision-flow');

const ENTORNO_COMPLETO = {
  TELEGRAM_BOT_TOKEN: BOT_TOKEN,
  TELEGRAM_CHAT_ID: CHAT_ID,
  TELEGRAM_WEBHOOK_SECRET: SECRETO_HEADER,
  TELEGRAM_CALLBACK_SECRET: SECRETO_CALLBACK,
  TELEGRAM_ALLOWED_USER_IDS: String(USER_OK),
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

beforeEach(() => {
  vi.clearAllMocks();
  llamadas.length = 0;
  logs.length = 0;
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

describe('usuario no autorizado', () => {
  it('recibe alerta y NO toca nada', async () => {
    const { peticion: req } = peticion(SECRETO_HEADER, update({ userId: USER_AJENO }));

    const r = await POST(req);

    expect(r.status).toBe(200);
    expect(answerCallbackQuery).toHaveBeenCalledTimes(1);
    expect(answerCallbackQuery).toHaveBeenCalledWith({
      callbackQueryId: '4382145677238913245',
      text: ACK_NO_AUTORIZADO,
      showAlert: true,
    });
    expect(ACK_NO_AUTORIZADO).toBe('No estás autorizado para decidir pagos.');

    expect(decidePaymentAttempt).not.toHaveBeenCalled();
    expect(editMessageCaption).not.toHaveBeenCalled();
    expect(editMessageReplyMarkup).not.toHaveBeenCalled();
  });

  it('estar en el grupo NO basta: la lista manda', async () => {
    // Mismo chat, mismo token bien firmado, y aun así no decide.
    const { peticion: req } = peticion(
      SECRETO_HEADER,
      update({ userId: USER_AJENO, data: token('A') }),
    );

    await POST(req);

    expect(decidePaymentAttempt).not.toHaveBeenCalled();
  });

  it('con la lista vacía no decide NADIE', async () => {
    entorno = { ...ENTORNO_COMPLETO, TELEGRAM_ALLOWED_USER_IDS: '' };
    const { peticion: req, json } = peticion(SECRETO_HEADER, update({ data: token('A') }));

    // Lista vacía invalida la configuración entera ⇒ 401 antes del cuerpo.
    expect((await POST(req)).status).toBe(401);
    expect(json).not.toHaveBeenCalled();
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
    expect(llamadas).toEqual(['answer', 'editMarkup']);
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
    expect(llamadas).toEqual(['answer', 'decide', 'editCaption']);
    expect(answerCallbackQuery).toHaveBeenCalledTimes(1);
    expect(answerCallbackQuery.mock.calls[0][0]).toMatchObject({ text: ACK_PROCESANDO });
    expect(decidePaymentAttempt).toHaveBeenCalledTimes(1);
    expect(decidePaymentAttempt).toHaveBeenCalledWith({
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
    expect(decidePaymentAttempt).toHaveBeenCalledWith({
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
    expect(llamadas).toEqual(['answer', 'decide', 'editCaption']);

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
    expect(answerCallbackQuery).toHaveBeenCalledWith({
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
    expect(llamadas).toEqual(['answer', 'decide', 'editCaption', 'sendText']);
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
