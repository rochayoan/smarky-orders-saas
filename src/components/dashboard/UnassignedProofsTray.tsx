'use client';

import { useCallback, useEffect, useState } from 'react';
import { createPollingController } from '@/lib/dashboard/polling';
import {
  PROOF_REVIEW_LABEL,
  proofDisplay,
  proofFileUrl,
  proofKindLabel,
  type UnassignedProofView,
} from '@/lib/dashboard/proof-view';
import { formatDate, formatTime } from '@/lib/dashboard/format';

/**
 * Bandeja COMPROBANTES SIN ASIGNAR (5D.6).
 *
 * Solo entran los `ambiguous` con `order_id IS NULL`: los que llegaron sin
 * evidencia suficiente para señalar UN pedido. Un comprobante ya asociado vive
 * dentro de su pedido y no puede salir aquí — la constraint
 * `payment_proofs_match_coherence` de 0017 ata `ambiguous` con `order_id null`,
 * así que no es una promesa del filtro sino de la base.
 *
 * Existe porque ningún archivo que se guardó puede quedar operacionalmente
 * invisible. Es pequeña a propósito: enseña, no gestiona. Asignar a mano exige
 * decidir qué pasa con `match_method` y eso es negocio nuevo — no va aquí.
 *
 * ── Por qué NO va en el polling de pedidos ──────────────────────────────────
 *
 * El ciclo principal corre cada 12 s sobre la lista entera. Un comprobante sin
 * asignar no es una urgencia de segundos, y colgarlo de ahí metería una consulta
 * a `payment_proofs` en el camino caliente. Ciclo propio, más lento, con el mismo
 * controlador: no solapa ejecuciones, un solo temporizador, y se detiene con la
 * pestaña oculta.
 */

/** Bastante más lento que los 12 s de los pedidos. */
const TRAY_POLL_MS = 30_000;

export function UnassignedProofsTray() {
  const [proofs, setProofs] = useState<UnassignedProofView[]>([]);
  const [open, setOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/dashboard/proofs/unassigned', { cache: 'no-store' });
      if (!res.ok) return;
      const body = (await res.json()) as { proofs?: UnassignedProofView[] };
      setProofs(body.proofs ?? []);
    } catch {
      // Un fallo de red deja la bandeja como estaba: vaciarla sugeriría que se
      // resolvieron solos, que es justo lo contrario de lo que pasó.
    }
  }, []);

  useEffect(() => {
    // Primera carga al montar: sincronización con la API (sistema externo). El
    // `setState` ocurre DESPUÉS del await, nunca durante el efecto. Va aquí y no
    // en el primer tick porque el controlador espera un intervalo completo antes
    // de disparar, y treinta segundos de bandeja en blanco es demasiado.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
    const controller = createPollingController({
      intervalMs: TRAY_POLL_MS,
      isActive: () => typeof document === 'undefined' || document.visibilityState === 'visible',
      onTick: () => load(),
    });
    controller.start();
    return () => controller.stop();
  }, [load]);

  // Sin comprobantes sueltos la bandeja no existe: el caso normal es que no haya
  // ninguno, y una caja permanente diciendo «0» sería ruido fijo.
  if (proofs.length === 0) return null;

  return (
    <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/40">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center justify-between px-4 py-2.5 text-left text-sm font-semibold text-amber-900 dark:text-amber-200"
      >
        <span>⚠ Comprobantes sin asignar · {proofs.length}</span>
        <span className="text-xs font-normal">{open ? 'Ocultar' : 'Ver'}</span>
      </button>

      {open && (
        <ul className="divide-y divide-amber-200 border-t border-amber-200 dark:divide-amber-900 dark:border-amber-900">
          {proofs.map((p) => {
            const display = proofDisplay(p);
            return (
              <li
                key={p.proofId}
                className="flex items-center justify-between gap-3 px-4 py-2 text-xs text-amber-900 dark:text-amber-200"
              >
                <div className="min-w-0 space-y-0.5">
                  <p className="font-medium">
                    {formatDate(p.receivedAt)} · {formatTime(p.receivedAt)} ·{' '}
                    {proofKindLabel(p.mimeType)}
                  </p>
                  <p>
                    {p.candidateCount} pedidos posibles · {p.customerPhoneMasked}
                  </p>
                  <p>{PROOF_REVIEW_LABEL[p.reviewStatus]}</p>
                  {display.kind === 'message' && (
                    <p className="whitespace-pre-line opacity-80">{display.text}</p>
                  )}
                </div>

                {/* Solo hay enlace si hay archivo que abrir. */}
                {display.kind !== 'message' && (
                  <a
                    href={proofFileUrl(p.proofId)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="shrink-0 rounded-lg border border-amber-400 px-3 py-1.5 font-medium hover:bg-amber-100 dark:border-amber-800 dark:hover:bg-amber-900/40"
                  >
                    Ver
                  </a>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
