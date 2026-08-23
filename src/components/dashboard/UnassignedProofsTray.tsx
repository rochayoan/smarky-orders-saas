'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPollingController } from '@/lib/dashboard/polling';
import {
  PROOF_REVIEW_LABEL,
  proofDisplay,
  proofFileUrl,
  proofKindLabel,
  type UnassignedProofView,
} from '@/lib/dashboard/proof-view';
import {
  ASSIGN_ACTION_LABEL,
  ASSIGN_CANCEL_LABEL,
  ASSIGN_CONFIRM_LABEL,
  ASSIGN_ERROR_TEXT,
  NO_CANDIDATES_MESSAGE,
  assignConfirmPrompt,
  type AssignmentCandidate,
} from '@/lib/dashboard/proof-assignment';
import { assignPaymentProofAction, listProofCandidatesAction } from '@/app/dashboard/actions';
import { formatDate, formatMoney, formatTime } from '@/lib/dashboard/format';

/**
 * Bandeja COMPROBANTES SIN ASIGNAR (5D.6 · asignación manual en 5D.9I).
 *
 * Solo entran los `ambiguous` con `order_id IS NULL`: los que llegaron sin
 * evidencia suficiente para señalar UN pedido. Un comprobante ya asociado vive
 * dentro de su pedido y no puede salir aquí — la constraint
 * `payment_proofs_match_coherence` de 0017/0019 ata `ambiguous` con `order_id
 * null`, así que no es una promesa del filtro sino de la base.
 *
 * Existe porque ningún archivo que se guardó puede quedar operacionalmente
 * invisible. Desde 5D.9I además ofrece la SALIDA: elegir a cuál de los pedidos
 * candidatos pertenece. Al asignar, el comprobante desaparece de aquí y aparece
 * dentro de su pedido —ninguna de las dos cosas necesita código: las dos
 * consultas filtran por `order_id`—.
 *
 * ── Asignar no es confirmar ─────────────────────────────────────────────────
 *
 * Tras asignar, el comprobante sigue en `pending_review` y hay que decidir el
 * pago en el panel del pedido. Aquí no se manda ningún WhatsApp.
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

/** Qué asignación está esperando confirmación. `null` = ninguna. */
interface Pendiente {
  proofId: string;
  orderId: string;
  orderNumber: string;
}

function CandidateRow({
  candidate,
  disabled,
  onPick,
}: {
  candidate: AssignmentCandidate;
  disabled: boolean;
  onPick: () => void;
}) {
  return (
    <li className="flex items-center justify-between gap-3 py-1.5">
      <div className="min-w-0">
        <p className="font-medium">{candidate.orderNumber}</p>
        <p className="opacity-80">
          {formatMoney(candidate.totalAmount)} · {formatTime(candidate.confirmationSentAt)}
        </p>
      </div>
      <button
        type="button"
        disabled={disabled}
        onClick={onPick}
        className="shrink-0 rounded-lg border border-amber-400 px-3 py-1.5 font-medium hover:bg-amber-100 disabled:opacity-50 dark:border-amber-800 dark:hover:bg-amber-900/40"
      >
        {ASSIGN_ACTION_LABEL}
      </button>
    </li>
  );
}

export function UnassignedProofsTray() {
  const [proofs, setProofs] = useState<UnassignedProofView[]>([]);
  const [open, setOpen] = useState(false);
  const [candidates, setCandidates] = useState<Record<string, AssignmentCandidate[]>>({});
  const [pendiente, setPendiente] = useState<Pendiente | null>(null);
  const [saving, setSaving] = useState(false);
  const [mensaje, setMensaje] = useState<string | null>(null);
  // Qué conjunto de comprobantes tiene ya sus candidatos cargados. Evita repetir
  // las consultas en cada vuelta del poll cuando la lista no ha cambiado.
  const cargadosRef = useRef<string>('');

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

  const clave = proofs.map((p) => p.proofId).join(',');

  // Los candidatos se reconstruyen con tres consultas por comprobante, así que
  // se piden SOLO cuando alguien abre la bandeja, y solo si la lista cambió.
  useEffect(() => {
    if (!open || clave === '') return;
    if (cargadosRef.current === clave) return;
    let vivo = true;
    void (async () => {
      const r = await listProofCandidatesAction(clave.split(','));
      if (!vivo || !r.ok) return;
      cargadosRef.current = clave;
      setCandidates(r.candidates);
    })();
    return () => {
      vivo = false;
    };
  }, [open, clave]);

  const asignar = async (p: Pendiente) => {
    setSaving(true);
    setMensaje(null);
    try {
      const r = await assignPaymentProofAction(p.proofId, p.orderId);
      if (r.ok) {
        setPendiente(null);
        // Fuerza recargar candidatos: la lista de comprobantes acaba de cambiar.
        cargadosRef.current = '';
        await load();
        return;
      }
      setMensaje(
        r.reason === 'conflict' && r.currentOrderNumber
          ? `Este comprobante ya fue asignado al pedido ${r.currentOrderNumber}.`
          : ASSIGN_ERROR_TEXT[r.reason],
      );
      // El estado real cambió bajo los pies: se recarga para enseñar lo que
      // de verdad quedó, no lo que esta persona intentó.
      setPendiente(null);
      cargadosRef.current = '';
      await load();
    } finally {
      setSaving(false);
    }
  };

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
            const suyos = candidates[p.proofId];
            const confirmando = pendiente?.proofId === p.proofId ? pendiente : null;

            return (
              <li
                key={p.proofId}
                className="space-y-2 px-4 py-2.5 text-xs text-amber-900 dark:text-amber-200"
              >
                <div className="flex items-center justify-between gap-3">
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
                      Abrir comprobante
                    </a>
                  )}
                </div>

                {/* ── Confirmación ──────────────────────────────────────────
                    Asignar es irreversible en este MVP, así que nunca ocurre
                    con un solo clic. */}
                {confirmando !== null ? (
                  <div className="space-y-1.5 border-t border-amber-200 pt-2 dark:border-amber-900">
                    <p className="font-medium">{assignConfirmPrompt(confirmando.orderNumber)}</p>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => void asignar(confirmando)}
                        className="flex-1 rounded-lg bg-amber-700 py-1.5 font-semibold text-white hover:bg-amber-800 disabled:opacity-50"
                      >
                        {saving ? 'Asignando…' : ASSIGN_CONFIRM_LABEL}
                      </button>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => setPendiente(null)}
                        className="flex-1 rounded-lg border border-amber-400 py-1.5 font-medium disabled:opacity-50 dark:border-amber-800"
                      >
                        {ASSIGN_CANCEL_LABEL}
                      </button>
                    </div>
                  </div>
                ) : (
                  suyos !== undefined && (
                    <div className="border-t border-amber-200 pt-2 dark:border-amber-900">
                      {suyos.length === 0 ? (
                        // Fail-closed: ningún candidato sobrevivió. No se amplía
                        // ninguna regla para rescatarlo.
                        <p className="opacity-80">{NO_CANDIDATES_MESSAGE}</p>
                      ) : (
                        <>
                          <p className="mb-1 font-medium">Pedidos posibles:</p>
                          <ul className="divide-y divide-amber-200 dark:divide-amber-900">
                            {suyos.map((c) => (
                              <CandidateRow
                                key={c.orderId}
                                candidate={c}
                                disabled={saving}
                                onPick={() =>
                                  setPendiente({
                                    proofId: p.proofId,
                                    orderId: c.orderId,
                                    orderNumber: c.orderNumber,
                                  })
                                }
                              />
                            ))}
                          </ul>
                        </>
                      )}
                    </div>
                  )
                )}
              </li>
            );
          })}

          {mensaje !== null && (
            <li className="px-4 py-2 text-xs text-amber-900 dark:text-amber-200">
              <p className="whitespace-pre-line rounded-lg bg-amber-100 px-3 py-2 dark:bg-amber-900/40">
                {mensaje}
              </p>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
