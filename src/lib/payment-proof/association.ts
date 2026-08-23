import type { OrderStatus, PaymentMethod } from '@/types/database';

/**
 * ASOCIACIÓN DE UN COMPROBANTE CON UN PEDIDO — módulo PURO (Fase 6D.2F.5D.4).
 *
 * Decide a qué pedido pertenece un comprobante que acaba de llegar. No consulta
 * nada, no escribe nada, no descarga nada: recibe los datos ya reunidos y
 * devuelve un veredicto. Los efectos empiezan en 5D.5.
 *
 * ── DETERMINÍSTICO, y esa es toda la idea ───────────────────────────────────
 *
 * Aquí no hay IA, ni keywords, ni parecido de montos, ni «el más reciente».
 * Cada decisión sale de una igualdad exacta o de un conjunto contado. Un
 * comprobante decide si alguien cobra o no cobra, y esa clase de decisión no se
 * delega a algo que pueda estar convencido de una respuesta equivocada.
 *
 * Cuando la evidencia no alcanza para señalar UN pedido, el resultado dice que
 * no alcanza —`ambiguous`— y la persona decide. Adivinar aquí no es un atajo:
 * es cobrarle a alguien el pedido de otro.
 *
 * ── Dos niveles, y solo se baja al segundo si el primero no responde ────────
 *
 *   NIVEL 1  reply_to_qr            el cliente RESPONDIÓ al mensaje del QR.
 *                                   `context.id` == `external_message_id`.
 *                                   Es un JOIN exacto, no una heurística.
 *
 *   NIVEL 2  candidatos estructurales  no hubo respuesta explícita: se buscan
 *                                   pedidos que estructuralmente podrían estar
 *                                   esperando este pago.
 *
 * ── Por qué una respuesta exacta al QR NO caduca ────────────────────────────
 *
 * El nivel 1 NO filtra por antigüedad, ni por estado del pedido, ni por si ya
 * hay otro comprobante aceptado. Es deliberado y es lo contrario de un descuido.
 *
 * Responder explícitamente al QR de un pedido es una afirmación del cliente
 * sobre QUÉ está pagando, y justamente los casos que un filtro descartaría son
 * los que más falta hace ver:
 *
 *   · pagó tarde, dos días después     → el filtro de 24 h lo tiraría
 *   · pagó un pedido ya entregado      → el filtro de estado lo tiraría
 *   · pagó uno cancelado               → idem, y probablemente hay que devolverle
 *   · pagó dos veces el mismo pedido   → el filtro de «ya aceptado» lo tiraría
 *
 * Los cuatro son problemas reales de dinero que alguien tiene que mirar. Un
 * filtro que los esconda no los resuelve: hace que el comprobante desaparezca.
 * Por eso el nivel 1 asocia y deja que la revisión humana decida qué hacer.
 *
 * El nivel 2 sí filtra, y también es correcto: ahí no hay ninguna afirmación del
 * cliente, solo una coincidencia estructural, y una coincidencia con un pedido
 * cancelado de hace tres días no es evidencia de nada.
 */

/**
 * Lo que este resolver puede concluir: los tres `match_method` AUTOMÁTICOS de
 * 0017 más el caso en el que no se crea ninguna fila.
 *
 * NO se deriva de `PaymentProofMatchMethod`. Desde 0019 ese dominio incluye
 * también `manual`, que nace de una decisión humana en el panel y que este
 * módulo no puede producir jamás. Escribirlo como `PaymentProofMatchMethod |
 * 'no_match'` haría que el tipo admitiera un valor imposible en cuanto alguien
 * ampliara el dominio de la base — que es exactamente lo que acaba de pasar.
 */
export type AssociationMatch =
  | 'reply_to_qr'
  | 'single_open_qr_order'
  | 'ambiguous'
  | 'no_match';

/**
 * VENTANA DEL NIVEL 2. Vive en TypeScript y NO como CHECK de la base.
 *
 * Un CHECK convertiría el veredicto en un dato inmutable: las filas ya escritas
 * quedarían juzgadas para siempre con la ventana vigente el día que se
 * insertaron, y cambiar el número exigiría una migración. Aquí es una decisión
 * de política, se cambia en un commit, y las filas antiguas conservan lo que se
 * decidió entonces —que es lo correcto: `match_method` registra qué se concluyó,
 * no qué se concluiría hoy.
 *
 * 24 horas porque es lo que dura un pedido en la práctica: quien va a pagar por
 * QR lo hace en minutos, y más allá de un día la coincidencia estructural deja
 * de ser evidencia. Un pago más tardío que ese sigue pudiendo asociarse: por el
 * NIVEL 1, que no caduca.
 */
export const QR_MATCH_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Cuánto se admite que la confirmación esté fechada EN EL FUTURO respecto al
 * comprobante.
 *
 * Una edad negativa significa que el QR consta enviado DESPUÉS de que llegara el
 * pago, lo cual no puede pasar. En la práctica pasa igualmente, por desfase de
 * relojes: `sent_at` lo pone Postgres con su reloj, y `receivedAt` viene del
 * instante del mensaje, que nace en el proveedor. Son dos máquinas distintas.
 *
 * Se tolera un desfase pequeño porque las dos direcciones del error no cuestan
 * lo mismo: un candidato de más va a revisión humana, uno de menos hace que el
 * archivo NO SE CAPTURE. Ante un desfase de segundos, que lo mire una persona.
 *
 * Pero la tolerancia tiene que estar ACOTADA. Sin este límite, «edad negativa»
 * incluiría una confirmación fechada dentro de un año, y eso ya no es desfase:
 * es un dato corrupto, y tratarlo como candidato sería asociar un comprobante a
 * un pedido cuyo QR, según la base, todavía no se ha enviado.
 *
 * Cinco minutos: dos órdenes de magnitud por encima del desfase que puede tener
 * un reloj sincronizado por NTP, y dos órdenes de magnitud por debajo de la
 * ventana de 24 h, así que no la desdibuja.
 */
export const QR_MATCH_FUTURE_SKEW_MS = 5 * 60 * 1000;

/** Estados en los que un pedido ya no espera un pago por coincidencia estructural. */
export const CLOSED_ORDER_STATUSES: readonly OrderStatus[] = ['cancelled', 'delivered'];

/**
 * Un pedido, con lo justo para juzgarlo. Lo reúne el repositorio (5D.5); este
 * módulo no sabe de dónde salió.
 *
 * ── CONTRATO QUE EL REPOSITORIO TIENE QUE CUMPLIR ───────────────────────────
 *
 * Este resolver es puro: no puede comprobar de dónde salieron sus datos, así que
 * su corrección depende entera de que la consulta traiga LA FILA CORRECTA. Los
 * dos campos de confirmación tienen que venir, sin excepción, de:
 *
 *     order_notifications
 *       WHERE notification_type = 'confirmation'
 *         AND status            = 'sent'
 *         AND sent_at IS NOT NULL
 *
 * NO vale una notificación cualquiera, ni `pending`, ni `failed`, ni
 * `send_unknown`, ni `location_request`. Si se colara otra fila, `reply_to_qr`
 * podría casar contra el WAMID de un mensaje que no es el del QR, y la ventana
 * estructural se mediría desde un instante que no es el del envío.
 *
 * El CHECK de 0004 ayuda —`status='sent'` obliga a que los dos campos existan—
 * pero solo garantiza la COHERENCIA de la fila, no que se haya elegido la fila
 * que toca. Eso es responsabilidad de la consulta.
 *
 * ── COMO MUCHO UN OrderCandidate POR orderId ────────────────────────────────
 *
 * `candidateCount` es el número de filas que pasan el filtro. Un `orderId`
 * repetido lo inflaría y convertiría un `single_open_qr_order` en `ambiguous`,
 * mandando a la bandeja de sin asignar un comprobante que estaba resuelto.
 *
 * Aquí NO se deduplica. Un `Set` dentro de este módulo taparía un JOIN mal hecho
 * en el repositorio y lo volvería invisible justo donde más caro sale. Si la
 * consulta produce duplicados, es un bug de la consulta y tiene que verse.
 */
export interface OrderCandidate {
  orderId: string;
  /** Ya normalizado a dígitos, igual que `customerPhone` de la entrada. */
  customerPhone: string;
  paymentMethod: PaymentMethod;
  status: OrderStatus;
  /**
   * WAMID del mensaje de confirmación —el que lleva el QR—, o `null`.
   *
   * En 0004, `status='sent'` obliga por CHECK a que este campo Y `sent_at` no
   * sean nulos, así que «se envió de verdad» y «tenemos su WAMID» son el mismo
   * hecho. Por eso no hay una tercera comprobación de `status`: sería preguntar
   * dos veces lo mismo.
   */
  confirmationExternalMessageId: string | null;
  /** Cuándo se envió la confirmación. `null` = no se envió. */
  confirmationSentAt: Date | null;
  /**
   * ¿Este pedido ya tiene un comprobante ACEPTADO por una persona?
   *
   * Solo pesa en el nivel 2. Un pago duplicado señalado explícitamente por el
   * cliente tiene que verse, no esconderse.
   */
  hasAcceptedProof: boolean;
}

export interface AssociationInput {
  /** Teléfono de quien mandó el comprobante, ya normalizado a dígitos. */
  customerPhone: string;
  /** `message.context.id` del mensaje del comprobante, o `null`. */
  contextMessageId: string | null;
  /**
   * Instante en que llegó el comprobante, según el PROVEEDOR.
   *
   * Es tiempo de EVENTO, no de proceso: por eso el mismo webhook procesado al
   * instante, a los 90 s por recovery o diez minutos después por una incidencia
   * produce el mismo veredicto. Nunca se sustituye por el reloj del servidor.
   *
   * `null` cuando el proveedor no mandó un instante interpretable. Entonces NO
   * hay referencia temporal fiable y el nivel 2 no se evalúa — ver
   * `resolveAssociation`.
   */
  receivedAt: Date | null;
  /**
   * Pedidos que el repositorio trajo para este teléfono. Sin duplicados: el
   * conteo de `ambiguous` es el número de filas, y una repetida inflaría el
   * resultado.
   */
  orders: readonly OrderCandidate[];
}

export type AssociationResult =
  /** Respuesta exacta al QR. El vínculo más fuerte que existe. */
  | { match: 'reply_to_qr'; orderId: string; candidateCount: number }
  /** Un único pedido estructuralmente compatible. */
  | { match: 'single_open_qr_order'; orderId: string; candidateCount: number }
  /** Varios compatibles. NO se elige: decide una persona. */
  | { match: 'ambiguous'; orderId: null; candidateCount: number }
  /** Ninguno. No se crea fila y no se captura el archivo. */
  | { match: 'no_match'; orderId: null; candidateCount: 0 };

/** ¿Este pedido pudo haber emitido el QR al que se está respondiendo? */
function esRespuestaAlQr(order: OrderCandidate, input: AssociationInput): boolean {
  return (
    order.confirmationExternalMessageId !== null &&
    // Igualdad EXACTA de cadenas. Nunca `includes`, nunca prefijo, nunca
    // normalización: un WAMID es un identificador opaco y parecerse no cuenta.
    order.confirmationExternalMessageId === input.contextMessageId &&
    order.customerPhone === input.customerPhone &&
    order.paymentMethod === 'qr'
  );
}

/** ¿Podría este pedido estar esperando este pago, sin que nadie lo haya dicho? */
function esCandidatoEstructural(order: OrderCandidate, input: AssociationInput): boolean {
  if (order.paymentMethod !== 'qr') return false;
  if (order.customerPhone !== input.customerPhone) return false;
  // Sin `sent_at` no se envió la confirmación, así que no hay ningún QR que el
  // cliente pudiera haber pagado.
  if (order.confirmationSentAt === null) return false;
  if (order.hasAcceptedProof) return false;
  if (CLOSED_ORDER_STATUSES.includes(order.status)) return false;
  // Sin instante del proveedor no hay ventana que medir. `resolveAssociation` ya
  // corta antes; esto es la guarda del propio predicado.
  if (input.receivedAt === null) return false;

  const edadMs = input.receivedAt.getTime() - order.confirmationSentAt.getTime();
  if (!Number.isFinite(edadMs)) return false;

  // La ventana está acotada POR LOS DOS LADOS, y los dos límites son inclusivos:
  //
  //   −5 min ─────────── 0 ─────────────────────────────────── 24 h
  //   desfase de relojes    el pago llegó después del QR     el pedido caducó
  //
  // Por arriba caduca la coincidencia estructural. Por abajo se tolera un
  // desfase pequeño, pero solo pequeño: una confirmación fechada mucho en el
  // futuro no es un reloj mal puesto, es un dato corrupto.
  return edadMs >= -QR_MATCH_FUTURE_SKEW_MS && edadMs <= QR_MATCH_WINDOW_MS;
}

/**
 * Los pedidos que ESTRUCTURALMENTE podrían estar esperando este pago.
 *
 * Es el nivel 2 sin el veredicto: la misma política, expuesta como lista. Existe
 * porque la asignación manual de 0019 necesita enseñarle candidatos a una
 * persona, y esa lista tiene que ser LA MISMA que produjo el `ambiguous`. Si se
 * calculara con reglas propias, el panel ofrecería pedidos que la captura nunca
 * consideró, o escondería los que sí.
 *
 * ── El `receivedAt` que se pase aquí decide todo ────────────────────────────
 *
 * Para reconstruir los candidatos de un comprobante hay que pasar SU
 * `received_at`, nunca `now()`. Con el reloj de ahora, un comprobante de
 * anteayer se quedaría sin candidatos por caducidad de la ventana y la bandeja
 * se volvería una trampa sin salida. Con el reloj del evento, la lista de un
 * comprobante es estable: los mismos candidatos hoy y dentro de una semana.
 *
 * Lo que sí puede cambiar con el tiempo es que un candidato deje de serlo
 * —cancelado, entregado, o con un pago ya aceptado—. Eso es correcto y es
 * fail-closed: desaparece de la lista.
 */
export function structuralCandidates(input: AssociationInput): readonly OrderCandidate[] {
  return input.orders.filter((o) => esCandidatoEstructural(o, input));
}

/**
 * Decide a qué pedido pertenece el comprobante.
 *
 * NUNCA elige entre varios. Con dos o más candidatos devuelve `ambiguous` con el
 * número real, y el comprobante acaba en la bandeja de sin asignar.
 */
export function resolveAssociation(input: AssociationInput): AssociationResult {
  // ── NIVEL 1 · el cliente dijo a qué pedido pertenece ──────────────────────
  if (input.contextMessageId !== null) {
    const exactos = input.orders.filter((o) => esRespuestaAlQr(o, input));

    if (exactos.length === 1) {
      return { match: 'reply_to_qr', orderId: exactos[0].orderId, candidateCount: 1 };
    }

    // Cero: el WAMID citado no es de ningún QR nuestro. Pudo responder a otro
    // mensaje cualquiera —una foto del menú, un aviso—, y eso no dice nada sobre
    // qué está pagando.
    //
    // Dos o más: no debería ocurrir —`unique (order_id, notification_type)` de
    // 0004 y la unicidad del WAMID lo impiden—, pero si ocurriera sería una
    // contradicción de datos, y elegir uno sería inventarse cuál. En los dos
    // casos se baja al nivel estructural en vez de adivinar.
  }

  // ── Sin instante del proveedor no se baja al nivel 2 ───────────────────
  //
  // El nivel 2 ES una ventana temporal; sin reloj de evento no se puede evaluar.
  // Y NO se cae a `Date.now()`: eso convertiría el veredicto en algo que depende
  // de cuándo corre el worker — la misma reentrega daría resultados distintos
  // según la hora, que es justo lo que este módulo evita.
  //
  // El nivel 1 sí funcionó sin reloj, porque una respuesta explícita al QR no
  // depende de ninguno. Si tampoco hubo, la respuesta honesta es `no_match`.
  if (input.receivedAt === null) {
    return { match: 'no_match', orderId: null, candidateCount: 0 };
  }

  // ── NIVEL 2 · ningún pedido lo reclamó: ¿cuáles podrían? ──────────────────
  const candidatos = structuralCandidates(input);

  if (candidatos.length === 0) {
    return { match: 'no_match', orderId: null, candidateCount: 0 };
  }

  if (candidatos.length === 1) {
    return {
      match: 'single_open_qr_order',
      orderId: candidatos[0].orderId,
      candidateCount: 1,
    };
  }

  // Dos o más. Aquí NO se elige.
  //
  // No «el más reciente»: el cliente pudo estar pagando el de ayer. No «el del
  // monto más parecido»: el monto sale de leer el comprobante, y leerlo es
  // exactamente lo que no tiene autoridad para decidir esto. Ninguna regla
  // automática distingue estos casos mejor que la persona que ve los dos pedidos.
  return { match: 'ambiguous', orderId: null, candidateCount: candidatos.length };
}
