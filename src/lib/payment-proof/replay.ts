import { extractBearer, safeCompare } from '@/lib/security/auth';
import { parseKapsoProvenance } from '@/lib/kapso/channel/provenance';
import { isPaymentProofMime } from '@/lib/storage/object-key';
import { paymentProofCandidate, type IntakeOutcome } from './intake';

/**
 * REPLAY DE COMPROBANTES DEL CUTOVER (5D.9J) — lógica pura.
 *
 * ── El problema que resuelve ────────────────────────────────────────────────
 *
 * El puente de compatibilidad de 0020 protege lo que el código VIEJO escribe en
 * `payment_proofs`. Pero el código viejo tiene rutas donde termina ANTES de
 * llegar a PostgreSQL: un pedido ya pagado sin respuesta explícita, un pedido
 * cerrado, o un QR de entre 4 y 24 h — todos salían por `skipped:no_match`, sin
 * fila y sin trigger que pudiera repararlos.
 *
 * Durante la ventana [T0, T2) esos comprobantes se habrían perdido. Este módulo
 * los rescata.
 *
 * ── Y por qué se puede rescatar: el payload está entero ─────────────────────
 *
 * `acceptKapsoWebhook` persiste `webhook_events` con el `payload` completo
 * ANTES de ejecutar nada de negocio, y lo hace en los DOS modos —el inline es
 * literalmente `accept` + `process`—, así que `WEBHOOK_ASYNC_ACK` es
 * irrelevante aquí. Un `no_match` tampoco impide el `markProcessed`: la fila
 * queda `processed` con el payload intacto.
 *
 * El webhook descartado no se perdió. Está guardado.
 *
 * ── Lo que este replay NO hace, y es lo importante ──────────────────────────
 *
 * NO reinyecta el envelope. `runBusiness` corre cuatro consumidores y solo tres
 * son idempotentes por WAMID: `persistInbound`, `paymentProof.capture` y el
 * acuse. El cuarto, `processMessage`, dispara confirmación de pedidos, menú,
 * ubicación, delivery y el turno del agente — y `menu_session` es single-use
 * por UNIQUE, así que un replay completo no duplicaría el menú: haría FALLAR el
 * replay entero. De los demás no hay prueba de idempotencia, así que no se
 * asume.
 *
 * Aquí se llama EXCLUSIVAMENTE al intake de comprobantes. Nada más.
 *
 * ── Idempotente por construcción ────────────────────────────────────────────
 *
 * `source_message_id` es UNIQUE. Un evento que ya generó comprobante devuelve
 * `already_captured`: ni fila nueva, ni descarga, ni objeto en R2, ni acuse.
 * Correrlo dos veces es seguro, y correrlo dos veces es justamente el
 * procedimiento — una vez en seco para la línea base, otra para verificar.
 */

/** Una fila de `webhook_events`, con lo justo. NUNCA sale de aquí. */
export interface ReplayEventRow {
  id: string;
  eventName: string | null;
  payload: unknown;
  createdAt: string;
}

export interface ReplayStore {
  /**
   * Eventos recibidos en la ventana, en orden de llegada.
   *
   * TODOS los estados, no solo `processed`. Una fila `failed` con intentos
   * agotados no la recoge el worker —su índice reclamable exige `received` o
   * `processing`— y quedaría muerta; y solaparse con el worker en las demás es
   * inofensivo porque el WAMID hace idempotente cualquier orden de llegada.
   */
  listEventsInWindow(input: { from: string; to: string }): Promise<readonly ReplayEventRow[]>;
  /** ¿Este WAMID ya tiene comprobante? Se consulta antes de tocar nada. */
  hasProof(sourceMessageId: string): Promise<boolean>;
}

export interface ReplayDeps {
  internalToken?: string | null;
  store: ReplayStore;
  /** El MISMO intake de producción. Nunca una variante reducida. */
  capture(message: Parameters<typeof paymentProofCandidate>[0]): Promise<IntakeOutcome>;
}

export interface ReplayRequest {
  from: string;
  to: string;
  dryRun: boolean;
}

/**
 * El informe. SANITIZADO: recuentos y desenlaces, jamás teléfonos, cuerpos,
 * URLs, WAMIDs ni payloads. Mismo criterio que el resto de logs del proyecto.
 */
export interface ReplayReport {
  from: string;
  to: string;
  dryRun: boolean;
  /** Filas de `webhook_events` en la ventana. */
  eventos: number;
  /** Cuántas traían un adjunto que PODRÍA ser un comprobante. */
  conMedia: number;
  /** De esas, cuántas ya tienen fila. */
  yaCapturados: number;
  /**
   * De esas, cuántas NO tienen fila todavía.
   *
   * **Este es el criterio de cierre del cutover.** En seco, antes de rescatar,
   * es la línea base; en seco, después, tiene que ser 0. Se mide con el parser
   * de producción y no con una sonda SQL sobre el `payload`, porque una sonda
   * escrita a mano podría interpretar la forma del payload distinto que el
   * código que decide en caliente — y un criterio que se mide con otra regla
   * que la que aplica no demuestra nada.
   */
  pendientes: number;
  /** Desenlaces del intake, solo en la pasada real. */
  desenlaces: Record<string, number>;
}

export type ReplayResult =
  | { status: 200; body: ReplayReport }
  | { status: 400 | 401; body: { error: string } };

/** Ventana máxima admitida, en milisegundos. */
export const REPLAY_MAX_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Valida la petición. Fail-closed en todo.
 *
 * El tope de ventana no es burocracia: este endpoint puede capturar
 * comprobantes, y una ventana de meses convertiría una herramienta de cutover
 * en un rescate retroactivo masivo que mandaría acuses por pagos de hace
 * semanas. La ventana del corte se mide en minutos.
 */
export function parseReplayRequest(body: unknown): ReplayRequest | { error: string } {
  if (typeof body !== 'object' || body === null) return { error: 'invalid_body' };
  const b = body as Record<string, unknown>;

  if (typeof b.from !== 'string' || typeof b.to !== 'string') return { error: 'invalid_window' };

  const from = Date.parse(b.from);
  const to = Date.parse(b.to);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return { error: 'invalid_window' };
  if (to <= from) return { error: 'invalid_window' };
  if (to - from > REPLAY_MAX_WINDOW_MS) return { error: 'window_too_wide' };

  // `dryRun` DEBE venir explícito. Un default silencioso a `false` haría que un
  // cuerpo mal escrito capturara de verdad cuando se pedía un ensayo.
  if (typeof b.dryRun !== 'boolean') return { error: 'invalid_dry_run' };

  return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), dryRun: b.dryRun };
}

/**
 * Ejecuta el replay.
 *
 * NO toca `webhook_events.status`: esa máquina de estados tiene un solo dueño,
 * el worker de recovery, y este endpoint no compite con él.
 */
export async function handlePaymentProofReplay(
  request: Request,
  deps: ReplayDeps,
): Promise<ReplayResult> {
  const provided = extractBearer(request.headers.get('authorization'));
  if (!deps.internalToken || !safeCompare(provided, deps.internalToken)) {
    return { status: 401, body: { error: 'unauthorized' } };
  }

  let crudo: unknown;
  try {
    crudo = await request.json();
  } catch {
    return { status: 400, body: { error: 'invalid_body' } };
  }

  const parsed = parseReplayRequest(crudo);
  if ('error' in parsed) return { status: 400, body: { error: parsed.error } };

  const eventos = await deps.store.listEventsInWindow({ from: parsed.from, to: parsed.to });

  const informe: ReplayReport = {
    from: parsed.from,
    to: parsed.to,
    dryRun: parsed.dryRun,
    eventos: eventos.length,
    conMedia: 0,
    yaCapturados: 0,
    pendientes: 0,
    desenlaces: {},
  };

  for (const evento of eventos) {
    // El parser de PRODUCCIÓN, no una reimplementación. Que el informe y la
    // captura opinen con el mismo código es lo que hace verificable el criterio.
    const procedencia = parseKapsoProvenance(evento.eventName, evento.payload);
    if (procedencia?.kind !== 'customer_inbound') continue;

    const message = procedencia.message;
    const wamid = message.providerMessageId;
    if (wamid === null) continue;

    // El MISMO predicado puro que usa el intake, y por el mismo motivo: si el
    // informe contara como «pendiente» algo que la captura va a descartar,
    // `pendientes = 0` nunca se alcanzaría y el criterio de cierre sería
    // inalcanzable por construcción.
    const candidato = paymentProofCandidate(message);
    if (candidato === null) continue;
    if (!isPaymentProofMime(candidato.facts.mimeType)) continue;

    informe.conMedia += 1;

    if (await deps.store.hasProof(wamid)) {
      informe.yaCapturados += 1;
      continue;
    }

    informe.pendientes += 1;

    if (parsed.dryRun) continue;

    // La única llamada con efectos de todo el módulo.
    const outcome = await deps.capture(message);
    const clave = outcome.result === 'skipped' ? `skipped:${outcome.reason}` : outcome.result;
    informe.desenlaces[clave] = (informe.desenlaces[clave] ?? 0) + 1;
  }

  return { status: 200, body: informe };
}
