import { describe, it, expect } from 'vitest';
import {
  buildCallbackToken,
  parseCallbackToken,
  CALLBACK_ACTIONS,
  CALLBACK_TOKEN_MAX_BYTES,
  CALLBACK_TOKEN_VERSION,
  type CallbackAction,
} from './callback-token';

/**
 * EL TOKEN DEL BOTÓN.
 *
 * Dos cosas se protegen aquí. Que quepa —64 bytes es todo lo que da Telegram— y
 * que no se pueda convertir «pedir confirmación» en «confirmado» tocando una
 * letra, porque eso convertiría un toque accidental en un pago decidido.
 */

const SECRETO = 'un-secreto-de-callback-suficientemente-largo-32';
const OTRO_SECRETO = 'otro-secreto-distinto-igual-de-largo-para-hmac';
const UUID = 'bbbbbbbb-2222-4333-8444-555555555555';
const OTRO_UUID = 'cccccccc-3333-4444-8555-666666666666';

const bytes = (s: string): number => new TextEncoder().encode(s).length;

describe('buildCallbackToken — forma y tamaño', () => {
  it('las cinco acciones producen token, y ninguno pasa de 64 bytes', () => {
    for (const action of CALLBACK_ACTIONS) {
      const token = buildCallbackToken(action, UUID, SECRETO);
      expect(token, action).not.toBeNull();
      expect(bytes(token as string), action).toBeLessThanOrEqual(CALLBACK_TOKEN_MAX_BYTES);
    }
  });

  it('el formato es p1.<acción>.<22>.<22> y mide 50 bytes', () => {
    const token = buildCallbackToken('A', UUID, SECRETO) as string;
    const partes = token.split('.');

    expect(partes).toHaveLength(4);
    expect(partes[0]).toBe(CALLBACK_TOKEN_VERSION);
    expect(partes[1]).toBe('A');
    expect(partes[2]).toHaveLength(22);
    expect(partes[3]).toHaveLength(22);
    expect(bytes(token)).toBe(50);
  });

  it('solo alfabeto base64url: nada de +, / ni =', () => {
    for (const action of CALLBACK_ACTIONS) {
      const token = buildCallbackToken(action, UUID, SECRETO) as string;
      expect(token, action).toMatch(/^[A-Za-z0-9_.-]+$/);
      expect(token, action).not.toContain('=');
    }
  });

  it('acepta el UUID en mayúsculas y lo normaliza', () => {
    const a = buildCallbackToken('A', UUID.toUpperCase(), SECRETO);
    const b = buildCallbackToken('A', UUID, SECRETO);
    expect(a).toBe(b);
  });

  it('un UUID no canónico devuelve null en vez de lanzar', () => {
    for (const malo of [
      '',
      'x',
      'bbbbbbbb22224333844455555555555',
      'bbbbbbbb-2222-4333-8444-5555555555555',
      'gggggggg-2222-4333-8444-555555555555',
      'bbbbbbbb_2222_4333_8444_555555555555',
      42 as unknown as string,
      null as unknown as string,
    ]) {
      expect(buildCallbackToken('A', malo, SECRETO), String(malo)).toBeNull();
    }
  });

  it('sin secreto no se firma nada', () => {
    expect(buildCallbackToken('A', UUID, '')).toBeNull();
    expect(buildCallbackToken('A', UUID, null as unknown as string)).toBeNull();
  });
});

describe('parseCallbackToken — round-trip', () => {
  it('devuelve la acción y el UUID canónico reconstruido', () => {
    for (const action of CALLBACK_ACTIONS) {
      const token = buildCallbackToken(action, UUID, SECRETO) as string;
      expect(parseCallbackToken(token, SECRETO), action).toEqual({
        ok: true,
        action,
        attemptId: UUID,
      });
    }
  });

  it('el UUID sale en minúsculas aunque se firmara en mayúsculas', () => {
    const token = buildCallbackToken('R', UUID.toUpperCase(), SECRETO) as string;
    const r = parseCallbackToken(token, SECRETO);
    expect(r.ok && r.attemptId).toBe(UUID);
  });

  it('cada UUID produce un token distinto', () => {
    const a = buildCallbackToken('A', UUID, SECRETO);
    const b = buildCallbackToken('A', OTRO_UUID, SECRETO);
    expect(a).not.toBe(b);

    const r = parseCallbackToken(b as string, SECRETO);
    expect(r.ok && r.attemptId).toBe(OTRO_UUID);
  });
});

describe('parseCallbackToken — todo lo que debe rechazar', () => {
  const token = buildCallbackToken('a', UUID, SECRETO) as string;
  const [, , uuidB64, firma] = token.split('.');

  it('LA CLAVE: `a` no se puede convertir en `A`', () => {
    // Es el ataque que importa: pasar de «pedir confirmación» a «confirmado»
    // sin tocar nada más. La acción entra en el material firmado, así que la
    // firma de `a` no vale para `A`.
    const falso = `p1.A.${uuidB64}.${firma}`;
    expect(parseCallbackToken(falso, SECRETO)).toEqual({ ok: false });
  });

  it('y `r` tampoco en `R`', () => {
    const rechazo = buildCallbackToken('r', UUID, SECRETO) as string;
    const [, , u, f] = rechazo.split('.');
    expect(parseCallbackToken(`p1.R.${u}.${f}`, SECRETO)).toEqual({ ok: false });
  });

  it('un UUID cambiado invalida la firma', () => {
    const otro = buildCallbackToken('a', OTRO_UUID, SECRETO) as string;
    const [, , otroUuid] = otro.split('.');
    expect(parseCallbackToken(`p1.a.${otroUuid}.${firma}`, SECRETO)).toEqual({ ok: false });
  });

  it('una versión distinta se rechaza', () => {
    for (const v of ['p2', 'P1', 'p', '']) {
      expect(parseCallbackToken(`${v}.a.${uuidB64}.${firma}`, SECRETO), v).toEqual({ ok: false });
    }
  });

  it('una acción desconocida se rechaza', () => {
    for (const a of ['x', 'B', 'aa', '1', '']) {
      expect(parseCallbackToken(`p1.${a}.${uuidB64}.${firma}`, SECRETO), a).toEqual({ ok: false });
    }
  });

  it('firma truncada o alargada se rechaza', () => {
    expect(parseCallbackToken(`p1.a.${uuidB64}.${firma.slice(0, 21)}`, SECRETO)).toEqual({
      ok: false,
    });
    expect(parseCallbackToken(`p1.a.${uuidB64}.${firma}A`, SECRETO)).toEqual({ ok: false });
  });

  it('la firma de OTRO secreto no vale', () => {
    const ajeno = buildCallbackToken('a', UUID, OTRO_SECRETO) as string;
    expect(parseCallbackToken(ajeno, SECRETO)).toEqual({ ok: false });
    // Y el nuestro tampoco vale contra el otro secreto: es simétrico.
    expect(parseCallbackToken(token, OTRO_SECRETO)).toEqual({ ok: false });
  });

  it('segmentos de más o de menos se rechazan', () => {
    expect(parseCallbackToken(`${token}.extra`, SECRETO)).toEqual({ ok: false });
    expect(parseCallbackToken(`p1.a.${uuidB64}`, SECRETO)).toEqual({ ok: false });
    expect(parseCallbackToken(`p1.a`, SECRETO)).toEqual({ ok: false });
    expect(parseCallbackToken(`${token}.`, SECRETO)).toEqual({ ok: false });
  });

  it('base64 fuera del alfabeto url-safe se rechaza', () => {
    for (const sucio of ['+'.repeat(22), '/'.repeat(22), `${uuidB64.slice(0, 21)}=`]) {
      expect(parseCallbackToken(`p1.a.${sucio}.${firma}`, SECRETO), sucio).toEqual({ ok: false });
    }
  });

  it('base64url no canónico se rechaza aunque decodifique a lo mismo', () => {
    // El último carácter de 22 lleva bits sobrantes. `Buffer` los ignora, así
    // que dos cadenas distintas podrían dar los mismos 16 bytes y con ellos dos
    // tokens válidos para la misma firma. El re-encode cierra esa puerta.
    const alfabeto = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const ultimo = uuidB64[21];
    const variante = [...alfabeto].find(
      (c) => c !== ultimo && Buffer.from(uuidB64.slice(0, 21) + c, 'base64url').equals(
        Buffer.from(uuidB64, 'base64url'),
      ),
    );
    if (variante === undefined) return; // no hay colisión que probar
    expect(parseCallbackToken(`p1.a.${uuidB64.slice(0, 21)}${variante}.${firma}`, SECRETO)).toEqual(
      { ok: false },
    );
  });

  it('token vacío, no-string o gigante se rechazan sin lanzar', () => {
    for (const malo of [
      '',
      null,
      undefined,
      42,
      {},
      [],
      'a'.repeat(200),
      `p1.a.${uuidB64}.${'x'.repeat(60)}`,
    ]) {
      expect(() => parseCallbackToken(malo, SECRETO)).not.toThrow();
      expect(parseCallbackToken(malo, SECRETO), String(malo)).toEqual({ ok: false });
    }
  });

  it('sin secreto no se valida nada', () => {
    expect(parseCallbackToken(token, '')).toEqual({ ok: false });
    expect(parseCallbackToken(token, null as unknown as string)).toEqual({ ok: false });
  });
});

describe('el token no lleva nada que no deba', () => {
  it('no contiene pedido, comprobante, teléfono ni el secreto', () => {
    for (const action of CALLBACK_ACTIONS) {
      const token = buildCallbackToken(action, UUID, SECRETO) as string;
      expect(token).not.toContain(SECRETO);
      expect(token).not.toContain('ORD-');
      expect(token).not.toContain('591');
      // Solo cabe versión, acción, uuid y firma: cuatro segmentos, nada más.
      expect(token.split('.')).toHaveLength(4);
    }
  });

  it('un secreto distinto cambia la firma pero no el resto', () => {
    const a = (buildCallbackToken('A', UUID, SECRETO) as string).split('.');
    const b = (buildCallbackToken('A', UUID, OTRO_SECRETO) as string).split('.');
    expect(a.slice(0, 3)).toEqual(b.slice(0, 3));
    expect(a[3]).not.toBe(b[3]);
  });
});

describe('exhaustividad de las acciones', () => {
  it('son exactamente cinco y ninguna se solapa', () => {
    expect([...CALLBACK_ACTIONS]).toEqual(['a', 'r', 'A', 'R', 'b']);
    const tokens = new Set(
      CALLBACK_ACTIONS.map((a: CallbackAction) => buildCallbackToken(a, UUID, SECRETO)),
    );
    expect(tokens.size).toBe(CALLBACK_ACTIONS.length);
  });
});
