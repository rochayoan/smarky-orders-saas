/**
 * DOCUMENTOS DE WHATSAPP — parseo PURO (Fase 6D.2F.5D.3).
 *
 * Contrato OBSERVADO en Production durante 5D.0, no documentación:
 *
 *   message.type = 'document'
 *   message.id   = WAMID propio
 *   message.document = { filename, id, link, mime_type, sha256, url }
 *   message.context  = { from, id }        ← cuando es respuesta a otro mensaje
 *   message.kapso    = { media_data: { byte_size, content_type, filename, url } }
 *
 * Dos hechos de esa observación que mandan sobre el diseño:
 *
 *   · `caption` está AUSENTE cuando no hay caption. No llega como `""`, que es
 *     lo que hace la imagen. Por eso aquí no hace falta el respaldo estructural
 *     que sí necesita `image.ts`.
 *
 *   · El MISMO PDF enviado dos veces trajo el MISMO `sha256` y `media_id`
 *     DISTINTO. `sha256` sirve para RECONOCER que dos mensajes traen el mismo
 *     archivo; NUNCA para deduplicarlos. Mandar dos veces el comprobante es algo
 *     que la gente hace, y cada envío es un mensaje real.
 *
 * ── Lo durable y lo transitorio ─────────────────────────────────────────────
 *
 * Igual que en `image.ts`: `facts` es lo que se persiste, `transient` son
 * credenciales de acceso temporal al archivo de un cliente. Nada de `transient`
 * puede acabar en `agent_messages`, en un log ni en un informe.
 *
 * ── `document` es un TIPO DE MENSAJE, no un tipo de archivo ─────────────────
 *
 * Este módulo NO filtra por MIME, y es a propósito. WhatsApp manda como
 * `document` cualquier archivo adjuntado desde el explorador, así que un
 * comprobante puede llegar perfectamente así:
 *
 *     type='document'  filename='comprobante.jpg'  mime_type='image/jpeg'
 *
 * Ese mensaje es exactamente igual de válido que un PDF, y la misma foto pudo
 * haber llegado como `type='image'` si la persona la eligió desde la galería en
 * vez de desde los archivos. Es una diferencia de CÓMO se adjuntó, no de QUÉ se
 * adjuntó.
 *
 * Por eso aquí no hay lista blanca: `parseDocument` extrae los hechos de
 * cualquier documento, y QUIÉN decide si ese MIME sirve como comprobante es la
 * política de Payment Proof — que admite las cuatro imágenes y el PDF, y vive en
 * `storage/object-key.ts`. Un parser de canal que rechazara `image/jpeg` por no
 * ser PDF dejaría fuera comprobantes reales antes de que ninguna política
 * llegara a opinar.
 *
 * ── Duplicación con `image.ts` ───────────────────────────────────────
 *
 * La duplicación con `image.ts` es DELIBERADA. Unificarlos exigiría tocar un
 * módulo que ya está en Production sirviendo a Vision, y el parecido de hoy no
 * garantiza el de mañana: un documento tiene `filename` con significado —el
 * cliente lo eligió— y una imagen no.
 */

/** `message.type` de un documento. */
export const KAPSO_MESSAGE_TYPE_DOCUMENT = 'document';

/** Datos DURABLES del archivo. Es lo único que se persiste. */
export interface DocumentMediaFacts {
  mediaId: string | null;
  sha256: string | null;
  mimeType: string | null;
  byteSize: number | null;
  /** El cliente lo eligió: en un documento sí significa algo. */
  filename: string | null;
}

/** Referencias de acceso VÁLIDAS SOLO DURANTE ESTE EVENTO. */
export interface DocumentTransientRefs {
  /** `kapso.media_url` — requiere la API key de Kapso. */
  kapsoMediaUrl: string | null;
  /** `document.link` — el mismo contenido servido por Kapso. */
  link: string | null;
  /** `document.url` — lookaside de Meta, temporal. */
  metaUrl: string | null;
}

export interface DocumentAttachment {
  facts: DocumentMediaFacts;
  transient: DocumentTransientRefs;
  /** Caption REAL escrito por el cliente, o `null`. */
  caption: string | null;
}

function rec(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  // `byte_size` puede llegar como cadena según el serializador del proveedor.
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

export function isDocumentType(messageType: string | null | undefined): boolean {
  return messageType === KAPSO_MESSAGE_TYPE_DOCUMENT;
}

export function isDocumentMessage(message: Record<string, unknown> | undefined | null): boolean {
  return isDocumentType(str(message?.type));
}

/** Vista estructurada del documento, o `null` si el mensaje no es un documento. */
export function parseDocument(
  message: Record<string, unknown> | undefined,
): DocumentAttachment | null {
  if (!isDocumentMessage(message)) return null;

  const documento = rec(message?.document) ?? {};
  const kapso = rec(message?.kapso);
  const mediaData = rec(kapso?.media_data);

  return {
    facts: {
      mediaId: str(documento.id),
      sha256: str(documento.sha256),
      // `document.mime_type` es la fuente; `media_data.content_type` la confirma.
      mimeType: str(documento.mime_type) ?? str(mediaData?.content_type),
      byteSize: num(mediaData?.byte_size),
      // El nombre que puso el cliente manda sobre el que derive el proveedor.
      filename: str(documento.filename) ?? str(mediaData?.filename),
    },
    transient: {
      kapsoMediaUrl: str(kapso?.media_url),
      link: str(documento.link),
      metaUrl: str(documento.url),
    },
    // Observado: cuando no hay caption, la clave NO EXISTE. No hace falta tratar
    // la cadena vacía como ausencia, pero `str` ya lo hace de todos modos.
    caption: str(documento.caption),
  };
}

/**
 * `metadata` de un mensaje de documento — la forma exacta que se persiste.
 *
 *     { "channel_event": "document",
 *       "media": { "media_id", "sha256", "mime_type", "byte_size", "filename" } }
 *
 * Las claves ausentes se OMITEN en vez de escribirse a `null`: un `filename:
 * null` afirmaría que se miró y no había, cuando lo cierto es que el proveedor
 * no lo mandó.
 *
 * Aquí NO entra ninguna URL. Ni `document.url`, ni `document.link`, ni
 * `kapso.media_url`, ni `kapso.content`.
 */
export function documentMetadata(
  message: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const parsed = parseDocument(message);
  if (parsed === null) return { channel_event: KAPSO_MESSAGE_TYPE_DOCUMENT };

  const media: Record<string, unknown> = {};
  if (parsed.facts.mediaId !== null) media.media_id = parsed.facts.mediaId;
  if (parsed.facts.sha256 !== null) media.sha256 = parsed.facts.sha256;
  if (parsed.facts.mimeType !== null) media.mime_type = parsed.facts.mimeType;
  if (parsed.facts.byteSize !== null) media.byte_size = parsed.facts.byteSize;
  if (parsed.facts.filename !== null) media.filename = parsed.facts.filename;

  return Object.keys(media).length === 0
    ? { channel_event: KAPSO_MESSAGE_TYPE_DOCUMENT }
    : { channel_event: KAPSO_MESSAGE_TYPE_DOCUMENT, media };
}
