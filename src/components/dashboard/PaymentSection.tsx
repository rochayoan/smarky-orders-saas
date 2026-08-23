'use client';

import { useState, useTransition } from 'react';
import {
  PROOF_EXCEPTION_LABEL,
  PROOF_MATCH_LABEL,
  PROOF_RUNTIME_FALLBACK_MESSAGE,
  proofDisplay,
  proofFileUrl,
  type ProofView,
} from '@/lib/dashboard/proof-view';
import {
  ATTEMPT_EVIDENCE_MESSAGE,
  ATTEMPT_LATE_LABEL,
  ATTEMPT_REVIEW_LABEL,
  UNATTACHED_SECTION_TITLE,
  attemptEvidenceSummary,
  isAttemptDecidable,
  unattachedProofReason,
  type AttemptView,
  type OrderPaymentView,
} from '@/lib/dashboard/attempt-view';
import {
  ATTEMPT_REVIEW_ACTION_LABEL,
  ATTEMPT_REVIEW_CONFIRM_LABEL,
  ATTEMPT_REVIEW_CONFIRM_PROMPT,
  ATTEMPT_REVIEW_ERROR_TEXT,
  ATTEMPT_REVIEW_NOTICE_FAILED_MESSAGE,
  type AttemptDecision,
} from '@/lib/dashboard/attempt-review';
import { reviewPaymentAttemptAction } from '@/app/dashboard/actions';
import { formatDate, formatTime } from '@/lib/dashboard/format';

/**
 * Bloque PAGO del panel del pedido (5D.6 · reescrito en 5D.9J).
 *
 * Vive DENTRO de `OrderDetailPanel`, entre Totales y Observaciones. No hay
 * pantalla aparte para pagos: el encargado decide con los productos y el total
 * delante, que es justo el contexto que necesita.
 *
 * ── UNA TARJETA POR INTENTO, NUNCA POR ARCHIVO ──────────────────────────────
 *
 * Es el cambio de 5D.9J. Un cliente que manda una foto, un PDF y una captura
 * del mismo pago produce UNA tarea con TRES evidencias — antes producía tres
 * tareas, cada una con su botón, y nada impedía aceptar una y rechazar otra.
 *
 * ── La tarjeta NO se esconde por falta de archivo ───────────────────────────
 *
 * Un intento con la captura en curso, fallida o caducada se ve igual. La
 * decisión de dinero sigue existiendo, y el encargado puede estar mirando la
 * foto en su propio WhatsApp. Bloquear los botones porque el archivo no se
 * pueda pintar convertiría un fallo de almacenamiento en una deuda congelada
 * para siempre.
 *
 * ── Sobre los botones ───────────────────────────────────────────────────────
 *
 * Aparecen SOLO en `pending_review`, y una vez por intento. No existe «cambiar
 * decisión» porque no existe `reviewed_by`, y una corrección anónima sobre
 * dinero es peor que el error.
 *
 * Esconderlos no autoriza nada y no es donde vive la seguridad: el CAS de
 * `decide_payment_attempt` exige `review_status='pending_review'` dentro de la
 * misma transacción. Esto es ergonomía; aquello es la regla.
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

/** El archivo: imagen, enlace a PDF, o la explicación de por qué no hay nada. */
function Evidence({ proof }: { proof: ProofView }) {
  // La base dijo «disponible» al abrir el pedido, pero el objeto puede haber
  // desaparecido entre ese momento y la petición de la imagen. Sin este estado,
  // el operador vería un icono de imagen rota.
  const [runtimeFailed, setRuntimeFailed] = useState(false);
  // Cuántas veces se ha pedido. Cambia la URL para saltarse una respuesta que el
  // navegador pueda haber cacheado como rota.
  const [attempt, setAttempt] = useState(0);

  const display = proofDisplay(proof);
  const url = proofFileUrl(proof.proofId, attempt);

  return (
    <li className="space-y-1.5 px-3 py-2.5">
      {display.kind === 'message' && <Message text={display.text} />}

      {display.kind === 'image' &&
        (runtimeFailed ? (
          // NO se afirma que expiró: el evento `error` de un `<img>` no dice qué
          // falló. Se ofrece reintentar, y quien abra el enlace recibirá del
          // servidor el motivo real.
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

      <Line>
        Recibido {formatDate(proof.receivedAt)} · {formatTime(proof.receivedAt)}
      </Line>
      <Line>{PROOF_MATCH_LABEL[proof.matchMethod]}</Line>
    </li>
  );
}

function ReviewActions({
  attemptId,
  onReviewed,
}: {
  attemptId: string;
  onReviewed: () => void | Promise<void>;
}) {
  // Qué decisión está esperando confirmación. `null` = ninguna, se ven los dos
  // botones. La decisión es irreversible, así que AMBAS pasan por aquí.
  const [confirming, setConfirming] = useState<AttemptDecision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const run = (decision: AttemptDecision) => {
    setError(null);
    startTransition(async () => {
      const result = await reviewPaymentAttemptAction(attemptId, decision);
      if (result.ok) {
        setConfirming(null);
        // La decisión quedó escrita igual: esto NO es un fallo de la decisión,
        // es un aviso que no salió. Se dice para que alguien avise a mano.
        //
        // El texto sale de `result.reviewStatus` —lo que de verdad quedó en la
        // base— y no de `decision`, que es solo lo que esta persona pidió.
        if (result.notification === 'failed') {
          setError(ATTEMPT_REVIEW_NOTICE_FAILED_MESSAGE[result.reviewStatus]);
        }
        await onReviewed();
        return;
      }
      setError(ATTEMPT_REVIEW_ERROR_TEXT[result.reason] ?? ATTEMPT_REVIEW_ERROR_TEXT.error);
      // El estado real ya cambió: se recarga para que el panel muestre lo que de
      // verdad quedó, no lo que esta persona intentó.
      if (result.reason === 'conflict' || result.reason === 'already_settled') {
        setConfirming(null);
        await onReviewed();
      }
    });
  };

  if (confirming !== null) {
    return (
      <div className="space-y-1.5 pt-1">
        <p className="text-xs font-medium text-zinc-700 dark:text-zinc-200">
          {ATTEMPT_REVIEW_CONFIRM_PROMPT[confirming]}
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
            {pending ? 'Guardando…' : ATTEMPT_REVIEW_CONFIRM_LABEL[confirming]}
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
          {ATTEMPT_REVIEW_ACTION_LABEL.accepted}
        </button>
        <button
          type="button"
          disabled={pending}
          onClick={() => setConfirming('rejected')}
          className="flex-1 rounded-lg border border-red-300 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50 dark:border-red-900 dark:text-red-300 dark:hover:bg-red-950/40"
        >
          {ATTEMPT_REVIEW_ACTION_LABEL.rejected}
        </button>
      </div>
      {error && <Message text={error} />}
    </div>
  );
}

function AttemptCard({
  attempt,
  onReviewed,
}: {
  attempt: AttemptView;
  onReviewed: () => void | Promise<void>;
}) {
  const evidencia = ATTEMPT_EVIDENCE_MESSAGE[attempt.evidenceState];

  return (
    <li className="space-y-2 px-3 py-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <p className="text-xs font-semibold text-zinc-700 dark:text-zinc-200">
            {ATTEMPT_REVIEW_LABEL[attempt.reviewStatus]}
          </p>
          <Line>
            Abierto {formatDate(attempt.openedAt)} · {formatTime(attempt.openedAt)}
          </Line>
          {/* La hora de la decisión, junto a la decisión. Es lo único que queda
              como rastro: sin usuarios, el cuándo es toda la trazabilidad que
              este MVP puede ofrecer honestamente. */}
          {attempt.reviewedAt && (
            <Line>
              Decidido {formatDate(attempt.reviewedAt)} · {formatTime(attempt.reviewedAt)}
            </Line>
          )}
          <Line>{attemptEvidenceSummary(attempt)}</Line>
        </div>

        {/* No es una alarma: el pago se asoció bien y llegó fuera de plazo.
            Quien decide necesita saberlo porque el pedido pudo cancelarse. */}
        {attempt.late && (
          <span className="shrink-0 rounded-md bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-900 dark:bg-amber-900/40 dark:text-amber-200">
            {ATTEMPT_LATE_LABEL}
          </span>
        )}
      </div>

      {evidencia !== '' && <Message text={evidencia} />}

      {attempt.proofs.length > 0 && (
        <ul className="divide-y divide-black/[0.06] rounded-lg border border-black/[0.07] dark:divide-white/[0.06] dark:border-white/10">
          {attempt.proofs.map((p) => (
            <Evidence key={p.proofId} proof={p} />
          ))}
        </ul>
      )}

      {isAttemptDecidable(attempt) && (
        <ReviewActions attemptId={attempt.attemptId} onReviewed={onReviewed} />
      )}
    </li>
  );
}

/**
 * Los comprobantes de este pedido que NO abrieron tarea.
 *
 * SIN botones de decisión, y no por descuido: decidir un pago exige un
 * episodio, y estas filas existen precisamente porque no se abrió ninguno. La
 * salida es la asignación manual desde la bandeja de excepciones.
 *
 * Se enseñan aquí igualmente porque quien mira este pedido tiene que saber que
 * llegó otro comprobante y por qué no se adjudicó. Esconderlo dejaría un pago
 * invisible en la única pantalla donde alguien lo habría buscado.
 */
function UnattachedProofs({ proofs }: { proofs: ProofView[] }) {
  return (
    <div className="space-y-1.5">
      <h4 className="text-[11px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300">
        {UNATTACHED_SECTION_TITLE}
      </h4>
      <ul className="divide-y divide-amber-200 rounded-lg border border-amber-300 dark:divide-amber-900 dark:border-amber-900">
        {proofs.map((p) => (
          <li key={p.proofId} className="space-y-1">
            <Evidence proof={p} />
            <p className="px-3 pb-2 text-xs text-amber-800 dark:text-amber-300">
              {p.routingException !== null
                ? PROOF_EXCEPTION_LABEL[p.routingException]
                : unattachedProofReason(null)}
            </p>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function PaymentSection({
  payment,
  onReviewed,
}: {
  payment: OrderPaymentView;
  /** Recarga el detalle (y la lista) tras una decisión. */
  onReviewed: () => void | Promise<void>;
}) {
  // Sin nada de pago no hay sección. Un bloque vacío diciendo «no hay ninguno»
  // ocuparía sitio en un panel que se usa de pie y con prisa.
  if (payment.attempts.length === 0 && payment.unattached.length === 0) return null;

  return (
    <div>
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">Pago</h3>

      {payment.attempts.length > 0 && (
        <ul className="divide-y divide-black/[0.06] rounded-lg border border-black/[0.07] dark:divide-white/[0.06] dark:border-white/10">
          {payment.attempts.map((a) => (
            <AttemptCard key={a.attemptId} attempt={a} onReviewed={onReviewed} />
          ))}
        </ul>
      )}

      {payment.unattached.length > 0 && (
        <div className={payment.attempts.length > 0 ? 'mt-3' : ''}>
          <UnattachedProofs proofs={payment.unattached} />
        </div>
      )}
    </div>
  );
}
