import { deliveryTypeLabel, formatMoney } from '@/lib/dashboard/format';
import {
  deliveryLocationLines,
  formatBoliviaTime,
  singleLine,
  whatsappChatLink,
} from '@/lib/notifications/telegram-format';
import { TELEGRAM_CAPTION_MAX_CHARS } from '@/lib/alerts/telegram';
import type {
  TelegramInlineKeyboard,
  TelegramMediaInput,
  TelegramOutcome,
} from '@/lib/alerts/telegram';
import {
  hasNoticeBudget,
  noticeSendTimeoutMs,
  type InvocationDeadline,
} from './notice-budget';
import type {
  DeliveryType,
  PaymentProofMatchMethod,
  PaymentProofRoutingException,
} from '@/types/database';

/**
 * AVISO AL MOSTRADOR DE UN COMPROBANTE RECIBIDO (Fase 6D.2F.5D.9L.2) — PURO.
 *
 * ── Qué reemplaza, y por qué ────────────────────────────────────────────────
 *
 * En 5D.9L el aviso salía al mandar el QR. Era el momento equivocado: decía que
 * habíamos pedido el pago, no que alguien hubiera pagado. El mostrador no puede
 * hacer nada con lo primero y sí con lo segundo — mirar el comprobante.
 *
 * ── Cuándo se manda ─────────────────────────────────────────────────────────
 *
 * SOLO cuando `markStored` acaba de ganar su CAS: los bytes están en R2 y la
 * fila lo dice. Ese instante ocurre COMO MUCHO UNA VEZ por fila de
 * `payment_proofs`, porque ganar el CAS deja la fila en `stored` y cualquier
 * reentrega del mismo `source_message_id` sale antes por `already_captured`.
 * De ahí sale la idempotencia, sin columna nueva y sin migración.
 *
 * ── Y el duplicado exacto no avisa ─────────────────────────────────────────
 *
 * «Un aviso por fila» no basta: el mismo archivo reenviado trae OTRO WAMID y
 * abre OTRA fila, así que sería un segundo aviso legítimo por el mismo pago. Lo
 * corta `match_method='duplicate'`, que el resolver ya persiste comparando el
 * `media_sha256`. La evidencia sí se guarda —las dos filas existen y las dos se
 * ven en el panel—; lo único que se calla es el aviso.
 *
 * ── Este módulo no puede romper nada ───────────────────────────────────────
 *
 * Construye cadenas y decide booleanos. No conoce Supabase, ni R2, ni Kapso, ni
 * el transporte. Quien llama envuelve el envío para que ni un throw ni un
 * timeout alteren el desenlace de la captura.
 */

// ── QUÉ SABEMOS DEL ARCHIVO CUANDO SE DECIDE ────────────────────────────────

/**
 * Los hechos del intake, tal y como quedaron escritos. Nada se recalcula.
 *
 * NO lleva `orderId`, y no le hace falta: `payment_proofs_attempt_needs_order`
 * (0020) garantiza en la base que `attempt_id is null or order_id is not null`,
 * así que «hay episodio» ya implica «hay pedido». El número del pedido, cuando
 * se quiere imprimir, sale de la lectura del resumen — que es la autoridad y
 * puede diferir de lo que el resolver propuso si la RPC degradó el veredicto.
 */
export interface StaffProofFacts {
  proofId: string;
  /** Ya normalizado a dígitos. */
  customerPhone: string;
  matchMethod: PaymentProofMatchMethod;
  routingException: PaymentProofRoutingException | null;
  attemptId: string | null;
  /** Pago fuera de plazo SIN episodio (`expired_target`). */
  notifyLate: boolean;
  /** Pago fuera de plazo CON episodio (respuesta exacta al QR pasadas 4 h). */
  notifyLateAttempt: boolean;
}

/** Una línea del pedido, con el nombre y el precio congelados al comprarlo. */
export interface StaffProofOrderItem {
  name: string;
  quantity: number;
  subtotal: number;
}

/** Resumen del pedido. `null` cuando no hay pedido o la lectura falló. */
export interface StaffProofOrder {
  orderNumber: string;
  customerName: string | null;
  deliveryType: DeliveryType;
  deliveryAmount: number;
  totalAmount: number;
  /**
   * Punto de entrega registrado en el pedido, tal cual está guardado. Llega en
   * el MISMO embed que el resto del resumen, así que la línea de ubicación no
   * cuesta ninguna consulta extra ni una segunda medición de distancia.
   */
  deliveryLatitude: number | null;
  deliveryLongitude: number | null;
  /**
   * Las líneas del pedido. OBLIGATORIO y posiblemente vacío, no opcional: quien
   * lee el resumen siempre sabe si hay productos o no, y un campo que se puede
   * omitir invita a olvidarlo en un origen nuevo y a que el aviso vuelva a salir
   * mudo sin que nada falle.
   */
  items: readonly StaffProofOrderItem[];
}

/** El archivo que se acaba de guardar, con sus bytes YA en memoria. */
export interface StaffProofFile {
  bytes: Uint8Array;
  /** El MIME REAL con el que se aceptó la descarga, no el declarado. */
  mimeType: string;
}

// ── A QUIÉN SE AVISA ────────────────────────────────────────────────────────

/**
 * ¿Este comprobante genera aviso?
 *
 * Se comprueba aparte de la redacción para que la regla sea legible y testeable
 * por sí sola. Un `duplicate` es el ÚNICO desenlace capturado que se calla: ya
 * se avisó del archivo original, byte a byte el mismo.
 */
export function shouldNotifyStaff(facts: Pick<StaffProofFacts, 'matchMethod'>): boolean {
  return facts.matchMethod !== 'duplicate';
}

export type StaffNoticeKind = 'associated' | 'manual_review';

/**
 * ¿Aviso normal o de revisión manual?
 *
 * Normal exige las cuatro cosas a la vez: hay episodio, no hay excepción, no es
 * tardío por ninguna de las dos vías, y hay pedido. Cualquier otra combinación
 * es una tarea que alguien tiene que mirar, y llamarla «recibido» sin más la
 * escondería en la bandeja de lo rutinario.
 */
export function staffNoticeKind(facts: StaffProofFacts): StaffNoticeKind {
  if (facts.routingException !== null) return 'manual_review';
  if (facts.notifyLate || facts.notifyLateAttempt) return 'manual_review';
  // Y con esto ya hay pedido: lo garantiza `payment_proofs_attempt_needs_order`.
  if (facts.attemptId === null) return 'manual_review';
  return 'associated';
}

/**
 * MOTIVOS, cerrados y en español.
 *
 * Un mapa y no una plantilla generada: el motivo es lo primero que lee quien
 * atiende, y tiene que decir siempre lo mismo para el mismo hecho. Nada de esto
 * lo redacta un modelo — el dominio sale entero de la constraint de 0020.
 */
export const STAFF_NOTICE_REASONS: Readonly<Record<PaymentProofRoutingException, string>> =
  Object.freeze({
    signal_conflict: 'Señales contradictorias sobre a qué pedido pertenece',
    expired_target: 'El plazo de pago del pedido ya había vencido',
    payment_already_accepted: 'El pedido ya tiene un pago aceptado',
    closed_order: 'El pedido ya está cerrado (cancelado o entregado)',
  });

/** Motivos que no vienen de una excepción de routing sino de la adjudicación. */
const REASON_AMBIGUOUS = 'Varios pedidos posibles: no se pudo elegir';
const REASON_UNRESOLVED = 'No se pudo determinar el pedido';
const REASON_LATE_ATTEMPT = 'El pago llegó fuera del plazo previsto';
const REASON_UNKNOWN = 'Requiere revisión';

/**
 * Por qué este comprobante necesita una persona.
 *
 * El orden NO es cosmético: una excepción de routing es un hecho de la base
 * —está en la fila, con su CHECK— y gana a cualquier inferencia sobre
 * `match_method`. Lo tardío va después porque una excepción ya explica el caso
 * con más precisión que «llegó tarde».
 */
export function staffNoticeReason(facts: StaffProofFacts): string {
  if (facts.routingException !== null) return STAFF_NOTICE_REASONS[facts.routingException];
  if (facts.notifyLate || facts.notifyLateAttempt) return REASON_LATE_ATTEMPT;
  if (facts.matchMethod === 'ambiguous') return REASON_AMBIGUOUS;
  if (facts.matchMethod === 'unresolved') return REASON_UNRESOLVED;
  return REASON_UNKNOWN;
}

// ── EL TEXTO ────────────────────────────────────────────────────────────────

/** Nombre del cliente, o el marcador neutro. La línea nunca desaparece. */
function nombre(value: string | null): string {
  const limpio = unaLinea(value ?? '', 60);
  return limpio === '' ? '—' : limpio;
}

/**
 * Redacta el aviso. NUNCA lanza.
 *
 * `now` es el reloj OPERATIVO —cuándo se avisa— y por eso entra como parámetro:
 * el módulo no consulta el reloj por su cuenta y las pruebas fijan la hora.
 *
 * `order` puede ser `null` aunque `facts.orderId` no lo sea: la lectura del
 * resumen es best-effort y su fallo NO puede callar el aviso. Cuando falta, el
 * mensaje degrada al formato de revisión manual, que es el honesto — sabemos
 * que hay pago y no sabemos decir de qué pedido.
 */
/**
 * Cuántas líneas de producto entran en el aviso.
 *
 * El carrito admite hasta 20 líneas (`create_order_web_v3`), y 20 líneas de
 * producto no caben en un caption de 1024 junto con el resto. `fitCaption` es la
 * red de seguridad, pero recorta por el FINAL del detalle: sin este tope se
 * llevaría por delante «Total», «Estado» y «Hora» para dejar sitio a los
 * productos, que es justo la información que el mostrador no puede perder.
 *
 * Con 10 líneas el peor caso ronda los 900 caracteres y la red nunca se activa.
 */
export const STAFF_NOTICE_MAX_ITEM_LINES = 10;

/** Tope del nombre de un producto dentro del aviso. */
const ITEM_NAME_MAX_CHARS = 40;

/**
 * Controles que se sustituyen por UN ESPACIO.
 *
 * C0 (U+0000–U+001F) y C1 más DEL (U+007F–U+009F), y los separadores de línea y
 * de párrafo de Unicode (U+2028, U+2029). Estos dos últimos son los que más
 * importan aquí: `\r`, `\n` y `\t` ya los recogía `singleLine`, pero U+2028
 * también corta línea en buena parte de los renderizadores —Telegram incluido—
 * y se colaba entero, así que un nombre podía añadir una línea al caption y
 * descuadrar el aviso.
 *
 * Van a espacio y no a nada para que dos palabras pegadas por un control no
 * queden fundidas en una sola.
 */
const CONTROLES_A_ESPACIO = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g;

/**
 * Marcas invisibles que se ELIMINAN.
 *
 * Bidireccionales (U+200E, U+200F, U+202A–U+202E, U+2066–U+2069): U+202E es un
 * «right-to-left override» y no ocupa sitio, pero invierte visualmente todo lo
 * que va detrás. En una línea de producto eso permitiría que un nombre se
 * leyera como otra cosa.
 *
 * Y dos anchos-cero sin uso legítimo aquí: U+200B (espacio de ancho cero) y
 * U+FEFF (BOM), que sirven para colar caracteres que nadie ve.
 *
 * NO se tocan U+200C ni U+200D: el segundo es el «zero-width joiner» que une
 * las secuencias de emoji (👨‍👩‍👧 es exactamente eso), y quitarlo partiría el
 * emoji en varios. Tampoco se toca U+FE0F, que decide su presentación gráfica.
 * Letras, acentos, ñ, signos y emojis pasan intactos.
 */
const INVISIBLES_A_NADA = /[\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

/**
 * Una línea de texto, ya limpia de todo lo que pueda alterar el caption.
 *
 * Primero se neutralizan los controles y las marcas invisibles; después
 * `singleLine` hace lo suyo —colapsar espacios, recortar y truncar—, así que la
 * longitud máxima se sigue respetando exactamente igual que antes.
 *
 * El resultado es SIEMPRE una sola línea. No hace falta escapar Markdown: el
 * transporte no manda `parse_mode` y para Telegram esto es literal.
 */
export function unaLinea(value: string, maxLength: number): string {
  const sinControles = value
    .replace(CONTROLES_A_ESPACIO, ' ')
    .replace(INVISIBLES_A_NADA, '');
  return singleLine(sinControles, maxLength);
}

/**
 * Orden determinístico e independiente del que devuelva la base: por nombre,
 * luego cantidad, luego subtotal. Mismo criterio que el resumen de WhatsApp
 * (`notify-text.ts`), así que los dos mensajes del mismo pedido listan igual.
 */
function ordenarItems(items: readonly StaffProofOrderItem[]): StaffProofOrderItem[] {
  return [...items].sort((a, b) => {
    if (a.name < b.name) return -1;
    if (a.name > b.name) return 1;
    if (a.quantity !== b.quantity) return a.quantity - b.quantity;
    return a.subtotal - b.subtotal;
  });
}

/**
 * El bloque «Productos:», o NADA si no hay líneas.
 *
 * Devolver `[]` y no un «Productos: (ninguno)» es deliberado: un pedido sin
 * líneas legibles es un caso raro, y anunciarlo en el aviso no le sirve de nada
 * a quien está mirando un comprobante. El resto del mensaje sale intacto.
 *
 * Los nombres pasan por `unaLinea`: son texto que escribió una persona y un
 * salto de línea ahí desalinearía el mensaje entero. No hace falta escapar
 * Markdown porque el transporte NO manda `parse_mode` — para Telegram esto es
 * literal.
 */
export function itemLines(items: readonly StaffProofOrderItem[]): string[] {
  if (items.length === 0) return [];

  const ordenados = ordenarItems(items);
  const visibles = ordenados.slice(0, STAFF_NOTICE_MAX_ITEM_LINES);
  const ocultos = ordenados.length - visibles.length;

  const lineas = [
    'Productos:',
    ...visibles.map(
      (it) =>
        `• ${it.quantity} × ${unaLinea(it.name, ITEM_NAME_MAX_CHARS)} — ${formatMoney(it.subtotal)}`,
    ),
  ];

  if (ocultos > 0) {
    lineas.push(`• … y ${ocultos} producto${ocultos === 1 ? '' : 's'} más`);
  }

  return lineas;
}

/**
 * Antepone una línea en blanco a un bloque, o devuelve `[]` si el bloque lo
 * está. Así un bloque omitido no deja un hueco doble en el aviso.
 */
function conSeparador(bloque: readonly string[]): string[] {
  return bloque.length === 0 ? [] : ['', ...bloque, ''];
}

export function buildStaffProofMessage(
  facts: StaffProofFacts,
  order: StaffProofOrder | null,
  now: number,
): string {
  const enlace = whatsappChatLink(facts.customerPhone);
  const hora = `Hora: ${formatBoliviaTime(now)}`;

  const lineas: string[] =
    staffNoticeKind(facts) === 'associated' && order !== null
      ? [
          '🧾 Comprobante recibido',
          '',
          `Pedido: ${unaLinea(order.orderNumber, 40)}`,
          `Cliente: ${nombre(order.customerName)}`,
          `Modalidad: ${deliveryTypeLabel(order.deliveryType)}`,
          // El detalle va ANTES del dinero, como en un recibo: primero qué se
          // pidió, después cuánto suma. Si no hay líneas legibles, no aparece
          // nada y el aviso sale igual de completo en todo lo demás.
          ...itemLines(order.items),
          // El envío solo se nombra cuando lo hay. En un pedido para recoger,
          // «Envío: Bs 0,00» es ruido que hay que leer para descartar.
          ...(order.deliveryType === 'delivery'
            ? [`Envío: ${formatMoney(order.deliveryAmount)}`]
            : []),
          `Total: ${formatMoney(order.totalAmount)}`,
          // Dónde hay que llevarlo. Solo en delivery y solo si las coordenadas
          // guardadas son fiables; el bloque se omite entero en cualquier otro
          // caso y el aviso sale igual. Son las MISMAS coordenadas del pedido:
          // ni se vuelve a medir la distancia ni se geocodifica nada.
          ...conSeparador(
            deliveryLocationLines({
              deliveryType: order.deliveryType,
              latitude: order.deliveryLatitude,
              longitude: order.deliveryLongitude,
            }),
          ),
          'Estado: Pendiente de revisión',
          hora,
        ]
      : [
          '⚠️ Comprobante para revisión manual',
          '',
          `Motivo: ${staffNoticeReason(facts)}`,
          `Pedido: ${order !== null ? unaLinea(order.orderNumber, 40) : 'Sin pedido asociado'}`,
          ...(order?.customerName ? [`Cliente: ${nombre(order.customerName)}`] : []),
          hora,
        ];

  if (enlace !== null) lineas.push('', `💬 Abrir chat: ${enlace}`);

  return fitCaption(lineas);
}

/**
 * Ajusta el mensaje al tope de `caption` de Telegram (1024), de forma
 * DETERMINISTA y sin romper nada.
 *
 * Cortar por el final sería lo obvio y lo peor: el enlace al chat es la última
 * línea y es lo único accionable del aviso. Un `wa.me` truncado no da error —
 * abre una conversación con otro número o con ninguno.
 *
 * Así que se sacrifica por el MEDIO: se conservan la cabecera y el enlace, y se
 * van soltando líneas de detalle desde la última hacia arriba, dejando una
 * marca de que falta algo. Con los mensajes reales (~200 caracteres) esto no se
 * activa nunca; existe para que un nombre patológico no pueda romper el aviso.
 */
export function fitCaption(lines: readonly string[], max = TELEGRAM_CAPTION_MAX_CHARS): string {
  const unido = lines.join('\n');
  if (unido.length <= max) return unido;

  const cabecera = lines[0] ?? '';
  // El enlace, si existe, es la última línea no vacía.
  const ultima = [...lines].reverse().find((l) => l !== '') ?? '';
  const enlace = ultima.startsWith('💬') ? ultima : '';

  const detalle = lines.slice(1, enlace === '' ? lines.length : lines.lastIndexOf(enlace));
  const cola = enlace === '' ? [] : ['', enlace];
  const marca = '…';

  const recortado = [...detalle];
  for (;;) {
    const intento = [cabecera, ...recortado, marca, ...cola].join('\n');
    if (intento.length <= max || recortado.length === 0) {
      // Último recurso: ni cabecera y enlace caben. Se corta duro por el final,
      // que a esas alturas ya no puede llevarse por delante ningún enlace.
      return intento.length <= max ? intento : intento.slice(0, max);
    }
    recortado.pop();
  }
}

// ── CÓMO SE MANDA EL ARCHIVO ────────────────────────────────────────────────

export type StaffNoticeMedia = 'photo' | 'document';

/**
 * ¿`sendPhoto` o `sendDocument`?
 *
 * JPEG, PNG y WEBP como foto: Telegram las muestra en línea y el mostrador ve
 * el comprobante sin abrir nada.
 *
 * PDF y GIF como documento. El PDF es evidente; el GIF va aquí porque Telegram
 * trata un GIF enviado como foto de forma impredecible —lo convierte en
 * animación o lo rechaza— y un comprobante tiene que llegar tal cual llegó.
 */
export function staffNoticeMedia(mimeType: string): StaffNoticeMedia | null {
  switch (mimeType) {
    case 'image/jpeg':
    case 'image/png':
    case 'image/webp':
      return 'photo';
    case 'application/pdf':
    case 'image/gif':
      return 'document';
    default:
      return null;
  }
}

/** Extensión para el nombre con el que el archivo llega a Telegram. */
const MEDIA_EXTENSIONS: Readonly<Record<string, string>> = Object.freeze({
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'application/pdf': 'pdf',
});

/**
 * Nombre del archivo en Telegram.
 *
 * NO se reutiliza `media_filename`: lo eligió el cliente, puede traer datos
 * suyos y puede traer cualquier cosa. Se construye desde el `proofId`, que es
 * nuestro, no identifica a nadie por sí solo, y además es lo que permite buscar
 * el comprobante en el panel desde el propio chat.
 */
export function staffNoticeFilename(proofId: string, mimeType: string): string {
  const ext = MEDIA_EXTENSIONS[mimeType] ?? 'bin';
  return `comprobante-${proofId}.${ext}`;
}

/** Lo que se dice cuando el archivo no pudo adjuntarse. */
export const STAFF_NOTICE_NO_FILE = 'Archivo no adjuntable — verlo en el panel';

// ── LA CADENA DE ENVÍO ──────────────────────────────────────────────────────

/**
 * Lo mínimo que la cadena necesita del transporte. Estructural a propósito: así
 * esta lógica se prueba sin red, sin `FormData` y sin credenciales.
 */
export interface StaffNoticeSender {
  /**
   * El teclado va de TERCERO y opcional, igual que en el transporte real. Sin
   * él la petición es la de siempre, byte a byte.
   */
  sendText(
    text: string,
    timeoutMs: number,
    replyMarkup?: TelegramInlineKeyboard,
  ): Promise<TelegramOutcome>;
  sendPhoto(input: TelegramMediaInput, timeoutMs: number): Promise<TelegramOutcome>;
  sendDocument(input: TelegramMediaInput, timeoutMs: number): Promise<TelegramOutcome>;
}

/**
 * Desenlace del aviso, incluido el que no existe en Telegram: `skipped`.
 *
 * Se declara aquí y no se añade a `TelegramOutcome` a propósito. «No había
 * presupuesto» no es una respuesta del transporte —no hubo petición— y meterlo
 * en la unión del transporte obligaría a las alertas técnicas (0007) a
 * contemplar un caso que en su camino no puede darse.
 */
export type StaffNoticeOutcome = TelegramOutcome | { kind: 'skipped'; code: 'no_budget' };

export interface StaffNoticeDelivery {
  /** Por dónde salió el ÚLTIMO intento, o `skipped` si no se intentó nada. */
  via: StaffNoticeMedia | 'text' | 'skipped';
  outcome: StaffNoticeOutcome;
  /** Llamadas REALES al transporte. Nunca más de 3, y 0 si no hubo presupuesto. */
  attempts: number;
}

/**
 * Manda el aviso, degradando solo cuando es SEGURO degradar.
 *
 *   sin bytes utilizables    → texto
 *   sendPhoto  → permanent   → sendDocument
 *   sendDocument → permanent → texto
 *   cualquier otro desenlace → SE PARA
 *
 * La última regla es la que gobierna el diseño. `permanent` es un 4xx: Telegram
 * contestó, y contestó que no. Sabemos que el mensaje NO llegó, así que
 * reintentar por otra vía no puede duplicar nada.
 *
 * `transient`, `rate_limited` e `invalid` son todos lo mismo para este propósito
 * —no sabemos si llegó—. Un timeout es el caso claro: la subida pudo completarse
 * y la respuesta perderse. Mandar entonces un texto «por si acaso» convertiría
 * una incertidumbre en un duplicado seguro, y el mostrador dejaría de poder
 * contar un mensaje por comprobante.
 *
 * Perder un aviso es recuperable: el comprobante está en el panel. Duplicarlo
 * hace dudar de todos los demás.
 *
 * ── Y el tiempo se revalida antes de CADA POST (5D.9L.2) ───────────────────
 *
 * `deadline` no se consulta una vez al entrar: se consulta delante de cada
 * llamada al transporte. La cadena puede degradar hasta tres veces, y el
 * tiempo que gastó el primer intento es exactamente el que ya no tiene el
 * segundo. Cuando no queda, se para sin enviar — que es la misma decisión que
 * ya se toma ante un desenlace desconocido, por el mismo motivo.
 *
 * ── El teclado, cuando lo hay (6D.3.D) ─────────────────────────────────────
 *
 * `replyMarkup` llega YA CONSTRUIDO y firmado desde el cableado, porque firmar
 * exige un secreto y este módulo no lee entorno. Aquí es un dato opaco: se
 * adjunta y se propaga por los tres intentos SIN reconstruirlo, así que los
 * botones del texto de respaldo son literalmente los mismos objetos que los de
 * la foto que Telegram rechazó.
 *
 * Ausente ⇒ ni una clave nueva en la petición.
 */
export async function deliverStaffNotice(
  sender: StaffNoticeSender,
  text: string,
  file: StaffProofFile | null,
  proofId: string,
  deadline: InvocationDeadline,
  replyMarkup?: TelegramInlineKeyboard,
): Promise<StaffNoticeDelivery> {
  const sinPresupuesto = (attempts: number): StaffNoticeDelivery => ({
    via: 'skipped',
    outcome: { kind: 'skipped', code: 'no_budget' },
    attempts,
  });

  const medio = file === null ? null : staffNoticeMedia(file.mimeType);

  if (file === null || medio === null) {
    const techo = noticeSendTimeoutMs(deadline);
    if (techo === null) return sinPresupuesto(0);
    const outcome = await sender.sendText(
      `${text}\n\n${STAFF_NOTICE_NO_FILE}`,
      techo,
      replyMarkup,
    );
    return { via: 'text', outcome, attempts: 1 };
  }

  // El teclado entra en el MISMO objeto que el archivo, y por eso viaja solo de
  // `sendPhoto` a `sendDocument`: nadie tiene que acordarse de volver a pasarlo
  // en el salto, y «acordarse» es exactamente como se pierden los botones.
  //
  // Sin teclado la clave NO existe, no vale `undefined`: el transporte mira
  // `!== undefined` y así el `FormData` queda idéntico al de antes de esta fase.
  const adjunto: TelegramMediaInput = {
    caption: text,
    bytes: file.bytes,
    filename: staffNoticeFilename(proofId, file.mimeType),
    mimeType: file.mimeType,
    ...(replyMarkup !== undefined ? { replyMarkup } : {}),
  };

  // El FormData y la copia de los bytes los hace el transporte, así que la
  // puerta va ANTES de entrar en él: sin presupuesto no se copian 8 MB.
  const primero = noticeSendTimeoutMs(deadline);
  if (primero === null) return sinPresupuesto(0);

  let attempts = 1;
  let outcome: StaffNoticeOutcome =
    medio === 'photo'
      ? await sender.sendPhoto(adjunto, primero)
      : await sender.sendDocument(adjunto, primero);
  if (outcome.kind !== 'permanent') return { via: medio, outcome, attempts };

  // Rechazo permanente y verificado de ESE formato por ESA vía: el archivo no
  // llegó. Un documento acepta lo que una foto rechaza.
  if (medio === 'photo') {
    const segundo = noticeSendTimeoutMs(deadline);
    if (segundo === null) return sinPresupuesto(attempts);
    attempts += 1;
    outcome = await sender.sendDocument(adjunto, segundo);
    if (outcome.kind !== 'permanent') return { via: 'document', outcome, attempts };
  }

  // Telegram no quiere el archivo por ninguna vía. El aviso sale igual: lo que
  // el mostrador necesita saber es que hay un pago que mirar.
  const ultimo = noticeSendTimeoutMs(deadline);
  if (ultimo === null) return sinPresupuesto(attempts);
  attempts += 1;
  outcome = await sender.sendText(`${text}\n\n${STAFF_NOTICE_NO_FILE}`, ultimo, replyMarkup);
  return { via: 'text', outcome, attempts };
}

// ── EL PUERTO ───────────────────────────────────────────────────────────────

export interface StaffProofNoticeInput {
  facts: StaffProofFacts;
  /** `null` si el archivo no está disponible: se avisa igual, sin adjunto. */
  file: StaffProofFile | null;
  /**
   * Deadline ABSOLUTO de la invocación (5D.9L.2). OBLIGATORIO.
   *
   * Sin él el aviso no tendría con qué medirse, y un aviso que no se mide es
   * el que empuja la invocación más allá de `maxDuration`. Se exige por tipo
   * justamente para que no pueda olvidarse en un cableado nuevo.
   */
  deadline: InvocationDeadline;
}

/**
 * El puerto que consume el intake.
 *
 * `notify` NUNCA lanza y no devuelve nada: el resultado del aviso no puede
 * influir en el de la captura, así que no se le da a quien llama ninguna forma
 * de ramificar sobre él.
 */
export interface StaffProofNoticePort {
  notify(input: StaffProofNoticeInput): Promise<void>;
}

/**
 * Envuelve el aviso para que sea IMPOSIBLE que altere la captura.
 *
 * Cuando esto se ejecuta, los bytes están en R2 y la fila está cerrada. Un
 * fallo aquí solo significa que el mostrador no recibió el empujón; el
 * comprobante se ve igual en el panel.
 *
 * Se hace `await` a propósito, en vez de dejarlo suelto: quien llama corre
 * dentro de `after()`, y una promesa sin esperar puede morir cuando la función
 * serverless termina.
 *
 * ── La puerta del presupuesto va AQUÍ (5D.9L.2) ────────────────────────────
 *
 * Antes del puerto, y por tanto antes de todo trabajo exclusivo del aviso: la
 * lectura del resumen, la redacción, el FormData y el POST cuelgan todos de
 * `port.notify`. Un `false` en esta línea es lo que hace que el coste añadido
 * por esta fase sea CERO milisegundos cuando la captura ya se comió la
 * invocación.
 *
 * La puerta NO cambia nada de lo que ya está decidido: el comprobante está
 * capturado, la fila está `stored` y el panel lo muestra. Lo único que se
 * pierde es el empujón al mostrador.
 */
export async function notifyStaffProofSafely(
  port: StaffProofNoticePort | undefined,
  input: StaffProofNoticeInput,
): Promise<void> {
  if (port === undefined) return;
  if (!shouldNotifyStaff(input.facts)) return;
  if (!hasNoticeBudget(input.deadline)) return;
  try {
    await port.notify(input);
  } catch {
    // Silencio deliberado y sin `error.message`: podría traer detalle del
    // cliente HTTP o del archivo. El puerto real ya no lanza; esto es el
    // cinturón.
  }
}
