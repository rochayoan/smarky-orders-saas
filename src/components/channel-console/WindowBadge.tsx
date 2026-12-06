import { formatRemaining, type WindowView } from '@/lib/channel-console/view';

/** Ventana de 24 h: abierta (cuánto queda) o cerrada (solo plantillas). */
export function WindowBadge({ window: w, compact = false }: { window: WindowView; compact?: boolean }) {
  if (w.open) {
    return (
      <span
        className="inline-flex items-center gap-1.5 rounded-full bg-green-50 px-2 py-0.5 text-[11px] font-medium text-green-700 ring-1 ring-inset ring-green-600/20 dark:bg-green-950/40 dark:text-green-300"
        title="El cliente escribió en las últimas 24 h: puedes responder con texto libre."
      >
        <span className="h-1.5 w-1.5 rounded-full bg-green-500" aria-hidden />
        {compact ? formatRemaining(w.remainingMs) : `Ventana abierta · cierra en ${formatRemaining(w.remainingMs)}`}
      </span>
    );
  }
  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] font-medium text-zinc-600 ring-1 ring-inset ring-black/5 dark:bg-zinc-800 dark:text-zinc-300 dark:ring-white/10"
      title="Pasaron más de 24 h desde el último mensaje del cliente: solo se pueden enviar plantillas aprobadas."
    >
      <span className="h-1.5 w-1.5 rounded-full bg-zinc-400" aria-hidden />
      {compact ? 'Cerrada' : 'Ventana cerrada · solo plantillas'}
    </span>
  );
}
