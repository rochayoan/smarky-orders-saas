import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  parseAllowedUserIds,
  readCallbackConfig,
  CALLBACK_SECRET_MIN_CHARS,
  type CallbackEnv,
} from './callback-config';

/**
 * CONFIGURACIÓN FAIL-CLOSED.
 *
 * Cada `null` de aquí es un 401 en producción. Lo que se prueba es que todos
 * los caminos que llevan a «no sé quién eres» acaben en el mismo sitio, y que
 * ninguno se cuele por ser casi válido.
 */

const SECRETO_CALLBACK = 'clave-hmac-de-callbacks-con-32-o-mas';
const COMPLETO: CallbackEnv = {
  TELEGRAM_BOT_TOKEN: '123456:AA-token-del-bot',
  TELEGRAM_CHAT_ID: '-1001234567890',
  TELEGRAM_WEBHOOK_SECRET: 'secreto-de-header_ABC-123',
  TELEGRAM_CALLBACK_SECRET: SECRETO_CALLBACK,
  TELEGRAM_ALLOWED_USER_IDS: '123456789',
};

describe('readCallbackConfig — el camino completo', () => {
  it('con las cinco variables devuelve la configuración', () => {
    const c = readCallbackConfig(COMPLETO);

    expect(c).not.toBeNull();
    expect(c?.chatId).toBe('-1001234567890');
    expect(c?.callbackSecret).toBe(SECRETO_CALLBACK);
    expect([...(c?.allowedUserIds ?? [])]).toEqual([123456789]);
  });

  it('el secreto HMAC NO se recorta ni se normaliza', () => {
    const conEspacios = `  ${SECRETO_CALLBACK}  `;
    const c = readCallbackConfig({ ...COMPLETO, TELEGRAM_CALLBACK_SECRET: conEspacios });
    // Un espacio forma parte de la clave tanto como una letra.
    expect(c?.callbackSecret).toBe(conEspacios);
  });
});

describe('readCallbackConfig — cada pieza que falta cierra la puerta', () => {
  it('cualquier variable ausente o vacía devuelve null', () => {
    const claves: Array<keyof CallbackEnv> = [
      'TELEGRAM_BOT_TOKEN',
      'TELEGRAM_CHAT_ID',
      'TELEGRAM_WEBHOOK_SECRET',
      'TELEGRAM_CALLBACK_SECRET',
      'TELEGRAM_ALLOWED_USER_IDS',
    ];
    for (const clave of claves) {
      expect(readCallbackConfig({ ...COMPLETO, [clave]: undefined }), clave).toBeNull();
      expect(readCallbackConfig({ ...COMPLETO, [clave]: '' }), clave).toBeNull();
      expect(readCallbackConfig({ ...COMPLETO, [clave]: '   ' }), `${clave} espacios`).toBeNull();
    }
  });

  it('un entorno vacío devuelve null', () => {
    expect(readCallbackConfig({})).toBeNull();
  });
});

describe('TELEGRAM_WEBHOOK_SECRET — el alfabeto que Telegram admite', () => {
  it('acepta A-Z a-z 0-9 _ y - hasta 256', () => {
    for (const s of ['a', 'A1', 'con_guion-bajo', 'x'.repeat(256), '0123456789']) {
      expect(readCallbackConfig({ ...COMPLETO, TELEGRAM_WEBHOOK_SECRET: s }), s).not.toBeNull();
    }
  });

  it('rechaza cualquier otro carácter y el exceso de longitud', () => {
    for (const s of [
      'con espacio',
      'con.punto',
      'con/barra',
      'con+mas',
      'con=igual',
      'acentuadó',
      'emoji😀',
      'x'.repeat(257),
    ]) {
      expect(readCallbackConfig({ ...COMPLETO, TELEGRAM_WEBHOOK_SECRET: s }), s).toBeNull();
    }
  });
});

describe('TELEGRAM_CALLBACK_SECRET — independiente y con mínimo propio', () => {
  it(`exige ${CALLBACK_SECRET_MIN_CHARS} caracteres`, () => {
    expect(CALLBACK_SECRET_MIN_CHARS).toBe(32);

    const justo = 'y'.repeat(32);
    expect(readCallbackConfig({ ...COMPLETO, TELEGRAM_CALLBACK_SECRET: justo })).not.toBeNull();

    const corto = 'y'.repeat(31);
    expect(readCallbackConfig({ ...COMPLETO, TELEGRAM_CALLBACK_SECRET: corto })).toBeNull();
  });

  it('NUNCA puede ser el bot token', () => {
    const token = COMPLETO.TELEGRAM_BOT_TOKEN as string;
    const largo = token + 'x'.repeat(40);
    // Reutilizar el token ataría dos superficies al mismo secreto: rotar una
    // obligaría a rotar la otra.
    expect(
      readCallbackConfig({
        ...COMPLETO,
        TELEGRAM_BOT_TOKEN: largo,
        TELEGRAM_CALLBACK_SECRET: largo,
      }),
    ).toBeNull();
  });

  it('tampoco puede ser el secreto del webhook', () => {
    const compartido = 'z'.repeat(40);
    expect(
      readCallbackConfig({
        ...COMPLETO,
        TELEGRAM_WEBHOOK_SECRET: compartido,
        TELEGRAM_CALLBACK_SECRET: compartido,
      }),
    ).toBeNull();
  });
});

describe('parseAllowedUserIds', () => {
  it('uno solo, que es como arranca V1', () => {
    expect([...(parseAllowedUserIds('123456789') ?? [])]).toEqual([123456789]);
  });

  it('varios, con espacios alrededor de cada elemento', () => {
    expect([...(parseAllowedUserIds(' 1 , 22,333 ,4444 ') ?? [])]).toEqual([1, 22, 333, 4444]);
  });

  it('deduplica sin quejarse: repetir un id es redundante, no un error', () => {
    expect([...(parseAllowedUserIds('7,7,7,8') ?? [])]).toEqual([7, 8]);
  });

  it('ausente o vacía ⇒ NADIE autorizado', () => {
    for (const raw of [undefined, '', '   ', ',', ' , ']) {
      expect(parseAllowedUserIds(raw as string | undefined), String(raw)).toBeNull();
    }
  });

  it('UN elemento inválido invalida la lista ENTERA', () => {
    // Autolimpiar sería peor que no tener lista: una coma mal puesta dejaría
    // autorizada a media plantilla sin que nada avisara.
    for (const raw of [
      '123,abc',
      '123, -456',
      '123,0',
      '123,4.5',
      '123,,456',
      '123, 456 789',
      '+123',
      '1e5',
      '0x10',
      ' 123 456 ',
    ]) {
      expect(parseAllowedUserIds(raw), raw).toBeNull();
    }
  });

  it('rechaza ids fuera del rango seguro de JavaScript', () => {
    const inseguro = String(Number.MAX_SAFE_INTEGER + 2);
    expect(parseAllowedUserIds(inseguro)).toBeNull();
    expect(parseAllowedUserIds(String(Number.MAX_SAFE_INTEGER))).not.toBeNull();
  });

  it('compara IDS, no nombres: un username nunca es válido', () => {
    for (const raw of ['@ana', 'ana_lafija', '@ana,123', '591712345 67']) {
      expect(parseAllowedUserIds(raw), raw).toBeNull();
    }
  });
});

describe('TELEGRAM_CHAT_ID', () => {
  it('acepta negativo (supergrupo) y positivo (privado)', () => {
    for (const id of ['-1001234567890', '123456789', '-1']) {
      expect(readCallbackConfig({ ...COMPLETO, TELEGRAM_CHAT_ID: id }), id).not.toBeNull();
    }
  });

  it('rechaza lo que no sea un entero decimal', () => {
    for (const id of ['@canal', '1.5', '1e3', 'abc', '-', '--1', '1 2']) {
      expect(readCallbackConfig({ ...COMPLETO, TELEGRAM_CHAT_ID: id }), id).toBeNull();
    }
  });
});

describe('las variables están declaradas y NO son públicas', () => {
  it('env.ts las declara y ninguna es NEXT_PUBLIC_', () => {
    const env = readFileSync(fileURLToPath(new URL('../env/env.ts', import.meta.url)), 'utf8');

    for (const v of [
      'TELEGRAM_WEBHOOK_SECRET',
      'TELEGRAM_CALLBACK_SECRET',
      'TELEGRAM_ALLOWED_USER_IDS',
    ]) {
      expect(env, v).toContain(v);
      expect(env, v).not.toContain(`NEXT_PUBLIC_${v}`);
    }
    expect(env).not.toMatch(/NEXT_PUBLIC_TELEGRAM/);
  });

  it('este módulo no toca `process.env`: recibe el entorno ya validado', () => {
    // Sin comentarios: el JSDoc dice precisamente que NO lee `process.env`, y
    // buscarlo ahí haría fallar el test por decir la verdad.
    const src = readFileSync(fileURLToPath(new URL('./callback-config.ts', import.meta.url)), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/^\s*\/\/.*$/gm, ' ');
    expect(src).not.toContain('process.env');
  });
});
