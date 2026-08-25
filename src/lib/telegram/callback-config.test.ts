import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCallbackConfig, CALLBACK_SECRET_MIN_CHARS, type CallbackEnv } from './callback-config';

/**
 * CONFIGURACIÓN FAIL-CLOSED.
 *
 * Cada `null` de aquí es un 401 en producción. Lo que se prueba es que todos
 * los caminos que llevan a «no sé quién eres» acaben en el mismo sitio, y que
 * ninguno se cuele por ser casi válido.
 */

const SECRETO_CALLBACK = 'clave-hmac-de-callbacks-con-32-o-mas';

/** Supergrupo: el `-100…` que Telegram asigna al convertir un grupo. */
const CHAT_SUPERGRUPO = '-1001234567890';

const COMPLETO: CallbackEnv = {
  TELEGRAM_BOT_TOKEN: '123456:AA-token-del-bot',
  TELEGRAM_CHAT_ID: CHAT_SUPERGRUPO,
  TELEGRAM_WEBHOOK_SECRET: 'secreto-de-header_ABC-123',
  TELEGRAM_CALLBACK_SECRET: SECRETO_CALLBACK,
};

describe('readCallbackConfig — el camino completo', () => {
  it('con las cuatro variables devuelve la configuración', () => {
    const c = readCallbackConfig(COMPLETO);

    expect(c).not.toBeNull();
    expect(c?.chatId).toBe(CHAT_SUPERGRUPO);
    expect(c?.callbackSecret).toBe(SECRETO_CALLBACK);
  });

  it('6D.3.E · SIN lista de usuarios la configuración es VÁLIDA', () => {
    // El corazón de la subfase: cuatro variables bastan. Antes, este mismo
    // objeto —sin `TELEGRAM_ALLOWED_USER_IDS`— devolvía `null` y dejaba el
    // webhook respondiendo 401 a todo.
    expect(Object.keys(COMPLETO)).toHaveLength(4);
    expect(readCallbackConfig(COMPLETO)).not.toBeNull();

    // Y ponerla no cambia nada: la configuración ya no la mira.
    const conVariableFantasma = { ...COMPLETO, TELEGRAM_ALLOWED_USER_IDS: '999' } as CallbackEnv;
    expect(readCallbackConfig(conVariableFantasma)).toEqual(readCallbackConfig(COMPLETO));
  });

  it('la configuración NO expone ninguna lista de usuarios', () => {
    // Igualdad exacta de claves: si alguien vuelve a meter un campo de
    // autorización por identidad, esto falla en vez de aceptarlo en silencio.
    expect(Object.keys(readCallbackConfig(COMPLETO) ?? {}).sort()).toEqual([
      'botToken',
      'callbackSecret',
      'chatId',
      'webhookSecret',
    ]);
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

describe('6D.3.E · la lista de usuarios se fue del proyecto ENTERO', () => {
  /**
   * Sustituye a las siete pruebas de `parseAllowedUserIds`.
   *
   * No se afloja nada: aquella función ya no existe, y probar que un parser
   * eliminado parsea bien sería probar código muerto. Lo que ocupa su sitio es
   * una afirmación MÁS fuerte —que no queda ni un rastro de la variable en
   * `src/`— porque el modo de fallo que importa ahora es el contrario: que
   * alguien reintroduzca una lista manual y la haga convivir con la membresía,
   * dejando dos verdades sobre quién puede decidir.
   *
   * La ÚNICA aparición permitida es la de este archivo, donde se usa justo para
   * demostrar que poner la variable no cambia el resultado.
   */
  it('ni la variable, ni el parser, ni el campo: solo este test los nombra', () => {
    // Los tres nombres en UN solo recorrido, y no por comodidad: el patrón se
    // escribe en este archivo, así que cualquier búsqueda de estos nombres se
    // encuentra a sí misma. Con una única lista esperada eso es una constante
    // conocida —esta ruta— en vez de una excepción que haya que ir repitiendo.
    const raiz = fileURLToPath(new URL('../..', import.meta.url));
    const pendientes = [raiz];
    const usos: string[] = [];

    while (pendientes.length > 0) {
      const dir = pendientes.pop() as string;
      for (const entrada of readdirSync(dir, { withFileTypes: true })) {
        const ruta = join(dir, entrada.name);
        if (entrada.isDirectory()) {
          pendientes.push(ruta);
          continue;
        }
        if (!/\.tsx?$/.test(entrada.name)) continue;
        if (/TELEGRAM_ALLOWED_USER_IDS|parseAllowedUserIds|allowedUserIds/.test(
          readFileSync(ruta, 'utf8'),
        )) {
          usos.push(ruta.slice(raiz.length).replace(/\\/g, '/'));
        }
      }
    }

    expect(usos.sort()).toEqual(['lib/telegram/callback-config.test.ts']);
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

    for (const v of ['TELEGRAM_WEBHOOK_SECRET', 'TELEGRAM_CALLBACK_SECRET']) {
      expect(env, v).toContain(v);
      expect(env, v).not.toContain(`NEXT_PUBLIC_${v}`);
    }
    expect(env).not.toMatch(/NEXT_PUBLIC_TELEGRAM/);
  });

  it('env.ts YA NO declara la lista de usuarios (6D.3.E)', () => {
    // Dejarla declarada aunque nadie la lea invitaría a configurarla en Vercel
    // y a creer que hace algo. La variable debe desaparecer del esquema.
    const env = readFileSync(fileURLToPath(new URL('../env/env.ts', import.meta.url)), 'utf8');
    expect(env).not.toContain('TELEGRAM_ALLOWED_USER_IDS');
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
