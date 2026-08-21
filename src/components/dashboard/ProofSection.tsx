'use client';

import { useState } from 'react';
import {
  PROOF_MATCH_LABEL,
  PROOF_REVIEW_LABEL,
  PROOF_RUNTIME_FALLBACK_MESSAGE,
  proofDisplay,
  proofFileUrl,
  type ProofView,
} from '@/lib/dashboard/proof-view';
import { formatDate, formatTime } from '@/lib/dashboard/format';

/**
 * Bloque COMPROBANTE DE PAGO del panel del pedido (5D.6).
 *
 * Vive DENTRO de `OrderDetailPanel`, entre Totales y Observaciones. No hay
 * pantalla aparte para comprobantes: el encargado sigue trabajando dentro del
 * pedido, con los productos y el total delante.
 *
 * Solo enseña lo que existe: archivo, estado de captura, fecha, caducidad, cómo
 * se vinculó y en qué punto de revisión está. Nada de banco, monto, referencia
 * ni clasificación — eso llega en 5D.7 y hasta entonces no se insinúa.
 *
 * Sin botones de Confirmar/Rechazar: eso es 5D.8.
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

function ProofCard({ proof }: { proof: ProofView }) {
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
        {proof.expiresAt && <Line>Disponible hasta {formatDate(proof.expiresAt)}</Line>}
      </div>
    </li>
  );
}

export function ProofSection({ proofs }: { proofs: ProofView[] }) {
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
          <ProofCard key={p.proofId} proof={p} />
        ))}
      </ul>
    </div>
  );
}
