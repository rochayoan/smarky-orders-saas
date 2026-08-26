import 'server-only';

import {
  reviewPaymentAttempt,
  type AttemptDecision,
  type AttemptNotification,
  type AttemptReviewFailure,
} from '@/lib/dashboard/attempt-review';
import { createSupabaseAttemptReviewPort } from '@/lib/dashboard/proofs-data-source';
import type { PaymentProofReviewStatus } from '@/types/database';
import type { InvocationDeadline } from './notice-budget';
import {
  createPaymentProofAcceptedNotice,
  createPaymentProofRejectedNotice,
} from './service';

/**
 * EL FLUJO COMPARTIDO DE DECISIÓN (Fase 6D.3.B) — server-only.
 *
 * ── Por qué existe ──────────────────────────────────────────────────────────
 *
 * Este cableado vivía DENTRO de `reviewPaymentAttemptAction`. Mientras el panel
 * fue el único sitio desde donde se decidía un pago, eso estaba bien: la Server
 * Action era a la vez la frontera y el cableado, y no había nada que compartir.
 *
 * En cuanto Telegram pueda decidir, deja de estarlo. Un segundo cableado sería
 * una segunda respuesta a preguntas que ya tienen una: cuándo se avisa al
 * cliente, qué pasa si el aviso falla, qué significa un doble clic. Dos
 * implementaciones de eso no divergen el día que se escriben; divergen tres
 * meses después, cuando alguien arregla una y no sabe que existe la otra —y la
 * que no se arregló es la que manda WhatsApp sobre dinero.
 *
 * Así que se extrae ANTES de que exista el segundo consumidor. Hacerlo después
 * habría significado escribir el duplicado primero.
 *
 * ── Qué NO se movió, y por qué ──────────────────────────────────────────────
 *
 * La autenticación, la validación de entrada y `revalidatePath` se quedan en la
 * Server Action. No son del dominio, y sobre todo: cada frontera se autoriza de
 * una forma distinta, así que no hay una sola comprobación que subir aquí.
 *
 *   PANEL     sesión del dashboard: cookie firmada y contraseña compartida.
 *   TELEGRAM  cuatro puertas encadenadas (6D.3.E) — el secreto del webhook en
 *             la cabecera, el chat configurado, la firma HMAC del `callback_data`
 *             y la MEMBRESÍA ACTUAL en el supergrupo, consultada a Telegram en
 *             cada pulsación.
 *
 * La sesión del panel no significa nada para un callback de Telegram, y la
 * membresía de un grupo no significa nada para el panel. Subir cualquiera de
 * las dos aquí obligaría a la otra frontera a fingirla para poder decidir.
 *
 * Y `revalidatePath` no tiene sentido fuera de Next.
 *
 * ── Lo que este módulo garantiza ────────────────────────────────────────────
 *
 *   · La RPC `decide_payment_attempt` se ejecuta EXACTAMENTE una vez. No hay
 *     reintento: un reintento sobre un CAS ya resuelto es indistinguible de un
 *     doble clic, y quien decide si se repite es la persona, no el código.
 *
 *   · El aviso al cliente cuelga de GANAR el CAS, nunca del estado final. Es
 *     la regla de 5D.9H y se conserva intacta porque es la única que impide que
 *     dos pulsaciones manden dos WhatsApp.
 *
 *   · Un fallo de WhatsApp NO revierte la decisión. El pago queda decidido y lo
 *     que se reporta es que el aviso no salió.
 *
 *   · `orders.status` no se toca. Dinero y operación van separados.
 *
 * No hay lógica nueva aquí. Todo lo que decide sigue estando en
 * `reviewPaymentAttempt` (puro, con sus propias pruebas) y en la RPC (0022).
 * Esto es cableado: construye los puertos reales y traduce el desenlace.
 */

export type DecideAttemptOutcome =
  /**
   * La decisión está escrita. `repeated` distingue los dos caminos que llegan
   * aquí, y esa distinción es justo la que el panel tira y Telegram necesita:
   *
   *   repeated = false  este CAS ganó. Si tocaba avisar, se avisó.
   *   repeated = true   ya estaba en ese estado. NADIE ha sido avisado ahora,
   *                     y `reviewedAt` es el de la decisión ORIGINAL.
   */
  | {
      ok: true;
      reviewStatus: AttemptDecision;
      reviewedAt: string | null;
      repeated: boolean;
      /**
       * Desenlace del aviso, SEPARADO del de la persistencia a propósito.
       *
       * `undefined` = no tocaba mandarlo (una repetición), que no es lo mismo
       * que haber fallado. Telegram necesita los tres valores para decidir si
       * pinta la advertencia de «contactar manualmente» en el mensaje.
       */
      notification?: AttemptNotification;
    }
  /** El CAS no se aplicó y se sabe por qué. `current` es el estado vigente. */
  | { ok: false; reason: AttemptReviewFailure; current: PaymentProofReviewStatus | null }
  /**
   * La persistencia falló. Va SEPARADO de los anteriores y sin `current`: no se
   * conoce el estado, y devolver `current: null` afirmaría que se sabe que no
   * hay ninguno.
   *
   * Importa para quien reintenta: PostgREST abre una transacción por llamada,
   * así que un error de la RPC significa que no se escribió nada. Volver a
   * intentarlo es seguro — y si el fallo hubiera sido un timeout, donde no se
   * sabe si llegó a escribirse, también lo es: el segundo intento sale por
   * `repeated` y no manda un segundo WhatsApp.
   */
  | { ok: false; reason: 'error' };

/**
 * Decide un intento de pago y avisa al cliente si este CAS ganó.
 *
 * NUNCA lanza. Todos los desenlaces —incluido el fallo de base— salen tipados,
 * porque quien llama puede ser un webhook que tiene que contestar 200 aunque
 * todo se haya torcido.
 *
 * `attemptId` es un handle, JAMÁS una autorización: quien llama ya comprobó que
 * puede decidir antes de llegar aquí.
 */
export async function decidePaymentAttempt(input: {
  attemptId: string;
  decision: AttemptDecision;
  /**
   * Presupuesto de la invocación (Fase 6D.3.E.1). OPCIONAL, y hoy solo lo pasa
   * el webhook de Telegram.
   *
   * Ausente = comportamiento idéntico al anterior a esta subfase, que es lo que
   * conserva el panel byte a byte: sus dos llamadas siguen siendo
   * `decidePaymentAttempt({ attemptId, decision })`.
   *
   * Acota EXCLUSIVAMENTE lo que viene DESPUÉS del CAS: el aviso al cliente y
   * las dos escrituras de historial. La RPC nunca lo ve — ver abajo.
   */
  deadline?: InvocationDeadline;
}): Promise<DecideAttemptOutcome> {
  try {
    const outcome = await reviewPaymentAttempt(
      { attemptId: input.attemptId, decision: input.decision },
      {
        // SIN presupuesto y SIN `AbortSignal`, deliberadamente (6D.3.E.1).
        //
        // Cancelar la petición HTTP de la RPC no demuestra que PostgreSQL haya
        // revertido: un COMMIT ya confirmado cuya respuesta se pierde quedaría
        // como decisión escrita que este código interpreta como fallo, sin
        // WhatsApp y sin forma de recuperar —la rama `repeated` del RPC ni
        // siquiera devuelve el teléfono—. Un techo aquí convertiría una
        // ventana rara en una rutinaria disparada por reloj.
        //
        // Hay un guardián en `decide-attempt.test.ts` que impide reintroducirlo.
        port: createSupabaseAttemptReviewPort(),
        clock: () => new Date(),
        // El teléfono sale de la fila que el CAS ganó, entra aquí y aquí muere:
        // no aparece en ningún valor de retorno.
        //
        // Las fábricas se construyen DENTRO de cada lambda y no antes, así que
        // la decisión que no toca no abre cliente de Supabase ni de Kapso.
        notifyAccepted: (customerPhone) =>
          createPaymentProofAcceptedNotice(input.deadline).notify(customerPhone),
        notifyRejected: (customerPhone) =>
          createPaymentProofRejectedNotice(input.deadline).notify(customerPhone),
      },
    );

    if (outcome.ok) {
      return {
        ok: true,
        reviewStatus: outcome.reviewStatus,
        reviewedAt: outcome.reviewedAt,
        repeated: outcome.repeated,
        notification: outcome.notification,
      };
    }

    return { ok: false, reason: outcome.reason, current: outcome.current };
  } catch {
    // Saneado a propósito: ni SQL, ni stack, ni nombres de restricción. El
    // detalle de PostgREST no tiene por qué existir fuera del puerto.
    return { ok: false, reason: 'error' };
  }
}
