import type { PaymentProofReviewStatus } from '@/types/database';

/**
 * DECISIÓN HUMANA SOBRE UN INTENTO DE PAGO (5D.9J) — lógica pura.
 *
 * Sucede a `proof-review.ts`, que decidía sobre ARCHIVOS. La diferencia no es
 * cosmética: aquella permitía aceptar una foto y rechazar el PDF del mismo pago,
 * porque cada fila tenía su propio `review_status` y su propio botón. Aquí la
 * decisión es una por episodio, y el CAS vive en `payment_attempts`.
 *
 * ── Qué NO cambia respecto a 5D.8 / 5D.9H ───────────────────────────────────
 *
 *   · Las transiciones siguen siendo `pending_review → accepted | rejected`, y
 *     no hay vuelta atrás. Sigue sin existir `reviewed_by`, y una corrección
 *     anónima sobre dinero sigue siendo peor que el error.
 *
 *   · Los efectos cuelgan de GANAR EL CAS, nunca del estado final. Una
 *     repetición termina también en `accepted` y NO vuelve a avisar a nadie: es
 *     lo que impide que un doble clic mande dos WhatsApp.
 *
 *   · Un fallo de WhatsApp no revierte la decisión. El pago queda aceptado y lo
 *     que se reporta es que el aviso no salió, para que alguien lo diga a mano.
 *
 *   · `orders.status` no se toca. Dinero y operación van separados.
 *
 * ── Qué SÍ cambia, y es lo importante ───────────────────────────────────────
 *
 * `rejected` ahora hace algo: libera la ranura de `uq_payment_attempts_live`
 * —el índice cubre `('pending_review','accepted')`, y un rechazado sale del
 * predicado— así que el mismo pedido puede volver a tener un episodio vivo y el
 * cliente puede reintentar el pago. Antes, rechazar un comprobante no
 * desbloqueaba nada.
 *
 * El MENSAJE automático de rechazo sigue fuera de alcance (9J.4). Dejarlo fuera
 * no afecta a la integridad: el estado cambia, la ranura se libera y el nuevo
 * intento se abre solo cuando llegue otro comprobante. Lo único que falta es
 * avisar al cliente, y eso hoy lo hace el mostrador.
 */

export const ATTEMPT_DECISIONS = ['accepted', 'rejected'] as const;
export type AttemptDecision = (typeof ATTEMPT_DECISIONS)[number];

export function isAttemptDecision(value: unknown): value is AttemptDecision {
  return typeof value === 'string' && (ATTEMPT_DECISIONS as readonly string[]).includes(value);
}

/** Identificador de intento. Es un handle, JAMÁS una autorización. */
export const ATTEMPT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Lo que devuelve `decide_payment_attempt`, ya en forma de TypeScript.
 *
 * Los cinco desenlaces son los cinco que puede devolver la RPC, y ninguno es un
 * error de transporte: un 23505 tampoco sale por aquí como excepción, sale como
 * `already_settled`. Eso es lo que impide que una carrera se convierta en un 500
 * genérico en el navegador.
 *
 * `customerPhone` viaja SOLO en `won`, y solo hasta el notificador. Nunca entra
 * en `AttemptReviewOutcome`, así que no puede acabar en el navegador por un
 * descuido de serialización.
 */
export type AttemptDecideResult =
  /** Este CAS ganó. Es el único que produce efectos. */
  | { outcome: 'won'; customerPhone: string; reviewedAt: string }
  /** Ya estaba en el estado pedido. Doble clic, no conflicto. */
  | { outcome: 'repeated'; reviewStatus: AttemptDecision; reviewedAt: string | null }
  /** Otra persona decidió lo contrario. */
  | { outcome: 'conflict'; reviewStatus: PaymentProofReviewStatus | null }
  | { outcome: 'not_found' }
  /**
   * El índice vivo rechazó la transición.
   *
   * Hoy es imposible —`pending_review → accepted` mantiene la fila dentro del
   * predicado con la misma clave— y se modela igualmente: un invariante que hoy
   * se demuestra imposible no debe convertirse mañana en un 500 si alguien
   * cambia el índice.
   */
  | { outcome: 'already_settled' };

/** Desenlace del aviso al cliente. `undefined` = no tocaba mandarlo. */
export type AttemptNotification = 'sent' | 'failed';

export type AttemptReviewFailure = 'not_found' | 'conflict' | 'already_settled';

export type AttemptReviewOutcome =
  | {
      ok: true;
      reviewStatus: AttemptDecision;
      /** Instante REAL de la decisión. En una repetición, el de la original. */
      reviewedAt: string | null;
      repeated: boolean;
      notification?: AttemptNotification;
    }
  | {
      ok: false;
      reason: AttemptReviewFailure;
      /** Estado vigente cuando se conoce. Permite decir qué quedó de verdad. */
      current: PaymentProofReviewStatus | null;
    };

export interface AttemptReviewPort {
  /**
   * La RPC `decide_payment_attempt`. NUNCA lanza por una carrera: las carreras
   * salen como desenlace tipado.
   *
   * Devuelve el teléfono de LA FILA QUE ESTE CAS GANÓ, no de una lectura
   * aparte: entre leer y escribir cabe otra petición entera, y el destinatario
   * tiene que ser el de la decisión que se acaba de tomar.
   */
  decide(input: {
    attemptId: string;
    decision: AttemptDecision;
    reviewedAt: string;
  }): Promise<AttemptDecideResult>;
}

export interface AttemptReviewDeps {
  port: AttemptReviewPort;
  clock: () => Date;
  /**
   * Aviso al cliente, SOLO cuando este CAS ganó por primera vez con `accepted`.
   *
   * Es una función y no un dato de salida a propósito: así el teléfono nunca
   * entra en `AttemptReviewOutcome`. Lo que sale de aquí es un desenlace, no un
   * destinatario.
   *
   * NUNCA lanza: un fallo de WhatsApp no puede deshacer un pago confirmado.
   */
  notifyAccepted?(customerPhone: string): Promise<AttemptNotification>;
  /**
   * Lo mismo para `rejected` (5D.9K). Puerto SEPARADO, no un parámetro del de
   * arriba: los dos textos dicen cosas opuestas, y una sola función con un
   * `kind` habría dejado una línea entre «tu pago está confirmado» y «tu pago
   * no se pudo confirmar».
   *
   * Opcional igual que aquél: sin él, rechazar sigue funcionando y nadie avisa
   * — que es exactamente el comportamiento anterior a 5D.9K.
   */
  notifyRejected?(customerPhone: string): Promise<AttemptNotification>;
}

/**
 * Decide un intento de pago.
 *
 * `reviewedAt` lo pone el SERVIDOR. El navegador no propone la hora de una
 * decisión de dinero.
 */
export async function reviewPaymentAttempt(
  input: { attemptId: string; decision: AttemptDecision },
  deps: AttemptReviewDeps,
): Promise<AttemptReviewOutcome> {
  const reviewedAt = deps.clock().toISOString();

  const r = await deps.port.decide({
    attemptId: input.attemptId,
    decision: input.decision,
    reviewedAt,
  });

  switch (r.outcome) {
    case 'won': {
      // ── LA SEÑAL PARA AVISAR ES HABER GANADO ──────────────────────────────
      //
      // No que el estado final sea el pedido. Una repetición también termina en
      // `accepted` o en `rejected` y sale por la rama de abajo sin llamar a
      // nadie: por eso un doble clic no manda un segundo WhatsApp, y por eso
      // `conflict`, `not_found` y `already_settled` no mandan ninguno.
      //
      // Los dos avisos son excluyentes por construcción: `decision` es uno de
      // dos valores y cada rama llama a su puerto. No hay estado en el que
      // salgan los dos.
      let notification: AttemptNotification | undefined;
      const avisar =
        input.decision === 'accepted' ? deps.notifyAccepted : deps.notifyRejected;
      if (avisar) {
        try {
          notification = await avisar(r.customerPhone);
        } catch {
          // Los puertos reales NO lanzan; devuelven `failed`. Si uno lo hiciera
          // —un `await` mal puesto dentro de la fábrica, por ejemplo— la
          // excepción subiría hasta la server action, que la traduciría a
          // «no se pudo registrar la decisión». Sería mentir: la decisión YA
          // está escrita. Aquí se degrada a `failed`, que es la verdad.
          notification = 'failed';
        }
      }
      return {
        ok: true,
        reviewStatus: input.decision,
        reviewedAt: r.reviewedAt,
        repeated: false,
        notification,
      };
    }

    case 'repeated':
      return {
        ok: true,
        reviewStatus: r.reviewStatus,
        // El instante REAL de la decisión original, nunca el de ahora.
        reviewedAt: r.reviewedAt,
        repeated: true,
      };

    case 'conflict':
      return { ok: false, reason: 'conflict', current: r.reviewStatus };

    case 'not_found':
      return { ok: false, reason: 'not_found', current: null };

    case 'already_settled':
      return { ok: false, reason: 'already_settled', current: null };
  }
}

// ── Textos ──────────────────────────────────────────────────────────────────

export const ATTEMPT_REVIEW_ACTION_LABEL: Readonly<Record<AttemptDecision, string>> = Object.freeze({
  accepted: 'Confirmar pago',
  rejected: 'Rechazar',
});

/**
 * Las DOS piden confirmación. Rechazar tampoco es inocuo: no destruye el
 * archivo, pero gasta la única decisión que ese episodio va a admitir nunca.
 */
export const ATTEMPT_REVIEW_CONFIRM_PROMPT: Readonly<Record<AttemptDecision, string>> =
  Object.freeze({
    accepted: '¿Confirmar que revisaste el comprobante y el pago es correcto?',
    rejected: '¿Confirmar que deseas rechazar este pago?',
  });

export const ATTEMPT_REVIEW_CONFIRM_LABEL: Readonly<Record<AttemptDecision, string>> = Object.freeze(
  {
    accepted: 'Sí, confirmar pago',
    rejected: 'Sí, rechazar',
  },
);

/**
 * La decisión SÍ quedó escrita; lo que falló fue avisar al cliente.
 *
 * Un texto por decisión, y no uno genérico: decirle a quien acaba de rechazar
 * un pago que «el pago quedó confirmado» sería peor que no decir nada. Cada uno
 * evita las dos lecturas equivocadas de su caso —que la decisión no se
 * registró, y que el cliente ya está enterado— y las dos terminan con la única
 * acción que queda pendiente, que es humana.
 */
export const ATTEMPT_REVIEW_NOTICE_FAILED_MESSAGE: Readonly<Record<AttemptDecision, string>> =
  Object.freeze({
    accepted:
      'Pago confirmado, pero no se pudo enviar el aviso por WhatsApp.\nAvísale tú al cliente.',
    rejected:
      'Pago rechazado, pero no se pudo enviar el aviso por WhatsApp.\nAvísale tú al cliente.',
  });

export const ATTEMPT_REVIEW_ERROR_TEXT: Readonly<Record<string, string>> = Object.freeze({
  conflict: 'Otra persona ya decidió este pago. Se recargó su estado.',
  not_found: 'Este pago ya no está disponible.',
  // No se dice «conflicto»: el estado del pedido cambió por debajo y recargar es
  // lo único que hay que hacer.
  already_settled: 'Este pedido ya tiene un pago resuelto. Se recargó su estado.',
  unauthorized: 'Tu sesión expiró. Vuelve a iniciar sesión.',
  invalid_decision: 'Acción no válida.',
  error: 'No se pudo registrar la decisión. Intenta de nuevo.',
});
