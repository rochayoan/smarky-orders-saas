'use client';

import { useState, useTransition } from 'react';
import {
  applyManualDeliveryQuoteAction,
  type ManualQuoteActionResult,
} from '@/app/dashboard/actions';
import { parseManualAmount, MANUAL_QUOTE_MAX_BS } from '@/lib/dashboard/manual-quote';
import { formatMoney } from '@/lib/dashboard/format';

/**
 * Control de tarifa manual de delivery (Subfase C).
 *
 * Solo se monta cuando el SERVIDOR ya dijo que se puede (`detail.canQuoteManually`).
 * La validación de aquí es una cortesía para el personal —error inmediato en vez
 * de un viaje al servidor—, NUNCA la barrera: la Server Action revalida con el
 * mismo módulo puro y la RPC vuelve a hacerlo bajo `for update`.
 */

const MENSAJE: Record<string, string> = {
  invalid_amount: `Importe no válido. Usa hasta dos decimales, mayor que 0 y hasta Bs ${MANUAL_QUOTE_MAX_BS}.`,
  unauthorized: 'Tu sesión expiró. Vuelve a iniciar sesión.',
  not_found: 'No se encontró el pedido.',
  error: 'No se pudo aplicar la tarifa. Intenta de nuevo.',
};

export function ManualQuoteControl({
  orderNumber,
  subtotal,
  currency,
  onApplied,
}: {
  /** Numero de pedido, no uuid: el detalle no expone `orders.id` a proposito. */
  orderNumber: string;
  subtotal: number;
  currency: string;
  onApplied: () => void;
}) {
  const [raw, setRaw] = useState('');
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  const parsed = parseManualAmount(raw);
  const previewTotal = parsed.ok ? subtotal + parsed.amount : null;

  const submit = () => {
    setError(null);
    setOk(null);
    if (!parsed.ok) {
      setError(MENSAJE.invalid_amount);
      return;
    }
    startTransition(async () => {
      const r: ManualQuoteActionResult = await applyManualDeliveryQuoteAction(orderNumber, raw);
      if (r.ok) {
        setOk(
          r.outcome === 'applied'
            ? `Tarifa aplicada. Total ${formatMoney(r.totalAmount, currency)}. Se envió el QR.`
            : `La tarifa ya estaba aplicada. Total ${formatMoney(r.totalAmount, currency)}.`,
        );
        onApplied();
        return;
      }
      if (r.reason === 'conflict') {
        // Otro operador ganó: se muestra CON QUÉ se resolvió, no un error mudo.
        setError(
          `Otro usuario ya definió la tarifa en ${formatMoney(r.deliveryAmount, currency)} ` +
            `(total ${formatMoney(r.totalAmount, currency)}). No se envió un segundo QR.`,
        );
        onApplied();
        return;
      }
      setError(MENSAJE[r.reason] ?? MENSAJE.error);
    });
  };

  return (
    <div className="mt-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 dark:border-amber-500/40 dark:bg-amber-500/10">
      <p className="text-xs font-semibold uppercase tracking-wide text-amber-800 dark:text-amber-300">
        Tarifa de delivery pendiente
      </p>
      <p className="mt-1 text-xs text-amber-900/80 dark:text-amber-200/80">
        Esta distancia supera la tarifa automática. Define el costo del envío para confirmar el
        pedido y enviar el QR.
      </p>

      <div className="mt-2 flex items-center gap-2">
        <span className="text-sm text-zinc-500">{currency}</span>
        <input
          type="text"
          inputMode="decimal"
          value={raw}
          onChange={(e) => setRaw(e.target.value)}
          disabled={pending}
          placeholder="0.00"
          aria-label="Tarifa de delivery"
          className="w-28 rounded-md border border-black/10 bg-white px-2 py-1.5 text-sm dark:border-white/15 dark:bg-zinc-900"
        />
        <button
          type="button"
          onClick={submit}
          disabled={pending || !parsed.ok}
          className="flex-1 rounded-lg bg-amber-600 py-2 text-sm font-semibold text-white hover:bg-amber-700 disabled:opacity-50"
        >
          {pending ? 'Aplicando…' : 'Aplicar tarifa de delivery'}
        </button>
      </div>

      {previewTotal !== null && !pending && (
        <p className="mt-1.5 text-xs text-zinc-600 dark:text-zinc-400">
          Total resultante: {formatMoney(previewTotal, currency)} ({formatMoney(subtotal, currency)}{' '}
          + {formatMoney(parsed.ok ? parsed.amount : 0, currency)})
        </p>
      )}
      {error && <p className="mt-1.5 text-xs font-medium text-red-600">{error}</p>}
      {ok && <p className="mt-1.5 text-xs font-medium text-green-700 dark:text-green-400">{ok}</p>}
    </div>
  );
}
