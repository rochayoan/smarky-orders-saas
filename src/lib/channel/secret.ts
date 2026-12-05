/**
 * SECRET — un valor sensible que no se puede filtrar por accidente.
 *
 * Módulo PURO.
 *
 * Un token como `string` acaba, tarde o temprano, dentro de un `log(...)`, un
 * `JSON.stringify` de un objeto de error o un mensaje de excepción. Este tipo
 * hace que todas esas vías impriman `[redacted]`. El valor real solo sale con
 * `reveal()`, una llamada explícita que se puede buscar con grep y revisar.
 *
 * No es cifrado: protege contra el DESCUIDO, no contra quien ya ejecuta código
 * en el proceso.
 */

const REDACTED = '[redacted]';

export class Secret {
  readonly #valor: string;

  constructor(valor: string) {
    if (typeof valor !== 'string' || valor.trim() === '') {
      // El mensaje no incluye el valor: ni siquiera uno inválido.
      throw new TypeError('secret:empty');
    }
    this.#valor = valor;
  }

  /** El valor real. Única salida; úsese solo en el punto exacto de uso. */
  reveal(): string {
    return this.#valor;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  /** `console.log` / `util.inspect` en Node. */
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return REDACTED;
  }
}
