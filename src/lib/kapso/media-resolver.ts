import 'server-only';
import { getServerEnv } from '@/lib/env/env';
import { isSupportedImageMime, type ImageAttachment } from './channel/image';
import { downloadMedia } from './media-download';
import {
  imageIsProcessable,
  transientCandidates,
  MEDIA_MAX_BYTES,
  MEDIA_TIMEOUT_MS,
  type MediaResolverPort,
  type MediaSource,
  type ResolveImageOptions,
  type ResolveImageResult,
} from '@/lib/agent/core/media';

/**
 * RESOLUTOR DE MEDIA de Kapso — server-only (Fase 6D.2F.5C.5).
 *
 * Convierte el adjunto de una imagen en algo que el modelo pueda mirar: la
 * descarga y devuelve un data URL.
 *
 * ── Por qué se descarga en vez de pasar la URL ──────────────────────────────
 *
 * Las URLs del payload (`kapso.media_url`, `image.link`, `image.url`) son
 * credenciales de acceso al contenido del cliente. Pasárselas a OpenAI sería
 * entregarle a un tercero una llave a la foto de alguien, con la vida que le
 * quede. Y la de Kapso probablemente ni siquiera le serviría —parece exigir
 * NUESTRA clave—, con lo que un 401 del proveedor parecería un fallo del modelo.
 *
 * ── El destino lo elige un webhook: hay política de URL ─────────────────────
 *
 * `fetch` server-side hacia una URL que vino en un payload es la forma exacta de
 * un SSRF. Cada salto —el inicial y CADA redirect— pasa por `checkMediaUrl`:
 * HTTPS, sin credenciales embebidas, puerto 443 y hostname en una lista blanca
 * de dos entradas sacadas de payloads reales. Ver `media-url-policy.ts`.
 *
 * Los redirects se siguen A MANO por eso mismo: `redirect: 'follow'` valida el
 * primer host y luego obedece a donde le manden, que es justo el agujero. Con
 * `manual` el destino de cada salto se vuelve a juzgar, y la cabecera de
 * autenticación se recalcula por salto para no arrastrar nuestra clave de Kapso
 * hasta un dominio de Meta.
 *
 * ── Fail closed en todos los bordes ─────────────────────────────────────────
 *
 * URL bloqueada, MIME fuera de la lista blanca, tamaño por encima del tope
 * —declarado o real—, timeout, demasiados saltos, o cualquier respuesta que no
 * sea 200: se devuelve un error tipado y NADIE inventa que vio la imagen. El
 * turno sigue con lo que tenga.
 *
 * ── Lo que NO hace ──────────────────────────────────────────────────────────
 *
 * No guarda nada, no cachea y no persiste el data URL. La imagen vive lo que
 * dura el turno, que es lo mismo que duran sus URLs.
 *
 * Resolver una URL FRESCA por `media_id` queda como dependencia inyectable y sin
 * implementar: el endpoint de Kapso para eso no está confirmado por
 * documentación que hayamos verificado, y escribir una llamada a un endpoint
 * adivinado fallaría en producción con un error que parecería de otra cosa.
 * Mientras no se confirme, agotadas las referencias transitorias se devuelve
 * `unavailable` — que es la verdad.
 */

/**
 * Descarga y convierte a data URL.
 *
 * Toda la seguridad —SSRF por salto, redirects manuales, clave por salto,
 * timeout compartido, doble corte de tamaño— vive ahora en `downloadMedia`
 * (5D.3). Aquí solo queda lo que es propio de Vision: la lista blanca de
 * imágenes y el data URL.
 *
 * Sin sniffer a propósito: un `application/octet-stream` que dice ser una imagen
 * se rechaza. Adivinar el tipo de un binario que va a viajar a un modelo
 * multimodal es justo lo que no queremos, y el comportamiento de 5C.5 no cambia.
 */
async function descargar(
  urlInicial: string,
  source: MediaSource,
  apiKey: string | null,
  mimeDeclarado: string | null,
  timeoutMs: number,
): Promise<ResolveImageResult> {
  const resultado = await downloadMedia({
    url: urlInicial,
    source,
    apiKey,
    declaredMime: mimeDeclarado,
    timeoutMs,
    isAllowedMime: isSupportedImageMime,
    maxBytes: MEDIA_MAX_BYTES,
  });

  if (!resultado.ok) return resultado;

  const base64 = Buffer.from(resultado.bytes).toString('base64');
  return {
    ok: true,
    dataUrl: `data:${resultado.mimeType};base64,${base64}`,
    source: resultado.source,
    byteSize: resultado.byteSize,
    mimeType: resultado.mimeType,
  };
}

export function createKapsoMediaResolver(): MediaResolverPort {
  return {
    async resolveImage(
      attachment: ImageAttachment,
      phoneNumberId: string | null,
      options?: ResolveImageOptions,
    ): Promise<ResolveImageResult> {
      // `phoneNumberId` es parte del contrato del puerto porque Kapso lo exige
      // para resolver una URL fresca a partir de `media_id`. Ese camino no está
      // implementado (ver la cabecera), así que hoy no se usa — pero el puerto
      // ya lo recibe, y por eso añadirlo no será un cambio de firma.
      void phoneNumberId;

      // Se juzga con lo que el propio mensaje declara ANTES de tocar la red: un
      // SVG o un archivo de 40 MB se rechazan sin gastar una petición.
      const admisible = imageIsProcessable(attachment);
      if (!admisible.ok) return admisible;

      const env = getServerEnv();
      const apiKey = env.KAPSO_API_KEY ?? null;

      const candidatos = transientCandidates(attachment);
      if (candidatos.length === 0) return { ok: false, error: 'unavailable' };

      // El presupuesto del turno ya recortó esto; el techo individual sigue
      // valiendo por si nadie lo pasó.
      const timeoutMs = options?.timeoutMs ?? MEDIA_TIMEOUT_MS;
      if (timeoutMs <= 0) return { ok: false, error: 'timeout' };

      // Se intentan en orden. El primero que sirva gana; si uno falla se prueba
      // el siguiente, porque caducan de forma independiente.
      let ultimo: ResolveImageResult = { ok: false, error: 'unavailable' };
      for (const candidato of candidatos) {
        ultimo = await descargar(
          candidato.url,
          candidato.source,
          apiKey,
          attachment.facts.mimeType,
          timeoutMs,
        );
        if (ultimo.ok) return ultimo;
        // Estos tres no mejoran cambiando de URL: el archivo es el mismo y el
        // reloj es el del intento entero.
        if (
          ultimo.error === 'unsupported_mime' ||
          ultimo.error === 'too_large' ||
          ultimo.error === 'timeout'
        ) {
          return ultimo;
        }
      }
      return ultimo;
    },
  };
}
