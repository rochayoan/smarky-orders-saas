'use client';

import { useState, useTransition } from 'react';
import {
  PROOF_MATCH_LABEL,
  PROOF_REVIEW_ACTION_LABEL,
  PROOF_REVIEW_CONFIRM_LABEL,
  PROOF_REVIEW_CONFIRM_PROMPT,
  PROOF_REVIEW_ERROR_TEXT,
  PROOF_REVIEW_LABEL,
  PROOF_REVIEW_NOTICE_FAILED_MESSAGE,
  PROOF_RUNTIME_FALLBACK_MESSAGE,
  isProofReviewable,
  proofDisplay,
  proofFileUrl,
  type ProofView,
} from '@/lib/dashboard/proof-view';
import type { ReviewDecision } from '@/lib/dashboard/proof-review';
import { reviewPaymentProofAction } from '@/app/dashboard/actions';
import { formatDate, formatTime } from '@/lib/dashboard/format';

/**
 * Bloque COMPROBANTE DE PAGO del panel del pedido (5D.6 · revisión en 5D.8).
 *
 * Vive DENTRO de `OrderDetailPanel`, entre Totales y Observaciones. No hay
 * pantalla aparte para comprobantes: el encargado decide sobre el pago con los
 * productos y el total delante, que es justo el contexto que necesita.
 *
 * Solo enseña lo que existe: archivo, estado de captura, fecha, caducidad, cómo
 * se vinculó y en qué punto de revisión está. Nada de banco, monto, referencia
 * ni clasificación — eso era 5D.7, que está pausada.
 *
 * ── Sobre los botones ───────────────────────────────────────────────────────
 *
 * Aparecen SOLO en `pending_review`. Una vez decidido queda el hecho y su hora,
 * sin forma de volver: no existe «Cambiar decisión» porque no existe
 * `reviewed_by`, y una corrección anónima sobre dinero es peor que el error.
 *
 * Esconder el botón no autoriza nada, y no es donde vive la seguridad: el CAS
 * del servidor exige `review_status='pending_review'`, `order_id not null` y un
 * `match_method` asignado. Esto es ergonomía; aquello es la regla.
 */

function Line({ children }: { children: React.ReactNode }) {
  return <p className="text-xs text-zinc-500">{children}</p>;
}

/** Mensaje operativo. `whitespace-pre-line` porque algunos llevan dos líneas. */
function Message({ text }: { text: string }) {
  return (
    <p className="whitespace-pre-line rounded-lg bg-black/[0.03] px-3 py-2 text-xs text-zinc-600 dark:bg-white/[0.06] dark:text-zinc-300">
      {text}
    </p>
  );
}

function ReviewActions({
  proofId,
  onReviewed,
}: {
  proofId: string;
  onReviewed: () => void | Promise<void>;
}) {
  // Qué decisión está esperando confirmación. `null` = ninguna, se ven los dos
  // botones. La decisión es irreversible, así que AMBAS pasan por aquí.
  const [confirming, setConfirming] = useState<ReviewDecision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const run = (decision: ReviewDecision) => {
    setError(null);
    startTransition(async () => {
      const result = await reviewPaymentProofAction(proofId, decision);
      if (result.ok) {
        setConfirming(null);
        // El pago quedó confirmado igual: esto NO es un fallo de la revisión,
        // es un aviso que no salió. Se dice para que alguien avise a mano.
        if (result.notification === 'failed') {
          setError(PROOF_REVIEW_NOTICE_FAILED_MESSAGE);
        }
        await onReviewed();
        return;
      }
      setError(PROOF_REVIEW_ERROR_TEXT[result.reason] ?? PROOF_REVIEW_ERROR_TEXT.error);
      // En conflicto el estado real ya cambió: se recarga para que el panel
      // muestre lo que de verdad quedó, no lo que esta persona intentó.
      if (result.reason === 'conflict') {
        setConfirming(null);
        await onReviewed();
      }
    });
  };

  if (confirming !== null) {
    return (
      <div className="space-y-1.5 pt-1">
        <p className="text-xs font-medium text-zinc-700 dark:text-zinc-200">
          {PROOF_REVIEW_CONFIRM_PROMPT[confirming]}
        </p>
        <div className="flex gap-2">
          <button
            type="button"
            disabled={pending}
            onClick={() => run(confirming)}
            className={`flex-1 rounded-lg py-1.5 text-xs font-semibold text-white disabled:opacity-50 ${
              confirming === 'accepted'
                ? 'bg-green-700 hover:bg-green-800'
                : 'bg-red-600 hover:bg-red-700'
            }`}
          >
            {pending ? 'Guardando…' : PROOF_REVIEW_CONFIRM_LABEL[confirming]}
          </button>
          <button
            type="button"
            disabled={pending}
            onClick={() => setConfirming(null)}
            className="flex-1 rounded-lg border border-black/10 py-1.5 text-xs font-medium text-zinc-700 disabled:opacity-50 dark:border-white/15 dark:text-zinc-200"
          >
            No
          </button>
        </div>
        {error && <Message text={error} />}
      </div>
    );
  }

  return (
    <div className="space-y-1.5 pt-1">
      <div className="flex gap-2">
        <button
          type="button"
          disabled={pending}
          onClick={() => setConfirming('accepted')}
          className="flex-1 rounded-lg bg-zinc-900 py-1.5 text-xs font-semibold text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200"
        >
          {PROOF_REVIEW_ACTION_LABEL.accepted}
        </button>
        <button
          type="button"
          disabled={pending}
          onClick={() => setConfirming('rejected')}
          className="flex-1 rounded-lg border border-red-300 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50 dark:border-red-900 dark:text-red-300 dark:hover:bg-red-950/40"
        >
          {PROOF_REVIEW_ACTION_LABEL.rejected}
        </button>
      </div>
      {error && <Message text={error} />}
    </div>
  );
}

function ProofCard({
  proof,
  onReviewed,
}: {
  proof: ProofView;
  onReviewed: () => void | Promise<void>;
}) {
  // La base dijo «disponible» al abrir el pedido, pero el objeto puede haber
  // desaparecido entre ese momento y la petición de la imagen. Sin este estado,
  // el operador vería un icono de imagen rota.
  const [runtimeFailed, setRuntimeFailed] = useState(false);
  // Cuántas veces se ha pedido. Cambia la URL para saltarse una respuesta que el
  // navegador pueda haber cacheado como rota.
  const [attempt, setAttempt] = useState(0);

  const display = proofDisplay(proof);
  const url = proofFileUrl(proof.proofId, attempt);
  const recibido = `${formatDate(proof.receivedAt)} · ${formatTime(proof.receivedAt)}`;
  // Los botones NO dependen de que el archivo se pueda ver. Un comprobante
  // caducado o que no llegó a guardarse seguiría necesitando una decisión, y el
  // encargado puede estar mirando la foto en su propio WhatsApp. Bloquear aquí
  // convertiría un archivo perdido en una deuda congelada para siempre.
  const revisable = isProofReviewable(proof);

  return (
    <li className="flex gap-3 px-3 py-3">
      <div className="min-w-0 flex-1 space-y-1.5">
        {display.kind === 'message' && <Message text={display.text} />}

        {display.kind === 'image' &&
          (runtimeFailed ? (
            // NO se afirma que expiró: el evento `error` de un `<img>` no dice
            // qué falló. Se ofrece reintentar, y quien abra el enlace recibirá
            // del servidor el motivo real.
            <div className="space-y-1.5">
              <Message text={PROOF_RUNTIME_FALLBACK_MESSAGE} />
              <button
                type="button"
                onClick={() => {
                  setRuntimeFailed(false);
                  setAttempt((n) => n + 1);
                }}
                className="rounded-lg border border-black/10 px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-black/[0.04] dark:border-white/15 dark:text-zinc-200 dark:hover:bg-white/[0.06]"
              >
                Reintentar
              </button>
            </div>
          ) : (
            <a href={url} target="_blank" rel="noopener noreferrer" className="block w-fit">
              {/*
                `<img>` y no `next/image` a propósito: el optimizador de Next pide
                la URL desde el servidor, SIN la cookie de sesión del navegador, y
                nuestro endpoint respondería 401. Además, optimizar un comprobante
                de pago sería reescribir la evidencia.
              */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                key={attempt}
                src={url}
                alt="Comprobante de pago"
                className="h-24 w-24 rounded-lg border border-black/[0.07] object-cover dark:border-white/10"
                onError={() => setRuntimeFailed(true)}
              />
            </a>
          ))}

        {display.kind === 'pdf' && (
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="flex w-fit items-center gap-1.5 rounded-lg border border-black/10 px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-black/[0.04] dark:border-white/15 dark:text-zinc-200 dark:hover:bg-white/[0.06]"
          >
            📄 Abrir comprobante
          </a>
        )}

        <Line>Recibido {recibido}</Line>
        <Line>{PROOF_MATCH_LABEL[proof.matchMethod]}</Line>
        <Line>{PROOF_REVIEW_LABEL[proof.reviewStatus]}</Line>
        {/* La hora de la decisión, junto a la decisión. Es lo único que queda
            como rastro: sin usuarios, el cuándo es toda la trazabilidad que
            este MVP puede ofrecer honestamente. */}
        {proof.reviewedAt && (
          <Line>
            {formatDate(proof.reviewedAt)} · {formatTime(proof.reviewedAt)}
          </Line>
        )}
        {proof.expiresAt && <Line>Disponible hasta {formatDate(proof.expiresAt)}</Line>}

        {revisable && <ReviewActions proofId={proof.proofId} onReviewed={onReviewed} />}
      </div>
    </li>
  );
}

export function ProofSection({
  proofs,
  onReviewed,
}: {
  proofs: ProofView[];
  /** Recarga el detalle (y la lista) tras una decisión. */
  onReviewed: () => void | Promise<void>;
}) {
  // Sin comprobantes no hay sección. Un bloque vacío diciendo «no hay ninguno»
  // ocuparía sitio en un panel que se usa de pie y con prisa.
  if (proofs.length === 0) return null;

  return (
    <div>
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">
        Comprobante de pago
      </h3>
      <ul className="divide-y divide-black/[0.06] rounded-lg border border-black/[0.07] dark:divide-white/[0.06] dark:border-white/10">
        {proofs.map((p) => (
          <ProofCard key={p.proofId} proof={p} onReviewed={onReviewed} />
        ))}
      </ul>
    </div>
  );
}
