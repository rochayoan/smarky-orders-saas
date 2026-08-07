/**
 * Formateo de presentacion — modulo PURO (seguro en cliente). Sin datos tecnicos.
 */

const MONEY = new Intl.NumberFormat('es-BO', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function formatMoney(amount: number, currency = 'BOB'): string {
  const value = Number.isFinite(amount) ? amount : 0;
  return `${currency} ${MONEY.format(value)}`;
}

const TIME = new Intl.DateTimeFormat('es-BO', {
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'America/La_Paz',
});
const DATE = new Intl.DateTimeFormat('es-BO', {
  day: '2-digit',
  month: 'short',
  timeZone: 'America/La_Paz',
});
const DATE_LONG = new Intl.DateTimeFormat('es-BO', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'America/La_Paz',
});

function parse(iso: string): Date | null {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t) : null;
}

export function formatTime(iso: string): string {
  const d = parse(iso);
  return d ? TIME.format(d) : '--:--';
}

export function formatDate(iso: string): string {
  const d = parse(iso);
  return d ? DATE.format(d) : '';
}

export function formatLongDate(nowMs: number): string {
  return DATE_LONG.format(new Date(nowMs));
}

export function deliveryTypeLabel(t: string): string {
  return t === 'delivery' ? 'Delivery' : 'Recojo';
}
