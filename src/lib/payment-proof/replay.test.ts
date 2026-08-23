import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  handlePaymentProofReplay,
  parseReplayRequest,
  REPLAY_MAX_WINDOW_MS,
  type ReplayDeps,
  type ReplayEventRow,
} from './replay';
import type { IntakeOutcome } from './intake';

/**
 * REPLAY DEL CUTOVER (5D.9J).
 *
 * Lo que se prueba aquí no es «devuelve los números correctos» —eso también—
 * sino las dos propiedades que hacen que este endpoint pueda existir sin
 * peligro: que solo llama al intake de comprobantes, y que correrlo dos veces
 * no captura dos veces.
 */

const TOKEN = 'token-interno-de-prueba';
const T0 = '2026-08-24T10:00:00.000Z';
const T2 = '2026-08-24T10:05:00.000Z';

/** Un evento entrante de Kapso con imagen, en la forma real del payload. */
function eventoConImagen(over: { id?: string; wamid?: string } = {}): ReplayEventRow {
  return {
    id: over.id ?? 'evt-1',
    eventName: 'whatsapp.message.received',
    // La forma REAL del payload de Kapso, igual que en
    // `payment-proof-recovery.test.ts`. Inventarse una forma propia haría que
    // este test pasara con un parser que en producción no entiende nada.
    payload: {
      phone_number_id: 'pnid-1',
      message: {
        id: over.wamid ?? 'wamid.COMPROBANTE_1',
        type: 'image',
        from: '+591 712-34567',
        image: { id: 'media-1', mime_type: 'image/jpeg', sha256: 'abc' },
        timestamp: 1_760_000_100,
        kapso: { direction: 'inbound', origin: 'customer', status: 'received' },
      },
      conversation: { id: 'kapso-conv-1', phone_number: '+591 712-34567' },
    },
    createdAt: T0,
  };
}

/** Un evento de texto: no trae adjunto y no es asunto del replay. */
function eventoDeTexto(): ReplayEventRow {
  return {
    id: 'evt-texto',
    eventName: 'whatsapp.message.received',
    payload: {
      phone_number_id: 'pnid-1',
      message: {
        id: 'wamid.TEXTO',
        type: 'text',
        from: '+591 712-34567',
        text: { body: 'hola' },
        timestamp: 1_760_000_100,
        kapso: { direction: 'inbound', origin: 'customer', status: 'received' },
      },
      conversation: { id: 'kapso-conv-1', phone_number: '+591 712-34567' },
    },
    createdAt: T0,
  };
}

function peticion(body: unknown, token: string | null = TOKEN): Request {
  return new Request('https://x/api/internal/payment-proof/replay', {
    method: 'POST',
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

function dobles(options: {
  eventos?: readonly ReplayEventRow[];
  yaCapturados?: readonly string[];
  outcome?: IntakeOutcome;
} = {}) {
  const capturas: string[] = [];
  const deps: ReplayDeps = {
    internalToken: TOKEN,
    store: {
      async listEventsInWindow() {
        return options.eventos ?? [eventoConImagen()];
      },
      async hasProof(wamid) {
        return (options.yaCapturados ?? []).includes(wamid);
      },
    },
    async capture(message) {
      capturas.push(message.providerMessageId ?? '');
      return (
        options.outcome ?? {
          result: 'captured',
          proofId: 'p-1',
          matchMethod: 'unresolved',
          attemptId: null,
          routingException: 'expired_target',
          notifyLate: true,
          notifyLateAttempt: false,
        }
      );
    },
  };
  return { deps, capturas };
}

describe('replay — la puerta', () => {
  it('sin Bearer interno no se pasa', async () => {
    const { deps, capturas } = dobles();
    const r = await handlePaymentProofReplay(
      peticion({ from: T0, to: T2, dryRun: true }, null),
      deps,
    );

    expect(r.status).toBe(401);
    expect(capturas).toEqual([]);
  });

  it('con un token equivocado tampoco', async () => {
    const { deps } = dobles();
    const r = await handlePaymentProofReplay(
      peticion({ from: T0, to: T2, dryRun: true }, 'otro'),
      deps,
    );
    expect(r.status).toBe(401);
  });

  it('sin token configurado en el servidor, fail-closed', async () => {
    const { deps } = dobles();
    const r = await handlePaymentProofReplay(peticion({ from: T0, to: T2, dryRun: true }), {
      ...deps,
      internalToken: null,
    });
    expect(r.status).toBe(401);
  });
});

describe('replay — la ventana', () => {
  it('`dryRun` tiene que venir EXPLÍCITO', () => {
    // Un default silencioso a `false` haría que un cuerpo mal escrito capturara
    // de verdad cuando se pedía un ensayo.
    expect(parseReplayRequest({ from: T0, to: T2 })).toEqual({ error: 'invalid_dry_run' });
  });

  it('rechaza ventanas invertidas o vacías', () => {
    expect(parseReplayRequest({ from: T2, to: T0, dryRun: true })).toEqual({
      error: 'invalid_window',
    });
    expect(parseReplayRequest({ from: T0, to: T0, dryRun: true })).toEqual({
      error: 'invalid_window',
    });
  });

  it('rechaza fechas que no lo son', () => {
    expect(parseReplayRequest({ from: 'ayer', to: T2, dryRun: true })).toEqual({
      error: 'invalid_window',
    });
  });

  it('rechaza una ventana demasiado ancha', () => {
    // Este endpoint captura comprobantes. Una ventana de meses lo convertiría
    // en un rescate retroactivo masivo que mandaría acuses por pagos viejos.
    const lejos = new Date(Date.parse(T0) + REPLAY_MAX_WINDOW_MS + 1).toISOString();
    expect(parseReplayRequest({ from: T0, to: lejos, dryRun: true })).toEqual({
      error: 'window_too_wide',
    });
  });

  it('acepta la ventana real del cutover: minutos', () => {
    expect(parseReplayRequest({ from: T0, to: T2, dryRun: true })).toEqual({
      from: T0,
      to: T2,
      dryRun: true,
    });
  });
});

describe('replay — qué cuenta y qué toca', () => {
  it('dryRun informa y NO captura nada', async () => {
    const { deps, capturas } = dobles();
    const r = await handlePaymentProofReplay(peticion({ from: T0, to: T2, dryRun: true }), deps);

    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ eventos: 1, conMedia: 1, yaCapturados: 0, pendientes: 1 });
    expect(capturas).toEqual([]);
  });

  it('la pasada real captura lo pendiente y reporta el desenlace', async () => {
    const { deps, capturas } = dobles();
    const r = await handlePaymentProofReplay(peticion({ from: T0, to: T2, dryRun: false }), deps);

    expect(capturas).toEqual(['wamid.COMPROBANTE_1']);
    expect(r.body).toMatchObject({ pendientes: 1, desenlaces: { captured: 1 } });
  });

  it('un WAMID que YA tiene fila no se vuelve a capturar', async () => {
    const { deps, capturas } = dobles({ yaCapturados: ['wamid.COMPROBANTE_1'] });
    const r = await handlePaymentProofReplay(peticion({ from: T0, to: T2, dryRun: false }), deps);

    expect(r.body).toMatchObject({ conMedia: 1, yaCapturados: 1, pendientes: 0 });
    expect(capturas).toEqual([]);
  });

  it('correrlo dos veces es seguro: la segunda no encuentra nada pendiente', async () => {
    // Es el procedimiento del rollout: seco → real → seco. La tercera pasada
    // tiene que dar `pendientes = 0`, y ese es el criterio de cierre.
    const primera = dobles();
    await handlePaymentProofReplay(peticion({ from: T0, to: T2, dryRun: false }), primera.deps);

    const segunda = dobles({ yaCapturados: ['wamid.COMPROBANTE_1'] });
    const r = await handlePaymentProofReplay(
      peticion({ from: T0, to: T2, dryRun: true }),
      segunda.deps,
    );

    expect(r.body).toMatchObject({ pendientes: 0 });
    expect(segunda.capturas).toEqual([]);
  });

  it('un mensaje de texto no cuenta como comprobante pendiente', async () => {
    // Si contara, `pendientes = 0` sería inalcanzable y el criterio de cierre
    // no se podría satisfacer nunca.
    const { deps, capturas } = dobles({ eventos: [eventoDeTexto()] });
    const r = await handlePaymentProofReplay(peticion({ from: T0, to: T2, dryRun: false }), deps);

    expect(r.body).toMatchObject({ eventos: 1, conMedia: 0, pendientes: 0 });
    expect(capturas).toEqual([]);
  });

  it('rescata lo que el código viejo descartó como no_match', async () => {
    // El payload sigue entero en `webhook_events`; el routing nuevo decide otra
    // cosa. Aquí el desenlace es una excepción capturada, no un descarte.
    const { deps } = dobles();
    const r = await handlePaymentProofReplay(peticion({ from: T0, to: T2, dryRun: false }), deps);

    expect(r.body).toMatchObject({ desenlaces: { captured: 1 } });
  });

  it('el informe NO lleva teléfonos, WAMIDs ni payloads', async () => {
    const { deps } = dobles();
    const r = await handlePaymentProofReplay(peticion({ from: T0, to: T2, dryRun: false }), deps);
    const json = JSON.stringify(r.body);

    expect(json).not.toContain('59171234567');
    expect(json).not.toContain('712-34567');
    expect(json).not.toContain('wamid.');
    expect(json).not.toContain('media-1');
    expect(json).not.toContain('image/jpeg');
  });

  it('varios eventos se procesan en orden y se cuentan bien', async () => {
    const { deps, capturas } = dobles({
      eventos: [
        eventoConImagen({ id: 'e1', wamid: 'wamid.A' }),
        eventoDeTexto(),
        eventoConImagen({ id: 'e3', wamid: 'wamid.B' }),
      ],
      yaCapturados: ['wamid.A'],
    });
    const r = await handlePaymentProofReplay(peticion({ from: T0, to: T2, dryRun: false }), deps);

    expect(r.body).toMatchObject({ eventos: 3, conMedia: 2, yaCapturados: 1, pendientes: 1 });
    expect(capturas).toEqual(['wamid.B']);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LA PROPIEDAD QUE HACE QUE ESTO SEA SEGURO
// ═══════════════════════════════════════════════════════════════════════════

describe('replay — NUNCA ejecuta nada más que el intake', () => {
  const fuente = readFileSync(fileURLToPath(new URL('./replay.ts', import.meta.url)), 'utf8');
  const codigo = fuente.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

  it('no importa ni menciona `processMessage`, el agente ni el resto del negocio', () => {
    // Un replay del envelope completo re-dispararía `confirmDraftOrder`,
    // `sendMenuCta`, la ubicación, el delivery y el turno del agente. Y
    // `menu_session` es single-use por UNIQUE: no duplicaría el menú, haría
    // fallar el replay entero.
    for (const prohibido of [
      'processMessage',
      'handleKapsoWebhook',
      'processWebhookEvent',
      'runBusiness',
      'agentChannel',
      'confirmDraftOrder',
      'sendMenuCta',
      'attachLocation',
      'quoteDynamicDelivery',
      'outbound',
      'paymentProofAck',
      'persistInbound',
    ]) {
      expect(codigo, prohibido).not.toContain(prohibido);
    }
  });

  it('no toca el estado del inbox durable', () => {
    for (const prohibido of ['markProcessed', 'markFailed', 'claimEvent', 'reopenForRetry']) {
      expect(codigo, prohibido).not.toContain(prohibido);
    }
  });

  it('el puerto de captura es lo ÚNICO con efectos', () => {
    // Un solo punto de escritura en todo el módulo.
    expect((codigo.match(/deps\.capture\(/g) ?? []).length).toBe(1);
  });

  it('usa el parser de PRODUCCIÓN, no una reimplementación', () => {
    // Si el informe interpretara el payload distinto que el código que decide
    // en caliente, `pendientes = 0` no demostraría nada.
    expect(codigo).toContain('parseKapsoProvenance');
    expect(codigo).toContain('paymentProofCandidate');
    expect(codigo).toContain('isPaymentProofMime');
  });
});

describe('replay — la ruta solo cablea', () => {
  const ruta = readFileSync(
    fileURLToPath(new URL('../../app/api/internal/payment-proof/replay/route.ts', import.meta.url)),
    'utf8',
  );

  it('exige el Bearer interno y no inventa otra autorización', () => {
    expect(ruta).toContain('VERCEL_INTERNAL_TOKEN');
  });

  it('no escribe en webhook_events', () => {
    const codigo = ruta.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    const bloque = codigo.slice(codigo.indexOf("from('webhook_events')"));
    expect(bloque.slice(0, 200)).toContain('.select(');
    expect(codigo).not.toMatch(/from\('webhook_events'\)\s*\.\s*(update|insert|delete)/);
  });

  it('el log del resultado solo lleva recuentos', () => {
    const log = ruta.slice(ruta.indexOf("log.info('payment_proof_replay_done'"));
    const hasta = log.slice(0, log.indexOf('});'));

    expect(hasta).not.toContain('phone');
    expect(hasta).not.toContain('payload');
    expect(hasta).not.toContain('wamid');
  });

  it('declara runtime nodejs y su presupuesto', () => {
    expect(ruta).toContain("export const runtime = 'nodejs'");
    expect(ruta).toContain('export const maxDuration = 60');
  });
});

// Vitest exige al menos un uso de `vi` cuando se importa; se deja fuera para no
// simular relojes: este módulo no mira ninguno.
void vi;
