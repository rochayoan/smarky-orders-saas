import type { DeliveryState } from '@/lib/channel-console/view';

/**
 * Estado de entrega de un mensaje. `unknown` es el único que pide una acción
 * (NO reenviar sin comprobar) y por eso es el único con color de advertencia.
 */
const ESTILO: Record<Exclude<DeliveryState, 'received'>, { icon: string; label: string; className: string; title: string }> = {
  sending: {
    icon: '⏳',
    label: 'Enviando…',
    className: 'text-zinc-400',
    title: 'El envío está en curso.',
  },
  unknown: {
    icon: '⚠',
    label: 'Entrega desconocida',
    className: 'rounded-full bg-amber-50 px-1.5 font-medium text-amber-800 ring-1 ring-inset ring-amber-600/20 dark:bg-amber-950/40 dark:text-amber-300',
    title: 'WhatsApp no confirmó el envío. Puede haber llegado al cliente: no lo reenvíes sin comprobarlo.',
  },
  sent: { icon: '✓', label: 'Enviado', className: 'text-zinc-400', title: 'Aceptado por WhatsApp.' },
  delivered: { icon: '✓✓', label: 'Entregado', className: 'text-zinc-400', title: 'Entregado en el teléfono del cliente.' },
  read: { icon: '✓✓', label: 'Leído', className: 'text-sky-600 dark:text-sky-400', title: 'El cliente lo leyó.' },
  failed: {
    icon: '✕',
    label: 'No enviado',
    className: 'text-red-600 dark:text-red-400',
    title: 'WhatsApp rechazó el mensaje.',
  },
};

export function DeliveryBadge({ state, errorCode }: { state: DeliveryState; errorCode?: string | null }) {
  if (state === 'received') return null;
  const e = ESTILO[state];
  return (
    <span
      className={`inline-flex items-center gap-1 text-[11px] ${e.className}`}
      title={e.title}
      data-delivery-state={state}
    >
      <span aria-hidden>{e.icon}</span>
      {e.label}
      {state === 'failed' && errorCode ? <span className="font-mono">({errorCode})</span> : null}
    </span>
  );
}
