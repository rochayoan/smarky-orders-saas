'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPollingController } from '@/lib/dashboard/polling';
import {
  PROOF_EXCEPTION_LABEL,
  proofDisplay,
  proofFileUrl,
  proofKindLabel,
  type ExceptionProofView,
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
 * BANDEJA DE EXCEPCIONES DE ROUTING (5D.9J).
 *
 * ── Por qué es requisito del primer deploy ──────────────────────────────────
 *
 * Una excepción de routing es un comprobante que SÍ se guardó y que a propósito
 * NO generó tarea de cobro: llegó fuera de plazo, el pedido ya estaba pagado, el
 * pedido estaba cerrado, o dos señales fuertes se contradijeron.
 *
 * Sin esta lista, ese archivo quedaría en la base y en R2 sin que nadie lo viera
 * jamás. Es exactamente el pago invisible que 5D.9J existe para impedir, y por
 * eso la bandeja no es una mejora posterior: sin ella, la fase no está lista.
 *
 * ── Lo que NO hace, y es deliberado ─────────────────────────────────────────
 *
 * NO ofrece «Confirmar pago». Decidir un pago exige un episodio, y estas filas
 * existen precisamente porque no se abrió ninguno; un botón de confirmar aquí
 * sería un botón que el servidor rechazaría. La salida segura es la asignación
 * manual, que abre el episodio dentro de la misma transacción.
 *
 * NO inventa pedido. Cuando el routing no supo de cuál se trata, la tarjeta lo
 * dice y no sugiere ninguno: enseñar un pedido «probable» junto a la evidencia
 * empujaría a decidir con una pista que el sistema se acaba de negar a dar.
 *
 * ── Ciclo propio ────────────────────────────────────────────────────────────
 *
 * Gemela de `UnassignedProofsTray` y por el mismo motivo: un caso excepcional no
 * es una urgencia de segundos, y colgarlo del ciclo de 12 s de los pedidos
 * metería una consulta a `payment_proofs` en el camino caliente.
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
        className="shrink-0 rounded-lg border border-rose-400 px-3 py-1.5 font-medium hover:bg-rose-100 disabled:opacity-50 dark:border-rose-800 dark:hover:bg-rose-900/40"
      >
        {ASSIGN_ACTION_LABEL}
      </button>
    </li>
  );
}

export function ExceptionTray() {
  const [proofs, setProofs] = useState<ExceptionProofView[]>([]);
  const [open, setOpen] = useState(false);
  const [candidates, setCandidates] = useState<Record<string, AssignmentCandidate[]>>({});
  const [pendiente, setPendiente] = useState<Pendiente | null>(null);
  const [saving, setSaving] = useState(false);
  const [mensaje, setMensaje] = useState<string | null>(null);
  // Qué conjunto tiene ya sus candidatos cargados. Evita repetir las consultas
  // en cada vuelta del poll cuando la lista no ha cambiado.
  const cargadosRef = useRef<string>('');

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/dashboard/proofs/exceptions', { cache: 'no-store' });
      if (!res.ok) return;
      const body = (await res.json()) as { proofs?: ExceptionProofView[] };
      setProofs(body.proofs ?? []);
    } catch {
      // Un fallo de red deja la bandeja como estaba: vaciarla sugeriría que se
      // resolvieron solos, que es justo lo contrario de lo que pasó.
    }
  }, []);

  useEffect(() => {
    // Primera carga al montar: sincronización con la API (sistema externo). El
    // `setState` ocurre DESPUÉS del await, nunca durante el efecto.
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

  // Los candidatos se reconstruyen con varias consultas por comprobante, así
  // que se piden SOLO cuando alguien abre la bandeja, y solo si la lista cambió.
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
        cargadosRef.current = '';
        await load();
        return;
      }
      setMensaje(
        r.reason === 'conflict' && r.currentOrderNumber
          ? `Este comprobante ya fue asignado al pedido ${r.currentOrderNumber}.`
          : ASSIGN_ERROR_TEXT[r.reason],
      );
      // El estado real cambió bajo los pies: se recarga para enseñar lo que de
      // verdad quedó, no lo que esta persona intentó.
      setPendiente(null);
      cargadosRef.current = '';
      await load();
    } finally {
      setSaving(false);
    }
  };

  // Sin excepciones la bandeja no existe: el caso normal es que no haya
  // ninguna, y una caja permanente diciendo «0» sería ruido fijo.
  if (proofs.length === 0) return null;

  return (
    <div className="mb-4 rounded-lg border border-rose-300 bg-rose-50 dark:border-rose-900 dark:bg-rose-950/40">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center justify-between px-4 py-2.5 text-left text-sm font-semibold text-rose-900 dark:text-rose-200"
      >
        <span>⚠ Pagos que necesitan revisión manual · {proofs.length}</span>
        <span className="text-xs font-normal">{open ? 'Ocultar' : 'Ver'}</span>
      </button>

      {open && (
        <ul className="divide-y divide-rose-200 border-t border-rose-200 dark:divide-rose-900 dark:border-rose-900">
          {proofs.map((p) => {
            const display = proofDisplay(p);
            const suyos = candidates[p.proofId];
            const confirmando = pendiente?.proofId === p.proofId ? pendiente : null;

            return (
              <li
                key={p.proofId}
                className="space-y-2 px-4 py-2.5 text-xs text-rose-900 dark:text-rose-200"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0 space-y-0.5">
                    <p className="font-medium">
                      {formatDate(p.receivedAt)} · {formatTime(p.receivedAt)} ·{' '}
                      {proofKindLabel(p.mimeType)}
                    </p>
                    {/* El TIPO de excepción, que es lo primero que hay que
                        saber para decidir qué hacer con el caso. */}
                    <p className="font-medium">
                      {p.routingException !== null ? PROOF_EXCEPTION_LABEL[p.routingException] : ''}
                    </p>
                    {/* El pedido SOLO cuando se conoce. Un `unresolved` dice que
                        no se sabe, y no se sugiere ninguno. */}
                    <p>
                      {p.orderNumber !== null
                        ? `Pedido ${p.orderNumber}`
                        : 'Sin pedido identificado'}{' '}
                      · {p.customerPhoneMasked}
                    </p>
                    {/* Disponibilidad de la evidencia: capturando, caducada o
                        fallida. Nunca se esconde el caso por no tener archivo. */}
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
                      className="shrink-0 rounded-lg border border-rose-400 px-3 py-1.5 font-medium hover:bg-rose-100 dark:border-rose-800 dark:hover:bg-rose-900/40"
                    >
                      Abrir comprobante
                    </a>
                  )}
                </div>

                {/* ── Confirmación ──────────────────────────────────────────
                    Asignar es irreversible en este MVP, así que nunca ocurre
                    con un solo clic. */}
                {confirmando !== null ? (
                  <div className="space-y-1.5 border-t border-rose-200 pt-2 dark:border-rose-900">
                    <p className="font-medium">{assignConfirmPrompt(confirmando.orderNumber)}</p>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => void asignar(confirmando)}
                        className="flex-1 rounded-lg bg-rose-700 py-1.5 font-semibold text-white hover:bg-rose-800 disabled:opacity-50"
                      >
                        {saving ? 'Asignando…' : ASSIGN_CONFIRM_LABEL}
                      </button>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => setPendiente(null)}
                        className="flex-1 rounded-lg border border-rose-400 py-1.5 font-medium disabled:opacity-50 dark:border-rose-800"
                      >
                        {ASSIGN_CANCEL_LABEL}
                      </button>
                    </div>
                  </div>
                ) : (
                  suyos !== undefined && (
                    <div className="border-t border-rose-200 pt-2 dark:border-rose-900">
                      {suyos.length === 0 ? (
                        // Fail-closed: ningún candidato sobrevivió. No se amplía
                        // ninguna regla para rescatarlo.
                        <p className="opacity-80">{NO_CANDIDATES_MESSAGE}</p>
                      ) : (
                        <>
                          <p className="mb-1 font-medium">Asignar a un pedido:</p>
                          <ul className="divide-y divide-rose-200 dark:divide-rose-900">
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
            <li className="px-4 py-2 text-xs text-rose-900 dark:text-rose-200">
              <p className="whitespace-pre-line rounded-lg bg-rose-100 px-3 py-2 dark:bg-rose-900/40">
                {mensaje}
              </p>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
