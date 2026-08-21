import 'server-only';
import { log } from '@/lib/log';
import { checkMediaUrl, shouldSendKapsoKey } from './media-url-policy';
import type { MediaResolveError, MediaSource } from '@/lib/agent/core/media';

/**
 * DESCARGA DE MEDIA — primitiva server-only y GENÉRICA (Fase 6D.2F.5D.3).
 *
 * Es el `descargar()` que vivía dentro de `media-resolver.ts` desde 5C.5,
 * extraído sin cambiarle ni una garantía y con dos diferencias:
 *
 *   · devuelve BYTES en vez de un data URL — el data URL solo le sirve a Vision,
 *     y un comprobante que va a R2 no quiere una cadena base64 de 11 MB;
 *   · la lista blanca de MIME y el tope de tamaño los pone QUIEN LLAMA, en vez
 *     de estar clavados a imágenes.
 *
 * Todo lo demás se conserva porque todo lo demás es lo que la hace segura:
 *
 *   · SSRF fail-closed, con la puerta en CADA salto y no solo en el primero;
 *   · redirects MANUALES;
 *   · la clave de Kapso se decide POR SALTO;
 *   · UN `AbortController` para toda la cadena;
 *   · doble corte de tamaño, por cabecera y por bytes reales;
 *   · nunca lanza, y ningún mensaje de error viaja hacia arriba.
 *
 * ── Por qué el `AbortController` es uno solo ────────────────────────────────
 *
 * El presupuesto es del INTENTO, no de cada salto. Con un timeout por salto,
 * tres redirects lentos multiplicarían por tres el tiempo que se acaba de
 * acotar.
 *
 * ── Por qué la clave se recalcula en cada salto ─────────────────────────────
 *
 * `app.kapso.ai` redirige a R2. Arrastrar el `X-API-Key` hasta el destino sería
 * entregarle nuestra credencial de Kapso a otro dominio, y no le hace ninguna
 * falta: la URL de R2 ya lleva su propia firma.
 *
 * ── Qué NO se registra nunca ────────────────────────────────────────────────
 *
 * La URL no. Ahí viven la ruta y el token. Se registra el HOSTNAME, el motivo y
 * la clase del status — lo justo para enterarse de que el proveedor cambió de
 * dominio, incapaz de dar acceso a nada.
 */

/** Saltos máximos. Dos bastan para un CDN; tres deja margen sin abrir un bucle. */
export const MEDIA_MAX_REDIRECTS = 3;

/** Familia del status, para poder informar sin registrar el cuerpo ni la URL. */
function statusClass(status: number): string {
  return `${Math.floor(status / 100)}xx`;
}

/**
 * Olfateo de contenido para `application/octet-stream`.
 *
 * Devuelve el MIME real si los bytes lo demuestran, o `null` para rechazar.
 * Recibe también el MIME DECLARADO en el payload para poder exigir que el
 * contexto sea coherente.
 */
export type MediaSniffer = (bytes: Uint8Array, declaredMime: string | null) => string | null;

export interface DownloadMediaInput {
  url: string;
  /** Solo para observabilidad: por dónde se obtuvo. */
  source: MediaSource;
  /** Clave de Kapso, o `null`. Se manda SOLO a los hosts que la piden. */
  apiKey: string | null;
  /** MIME que declara el payload. El REAL manda sobre él. */
  declaredMime: string | null;
  timeoutMs: number;
  /** Lista blanca. Lo que no pase por aquí no se descarga ni se devuelve. */
  isAllowedMime: (mimeType: string) => boolean;
  maxBytes: number;
  /**
   * Opcional. Sin sniffer, un `application/octet-stream` se rechaza como
   * cualquier otro MIME desconocido: fail closed por omisión.
   */
  sniff?: MediaSniffer;
}

export type DownloadMediaResult =
  | {
      ok: true;
      bytes: Uint8Array;
      /** El tipo REAL con el que se aceptó, ya normalizado. */
      mimeType: string;
      byteSize: number;
      source: MediaSource;
    }
  | { ok: false; error: MediaResolveError };

/** `application/octet-stream` es «un binario, no sé cuál». Solo con sniffer. */
const OCTET_STREAM = 'application/octet-stream';

/** Normaliza un MIME: el proveedor puede añadir parámetros. */
function normalizeMime(raw: string | null): string {
  return (raw ?? '').split(';')[0].trim().toLowerCase();
}

/**
 * Descarga con política de URL, timeout compartido y tope de tamaño.
 * Nunca lanza: devuelve el desenlace.
 */
export async function downloadMedia(input: DownloadMediaInput): Promise<DownloadMediaResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);

  try {
    let url = input.url;

    for (let salto = 0; salto <= MEDIA_MAX_REDIRECTS; salto += 1) {
      // ── LA PUERTA. Se cruza en cada salto, no solo en el primero ───────────
      const permitida = checkMediaUrl(url);
      if (!permitida.ok) {
        log.warn('agent_media_url_blocked', {
          source: input.source,
          reason: permitida.reason,
          host: permitida.hostname,
          redirect_hop: salto,
        });
        return { ok: false, error: 'blocked_url' };
      }

      // La clave se decide POR SALTO: un redirect a Meta no la lleva.
      const headers: Record<string, string> = {};
      if (input.apiKey !== null && shouldSendKapsoKey(permitida.hostname)) {
        headers['X-API-Key'] = input.apiKey;
      }

      const res = await fetch(url, {
        headers,
        signal: controller.signal,
        // Manual: el destino de un redirect es otra URL elegida desde fuera, y
        // tiene que volver a pasar por la puerta.
        redirect: 'manual',
      });

      if (res.status >= 300 && res.status < 400) {
        const destino = res.headers.get('location');
        if (destino === null) return { ok: false, error: 'unavailable' };
        // `location` puede ser relativo; se resuelve contra el salto actual.
        try {
          url = new URL(destino, url).toString();
        } catch {
          return { ok: false, error: 'blocked_url' };
        }
        continue;
      }

      if (!res.ok) {
        log.warn('agent_media_fetch_failed', {
          source: input.source,
          host: permitida.hostname,
          status_class: statusClass(res.status),
        });
        return { ok: false, error: 'unavailable' };
      }

      // El tipo REAL manda sobre el declarado: es lo que de verdad se va a usar.
      const mimeEfectivo = normalizeMime(res.headers.get('content-type') ?? input.declaredMime);
      const permitidoDirecto = input.isAllowedMime(mimeEfectivo);

      // Un binario sin tipo solo puede aceptarse MIRÁNDOLO, y eso obliga a
      // leerlo. Sin sniffer no se lee: se rechaza aquí, sin gastar el cuerpo.
      const puedeOlfatearse = mimeEfectivo === OCTET_STREAM && input.sniff !== undefined;
      if (!permitidoDirecto && !puedeOlfatearse) {
        return { ok: false, error: 'unsupported_mime' };
      }

      // Corte por cabecera antes de leer el cuerpo, cuando el servidor la manda.
      const declarado = Number(res.headers.get('content-length') ?? '');
      if (Number.isFinite(declarado) && declarado > input.maxBytes) {
        return { ok: false, error: 'too_large' };
      }

      const buffer = await res.arrayBuffer();
      // Y otra vez con el tamaño real: `content-length` puede faltar o mentir.
      if (buffer.byteLength > input.maxBytes) return { ok: false, error: 'too_large' };
      if (buffer.byteLength === 0) return { ok: false, error: 'unavailable' };

      const bytes = new Uint8Array(buffer);

      let mimeType = mimeEfectivo;
      if (!permitidoDirecto) {
        // Solo se llega aquí con octet-stream y sniffer.
        const olfateado = input.sniff?.(bytes, normalizeMime(input.declaredMime) || null) ?? null;
        if (olfateado === null || !input.isAllowedMime(olfateado)) {
          return { ok: false, error: 'unsupported_mime' };
        }
        mimeType = olfateado;
      }

      return { ok: true, bytes, mimeType, byteSize: bytes.byteLength, source: input.source };
    }

    // Se agotaron los saltos sin llegar a un cuerpo.
    log.warn('agent_media_redirect_limit', { source: input.source });
    return { ok: false, error: 'unavailable' };
  } catch (error) {
    // `AbortError` es el timeout; el resto, red. Ningún mensaje del error viaja
    // hacia arriba: podría contener la URL.
    const abortado = error instanceof Error && error.name === 'AbortError';
    return { ok: false, error: abortado ? 'timeout' : 'unavailable' };
  } finally {
    clearTimeout(timer);
  }
}

/** Los cinco bytes con los que empieza todo PDF. */
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

/**
 * Sniffer de PDF para `application/octet-stream`.
 *
 * Exige DOS cosas a la vez, y las dos importan:
 *
 *   1. que el payload DECLARARA `application/pdf` — el contexto tiene que ser
 *      compatible; un binario que nadie dijo que fuera un PDF no se convierte en
 *      uno porque sus primeros bytes cuadren;
 *   2. que el contenido EMPIECE de verdad por `%PDF-`.
 *
 * Existe porque algunos servidores sirven PDFs como octet-stream, y rechazarlos
 * dejaría fuera comprobantes legítimos. Pero olfatear es lo contrario de fiarse:
 * lo que abre la puerta es el contenido, no la etiqueta.
 *
 * NO se parsea el PDF. Reconocer una firma de cinco bytes no es interpretar un
 * formato: el archivo sigue sin abrirse en nuestro proceso.
 */
export function sniffPdf(bytes: Uint8Array, declaredMime: string | null): string | null {
  if (declaredMime !== 'application/pdf') return null;
  if (bytes.length < PDF_MAGIC.length) return null;
  for (let i = 0; i < PDF_MAGIC.length; i += 1) {
    if (bytes[i] !== PDF_MAGIC[i]) return null;
  }
  return 'application/pdf';
}
