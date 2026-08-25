import { describe, it, expect } from 'vitest';
import { parseCallbackUpdate } from './callback-update';

/**
 * PARSEO DEL UPDATE.
 *
 * Esto es la puerta por la que entra lo que manda un tercero. Lo que se prueba
 * aquí es que ninguna forma —ni la rara, ni la hostil, ni la vacía— consigue
 * que la función lance, y que del objeto de Telegram solo sale lo que hace
 * falta.
 */

const CALLBACK_ID = '4382145677238913245';
const USER_ID = 123456789;
const CHAT_ID = -1001234567890;
const MESSAGE_ID = 4242;
const DATA = 'p1.a.AAAAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBB';

const MENSAJE_BASE = {
  message_id: MESSAGE_ID,
  date: 1_756_000_000,
  chat: { id: CHAT_ID, type: 'supergroup', title: 'La Fija' },
  caption: 'Estado: Pendiente de revisión',
  photo: [{ file_id: 'f1' }],
};

const esObjetoPlano = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Construye un update. `message` se MEZCLA con la base cuando el override es un
 * objeto, y se usa tal cual cuando no lo es —así se puede probar tanto «este
 * campo del mensaje es raro» como «no hay mensaje».
 */
const update = (over: Record<string, unknown> = {}) => {
  const { message: mensajeOver, ...resto } = over;
  const message = !('message' in over)
    ? MENSAJE_BASE
    : esObjetoPlano(mensajeOver)
      ? { ...MENSAJE_BASE, ...mensajeOver }
      : mensajeOver;

  return {
    update_id: 1,
    callback_query: {
      id: CALLBACK_ID,
      from: { id: USER_ID, is_bot: false, first_name: 'Ana', username: 'ana_lafija' },
      data: DATA,
      chat_instance: 'x',
      ...resto,
      message,
    },
  };
};

describe('parseCallbackUpdate — el camino bueno', () => {
  it('extrae exactamente los siete campos y ninguno más', () => {
    const r = parseCallbackUpdate(update());

    expect(r).toEqual({
      ok: true,
      callback: {
        callbackQueryId: CALLBACK_ID,
        telegramUserId: USER_ID,
        chatId: CHAT_ID,
        messageId: MESSAGE_ID,
        callbackData: DATA,
        messageKind: 'caption',
        messageBody: 'Estado: Pendiente de revisión',
      },
    });
  });

  it('NO arrastra username, nombre, foto ni el objeto de Telegram', () => {
    const r = parseCallbackUpdate(update());
    const serializado = JSON.stringify(r);

    expect(serializado).not.toContain('ana_lafija');
    expect(serializado).not.toContain('Ana');
    expect(serializado).not.toContain('La Fija');
    expect(serializado).not.toContain('file_id');
    expect(serializado).not.toContain('chat_instance');
  });

  it('un chat de grupo con id NEGATIVO es válido', () => {
    const r = parseCallbackUpdate(update());
    expect(r.ok && r.callback.chatId).toBe(-1001234567890);
  });

  it('distingue caption, text e inaccesible', () => {
    const conCaption = parseCallbackUpdate(update());
    expect(conCaption.ok && conCaption.callback.messageKind).toBe('caption');

    const conTexto = parseCallbackUpdate(
      update({ message: { caption: undefined, text: 'Aviso en texto' } }),
    );
    expect(conTexto.ok && conTexto.callback.messageKind).toBe('text');
    expect(conTexto.ok && conTexto.callback.messageBody).toBe('Aviso en texto');

    // `date: 0` es el marcador de MaybeInaccessibleMessage en la Bot API.
    const viejo = parseCallbackUpdate(
      update({ message: { date: 0, caption: undefined, text: undefined } }),
    );
    expect(viejo.ok && viejo.callback.messageKind).toBe('inaccessible');
    expect(viejo.ok && viejo.callback.messageBody).toBeNull();
  });

  it('un mensaje sin caption ni texto también es inaccesible para nosotros', () => {
    // Accesible para Telegram, pero sin cuerpo que reescribir: para lo que hace
    // esta ruta la consecuencia es la misma.
    const r = parseCallbackUpdate(update({ message: { caption: undefined, text: undefined } }));
    expect(r.ok && r.callback.messageKind).toBe('inaccessible');
  });

  it('el id del callback se conserva EXACTAMENTE, espacios incluidos', () => {
    for (const id of ['  con bordes  ', 'con espacio', '\tx\t', 'z'.repeat(300)]) {
      const r = parseCallbackUpdate(update({ id }));
      expect(r.ok && r.callback.callbackQueryId, JSON.stringify(id)).toBe(id);
    }
  });
});

describe('parseCallbackUpdate — entrada hostil, nunca lanza', () => {
  it('valores que no son un update', () => {
    for (const malo of [null, undefined, 0, 1, '', 'texto', true, [], [1, 2], {}, NaN]) {
      expect(() => parseCallbackUpdate(malo)).not.toThrow();
      expect(parseCallbackUpdate(malo), String(malo)).toEqual({
        ok: false,
        reason: 'not_callback',
      });
    }
  });

  it('un update de otro tipo se ignora como `not_callback`', () => {
    expect(parseCallbackUpdate({ update_id: 1, message: { text: 'hola' } })).toEqual({
      ok: false,
      reason: 'not_callback',
    });
    expect(parseCallbackUpdate({ callback_query: null })).toEqual({
      ok: false,
      reason: 'not_callback',
    });
    expect(parseCallbackUpdate({ callback_query: [] })).toEqual({
      ok: false,
      reason: 'not_callback',
    });
  });

  it('un callback INLINE se rechaza aparte', () => {
    const r = parseCallbackUpdate(update({ inline_message_id: 'abc' }));
    expect(r).toEqual({ ok: false, reason: 'inline' });
  });

  it('id de callback vacío o no-string', () => {
    for (const id of ['', null, undefined, 42, {}]) {
      expect(parseCallbackUpdate(update({ id })), String(id)).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
  });

  it('user id no seguro, negativo, cero o decimal', () => {
    for (const id of [
      0,
      -1,
      -123456,
      1.5,
      NaN,
      Infinity,
      -Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      '123',
      null,
    ]) {
      expect(parseCallbackUpdate(update({ from: { id } })), String(id)).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
    expect(parseCallbackUpdate(update({ from: null }))).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('message id 0, negativo o no seguro', () => {
    for (const message_id of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '4', null]) {
      expect(
        parseCallbackUpdate(update({ message: { message_id } })),
        String(message_id),
      ).toEqual({ ok: false, reason: 'malformed' });
    }
  });

  it('chat id ausente o no seguro (pero negativo SÍ vale)', () => {
    for (const id of [NaN, Infinity, 1.5, '−100', null, undefined, {}]) {
      expect(parseCallbackUpdate(update({ message: { chat: { id } } })), String(id)).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
    expect(parseCallbackUpdate(update({ message: { chat: null } }))).toEqual({
      ok: false,
      reason: 'malformed',
    });
    // El negativo es el caso NORMAL de un supergrupo.
    const ok = parseCallbackUpdate(update({ message: { chat: { id: -42 } } }));
    expect(ok.ok && ok.callback.chatId).toBe(-42);
  });

  it('sin `message` no hay nada que editar', () => {
    for (const message of [undefined, null, 'x', 42, []]) {
      expect(parseCallbackUpdate(update({ message })), String(message)).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
  });

  it('data vacía, no-string o de más de 64 BYTES', () => {
    for (const data of ['', null, undefined, 42, {}, 'a'.repeat(65)]) {
      expect(parseCallbackUpdate(update({ data })), String(data)).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
  });

  it('el tope de data se mide en bytes, no en caracteres', () => {
    // 32 'ñ' son 64 bytes: entra justo. 33 son 66: fuera.
    const justo = parseCallbackUpdate(update({ data: 'ñ'.repeat(32) }));
    expect(justo.ok).toBe(true);

    const pasado = parseCallbackUpdate(update({ data: 'ñ'.repeat(33) }));
    expect(pasado).toEqual({ ok: false, reason: 'malformed' });

    // Y un emoji de 4 bytes en el borde exacto.
    const emoji = parseCallbackUpdate(update({ data: '😀'.repeat(16) }));
    expect(emoji.ok).toBe(true);
  });

  it('campos desconocidos no cambian nada ni se copian', () => {
    const r = parseCallbackUpdate(
      update({
        campo_nuevo: 'valor',
        game_short_name: 'x',
        message: { campo_raro: { profundo: true } },
      }),
    );
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r)).not.toContain('campo_nuevo');
    expect(JSON.stringify(r)).not.toContain('campo_raro');
    expect(JSON.stringify(r)).not.toContain('game_short_name');
  });
});
