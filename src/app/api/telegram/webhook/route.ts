import { getServerEnv } from '@/lib/env/env';
import { log } from '@/lib/log';
import { safeCompare } from '@/lib/security/compare';
import {
  createTelegramCallbackSender,
  createTelegramMediaSender,
  createTelegramMembershipChecker,
  TELEGRAM_CALLBACK_TIMEOUT_MS,
  TELEGRAM_CAPTION_MAX_CHARS,
  TELEGRAM_KEYBOARD_REMOVED,
  TELEGRAM_MEDIA_TIMEOUT_MS,
  TELEGRAM_MEMBERSHIP_TIMEOUT_MS,
  type TelegramCallbackSender,
  type TelegramMembership,
  type TelegramOutcome,
} from '@/lib/alerts/telegram';
import { decidePaymentAttempt } from '@/lib/payment-proof/decide-attempt';
import { telegramOpBudgetMs } from '@/lib/payment-proof/decision-budget';
import {
  createInvocationDeadline,
  type InvocationDeadline,
} from '@/lib/payment-proof/notice-budget';
import { readCallbackConfig, type CallbackConfig } from '@/lib/telegram/callback-config';
import { parseCallbackToken, type CallbackAction } from '@/lib/telegram/callback-token';
import { parseCallbackUpdate, type TelegramCallback } from '@/lib/telegram/callback-update';
import {
  ACK_ACCION_INVALIDA,
  ACK_NO_ES_MIEMBRO,
  ACK_PROCESANDO,
  ACK_SIN_CUERPO,
  ACK_SIN_VERIFICAR,
  applyDecisionToCaption,
  confirmKeyboard,
  decisionForAction,
  describeOutcome,
  initialKeyboard,
  keyboardAfterOutcome,
  stepForAction,
  TELEGRAM_TEXT_MAX_CHARS,
} from '@/lib/telegram/decision-flow';

/**
 * POST /api/telegram/webhook — decidir un comprobante desde el grupo (6D.3.C).
 *
 * ── Quién puede decidir: el grupo, no una lista (6D.3.E) ────────────────────
 *
 * La autorización NO es una variable de entorno con ids. Es la membresía ACTUAL
 * del supergrupo, y se le pregunta a Telegram en CADA pulsación —también en la
 * confirmación final, no solo en la primera—. Dos consecuencias buscadas:
 *
 *   · quien entra al grupo puede decidir sin que nadie toque una variable;
 *   · quien sale o es expulsado pierde el acceso en el acto, incluso entre el
 *     primer toque y la confirmación.
 *
 * El chat que se consulta sale SIEMPRE de la configuración. Preguntar por el
 * chat que viene en el update sería dejar que cualquiera se autorice desde un
 * grupo propio donde él mismo es administrador.
 *
 * ── El orden de las ocho puertas ────────────────────────────────────────────
 *
 *   1 configuración      → 401, sin leer el cuerpo
 *   2 secreto del header → 401, sin leer el cuerpo
 *   3 cuerpo JSON        → 200
 *   4 forma del callback → 200
 *   5 chat configurado   → 200, sin responder
 *   6 firma del botón    → 200, aviso genérico
 *   7 membresía ACTUAL   → 200, aviso claro                    ← 6D.3.E
 *   8 la acción
 *
 * La firma va ANTES que la membresía a propósito: verificar a alguien cuesta
 * una llamada a Telegram, y un `callback_data` que ya sabemos falso no merece
 * gastarla. Al revés, además, permitiría provocar tráfico saliente con basura.
 *
 * ── No hay una segunda implementación de decisiones ─────────────────────────
 *
 * Lo único que esta ruta sabe hacer con un pago es llamar a
 * `decidePaymentAttempt`, el mismo flujo que usa el panel desde 6D.3.B. El CAS,
 * la idempotencia y los avisos de WhatsApp viven ahí y no se replican aquí.
 *
 * ── El presupuesto de la invocación (6D.3.E.1) ──────────────────────────────
 *
 * Un deadline ABSOLUTO se fija al entrar y viaja por toda la cadena. Cada
 * operación pide su techo como el menor entre el suyo propio y lo que quede, y
 * cuando no queda NO se inicia — empezar algo que la plataforma cortaría a
 * medias no es mejor que no empezarlo.
 *
 * Prioridad tras ganar el CAS, y en este orden:
 *
 *   1 la decisión, ya persistida
 *   2 el aviso al cliente por WhatsApp   ← lo primero que se protege
 *   3 el historial del aviso              ← auxiliar: se omite si no cabe
 *   4 la edición del mensaje de Telegram
 *   5 el respaldo de la edición           ← lo primero que se cae
 *
 * ── Lo que esto NO garantiza, dicho sin adornos ─────────────────────────────
 *
 * `maxDuration = 60` elimina el desbordamiento DETERMINISTA que tenía la ruta
 * con 15 s, y nada más. En concreto:
 *
 *   · La RPC `decide_payment_attempt` sigue SIN techo, a propósito. Cancelarla
 *     no demuestra que PostgreSQL revirtiera, y una decisión confirmada leída
 *     como fallo es peor que una invocación larga.
 *   · Si esa RPC se cuelga más allá del runtime, la plataforma puede terminar
 *     la invocación igualmente. Este límite es de infraestructura, no de
 *     consistencia.
 *   · NO hay entrega durable del WhatsApp. Si el proceso muere entre el CAS y
 *     el envío, el cliente no se entera y un nuevo clic sale por `repeated`,
 *     que ni siquiera devuelve el teléfono. Eso exigiría una outbox por intento
 *     escrita en la misma transacción del CAS, y es una fase aparte.
 *
 * Aquí NO se afirma que toda ejecución posible termine antes de 60 s.
 *
 * ── Por qué casi todo responde 200 ──────────────────────────────────────────
 *
 * Telegram reintenta los updates que no reciben 2xx y acaba deshabilitando un
 * webhook que falla de forma sostenida. Un callback que decidimos ignorar —chat
 * ajeno, firma mala, JSON roto— está PROCESADO desde nuestro punto de vista, y
 * pedir que nos lo repitan no cambiaría el desenlace. El 401 se reserva para lo
 * único que de verdad no viene de Telegram: un secreto que no coincide.
 */

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
/**
 * LITERAL, no la constante importada (Fase 6D.3.E.1).
 *
 * Next analiza la configuración de segmento de forma ESTÁTICA: un valor
 * importado puede no ser analizable y quedarse sin aplicar en silencio, que es
 * el peor de los desenlaces posibles para un límite de tiempo. Las otras siete
 * rutas del proyecto declaran el literal por el mismo motivo.
 *
 * Que coincida con `PAYMENT_PROOF_MAX_DURATION_SECONDS` lo garantiza una prueba,
 * no la vista.
 */
export const maxDuration = 60;

/** Nombre del header que Telegram añade cuando `setWebhook` lleva `secret_token`. */
const HEADER_SECRETO = 'X-Telegram-Bot-Api-Secret-Token';

const CABECERAS = { 'Cache-Control': 'no-store' } as const;

/**
 * 401 genérico y mudo.
 *
 * El mismo cuerpo para «falta una variable» y para «el secreto no coincide».
 * Distinguirlos le diría a quien prueba si el problema es suyo o nuestro.
 */
function noAutorizado(): Response {
  return Response.json({ error: 'unauthorized' }, { status: 401, headers: CABECERAS });
}

/** 200 de «recibido y resuelto». No dice qué se hizo ni por qué. */
function recibido(): Response {
  return Response.json({ ok: true }, { status: 200, headers: CABECERAS });
}

/** Etiqueta corta del desenlace del transporte, para el log. Nunca el cuerpo. */
function clasificar(outcome: TelegramOutcome): string {
  return outcome.kind;
}

/**
 * ¿Sigue esta persona dentro del grupo configurado? (Fase 6D.3.E)
 *
 * El verificador se construye con el chat de la CONFIGURACIÓN. El único dato
 * del callback que entra es el id de quien pulsó, y entra como número en el
 * cuerpo JSON: no se concatena a ninguna URL.
 *
 * El `try` no es decoración. Sin él, una excepción del transporte subiría al
 * `catch` general de la ruta, que responde 200 y NO contesta el callback: quien
 * pulsó se quedaría con el reloj girando sin saber nunca qué pasó. Aquí se
 * convierte en `unverified`, que es la verdad —no pudimos comprobarlo— y que
 * además tiene un aviso que enseñarle.
 */
async function verificarMembresia(
  config: CallbackConfig,
  telegramUserId: number,
  deadline: InvocationDeadline,
): Promise<TelegramMembership> {
  // Sin presupuesto no se pregunta, y no preguntar NO autoriza: sale por la
  // misma rama `unverified` que un timeout de red.
  const techo = telegramOpBudgetMs(deadline, TELEGRAM_MEMBERSHIP_TIMEOUT_MS);
  if (techo === null) return { kind: 'unverified', code: 'no_budget' };

  const verificador = createTelegramMembershipChecker({
    botToken: config.botToken,
    chatId: config.chatId,
  });

  try {
    return await verificador.check(telegramUserId, techo);
  } catch {
    return { kind: 'unverified', code: 'threw' };
  }
}

/**
 * Responde el callback dentro del presupuesto. Como MUCHO una vez por rama.
 *
 * `null` = no quedaba tiempo útil y NO se llamó al transporte. Se distingue de
 * `skipped` por transporte para que el log diga cuál de las dos cosas pasó.
 */
async function responderCallback(
  sender: TelegramCallbackSender,
  callback: TelegramCallback,
  deadline: InvocationDeadline,
  input: { text?: string; showAlert?: boolean } = {},
): Promise<TelegramOutcome | null> {
  const techo = telegramOpBudgetMs(deadline, TELEGRAM_CALLBACK_TIMEOUT_MS);
  if (techo === null) return null;

  return sender.answerCallbackQuery(
    { callbackQueryId: callback.callbackQueryId, ...input },
    techo,
  );
}

/** Etiqueta del transporte, distinguiendo «no había presupuesto». */
function clasificarOpcional(outcome: TelegramOutcome | null): string {
  return outcome === null ? 'no_budget' : outcome.kind;
}

/**
 * Reescribe el mensaje con el resultado y retira o repone el teclado.
 *
 * Devuelve la clasificación del transporte. La decisión YA está tomada cuando
 * esto corre: pase lo que pase aquí, no se revierte ni se vuelve a decidir.
 */
async function mostrarResultado(
  sender: TelegramCallbackSender,
  config: CallbackConfig,
  callback: TelegramCallback,
  cuerpo: string,
  display: ReturnType<typeof describeOutcome>,
  attemptId: string,
  deadline: InvocationDeadline,
): Promise<TelegramOutcome | null> {
  // Sin presupuesto no se edita. La decisión YA está escrita: lo que se pierde
  // es que el grupo la vea, y empezar una edición que la plataforma cortaría a
  // medias no la haría más visible.
  const techo = telegramOpBudgetMs(deadline, TELEGRAM_CALLBACK_TIMEOUT_MS);
  if (techo === null) return null;

  const esCaption = callback.messageKind === 'caption';
  const max = esCaption ? TELEGRAM_CAPTION_MAX_CHARS : TELEGRAM_TEXT_MAX_CHARS;
  const nuevo = applyDecisionToCaption(cuerpo, display, max);
  const teclado =
    keyboardAfterOutcome(display, attemptId, config.callbackSecret) ?? TELEGRAM_KEYBOARD_REMOVED;

  const resultado = esCaption
    ? await sender.editMessageCaption(
        { messageId: callback.messageId, caption: nuevo, replyMarkup: teclado },
        techo,
      )
    : await sender.editMessageText(
        { messageId: callback.messageId, text: nuevo, replyMarkup: teclado },
        techo,
      );

  // Rechazo PERMANENTE y verificado: la edición no ocurrió y no va a ocurrir.
  // Un mensaje nuevo y corto es lo único que evita que una decisión tomada
  // quede invisible en el grupo. No lleva teléfono, ni callback_data, ni nada
  // del cuerpo original más allá del estado.
  if (resultado.kind === 'permanent') {
    // El respaldo es la ÚLTIMA operación de la cadena y la primera en caer
    // cuando falta presupuesto. Se revalida AQUÍ y no al principio: el tiempo
    // que gastó la edición fallida es justo el que ya no tiene el respaldo.
    const techoRespaldo = telegramOpBudgetMs(deadline, TELEGRAM_MEDIA_TIMEOUT_MS);
    if (techoRespaldo === null) return resultado;

    const respaldo = createTelegramMediaSender({
      botToken: config.botToken,
      chatId: config.chatId,
    });
    await respaldo.sendText(
      `No se pudo actualizar el aviso anterior.\nEstado: ${display.estado}`,
      techoRespaldo,
    );
    return resultado;
  }

  // Transitorio, timeout, límite de tasa o respuesta ilegible: NO sabemos si la
  // edición llegó. Mandar un segundo mensaje «por si acaso» convertiría una
  // incertidumbre en un duplicado seguro. Solo queda constancia en el log.
  return resultado;
}

/**
 * Ejecuta la acción pulsada. Devuelve la etiqueta del desenlace para el log.
 *
 * `answerCallbackQuery` se gasta UNA sola vez por callback: Telegram no admite
 * una segunda respuesta a la misma consulta. Por eso en el paso final el ACK va
 * PRIMERO —para parar el reloj que gira en el móvil de quien pulsó— y el
 * desenlace se comunica exclusivamente reescribiendo el mensaje.
 */
async function ejecutar(
  sender: TelegramCallbackSender,
  config: CallbackConfig,
  callback: TelegramCallback,
  action: CallbackAction,
  attemptId: string,
  deadline: InvocationDeadline,
): Promise<{ outcome: string; transport: string }> {
  // Sin cuerpo no hay dónde enseñar el resultado, y una decisión que nadie ve
  // es peor que una decisión no tomada. Se corta en la puerta, para TODAS las
  // acciones: permitir el primer toque y bloquear el segundo dejaría a quien
  // atiende atrapado en un teclado que no lleva a ninguna parte.
  if (callback.messageKind === 'inaccessible') {
    const r = await responderCallback(sender, callback, deadline, {
      text: ACK_SIN_CUERPO,
      showAlert: true,
    });
    return { outcome: 'message_unusable', transport: clasificarOpcional(r) };
  }

  const paso = stepForAction(action);
  const decision = decisionForAction(action);

  // ── Primer toque y «volver»: SOLO cambian el teclado ──────────────────────
  //
  // Ni una consulta a la base, ni un WhatsApp. Es lo que hace que pulsar sin
  // querer no cueste nada.
  if (paso === 'prompt' || paso === 'back') {
    const ack = await responderCallback(sender, callback, deadline);

    const teclado =
      paso === 'back' || decision === null
        ? initialKeyboard(attemptId, config.callbackSecret)
        : confirmKeyboard(decision, attemptId, config.callbackSecret);

    if (teclado === null) {
      return { outcome: 'keyboard_unavailable', transport: clasificarOpcional(ack) };
    }

    const techo = telegramOpBudgetMs(deadline, TELEGRAM_CALLBACK_TIMEOUT_MS);
    if (techo === null) {
      return { outcome: paso === 'back' ? 'back' : 'prompt', transport: 'no_budget' };
    }

    const r = await sender.editMessageReplyMarkup(
      { messageId: callback.messageId, replyMarkup: teclado },
      techo,
    );
    return { outcome: paso === 'back' ? 'back' : 'prompt', transport: clasificar(r) };
  }

  // ── Segundo toque: aquí sí se decide ──────────────────────────────────────
  if (decision === null) return { outcome: 'noop', transport: 'skipped' };

  // El ACK va ANTES de tocar la base: la ventana de Telegram para responder es
  // corta y la decisión puede tardar lo que tarde Kapso.
  await responderCallback(sender, callback, deadline, { text: ACK_PROCESANDO });

  // UNA sola vez. Sin reintento: repetir un CAS es decisión de la persona, y
  // si esta llamada fallara, el siguiente intento sale por `repeated`.
  //
  // El `deadline` NO acota esta llamada: viaja para lo que viene DESPUÉS del
  // CAS —el aviso al cliente y el historial—. La RPC en sí no se cancela nunca.
  const outcome = await decidePaymentAttempt({ attemptId, decision, deadline });

  const display = describeOutcome(outcome, Date.now());
  const transporte = await mostrarResultado(
    sender,
    config,
    callback,
    callback.messageBody ?? '',
    display,
    attemptId,
    deadline,
  );

  const etiqueta = outcome.ok
    ? `${outcome.reviewStatus}${outcome.repeated ? '_repeated' : ''}${
        outcome.notification === 'failed' ? '_notice_failed' : ''
      }`
    : outcome.reason;

  return { outcome: etiqueta, transport: clasificarOpcional(transporte) };
}

export async function POST(request: Request): Promise<Response> {
  // ── 0 · EL RELOJ, una sola vez (Fase 6D.3.E.1) ────────────────────────────
  //
  // Un deadline ABSOLUTO fijado aquí dentro, nunca en el ámbito del módulo: uno
  // de módulo se congelaría en el arranque de la lambda y las invocaciones
  // siguientes lo verían vencido desde el primer milisegundo.
  //
  // Se crea antes que nada y se pasa entero hacia abajo. No hay un segundo
  // reloj en ningún punto de la cadena: cada operación pregunta a este cuánto
  // queda, y por eso la cuenta no puede mentir en el caso lento.
  const deadline = createInvocationDeadline(Date.now());

  // ── 1 · Configuración ─────────────────────────────────────────────────────
  let config: CallbackConfig | null = null;
  try {
    config = readCallbackConfig(getServerEnv());
  } catch {
    // Entorno incompleto. Se trata igual que una configuración inválida: sin
    // detalle y sin distinguirlo de un secreto equivocado.
    config = null;
  }
  if (config === null) return noAutorizado();

  // ── 2 y 3 · El header, en tiempo constante ────────────────────────────────
  //
  // ANTES de leer el cuerpo. Un JSON de megabytes no debe llegar a parsearse
  // por una petición que no trae el secreto.
  const recibido401 = request.headers.get(HEADER_SECRETO) ?? '';
  if (!safeCompare(recibido401, config.webhookSecret)) return noAutorizado();

  // A partir de aquí el emisor es construible: la petición viene de Telegram.
  const sender = createTelegramCallbackSender({
    botToken: config.botToken,
    chatId: config.chatId,
  });

  try {
    // ── 4 · Cuerpo ──────────────────────────────────────────────────────────
    let update: unknown;
    try {
      update = await request.json();
    } catch {
      log.warn('telegram_callback_ignored', { reason: 'invalid_json' });
      return recibido();
    }

    // ── 5 · Forma del callback ──────────────────────────────────────────────
    const parsed = parseCallbackUpdate(update);
    if (!parsed.ok) {
      log.warn('telegram_callback_ignored', { reason: parsed.reason });
      return recibido();
    }
    const callback = parsed.callback;

    // ── 6 · El chat ─────────────────────────────────────────────────────────
    //
    // Pertenecer a un grupo no autoriza nada, pero estar en OTRO descalifica
    // de entrada. No se responde el callback: decirle algo a quien pulsa desde
    // un chat ajeno confirmaría que el bot está vivo ahí.
    if (String(callback.chatId) !== config.chatId) {
      log.warn('telegram_callback_ignored', {
        reason: 'chat_mismatch',
        telegram_user_id: callback.telegramUserId,
      });
      return recibido();
    }

    // ── 6 · La firma del botón ──────────────────────────────────────────────
    //
    // ANTES de preguntar por la membresía (6D.3.E): verificar a una persona
    // cuesta una llamada a Telegram, y un token que ya sabemos falso no la vale.
    const token = parseCallbackToken(callback.callbackData, config.callbackSecret);
    if (!token.ok) {
      // ── Se responde, con un aviso GENÉRICO (hardening M2) ─────────────────
      //
      // Quien llega hasta aquí ya pasó el secreto del webhook y el chat: está
      // pulsando un botón de NUESTRO grupo, con un dato que ya no vale —secreto
      // rotado, formato viejo—. Dejarle el reloj girando no protege nada, y
      // esta es la razón: quien pudiera probar tokens ya distingue el válido
      // del inválido mirando si el mensaje del grupo se edita. El canal lateral
      // es público en el propio chat, así que callar cuesta usabilidad y no
      // compra confidencialidad.
      //
      // Que la membresía todavía no se haya comprobado no afloja nada: el aviso
      // es el mismo para todos y no revela si esa persona sigue en el grupo.
      //
      // El texto no menciona la firma. Dice que la acción no vale, que es
      // cierto sea cual sea el motivo.
      let transport = 'skipped';
      try {
        transport = clasificarOpcional(
          await responderCallback(sender, callback, deadline, {
            text: ACK_ACCION_INVALIDA,
            showAlert: true,
          }),
        );
      } catch {
        // Avisar es cortesía. Que falle no puede cambiar el desenlace de la
        // petición: sigue siendo un update procesado y sigue siendo un 200.
        transport = 'threw';
      }

      // SIN `attempt_id`: la firma no se verificó, así que lo que trae el token
      // no es un identificador nuestro sino texto de quien pulsó. Registrarlo
      // dejaría escribir en nuestros logs a cualquiera que llegue hasta aquí.
      log.warn('telegram_callback_ignored', {
        reason: 'signature_invalid',
        telegram_user_id: callback.telegramUserId,
        transport,
      });
      return recibido();
    }

    // ── 7 · La membresía ACTUAL del grupo (6D.3.E) ──────────────────────────
    //
    // En CADA pulsación, incluida la confirmación final. Ese «cada» es la
    // función entera: alguien expulsado entre el primer toque y el segundo
    // encuentra la puerta cerrada en el segundo, que es justo el hueco que una
    // comprobación hecha una sola vez dejaría abierto.
    const membresia = await verificarMembresia(config, callback.telegramUserId, deadline);
    if (membresia.kind !== 'member') {
      // Un fallo de verificación NO dice que la persona esté fuera: dice que no
      // lo sabemos. Los dos textos son distintos porque los dos hechos lo son, y
      // porque uno invita a reintentar y el otro no.
      const texto = membresia.kind === 'not_member' ? ACK_NO_ES_MIEMBRO : ACK_SIN_VERIFICAR;

      let transport = 'skipped';
      try {
        transport = clasificarOpcional(
          await responderCallback(sender, callback, deadline, {
            text: texto,
            showAlert: true,
          }),
        );
      } catch {
        // Avisar es cortesía; que falle no cambia el desenlace. Lo que importa
        // ya ocurrió: NO se decidió nada.
        transport = 'threw';
      }

      // El `attempt_id` sí puede registrarse: la firma ya está verificada, así
      // que es un identificador nuestro y no texto de quien pulsó.
      log.warn('telegram_callback_denied', {
        reason:
          membresia.kind === 'not_member'
            ? `not_member_${membresia.reason}`
            : `unverified_${membresia.code}`,
        action: token.action,
        attempt_id: token.attemptId,
        telegram_user_id: callback.telegramUserId,
        transport,
      });
      return recibido();
    }

    // ── 8 · Y solo ahora, el flujo ──────────────────────────────────────────
    const { outcome, transport } = await ejecutar(
      sender,
      config,
      callback,
      token.action,
      token.attemptId,
      deadline,
    );

    log.info('telegram_callback', {
      action: token.action,
      attempt_id: token.attemptId,
      telegram_user_id: callback.telegramUserId,
      // De una unión CERRADA nuestra, no la cadena que vino en la respuesta.
      member_status: membresia.status,
      outcome,
      transport,
    });

    return recibido();
  } catch {
    // Ya autenticado: cualquier fallo interno es nuestro. Se responde 200 para
    // que Telegram no lo reintente en bucle, y NO se registra el error crudo —
    // podría traer el cuerpo del update o detalle del proveedor.
    log.error('telegram_callback_failed');
    return recibido();
  }
}
