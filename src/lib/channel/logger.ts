/**
 * Logger que el canal recibe INYECTADO (el de `@/lib/log` en runtime, uno que
 * captura en los tests). Regla para todo el módulo: códigos, ids internos y
 * cuentas. Nunca cuerpos, teléfonos, nombres, firmas ni credenciales.
 */

type Campos = Record<string, unknown>;

export interface ChannelLogger {
  info(message: string, fields?: Campos): void;
  warn(message: string, fields?: Campos): void;
  error(message: string, fields?: Campos): void;
}
