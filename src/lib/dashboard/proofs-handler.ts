/**
 * Handlers HTTP de COMPROBANTES — módulo con dependencias INYECTADAS (5D.6).
 *
 * Mismo patrón que `orders-handler.ts`: aquí no hay Supabase, ni R2, ni cookies.
 * Se inyecta todo, así que el orden de comprobaciones —que es lo que de verdad
 * hay que garantizar— se puede probar sin base de datos y sin red.
 *
 * ── El orden NO es un detalle de implementación ─────────────────────────────
 *
 *     1. autorización            → 401 y FIN
 *     2. formato del id          → 400            (sin tocar la base)
 *     3. la fila                 → 404
 *     4. estado del archivo      → 409 / 410      (sin tocar R2)
 *     5. MIME en lista blanca    → 415            (sin tocar R2)
 *     6. abrir el flujo desde R2
 *     7. respuesta en streaming
 *
 * Cada paso que falla ahorra el siguiente. Que la base no se consulte antes de
 * autorizar no es una optimización: es que un desconocido no debe poder
 * averiguar, ni por diferencia de tiempos, si un `proof_id` existe.
 *
 * ── `proof_id` no abre nada ─────────────────────────────────────────────────
 *
 * Es un handle para nombrar una fila, y llega hasta el paso 3. La autorización
 * ocurre en el paso 1 y no vuelve a mirarse: no hay ninguna rama donde conocer
 * el identificador sustituya a tener sesión.
 *
 * ── La `storage_key` sale de la BASE ────────────────────────────────────────
 *
 * Nunca del query string. El navegador no la ve, no la manda y no puede
 * influirla: pedir un objeto arbitrario de nuestro bucket es imposible por
 * construcción, no por validación.
 *
 * ── Errores en `text/plain`, no en JSON ─────────────────────────────────────
 *
 * Este endpoint se consume desde `<img>` y desde una pestaña del navegador, no
 * desde `fetch`. Un JSON técnico ahí es basura ilegible; una frase corta la lee
 * quien esté delante. El de la bandeja sí responde JSON, porque sí se consume
 * con `fetch`.
 */
import type {
  ExceptionProofView,
  ProofView,
  UnassignedProofView,
} from './proof-view';
import { isServeableProofMime, proofAvailability, proofServeExtension } from './proof-view';

/** Lo mínimo de la fila para decidir si se puede servir. Nada más se selecciona. */
export interface ProofFileRow {
  captureStatus: string;
  /** Solo server-side. NO viaja al navegador en ninguna respuesta. */
  storageKey: string | null;
  storageExpiresAt: string | null;
  mediaMimeType: string | null;
}

/**
 * Resultado de abrir el objeto. Deliberadamente NO incluye el `Content-Type` que
 * devuelva R2: el de la respuesta se deriva de nuestra lista blanca, y no
 * ofrecerlo aquí hace que confiar en el del proveedor sea imposible, no solo
 * desaconsejado.
 */
export type ProofStreamResult =
  | { ok: true; body: ReadableStream<Uint8Array>; byteSize: number | null }
  | { ok: false; error: 'not_found' | 'not_configured' | 'unavailable' };

export interface ProofFileDeps {
  isAuthorized(request: Request): boolean;
  findProof(proofId: string): Promise<ProofFileRow | null>;
  openStream(storageKey: string): Promise<ProofStreamResult>;
  now(): number;
}

export interface UnassignedProofsDeps {
  isAuthorized(request: Request): boolean;
  listUnassigned(now: number): Promise<UnassignedProofView[]>;
  now(): number;
}

export interface ExceptionProofsDeps {
  isAuthorized(request: Request): boolean;
  listExceptions(now: number): Promise<ExceptionProofView[]>;
  now(): number;
}

/**
 * Cómo se entrega un PDF.
 *
 * `inline` es lo que queremos: previsualizar sin descargar. Pero la respuesta
 * lleva `Content-Security-Policy: default-src 'none'; sandbox`, y un PDF en un
 * contexto de documento SÍ está sujeto a esa CSP — el visor integrado del
 * navegador puede negarse a renderizar bajo `sandbox`.
 *
 * Si la verificación real demuestra que no se ve, se cambia ESTA constante a
 * `attachment` y el PDF se descarga en vez de previsualizarse. Lo que NO se toca
 * es la CSP: conservar la vista previa no vale una excepción de seguridad, y
 * dejar la decisión en un solo sitio impide que alguien la resuelva relajando el
 * sandbox «solo para PDF».
 *
 * Las imágenes no dependen de esto: en `<img>` la CSP de la respuesta es inerte.
 */
export const PDF_CONTENT_DISPOSITION: 'inline' | 'attachment' = 'inline';

/** Formato canónico de UUID. Estricto: sin llaves, sin espacios, sin mayúsculas raras. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Expiración CONOCIDA: la metadata dice que la retención ya se cumplió. */
const MSG_EXPIRED =
  'El comprobante ya no está disponible.\nLos archivos se conservan durante 30 días.';
/**
 * El objeto no está, pero según nuestra metadata todavía no debía caducar. Se
 * dice lo que se sabe —no hay archivo— y NADA sobre los 30 días, porque según
 * nuestros propios datos ese plazo aún no se ha cumplido.
 */
const MSG_MISSING_UNEXPECTED = 'El comprobante ya no está disponible.';
const MSG_PENDING = 'El comprobante se está guardando.';
const MSG_FAILED = 'No se pudo guardar el comprobante.';
const MSG_TEMPORARY = 'El archivo no está disponible temporalmente.';
const MSG_UNAUTHORIZED = 'Tu sesión expiró. Vuelve a iniciar sesión.';
const MSG_BAD_REQUEST = 'Solicitud no válida.';
const MSG_NOT_FOUND = 'No se encontró el comprobante.';
const MSG_UNSUPPORTED = 'Este archivo no se puede mostrar.';

/** Cabeceras que lleva TODA respuesta de este endpoint, incluidas las de error. */
function baseHeaders(): Record<string, string> {
  return {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    // `default-src 'none'` corta cualquier subrecurso; `sandbox` sin tokens deja
    // el documento sin scripts, sin formularios y sin origen propio.
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Referrer-Policy': 'no-referrer',
  };
}

/** Respuesta de error: texto plano, corto y sin nada técnico dentro. */
function text(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { ...baseHeaders(), 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

/**
 * Nombre del archivo servido, fabricado ENTERAMENTE por nosotros.
 *
 * Los tres ingredientes son un literal, ocho caracteres de un UUID ya validado
 * contra `UUID_PATTERN` y una extensión sacada de la lista blanca. Ninguno puede
 * contener `"`, `;`, CR ni LF, así que la inyección de cabecera no es que se
 * filtre: no tiene por dónde entrar.
 *
 * `media_filename` NO participa. Lo eligió quien envió el archivo.
 */
export function safeProofFilename(proofId: string, extension: string): string {
  return `comprobante-${proofId.slice(0, 8)}.${extension}`;
}

/**
 * `Content-Length` solo si el tamaño es AUTORITATIVO.
 *
 * Autoritativo significa el `ContentLength` que devolvió R2 al abrir el objeto,
 * no `media_byte_size` de la base: aquello es lo que registramos al capturar, y
 * anunciar como longitud un número que no viene del cuerpo que se está enviando
 * es prometer algo que no se ha comprobado. Si no lo hay, se omite y el
 * navegador lo resuelve con `chunked`.
 */
function authoritativeLength(byteSize: number | null): string | null {
  if (byteSize === null) return null;
  if (!Number.isInteger(byteSize) || byteSize < 0) return null;
  return String(byteSize);
}

/** `GET /api/dashboard/proofs/file?id=<uuid>` — el archivo, en streaming. */
export async function handleProofFileRequest(
  request: Request,
  deps: ProofFileDeps,
): Promise<Response> {
  // 1 · AUTORIZACIÓN. Antes de la base, antes de R2, antes de mirar el id.
  if (!deps.isAuthorized(request)) return text(401, MSG_UNAUTHORIZED);

  // 2 · Formato del identificador. Un id mal formado no llega a la consulta.
  const raw = (new URL(request.url).searchParams.get('id') ?? '').trim();
  if (!UUID_PATTERN.test(raw)) return text(400, MSG_BAD_REQUEST);
  const proofId = raw.toLowerCase();

  // 3 · La fila.
  let row: ProofFileRow | null;
  try {
    row = await deps.findProof(proofId);
  } catch {
    return text(503, MSG_TEMPORARY);
  }
  if (row === null) return text(404, MSG_NOT_FOUND);

  // 4 · Estado del archivo, decidido con lo que ya está en la fila. R2 todavía
  // no se ha tocado: preguntar por un archivo que sabemos que no está sería una
  // llamada de red para confirmar algo que la base ya respondió.
  //
  // La línea entre 409 y 410 es «llegó a existir o no»:
  //
  //   409 Conflict → el archivo NUNCA se almacenó. La captura sigue en curso o
  //                  falló. El recurso no está en un estado que permita servirlo,
  //                  y puede cambiar: un reintento del intake aún puede guardarlo.
  //
  //   410 Gone     → el archivo SÍ estuvo y ya no está. Caducó, o desapareció.
  //
  // «Gone» para algo que nunca llegó a almacenarse sería mentir sobre la
  // historia del recurso, y a quien depure esto dentro de un año le importa esa
  // diferencia más que el número.
  const availability = proofAvailability(row.captureStatus, row.storageExpiresAt, deps.now());
  if (availability === 'pending') return text(409, MSG_PENDING);
  if (availability === 'unavailable') return text(409, MSG_FAILED);
  if (availability === 'expired') return text(410, MSG_EXPIRED);

  // 5 · MIME. Fail-closed y sin red: lo que no sabemos servir, no se sirve.
  if (!isServeableProofMime(row.mediaMimeType)) return text(415, MSG_UNSUPPORTED);
  const mimeType = row.mediaMimeType as string;
  const extension = proofServeExtension(mimeType);
  if (extension === null) return text(415, MSG_UNSUPPORTED);

  // `stored` obliga por CHECK a tener `storage_key`; si faltara, la fila sería
  // incoherente y lo honesto es decir que no hay archivo, no reventar. Texto
  // neutral: tampoco aquí sabemos que haya expirado nada.
  if (row.storageKey === null) return text(410, MSG_MISSING_UNEXPECTED);

  // 6 · R2. La key sale de la fila, jamás del request.
  let stream: ProofStreamResult;
  try {
    stream = await deps.openStream(row.storageKey);
  } catch {
    return text(503, MSG_TEMPORARY);
  }

  if (!stream.ok) {
    // La base decía `stored` y con caducidad FUTURA, pero el objeto no está.
    //
    // Sigue siendo 410 —estuvo y ya no está— pero el texto NO menciona los 30
    // días: según nuestra propia metadata ese plazo aún no se ha cumplido, así
    // que explicarlo con la retención sería inventar la causa. Puede ser una
    // lifecycle rule inesperada, un borrado externo o una inconsistencia, y
    // ninguna se resuelve diciéndole al operador que pasó el plazo.
    //
    // Lo que NO se hace: devolver 500, tocar la fila, ni interpretarlo como
    // corrupción — R2 es la autoridad sobre el archivo, no sobre nuestros datos.
    if (stream.error === 'not_found') return text(410, MSG_MISSING_UNEXPECTED);
    // Sin configuración de R2 el archivo tampoco está, pero decir «expiró»
    // sería mentir: no ha caducado nada, falta una variable de entorno.
    if (stream.error === 'not_configured') return text(503, MSG_TEMPORARY);
    return text(503, MSG_TEMPORARY);
  }

  // 7 · Streaming. El cuerpo NO se materializa: un PDF de 8 MB pasa por aquí sin
  // convertirse en un `Uint8Array` en memoria.
  const headers: Record<string, string> = {
    ...baseHeaders(),
    // El `Content-Type` sale de NUESTRA lista blanca, no del que devolvió R2.
    'Content-Type': mimeType,
    'Content-Disposition': `${
      mimeType === 'application/pdf' ? PDF_CONTENT_DISPOSITION : 'inline'
    }; filename="${safeProofFilename(proofId, extension)}"`,
  };

  const length = authoritativeLength(stream.byteSize);
  if (length !== null) headers['Content-Length'] = length;

  return new Response(stream.body, { status: 200, headers });
}

/** `GET /api/dashboard/proofs/unassigned` — la bandeja. JSON, para `fetch`. */
export async function handleUnassignedProofsRequest(
  request: Request,
  deps: UnassignedProofsDeps,
): Promise<Response> {
  if (!deps.isAuthorized(request)) return json(401, { error: 'unauthorized' });

  try {
    const proofs = await deps.listUnassigned(deps.now());
    return json(200, { proofs });
  } catch {
    // Nunca se filtra el detalle (SQL, stack, nombres de columna).
    return json(500, { error: 'internal_error' });
  }
}

/**
 * `GET /api/dashboard/proofs/exceptions` — la bandeja de EXCEPCIONES (5D.9J).
 *
 * Todo lo que tiene `routing_exception`: comprobantes que SI se guardaron y que
 * a proposito NO generaron tarea de cobro. Sin esta lista, el archivo quedaria
 * en la base y en R2 sin que nadie lo viera nunca — un pago invisible, que es
 * exactamente el caso que 5D.9J existe para impedir.
 *
 * JSON, como la de sin asignar y por el mismo motivo: se consume con `fetch`
 * desde el panel, no desde un `<img>`.
 *
 * Mismo orden de comprobaciones que el resto: autorizacion PRIMERO, y el error
 * nunca lleva detalle tecnico dentro.
 */
export async function handleExceptionProofsRequest(
  request: Request,
  deps: ExceptionProofsDeps,
): Promise<Response> {
  if (!deps.isAuthorized(request)) return json(401, { error: 'unauthorized' });

  try {
    const proofs = await deps.listExceptions(deps.now());
    return json(200, { proofs });
  } catch {
    // Nunca se filtra el detalle (SQL, stack, nombres de columna).
    return json(500, { error: 'internal_error' });
  }
}

export type { ExceptionProofView, ProofView, UnassignedProofView };
