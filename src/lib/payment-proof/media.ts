import 'server-only';
import { downloadMedia, sniffPdf, type DownloadMediaResult } from '@/lib/kapso/media-download';
import { transientCandidates, MEDIA_MAX_BYTES, MEDIA_TIMEOUT_MS } from '@/lib/agent/core/media';
import type { ImageTransientRefs } from '@/lib/kapso/channel/image';
import { isPaymentProofMime } from '@/lib/storage/object-key';

/**
 * DESCARGA DE UN COMPROBANTE — server-only (Fase 6D.2F.5D.5).
 *
 * Une tres piezas que ya existen y no añade ninguna garantía nueva:
 *
 *   `transientCandidates`  el orden de preferencia de las referencias (5C.5)
 *   `downloadMedia`        SSRF por salto, redirects manuales, topes (5D.3)
 *   `isPaymentProofMime`   la lista blanca de Payment Proof (5D.2)
 *
 * ── La lista blanca es la de Payment Proof, no la de Vision ─────────────────
 *
 * Las cuatro imágenes MÁS el PDF. Un comprobante llega igual de bien como foto
 * de la galería, como archivo adjuntado desde el explorador o como PDF del
 * banco, y las tres cosas son el mismo comprobante.
 *
 * ── El sniffer sí se activa aquí ────────────────────────────────────────────
 *
 * A diferencia de `resolveImage`, este camino pasa `sniffPdf`. Algunos
 * servidores sirven PDFs como `application/octet-stream`, y rechazarlos dejaría
 * fuera comprobantes reales. El sniffer exige las dos condiciones —que el
 * payload declarara `application/pdf` y que los bytes empiecen por `%PDF-`— así
 * que lo que abre la puerta es el contenido, no la etiqueta.
 */

/** Lo mínimo que hace falta de un adjunto para bajarlo. Imagen o documento. */
export interface DownloadableAttachment {
  transient: ImageTransientRefs;
  facts: { mimeType: string | null };
}

/**
 * Intenta las referencias transitorias EN ORDEN. La primera que sirva gana.
 *
 * Si una falla se prueba la siguiente, porque caducan de forma independiente.
 * Pero tres errores NO mejoran cambiando de URL —el archivo es el mismo y el
 * reloj es el del intento entero—, así que cortan el bucle.
 */
export async function downloadPaymentProofMedia(input: {
  attachment: DownloadableAttachment;
  apiKey: string | null;
  timeoutMs?: number;
}): Promise<DownloadMediaResult> {
  const candidatos = transientCandidates(input.attachment);
  if (candidatos.length === 0) return { ok: false, error: 'unavailable' };

  const timeoutMs = input.timeoutMs ?? MEDIA_TIMEOUT_MS;
  if (timeoutMs <= 0) return { ok: false, error: 'timeout' };

  let ultimo: DownloadMediaResult = { ok: false, error: 'unavailable' };
  for (const candidato of candidatos) {
    ultimo = await downloadMedia({
      url: candidato.url,
      source: candidato.source,
      apiKey: input.apiKey,
      declaredMime: input.attachment.facts.mimeType,
      timeoutMs,
      isAllowedMime: isPaymentProofMime,
      maxBytes: MEDIA_MAX_BYTES,
      sniff: sniffPdf,
    });
    if (ultimo.ok) return ultimo;
    if (
      ultimo.error === 'unsupported_mime' ||
      ultimo.error === 'too_large' ||
      ultimo.error === 'timeout'
    ) {
      return ultimo;
    }
  }
  return ultimo;
}
