/**
 * Textos para la persona sobre plantillas — módulo PURO (seguro en cliente).
 * Los códigos vienen de `@/lib/channel/templates` y de los servicios.
 */

const VALOR: Record<string, string> = {
  required: 'Obligatorio.',
  too_long: 'Demasiado largo.',
  no_line_breaks: 'Sin saltos de línea ni tabuladores.',
  too_many_spaces: 'No más de 4 espacios seguidos.',
  invalid_url_suffix: 'Sin espacios.',
  unexpected: 'No corresponde a esta plantilla.',
  header_too_long: 'La cabecera resultante supera los 60 caracteres.',
  message_too_long: 'El mensaje resultante es demasiado largo.',
};

const BORRADOR: Record<string, string> = {
  invalid_name: 'Solo minúsculas, números y guion bajo (p. ej. «confirmacion_pedido»).',
  invalid_language: 'Código de idioma como «es» o «es_MX».',
  invalid_category: 'Elige Marketing o Utilidad.',
  invalid_variable: 'Variable mal escrita: usa {{1}}, {{2}}…',
  mixed_variable_formats: 'No mezcles variables con número y con nombre.',
  non_sequential_variables: 'Las variables tienen que ir de {{1}} en adelante, sin saltos.',
  named_variables_unsupported: 'Usa variables numeradas: {{1}}, {{2}}…',
  too_many_variables: 'Como mucho una variable: {{1}}.',
  variable_at_edge: 'El texto no puede empezar ni terminar con una variable.',
  adjacent_variables: 'Pon texto entre dos variables.',
  examples_mismatch: 'Falta un ejemplo para alguna variable.',
  variables_not_allowed: 'El pie no admite variables.',
  too_many: 'Demasiados botones.',
  duplicated: 'Hay botones repetidos.',
  invalid_url: 'URL https:// válida; para una parte variable, termina en {{1}}.',
};

export function valueErrorText(code: string): string {
  return VALOR[code] ?? 'Valor no válido.';
}

export function draftErrorText(code: string): string {
  return BORRADOR[code] ?? VALOR[code] ?? 'Revisa este campo.';
}

const ESTADO: Record<string, { label: string; tone: 'ok' | 'wait' | 'bad' | 'off' }> = {
  APPROVED: { label: 'Aprobada', tone: 'ok' },
  PENDING: { label: 'En revisión', tone: 'wait' },
  IN_APPEAL: { label: 'En apelación', tone: 'wait' },
  REJECTED: { label: 'Rechazada', tone: 'bad' },
  PAUSED: { label: 'Pausada', tone: 'bad' },
  DISABLED: { label: 'Desactivada', tone: 'bad' },
  LIMIT_EXCEEDED: { label: 'Límite superado', tone: 'bad' },
  PENDING_DELETION: { label: 'Borrándose', tone: 'off' },
  DELETED: { label: 'Borrada', tone: 'off' },
  ARCHIVED: { label: 'Archivada', tone: 'off' },
};

export function templateStatusView(status: string): { label: string; tone: 'ok' | 'wait' | 'bad' | 'off' } {
  return ESTADO[status] ?? { label: status === 'UNKNOWN' ? 'Desconocido' : status, tone: 'off' };
}

export function unsupportedText(reason: string | null): string {
  if (!reason) return '';
  if (reason.startsWith('unsupported_header_')) return 'Cabecera multimedia: no se puede enviar desde la consola.';
  if (reason.startsWith('unsupported_button_')) return 'Tiene un tipo de botón que la consola no envía.';
  return 'La consola no puede enviar esta plantilla.';
}

/** Fallos de cuenta/servicio comunes a la página y al compositor. */
export function accountErrorText(reason: string, message?: string | null): string {
  switch (reason) {
    case 'no_connection':
      return 'Este negocio no tiene un número de WhatsApp (Meta) conectado.';
    case 'multiple_wabas':
      return 'Este negocio tiene números en varias cuentas de WhatsApp; todavía no se puede elegir una aquí.';
    case 'credential_unavailable':
      return 'La credencial de WhatsApp no está configurada en el servidor.';
    case 'provider_rejected':
      return `WhatsApp rechazó la petición${message ? `: ${message}` : '.'}`;
    case 'forbidden':
      return 'Solo el propietario del negocio puede crear plantillas.';
    case 'outcome_unknown':
      return 'WhatsApp no respondió a tiempo. La plantilla puede haberse creado: actualiza la lista antes de intentarlo otra vez.';
    case 'not_found':
      return 'La plantilla ya no existe en WhatsApp.';
    default:
      return 'No se pudo hablar con WhatsApp ahora. Inténtalo en un momento.';
  }
}
