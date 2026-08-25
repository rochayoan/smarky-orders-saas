import { getServerEnv } from '@/lib/env/env';
import { log } from '@/lib/log';
import { safeCompare } from '@/lib/security/compare';
import {
  createTelegramCallbackSender,
  createTelegramMediaSender,
  TELEGRAM_CAPTION_MAX_CHARS,
  TELEGRAM_KEYBOARD_REMOVED,
  type TelegramCallbackSender,
  type TelegramOutcome,
} from '@/lib/alerts/telegram';
import { decidePaymentAttempt } from '@/lib/payment-proof/decide-attempt';
import { readCallbackConfig, type CallbackConfig } from '@/lib/telegram/callback-config';
import { parseCallbackToken, type CallbackAction } from '@/lib/telegram/callback-token';
import { parseCallbackUpdate, type TelegramCallback } from '@/lib/telegram/callback-update';
import {
  ACK_ACCION_INVALIDA,
  ACK_NO_AUTORIZADO,
  ACK_PROCESANDO,
  ACK_SIN_CUERPO,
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
 * ── Esta ruta nace INERTE ───────────────────────────────────────────────────
 *
 * Existe, se despliega y no hace nada, por tres razones a la vez: los avisos
 * todavía no llevan botones (subfase D), el webhook no está registrado en
 * Telegram, y sin las cinco variables completas todo termina en 401 antes de
 * leer el cuerpo. Cualquiera de las tres basta; están las tres.
 *
 * ── No hay una segunda implementación de decisiones ─────────────────────────
 *
 * Lo único que esta ruta sabe hacer con un pago es llamar a
 * `decidePaymentAttempt`, el mismo flujo que usa el panel desde 6D.3.B. El CAS,
 * la idempotencia y los avisos de WhatsApp viven ahí y no se replican aquí.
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
export const maxDuration = 15;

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
): Promise<TelegramOutcome> {
  const esCaption = callback.messageKind === 'caption';
  const max = esCaption ? TELEGRAM_CAPTION_MAX_CHARS : TELEGRAM_TEXT_MAX_CHARS;
  const nuevo = applyDecisionToCaption(cuerpo, display, max);
  const teclado =
    keyboardAfterOutcome(display, attemptId, config.callbackSecret) ?? TELEGRAM_KEYBOARD_REMOVED;

  const resultado = esCaption
    ? await sender.editMessageCaption({
        messageId: callback.messageId,
        caption: nuevo,
        replyMarkup: teclado,
      })
    : await sender.editMessageText({
        messageId: callback.messageId,
        text: nuevo,
        replyMarkup: teclado,
      });

  // Rechazo PERMANENTE y verificado: la edición no ocurrió y no va a ocurrir.
  // Un mensaje nuevo y corto es lo único que evita que una decisión tomada
  // quede invisible en el grupo. No lleva teléfono, ni callback_data, ni nada
  // del cuerpo original más allá del estado.
  if (resultado.kind === 'permanent') {
    const respaldo = createTelegramMediaSender({
      botToken: config.botToken,
      chatId: config.chatId,
    });
    await respaldo.sendText(
      `No se pudo actualizar el aviso anterior.\nEstado: ${display.estado}`,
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
): Promise<{ outcome: string; transport: string }> {
  // Sin cuerpo no hay dónde enseñar el resultado, y una decisión que nadie ve
  // es peor que una decisión no tomada. Se corta en la puerta, para TODAS las
  // acciones: permitir el primer toque y bloquear el segundo dejaría a quien
  // atiende atrapado en un teclado que no lleva a ninguna parte.
  if (callback.messageKind === 'inaccessible') {
    const r = await sender.answerCallbackQuery({
      callbackQueryId: callback.callbackQueryId,
      text: ACK_SIN_CUERPO,
      showAlert: true,
    });
    return { outcome: 'message_unusable', transport: clasificar(r) };
  }

  const paso = stepForAction(action);
  const decision = decisionForAction(action);

  // ── Primer toque y «volver»: SOLO cambian el teclado ──────────────────────
  //
  // Ni una consulta a la base, ni un WhatsApp. Es lo que hace que pulsar sin
  // querer no cueste nada.
  if (paso === 'prompt' || paso === 'back') {
    const ack = await sender.answerCallbackQuery({
      callbackQueryId: callback.callbackQueryId,
    });

    const teclado =
      paso === 'back' || decision === null
        ? initialKeyboard(attemptId, config.callbackSecret)
        : confirmKeyboard(decision, attemptId, config.callbackSecret);

    if (teclado === null) return { outcome: 'keyboard_unavailable', transport: clasificar(ack) };

    const r = await sender.editMessageReplyMarkup({
      messageId: callback.messageId,
      replyMarkup: teclado,
    });
    return { outcome: paso === 'back' ? 'back' : 'prompt', transport: clasificar(r) };
  }

  // ── Segundo toque: aquí sí se decide ──────────────────────────────────────
  if (decision === null) return { outcome: 'noop', transport: 'skipped' };

  // El ACK va ANTES de tocar la base: la ventana de Telegram para responder es
  // corta y la decisión puede tardar lo que tarde Kapso.
  await sender.answerCallbackQuery({
    callbackQueryId: callback.callbackQueryId,
    text: ACK_PROCESANDO,
  });

  // UNA sola vez. Sin reintento: repetir un CAS es decisión de la persona, y
  // si esta llamada fallara, el siguiente intento sale por `repeated`.
  const outcome = await decidePaymentAttempt({ attemptId, decision });

  const display = describeOutcome(outcome, Date.now());
  const transporte = await mostrarResultado(
    sender,
    config,
    callback,
    callback.messageBody ?? '',
    display,
    attemptId,
  );

  const etiqueta = outcome.ok
    ? `${outcome.reviewStatus}${outcome.repeated ? '_repeated' : ''}${
        outcome.notification === 'failed' ? '_notice_failed' : ''
      }`
    : outcome.reason;

  return { outcome: etiqueta, transport: clasificar(transporte) };
}

export async function POST(request: Request): Promise<Response> {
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

    // ── 7 · La persona ──────────────────────────────────────────────────────
    if (!config.allowedUserIds.has(callback.telegramUserId)) {
      const r = await sender.answerCallbackQuery({
        callbackQueryId: callback.callbackQueryId,
        text: ACK_NO_AUTORIZADO,
        showAlert: true,
      });
      log.warn('telegram_callback_denied', {
        reason: 'user_not_allowed',
        telegram_user_id: callback.telegramUserId,
        transport: clasificar(r),
      });
      return recibido();
    }

    // ── 8 · La firma del botón ──────────────────────────────────────────────
    const token = parseCallbackToken(callback.callbackData, config.callbackSecret);
    if (!token.ok) {
      // ── Se responde, con un aviso GENÉRICO (hardening M2) ─────────────────
      //
      // Quien llega hasta aquí ya pasó el secreto del webhook, el chat y la
      // lista de autorizados: es tu gente, con un botón que ya no vale —secreto
      // rotado, formato viejo—. Dejarle el reloj girando no protege nada, y
      // esta es la razón: quien pudiera probar tokens ya distingue el válido
      // del inválido mirando si el mensaje del grupo se edita. El canal lateral
      // es público en el propio chat, así que callar cuesta usabilidad y no
      // compra confidencialidad.
      //
      // El texto no menciona la firma. Dice que la acción no vale, que es
      // cierto sea cual sea el motivo.
      let transport = 'skipped';
      try {
        transport = clasificar(
          await sender.answerCallbackQuery({
            callbackQueryId: callback.callbackQueryId,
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

    // ── 9 · Y solo ahora, el flujo ──────────────────────────────────────────
    const { outcome, transport } = await ejecutar(
      sender,
      config,
      callback,
      token.action,
      token.attemptId,
    );

    log.info('telegram_callback', {
      action: token.action,
      attempt_id: token.attemptId,
      telegram_user_id: callback.telegramUserId,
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
