import type { OrderStatus, PaymentAttemptOpenedAs, PaymentMethod } from '@/types/database';
import type { PaymentProofRoutingException } from '@/types/database';

/**
 * ASOCIACIÓN DE UN COMPROBANTE CON UN PEDIDO — módulo PURO (5D.4, rehecho en 5D.9J).
 *
 * Decide a qué pedido pertenece un comprobante que acaba de llegar. No consulta
 * nada, no escribe nada, no descarga nada: recibe los datos ya reunidos y
 * devuelve un veredicto.
 *
 * ── DETERMINÍSTICO, y esa es toda la idea ───────────────────────────────────
 *
 * Aquí no hay IA, ni keywords, ni parecido de montos. Cada decisión sale de una
 * igualdad exacta o de un conjunto contado. Un comprobante decide si alguien
 * cobra o no cobra, y esa clase de decisión no se delega a algo que pueda estar
 * convencido de una respuesta equivocada.
 *
 * ── ESTE MÓDULO DECIDE IDENTIDAD; LA BASE DECIDE VIVEZA ─────────────────────
 *
 * Reparto de autoridad de 5D.9J, y conviene tenerlo presente al leer:
 *
 *   TypeScript (aquí)   ¿de QUÉ pedido es este archivo? Política, ventanas,
 *                       puro y testeable sin base de datos.
 *
 *   SQL (0022)          ¿hay episodio abierto? ¿ya está pagado? Se responde
 *                       bajo `for update`, porque entre leerlo y escribirlo
 *                       cabe otra petición entera.
 *
 * Por eso este módulo NUNCA produce `attached`: unirse a un episodio abierto es
 * una decisión de viveza y solo puede tomarse con el candado echado. La RPC
 * degrada el veredicto de aquí cuando hace falta.
 *
 * ── DOS VENTANAS, y confundirlas fue el bug de 5D.9J ────────────────────────
 *
 *   DESCUBRIMIENTO (24 h)   hasta dónde miramos hacia atrás buscando un QR de
 *                           este teléfono. Es el alcance de la CONSULTA.
 *
 *   AUTO-MATCH (4 h)        hasta dónde una coincidencia estructural basta para
 *                           adjudicar SOLA. Es el alcance de la CONFIANZA.
 *
 * Antes eran la misma, y por eso un pago de hace veinte horas se imputaba
 * automáticamente a un pedido con el que quizá no tenía nada que ver. Ahora un
 * QR de entre 4 y 24 h se DESCUBRE pero no se adjudica: el archivo se guarda,
 * se marca `expired_target` y lo mira una persona.
 *
 * El caso contrario también importa: más allá de 24 h no se descubre nada y el
 * archivo no se captura — salvo por el nivel 1, que no caduca.
 *
 * ── TRES NIVELES ────────────────────────────────────────────────────────────
 *
 *   NIVEL 0  duplicado exacto     mismo teléfono, mismo `media_sha256` que un
 *                                 archivo que YA tiene episodio. No adjudica:
 *                                 hereda. Va primero porque un archivo repetido
 *                                 no debe consumir un pedido distinto.
 *
 *   NIVEL 1  reply_to_qr          el cliente RESPONDIÓ al mensaje del QR.
 *                                 `context.id` == `external_message_id`. Es un
 *                                 JOIN exacto, no una heurística.
 *
 *   NIVEL 2  candidatos           sin respuesta explícita: pedidos que
 *                                 estructuralmente podrían esperar este pago,
 *                                 dentro de la ventana AUTOMÁTICA.
 *
 * Y si ninguno responde, queda la pregunta honesta: ¿por qué no? Esa respuesta
 * es `routing_exception`, y existe para que ningún comprobante desaparezca en
 * silencio.
 *
 * ── Por qué una respuesta exacta al QR NO caduca ────────────────────────────
 *
 * El nivel 1 NO filtra por antigüedad. Responder explícitamente al QR de un
 * pedido es una afirmación del cliente sobre QUÉ está pagando, y un pago tardío
 * sigue siendo un pago: se asocia y se marca el episodio `late`.
 *
 * Lo que SÍ hace el nivel 1 desde 5D.9J es reconocer cuándo el pedido ya no
 * admite un episodio nuevo —porque está pagado o cerrado— y decirlo en vez de
 * abrir una segunda vía de cobro. La identidad se CONSERVA; lo que no se crea
 * es la tarea. Son dos hechos distintos y el esquema los guarda por separado.
 */

/**
 * Lo que este resolver puede concluir.
 *
 * NO se deriva de `PaymentProofMatchMethod`, y la diferencia es deliberada: ese
 * dominio incluye `attached` —que solo puede decidir la RPC bajo lock— y
 * `manual` —que nace de una persona en el panel—. Escribirlo como
 * `PaymentProofMatchMethod | 'no_match'` haría que el tipo admitiera valores
 * imposibles en cuanto alguien ampliara el dominio de la base, que es
 * exactamente lo que ya pasó dos veces en esta fase.
 */
export type AssociationMatch =
  | 'reply_to_qr'
  | 'single_open_qr_order'
  | 'current_qr_order'
  | 'duplicate'
  | 'unresolved'
  | 'no_match';

/** Los tres que adjudican un pedido por sí mismos. */
export type AssignedAssociationMatch = 'reply_to_qr' | 'single_open_qr_order' | 'current_qr_order';

/**
 * VENTANA DE DESCUBRIMIENTO. Vive en TypeScript y NO como CHECK de la base.
 *
 * Un CHECK convertiría el veredicto en un dato inmutable: las filas ya escritas
 * quedarían juzgadas para siempre con la ventana vigente el día que se
 * insertaron. Aquí es política, se cambia en un commit, y las filas antiguas
 * conservan lo que se decidió entonces —que es lo correcto: `match_method`
 * registra qué se concluyó, no qué se concluiría hoy.
 *
 * 24 horas porque es hasta dónde tiene sentido buscar un QR: más allá, la
 * coincidencia deja de ser información y pasa a ser ruido. Acota la CONSULTA
 * del repositorio, y por tanto también qué archivos llegan a capturarse.
 */
export const QR_DISCOVERY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * VENTANA DE ASOCIACIÓN AUTOMÁTICA.
 *
 * Hasta aquí, una coincidencia estructural —mismo teléfono, pedido por QR,
 * esperando pago— basta para adjudicar sin que nadie lo confirme. Pasadas las
 * 4 h, la misma coincidencia sigue siendo cierta pero deja de ser suficiente:
 * en cuatro horas un cliente puede haber hecho otro pedido, haber pagado en
 * efectivo o haberse olvidado.
 *
 * Cuatro horas porque cubre de sobra el pago normal —que ocurre en minutos— y
 * el caso realista de quien pide, sale, y paga al volver. Y porque está un
 * orden de magnitud por debajo del descubrimiento, así que las dos ventanas no
 * se confunden en la práctica.
 *
 * Entre las dos: `expired_target`. Ni se pierde ni se adjudica solo.
 */
export const QR_AUTO_MATCH_WINDOW_MS = 4 * 60 * 60 * 1000;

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
 */
export const QR_MATCH_FUTURE_SKEW_MS = 5 * 60 * 1000;

/** Estados en los que un pedido ya no espera un pago por coincidencia estructural. */
export const CLOSED_ORDER_STATUSES: readonly OrderStatus[] = ['cancelled', 'delivered'];

/**
 * Un pedido, con lo justo para juzgarlo. Lo reúne el repositorio; este módulo
 * no sabe de dónde salió.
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
 * podría casar contra el WAMID de un mensaje que no es el del QR, y las
 * ventanas se medirían desde un instante que no es el del envío.
 *
 * ── COMO MUCHO UN OrderCandidate POR orderId ────────────────────────────────
 *
 * Un `orderId` repetido inflaría los conteos y convertiría un
 * `single_open_qr_order` en `current_qr_order`, imputando el pago a un pedido
 * elegido por un JOIN mal hecho.
 *
 * Aquí NO se deduplica. Un `Set` dentro de este módulo taparía ese bug y lo
 * volvería invisible justo donde más caro sale.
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
   * hecho.
   */
  confirmationExternalMessageId: string | null;
  /** Cuándo se envió la confirmación. `null` = no se envió. */
  confirmationSentAt: Date | null;
  /**
   * ¿Este pedido ya tiene un pago ACEPTADO por una persona?
   *
   * Desde 5D.9J se lee de `payment_attempts`, que es la autoridad. Cierra el
   * pedido para episodios nuevos: ni por coincidencia estructural ni por
   * respuesta explícita. Un pago duplicado no se esconde —se marca
   * `payment_already_accepted` y se ve— pero tampoco abre una segunda vía de
   * cobro.
   */
  hasAcceptedProof: boolean;
}

/**
 * Un archivo que YA recibimos de este mismo teléfono con el mismo `sha256`.
 *
 * Lo trae el repositorio acotado a `(customer_phone, media_sha256)`. La cota al
 * teléfono no es una optimización: una coincidencia de sha entre clientes
 * distintos imputaría el pago de uno al pedido de otro.
 */
export interface PriorSameFile {
  proofId: string;
  orderId: string | null;
  /** `null` = el original tampoco tiene episodio; no puede prestar lo que no tiene. */
  attemptId: string | null;
  receivedAt: Date;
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
   * instante, a los 90 s por recovery o diez minutos después produce el mismo
   * veredicto. Nunca se sustituye por el reloj del servidor.
   *
   * `null` cuando el proveedor no mandó un instante interpretable. Entonces NO
   * hay referencia temporal fiable y el nivel 2 no se evalúa.
   */
  receivedAt: Date | null;
  /** Pedidos que el repositorio trajo para este teléfono. Sin duplicados. */
  orders: readonly OrderCandidate[];
  /**
   * Archivos idénticos anteriores, más recientes primero. Vacío si no hay sha o
   * no hay coincidencias.
   */
  priorSameFile?: readonly PriorSameFile[];
}

/**
 * El veredicto.
 *
 * Se modela como unión discriminada y no como un objeto plano con seis campos
 * opcionales porque las combinaciones imposibles deben serlo también para el
 * compilador: un `no_match` con pedido, o un `unresolved` sin motivo, no
 * deberían poder escribirse. Las mismas reglas están además como CHECK en 0020
 * y 0021 — el tipo evita el bug, la constraint lo hace imposible.
 */
export type AssociationResult =
  /** Ninguno. No se crea fila y no se captura el archivo. */
  | {
      match: 'no_match';
      orderId: null;
      candidateCount: number;
      routingException: null;
      duplicateOfProofId: null;
      openedAs: null;
    }
  /** Se sabe QUÉ pedido es, y por qué NO se abre episodio. Identidad conservada. */
  | {
      match: AssignedAssociationMatch;
      orderId: string;
      candidateCount: number;
      routingException: PaymentProofRoutingException | null;
      duplicateOfProofId: null;
      openedAs: PaymentAttemptOpenedAs;
    }
  /** Byte a byte otro archivo ya adjudicado: hereda su episodio. */
  | {
      match: 'duplicate';
      orderId: string;
      candidateCount: number;
      routingException: null;
      duplicateOfProofId: string;
      openedAs: PaymentAttemptOpenedAs;
    }
  /** No se pudo determinar pedido. El motivo dice por qué, y nunca falta. */
  | {
      match: 'unresolved';
      orderId: null;
      candidateCount: number;
      routingException: PaymentProofRoutingException;
      duplicateOfProofId: null;
      openedAs: null;
    };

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

/**
 * Edad del QR respecto al comprobante, en milisegundos.
 *
 * `null` cuando falta cualquiera de los dos instantes: sin los dos no hay edad
 * que medir, y devolver 0 haría pasar por reciente algo que no se sabe.
 */
function edadDelQr(order: OrderCandidate, input: AssociationInput): number | null {
  if (order.confirmationSentAt === null || input.receivedAt === null) return null;
  const ms = input.receivedAt.getTime() - order.confirmationSentAt.getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * ¿La edad cae dentro de una ventana?
 *
 * Acotada POR LOS DOS LADOS, y los dos límites inclusivos:
 *
 *   −5 min ─────────── 0 ──────────────────────────────── ventana
 *   desfase de relojes    el pago llegó después del QR     caducó
 */
function dentroDeVentana(edadMs: number | null, ventanaMs: number): boolean {
  if (edadMs === null) return false;
  return edadMs >= -QR_MATCH_FUTURE_SKEW_MS && edadMs <= ventanaMs;
}

/**
 * ¿Este pedido es siquiera de este cliente y tiene un QR enviado?
 *
 * Es el filtro que separa «no tenemos nada que ver con este archivo» de «sí
 * teníamos algo, pero no servía». Sin él, cualquier foto de cualquier persona
 * generaría una excepción, y eso sería capturar comprobantes globalmente.
 */
function esDescubierto(order: OrderCandidate, input: AssociationInput): boolean {
  return (
    order.paymentMethod === 'qr' &&
    order.customerPhone === input.customerPhone &&
    order.confirmationSentAt !== null &&
    dentroDeVentana(edadDelQr(order, input), QR_DISCOVERY_WINDOW_MS)
  );
}

/** ¿Podría este pedido estar esperando este pago, sin que nadie lo haya dicho? */
function esCandidatoAutomatico(order: OrderCandidate, input: AssociationInput): boolean {
  if (!esDescubierto(order, input)) return false;
  if (order.hasAcceptedProof) return false;
  if (CLOSED_ORDER_STATUSES.includes(order.status)) return false;
  return dentroDeVentana(edadDelQr(order, input), QR_AUTO_MATCH_WINDOW_MS);
}

/**
 * Los pedidos que una PERSONA puede elegir al asignar a mano.
 *
 * Usa la ventana de DESCUBRIMIENTO (24 h), no la automática. Es deliberado y es
 * la diferencia entre las dos: la ventana corta acota de qué se fía el sistema
 * SOLO; la larga acota qué es razonable enseñarle a alguien que está mirando.
 * Quien resuelve un `expired_target` necesita ver justamente el pedido de hace
 * seis horas que el automatismo no quiso tocar.
 *
 * Sigue excluyendo pagados y cerrados: ofrecer un pedido ya pagado sería
 * ofrecer cobrar dos veces, y la base lo rechazaría de todas formas.
 *
 * ── El `receivedAt` que se pase aquí decide todo ────────────────────────────
 *
 * Para reconstruir los candidatos de un comprobante hay que pasar SU
 * `received_at`, nunca `now()`. Con el reloj de ahora, un comprobante de
 * anteayer se quedaría sin candidatos por caducidad y la bandeja se volvería
 * una trampa sin salida.
 */
export function structuralCandidates(input: AssociationInput): readonly OrderCandidate[] {
  return input.orders.filter(
    (o) =>
      esDescubierto(o, input) &&
      !o.hasAcceptedProof &&
      !CLOSED_ORDER_STATUSES.includes(o.status),
  );
}

/**
 * De todo lo que se descubrió, ¿por qué no sirvió ninguno?
 *
 * ── La regla se lee como una pregunta ───────────────────────────────────────
 *
 *     «¿Había algo que TODAVÍA se pudiera pagar?»
 *
 * Si lo había —un pedido abierto, sin pagar, solo fuera de plazo— el archivo es
 * un pago tardío y se enmarca así. Solo cuando ningún pedido admitía ya el pago
 * se dice «esto ya estaba pagado» o «ese pedido está cerrado».
 *
 * El orden importa y no es arbitrario. Con ORD-A pagado hace veinte horas y
 * ORD-B abierto hace seis, la respuesta útil es `expired_target`: el cliente
 * casi seguro pagaba B. La alternativa —«el motivo más específico gana»— habría
 * dicho «ya está pagado» sobre un pago que era de otro pedido.
 */
function motivoDeDescarte(
  input: AssociationInput,
): PaymentProofRoutingException | null {
  const descubiertos = input.orders.filter((o) => esDescubierto(o, input));
  if (descubiertos.length === 0) return null;

  const vivos = descubiertos.filter(
    (o) => !o.hasAcceptedProof && !CLOSED_ORDER_STATUSES.includes(o.status),
  );

  // Descalificado SOLO por el reloj: sigue esperando su pago.
  if (vivos.length > 0) return 'expired_target';

  if (descubiertos.some((o) => CLOSED_ORDER_STATUSES.includes(o.status))) return 'closed_order';

  return 'payment_already_accepted';
}

/** ¿Este episodio nacería dentro de plazo? */
function aperturaDe(order: OrderCandidate, input: AssociationInput): PaymentAttemptOpenedAs {
  const edad = edadDelQr(order, input);
  // Sin edad medible no se puede afirmar que llegó tarde, y afirmarlo sería
  // marcar como tardío algo que quizá no lo fue. `normal` es el default honesto.
  if (edad === null) return 'normal';
  return edad > QR_AUTO_MATCH_WINDOW_MS ? 'late' : 'normal';
}

/**
 * Decide a qué pedido pertenece el comprobante.
 *
 * Nunca lanza. Un archivo que no se puede adjudicar sale por `no_match` (no se
 * captura) o por `unresolved` con su motivo (se captura y se ve).
 */
export function resolveAssociation(input: AssociationInput): AssociationResult {
  const descubiertos = input.orders.filter((o) => esDescubierto(o, input));

  // La respuesta exacta se calcula antes que nada porque el nivel 0 la necesita
  // para detectar una contradicción. Calcularla primero NO altera la prioridad:
  // sin contradicción, el duplicado sigue ganando.
  const exactos = input.contextMessageId === null
    ? []
    : input.orders.filter((o) => esRespuestaAlQr(o, input));
  const destinoDelReply = exactos.length === 1 ? exactos[0] : null;

  // ── NIVEL 0 · ¿es un archivo que ya recibimos? ────────────────────────────
  //
  // Va PRIMERO a propósito. Un cliente que reenvía el mismo comprobante no está
  // pagando otra vez, y dejar que el nivel 2 lo adjudicara consumiría un pedido
  // distinto con la misma prueba.
  //
  // Solo cuentan originales que YA tienen episodio: uno sin resolver no puede
  // prestar lo que no tiene.
  const original = (input.priorSameFile ?? []).find(
    (p) => p.attemptId !== null && p.orderId !== null,
  );

  if (original !== undefined && original.orderId !== null) {
    // DOS SEÑALES FUERTES QUE SE CONTRADICEN. El sha dice un pedido y el
    // cliente, citando el QR, dice otro. Elegir una sería inventarse cuál, y
    // las dos son de las buenas.
    if (destinoDelReply !== null && destinoDelReply.orderId !== original.orderId) {
      return {
        match: 'unresolved',
        orderId: null,
        candidateCount: descubiertos.length,
        routingException: 'signal_conflict',
        duplicateOfProofId: null,
        openedAs: null,
      };
    }

    return {
      match: 'duplicate',
      orderId: original.orderId,
      candidateCount: descubiertos.length,
      routingException: null,
      duplicateOfProofId: original.proofId,
      openedAs: 'normal',
    };
  }

  // ── NIVEL 1 · el cliente dijo a qué pedido pertenece ─────────────────────
  //
  // Cero exactos: el WAMID citado no es de ningún QR nuestro. Pudo responder a
  // otro mensaje cualquiera, y eso no dice nada sobre qué está pagando.
  //
  // Dos o más: no debería ocurrir —`unique (order_id, notification_type)` de
  // 0004 y la unicidad del WAMID lo impiden—, pero si ocurriera sería una
  // contradicción de datos y elegir uno sería inventarse cuál. En los dos casos
  // se baja al nivel estructural en vez de adivinar.
  if (destinoDelReply !== null) {
    const orden = destinoDelReply;

    // El pedido ya está pagado o cerrado: la IDENTIDAD se conserva —el cliente
    // la afirmó y es la señal más fuerte que existe— pero no se abre episodio.
    // `accepted` gana contra el reloj: aunque llegue dentro de plazo, un pedido
    // pagado no admite una segunda vía de cobro.
    const bloqueo: PaymentProofRoutingException | null = orden.hasAcceptedProof
      ? 'payment_already_accepted'
      : CLOSED_ORDER_STATUSES.includes(orden.status)
        ? 'closed_order'
        : null;

    return {
      match: 'reply_to_qr',
      orderId: orden.orderId,
      // LITERAL, y no un conteo. En esta rama no se miran candidatos: el 1
      // significa «una respuesta exacta casó». Por eso 0021 no le pone ninguna
      // condición numérica — hacerlo era un CHECK vacío y una trampa armada.
      candidateCount: 1,
      routingException: bloqueo,
      duplicateOfProofId: null,
      openedAs: aperturaDe(orden, input),
    };
  }

  // ── Sin instante del proveedor no se baja al nivel 2 ─────────────────────
  //
  // El nivel 2 ES una ventana temporal; sin reloj de evento no se puede
  // evaluar. Y NO se cae a `Date.now()`: eso haría que la misma reentrega diera
  // resultados distintos según la hora.
  if (input.receivedAt === null) {
    return {
      match: 'no_match',
      orderId: null,
      candidateCount: 0,
      routingException: null,
      duplicateOfProofId: null,
      openedAs: null,
    };
  }

  // ── NIVEL 2 · ningún pedido lo reclamó: ¿cuáles podrían? ─────────────────
  const candidatos = input.orders.filter((o) => esCandidatoAutomatico(o, input));

  if (candidatos.length === 1) {
    return {
      match: 'single_open_qr_order',
      orderId: candidatos[0].orderId,
      candidateCount: 1,
      routingException: null,
      duplicateOfProofId: null,
      openedAs: 'normal',
    };
  }

  if (candidatos.length >= 2) {
    // SE ELIGE, y hasta 5D.9J no se elegía. El cambio está acotado a la ventana
    // automática: dentro de 4 h, varios QR abiertos del mismo teléfono casi
    // siempre significan que el cliente pidió otra vez y paga lo último. Fuera
    // de esa ventana no se elige nada, se marca `expired_target`.
    //
    // El criterio es la CONFIRMACIÓN más reciente, nunca la creación del
    // pedido: lo que el cliente tiene delante al pagar es el último QR que
    // recibió. `orderId` desempata para que el veredicto sea determinista.
    const elegido = [...candidatos].sort((a, b) => {
      const ta = a.confirmationSentAt?.getTime() ?? 0;
      const tb = b.confirmationSentAt?.getTime() ?? 0;
      if (tb !== ta) return tb - ta;
      return a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0;
    })[0];

    return {
      match: 'current_qr_order',
      orderId: elegido.orderId,
      candidateCount: candidatos.length,
      routingException: null,
      duplicateOfProofId: null,
      openedAs: 'normal',
    };
  }

  // ── Ninguno servía. ¿Por qué? ────────────────────────────────────────────
  const motivo = motivoDeDescarte(input);

  if (motivo === null) {
    // No había NADA: ni un QR de este teléfono en 24 h. El archivo no es asunto
    // nuestro y no se captura. Es lo que impide capturar comprobantes
    // globalmente.
    return {
      match: 'no_match',
      orderId: null,
      candidateCount: 0,
      routingException: null,
      duplicateOfProofId: null,
      openedAs: null,
    };
  }

  return {
    match: 'unresolved',
    orderId: null,
    candidateCount: descubiertos.length,
    routingException: motivo,
    duplicateOfProofId: null,
    openedAs: null,
  };
}
