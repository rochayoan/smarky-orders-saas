import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Verificación ESTÁTICA de 0020–0023 (5D.9J).
 *
 * Las migraciones se aplican a mano en el SQL Editor, así que no hay ningún
 * gate automático que las ejecute antes de Production. Esto es lo más cerca que
 * el repositorio puede estar de comprobar lo que va a correr: se lee el archivo
 * y se afirma lo que DEBE y lo que NO DEBE contener.
 *
 * Las propiedades que se afirman aquí son exactamente las que, si se rompieran,
 * dejarían un pago cobrado dos veces, un comprobante invisible o un intento de
 * pago sin dueño.
 */

function leer(nombre: string): string {
  return readFileSync(
    fileURLToPath(new URL(`../../../supabase/migrations/${nombre}`, import.meta.url)),
    'utf8',
  );
}

/** Sin comentarios: lo que de verdad ejecuta Postgres. */
function codigo(sql: string): string {
  return sql.replace(/--[^\n]*/g, '');
}

const M0020 = codigo(leer('0020_payment_attempts.sql'));
const M0021 = codigo(leer('0021_payment_proof_routing_methods.sql'));
const M0022 = codigo(leer('0022_payment_attempt_rpcs.sql'));
const M0023 = codigo(leer('0023_payment_attempts_contract.sql'));

const TODAS = [
  ['0020', M0020],
  ['0021', M0021],
  ['0022', M0022],
  ['0023', M0023],
] as const;

// ═══════════════════════════════════════════════════════════════════════════
// EL INVARIANTE VIVO
// ═══════════════════════════════════════════════════════════════════════════

describe('0020 — un pedido, un episodio vivo', () => {
  it('el índice cubre pending Y accepted en UN SOLO predicado', () => {
    const idx = M0020.slice(M0020.indexOf('create unique index uq_payment_attempts_live'));
    const hasta = idx.slice(0, idx.indexOf(';'));

    expect(hasta).toContain('unique index');
    expect(hasta).toContain('(order_id)');
    expect(hasta).toMatch(/review_status in \('pending_review', ?'accepted'\)/);
  });

  it('NO quedan dos índices parciales separados: dejarían el hueco', () => {
    // Con uno para `pending_review` y otro para `accepted` seguiría siendo
    // posible `intento 1 accepted` + `intento 2 pending_review` en el mismo
    // pedido, que es justo lo que «accepted cierra el pedido» prohíbe.
    expect(M0020).not.toContain('uq_payment_attempts_open');
    expect(M0020).not.toContain('uq_payment_attempts_settled');
  });

  it('`rejected` queda FUERA del predicado: el reintento sigue funcionando', () => {
    const idx = M0020.slice(M0020.indexOf('uq_payment_attempts_live'));
    expect(idx.slice(0, idx.indexOf(';'))).not.toContain('rejected');
  });

  it('el índice se crea DESPUÉS del backfill, para validar el resultado entero', () => {
    expect(M0020.indexOf('create unique index uq_payment_attempts_live')).toBeGreaterThan(
      M0020.indexOf('insert into public.payment_attempts'),
    );
  });

  it('una guarda previa nombra el problema antes de que lo haga el índice', () => {
    const guarda = M0020.slice(0, M0020.indexOf('create unique index uq_payment_attempts_live'));
    expect(guarda).toContain('raise exception');
    expect(guarda).toMatch(/intentos VIVOS/i);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// INTEGRIDAD proof ↔ attempt ↔ order
// ═══════════════════════════════════════════════════════════════════════════

describe('0020 — un comprobante no puede colgar del episodio de otro pedido', () => {
  it('la FK es COMPUESTA sobre (attempt_id, order_id)', () => {
    expect(M0020).toMatch(
      /foreign key \(attempt_id, order_id\)[\s\S]{0,120}references public\.payment_attempts \(id, order_id\)/,
    );
  });

  it('existe la clave referenciable en payment_attempts', () => {
    expect(M0020).toMatch(/payment_attempts_id_order_unique[\s\S]{0,60}unique \(id, order_id\)/);
  });

  it('NO usa MATCH FULL: prohibiría la excepción con identidad', () => {
    // `reply_to_qr` + `order_id` + `payment_already_accepted` tiene pedido y no
    // tiene episodio a propósito. MATCH FULL exige todo-o-nada y la rechazaría.
    expect(M0020).not.toMatch(/match\s+full/i);
  });

  it('tapa el hueco que MATCH SIMPLE deja: episodio sin pedido', () => {
    expect(M0020).toMatch(
      /payment_proofs_attempt_needs_order[\s\S]{0,120}attempt_id is null or order_id is not null/,
    );
  });

  it('customer_phone NO entra en la FK', () => {
    const fk = M0020.slice(M0020.indexOf('payment_proofs_attempt_order_fk'));
    expect(fk.slice(0, fk.indexOf(';'))).not.toContain('customer_phone');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// EXCEPCIONES
// ═══════════════════════════════════════════════════════════════════════════

describe('0020/0021 — una excepción impide la tarea, no la identidad', () => {
  it('el dominio son los cuatro motivos aprobados', () => {
    const dominio = M0020.slice(M0020.indexOf('payment_proofs_routing_exception_check'));
    const hasta = dominio.slice(0, dominio.indexOf('),'));

    for (const v of [
      'signal_conflict',
      'expired_target',
      'payment_already_accepted',
      'closed_order',
    ]) {
      expect(hasta, v).toContain(`'${v}'`);
    }
    // `no_safe_target` nombraba una ausencia, no una causa. No vuelve.
    expect(M0020).not.toContain('no_safe_target');
  });

  it('la coherencia solo exige `attempt_id is null`, NUNCA `order_id is null`', () => {
    const coh = M0020.slice(M0020.indexOf('payment_proofs_exception_coherence'));
    const hasta = coh.slice(0, coh.indexOf('),'));

    expect(hasta).toContain('attempt_id is null');
    // Exigir también `order_id is null` obligaría a TIRAR la identidad para
    // poder registrar el motivo: destruir evidencia por comodidad de esquema.
    expect(hasta).not.toContain('order_id is null');
  });

  it('`unresolved` implica motivo, pero NO al revés', () => {
    const coh = M0021.slice(M0021.indexOf('payment_proofs_unresolved_coherence'));
    const hasta = coh.slice(0, coh.indexOf(';'));

    expect(hasta).toContain("match_method <> 'unresolved' or routing_exception is not null");
    // Un bicondicional habría obligado a marcar `unresolved` una fila con
    // identidad perfecta.
    expect(hasta).not.toMatch(/=\s*\(routing_exception is not null\)/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// candidate_count
// ═══════════════════════════════════════════════════════════════════════════

describe('0021 — candidate_count no significa lo mismo en todas las ramas', () => {
  const coherencia = M0021.slice(
    M0021.indexOf('payment_proofs_match_coherence check'),
    M0021.indexOf('payment_proofs_unresolved_coherence'),
  );

  /**
   * Cada rama del CHECK, aislada.
   *
   * Partir por `or (` y quedarse con el trozo que contiene el `match_method`
   * buscado. Un slice por índices —lo primero que escribí— cortaba en el sitio
   * equivocado y hacía pasar por «no contiene» un texto que sí estaba en la
   * rama siguiente. Un test que se equivoca así es peor que no tenerlo.
   */
  function rama(desde: string): string {
    const trozos = coherencia.split(/or \(/);
    const encontrada = trozos.find((t) => t.includes(desde));
    if (encontrada === undefined) throw new Error(`rama no encontrada: ${desde}`);
    return encontrada;
  }

  it('`reply_to_qr` NO lleva condición numérica: allí el 1 es una constante', () => {
    const r = rama("match_method = 'reply_to_qr'");
    expect(r).toContain('order_id is not null');
    expect(r).not.toContain('candidate_count');
  });

  it('`single_open_qr_order` exige EXACTAMENTE 1', () => {
    expect(rama("match_method = 'single_open_qr_order'")).toContain('candidate_count = 1');
  });

  it('`current_qr_order` exige >= 2: solo nace de un empate', () => {
    expect(rama("match_method = 'current_qr_order'")).toContain('candidate_count >= 2');
  });

  it('`attached` y `duplicate` exigen episodio, no conteo', () => {
    const r = rama("match_method in ('attached', 'duplicate')");
    expect(r).toContain('attempt_id is not null');
    expect(r).not.toContain('candidate_count');
  });

  it('`manual` pierde su `>= 2`: una excepción tiene 0 candidatos', () => {
    const r = rama("match_method = 'manual'");
    expect(r).toContain('order_id is not null');
    expect(r).not.toContain('candidate_count');
  });

  it('`unresolved` y `ambiguous` siguen sin poder tener pedido', () => {
    expect(rama("match_method = 'unresolved'")).toContain('order_id is null');
    expect(rama("match_method = 'ambiguous'")).toContain('order_id is null');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LA RPC CRÍTICA
// ═══════════════════════════════════════════════════════════════════════════

describe('0022 — ningún intento huérfano si el claim pierde el WAMID', () => {
  const fn = M0022.slice(
    M0022.indexOf('create function public.route_and_claim_payment_proof'),
    M0022.indexOf('create function public.decide_payment_attempt'),
  );

  it('el INSERT del comprobante está DENTRO del bloque que captura unique_violation', () => {
    // Es LA propiedad. Un bloque BEGIN…EXCEPTION abre una subtransacción, y
    // cuando su handler se dispara se deshace TODO lo hecho dentro. Si el
    // INSERT del intento quedara fuera de ese bloque, sobreviviría al conflicto
    // de WAMID y dejaría una tarea de pago sin dueño.
    const cuerpo = fn.slice(fn.indexOf('begin', fn.indexOf('as $$')));

    // El handler externo que marca el conflicto.
    const iHandler = cuerpo.indexOf('v_conflicto := true');
    expect(iHandler).toBeGreaterThan(0);

    const antesDelHandler = cuerpo.slice(0, iHandler);
    expect(antesDelHandler).toContain('insert into public.payment_proofs');
    expect(antesDelHandler).toContain('insert into public.payment_attempts');
  });

  it('el choque del índice vivo se maneja en un bloque INTERNO', () => {
    // Si llegara al handler externo se confundiría con un conflicto de WAMID y
    // se reportaría una reentrega que nunca ocurrió.
    const i = fn.indexOf('insert into public.payment_attempts');
    const tramo = fn.slice(i, fn.indexOf('insert into public.payment_proofs'));

    expect(tramo).toContain('exception when unique_violation then');
    expect(tramo).toMatch(/review_status in \('pending_review', ?'accepted'\)/);
  });

  it('el intento se resuelve ANTES del INSERT, o el puente crearía otro', () => {
    expect(fn.indexOf('insert into public.payment_attempts')).toBeLessThan(
      fn.indexOf('insert into public.payment_proofs'),
    );
  });

  it('el comprobante nace con `attempt_id`, nunca nulo para rellenarlo después', () => {
    const ins = fn.slice(fn.indexOf('insert into public.payment_proofs'));
    expect(ins.slice(0, ins.indexOf('returning'))).toContain('v_attempt_id');
  });

  it('serializa por teléfono para que el aviso tardío se decida una sola vez', () => {
    expect(fn).toContain('pg_advisory_xact_lock(hashtext(p_customer_phone))');
    expect(fn.indexOf('pg_advisory_xact_lock')).toBeLessThan(fn.indexOf('expired_target'));
  });

  it('degrada a `payment_already_accepted` si el pedido se pagó mientras tanto', () => {
    expect(fn).toContain("v_exception  := 'payment_already_accepted'");
    expect(fn).toContain('for update');
  });

  /**
   * ── EL ORDEN DE LAS RAMAS, FIJADO ──────────────────────────────────────
   *
   * El duplicado va PRIMERO. Con la degradación delante, un duplicado de un
   * pago ya aceptado salía con `match_method='duplicate'` y `attempt_id=NULL`,
   * combinación que `payment_proofs_match_coherence` prohíbe: el INSERT
   * reventaba con un `check_violation` —que NO es `unique_violation` y por
   * tanto atraviesa el handler—, la RPC lanzaba, el comprobante se perdía y el
   * webhook reintentaba el evento hasta agotarlo.
   *
   * Lo encontró el eval de concurrencia contra Postgres real. Este test lo fija
   * para que no vuelva por un reordenado inocente.
   */
  it('EL DUPLICADO GANA a la degradación: su rama va primero', () => {
    // `fn` viene SIN comentarios, así que el ancla es la sentencia que abre el
    // bloque: el SELECT que bloquea el episodio vivo.
    const bloque = fn.slice(fn.indexOf('for update;'));

    const duplicado = bloque.indexOf('if p_duplicate_of_id is not null then');
    const degradacion = bloque.indexOf("elsif v_vivo_id is not null and v_vivo_status = 'accepted'");
    const adjuntar = bloque.indexOf('elsif v_vivo_id is not null then');

    expect(duplicado).toBeGreaterThan(-1);
    expect(degradacion).toBeGreaterThan(duplicado);
    expect(adjuntar).toBeGreaterThan(degradacion);
  });

  it('un duplicado hereda el episodio del original, esté como esté', () => {
    // «Mismo SHA de un proof ya accepted → duplicate del attempt accepted →
    // sin nueva tarea.» Heredar no abre vía de cobro: no crea intento, no
    // cambia estados, y deja el archivo colgando de la tarea ya decidida.
    const rama = fn.slice(
      fn.indexOf('if p_duplicate_of_id is not null then'),
      fn.indexOf("elsif v_vivo_id is not null and v_vivo_status = 'accepted'"),
    );

    expect(rama).toContain('select attempt_id into v_attempt_id');
    expect(rama).toContain('from public.payment_proofs where id = p_duplicate_of_id');
    // No filtra por estado del episodio: heredaría igual uno aceptado.
    expect(rama).not.toContain('review_status');
    // Y no crea nada.
    expect(rama).not.toContain('insert into public.payment_attempts');
  });

  it('unirse a un episodio abierto se llama `attached`, y lo decide SQL', () => {
    expect(fn).toContain("v_match_method := 'attached'");
  });

  it('una excepción nunca conserva episodio', () => {
    expect(fn).toMatch(/if v_exception is not null then[\s\S]{0,80}v_attempt_id := null/);
  });
});

describe('0022 — la decisión humana sigue siendo un CAS', () => {
  const fn = M0022.slice(
    M0022.indexOf('create function public.decide_payment_attempt'),
    M0022.indexOf('create function public.assign_payment_proof_to_order_v2'),
  );

  it('el UPDATE solo sale DE `pending_review`, y nunca entra', () => {
    expect(fn).toMatch(/where id\s*= p_attempt_id[\s\S]{0,80}review_status = 'pending_review'/);
    expect(fn).not.toMatch(/set review_status = 'pending_review'/);
  });

  it('solo hay dos decisiones, y `pending_review` no es una', () => {
    expect(fn).toContain("p_decision not in ('accepted', 'rejected')");
  });

  it('el 23505 sale TIPADO, nunca como error crudo', () => {
    expect(fn).toMatch(/exception when unique_violation[\s\S]{0,160}already_settled/);
  });

  it('devuelve el teléfono de la fila que ESTE CAS ganó', () => {
    expect(fn).toMatch(/returning customer_phone[\s\S]{0,60}into v_phone/);
  });
});

describe('0022 — asignación manual v2', () => {
  const fn = M0022.slice(M0022.indexOf('create function public.assign_payment_proof_to_order_v2'));

  it('se niega a asignar a un pedido ya pagado', () => {
    expect(fn).toMatch(/v_vivo_status = 'accepted'[\s\S]{0,200}already_settled/);
  });

  it('crea o reutiliza el episodio, y traduce el 23505', () => {
    expect(fn).toContain('insert into public.payment_attempts');
    expect(fn).toMatch(/exception when unique_violation[\s\S]{0,120}already_settled/);
  });

  it('conserva la MISMA ventana que 0019: la calcula quien llama', () => {
    expect(fn).toContain('n.sent_at between p_confirmation_from and p_confirmation_to');
  });

  it('NO manda ningún WhatsApp: asignar no es confirmar', () => {
    expect(fn.toLowerCase()).not.toContain('whatsapp');
    // Lee `order_notifications` para validar la ventana —eso es correcto y
    // necesario— pero no ESCRIBE ninguna: asignar no notifica a nadie.
    expect(fn).not.toMatch(/insert into public\.order_notifications/);
    expect(fn).not.toMatch(/update public\.order_notifications/);
  });

  it('no reasigna lo que ya está adjudicado', () => {
    expect(fn).toMatch(/already_assigned/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// EL PUENTE DE COMPATIBILIDAD
// ═══════════════════════════════════════════════════════════════════════════

describe('0020 — el puente cubre las TRES rutas del código viejo', () => {
  it('INSERT de comprobantes nuevos', () => {
    expect(M0020).toMatch(/trg_bridge_legacy_proof_insert[\s\S]{0,200}before insert on public\.payment_proofs/);
  });

  it('UPDATE de la asignación manual vieja (RPC de 0019)', () => {
    const t = M0020.slice(M0020.indexOf('trg_bridge_legacy_proof_assign'));
    expect(t.slice(0, t.indexOf(';'))).toContain('before update of order_id');
  });

  it('UPDATE de las decisiones del panel viejo', () => {
    const t = M0020.slice(M0020.indexOf('trg_bridge_legacy_proof_review'));
    expect(t.slice(0, t.indexOf(';'))).toContain('after update of review_status');
  });

  it('se AUTODESACTIVA con el código nuevo', () => {
    const t = M0020.slice(M0020.indexOf('create trigger trg_bridge_legacy_proof_insert'));
    const when = t.slice(t.indexOf('when ('), t.indexOf('execute function'));

    // El código nuevo escribe `attempt_id` en el propio INSERT…
    expect(when).toContain('new.attempt_id is null');
    // …y sus filas de excepción llevan `routing_exception`. Sin esta tercera
    // condición, una fila `reply_to_qr` + `payment_already_accepted` —que lleva
    // pedido y no lleva episodio A PROPÓSITO— dispararía el puente y se le
    // crearía la tarea que la excepción existe para no crear.
    expect(when).toContain('new.routing_exception is null');
  });

  it('el trigger de revisión NO pisa una decisión ajena', () => {
    const fn = M0020.slice(M0020.indexOf('create function public.bridge_legacy_proof_review'));
    expect(fn).toMatch(/where id = new\.attempt_id[\s\S]{0,80}review_status = 'pending_review'/);
  });

  it('el puente y el catch-up comparten UNA sola implementación', () => {
    // Que sean el mismo código es lo que permite que 0023 sea un no-op
    // comprobable en vez de una segunda oportunidad de equivocarse distinto.
    expect(M0020).toContain('create function public.reconcile_legacy_payment_proof');
    expect(M0023).toContain('public.reconcile_legacy_payment_proof(');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// EL CONTRATO
// ═══════════════════════════════════════════════════════════════════════════

describe('0023 — se cierra la puerta, en el orden correcto', () => {
  it('retira los triggers ANTES de reconciliar', () => {
    // `drop trigger` toma ACCESS EXCLUSIVE y lo mantiene hasta el commit: a
    // partir de ahí el catch-up corre sobre un estado quieto.
    expect(M0023.indexOf('drop trigger trg_bridge_legacy_proof_insert')).toBeLessThan(
      M0023.indexOf('reconcile_legacy_payment_proof('),
    );
  });

  it('el candado va DESPUÉS del catch-up', () => {
    expect(M0023.indexOf('payment_proofs_adjudication_complete')).toBeGreaterThan(
      M0023.indexOf('reconcile_legacy_payment_proof('),
    );
  });

  it('el candado es «o tarea, o motivo», nunca ninguna', () => {
    const c = M0023.slice(M0023.indexOf('payment_proofs_adjudication_complete'));
    const hasta = c.slice(0, c.indexOf(';'));

    expect(hasta).toContain('order_id is null');
    expect(hasta).toContain('attempt_id is not null');
    expect(hasta).toContain('routing_exception is not null');
  });

  it('aborta ante una contradicción irresoluble en vez de elegir', () => {
    expect(M0023).toMatch(/decisiones distintas[\s\S]{0,80}/i);
    expect(M0023).toContain('raise exception');
  });

  it('retira también las funciones del andamio', () => {
    expect(M0023).toContain('drop function public.bridge_legacy_proof_insert');
    expect(M0023).toContain('drop function public.bridge_legacy_proof_review');
    expect(M0023).toContain('drop function public.reconcile_legacy_payment_proof');
  });

  it('el candado NO está en 0021: el código viejo lo violaría en cada INSERT', () => {
    expect(M0021).not.toContain('payment_proofs_adjudication_complete');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// REGLAS TRANSVERSALES
// ═══════════════════════════════════════════════════════════════════════════

describe('5D.9J — lo que ninguna migración puede hacer', () => {
  it('ninguna borra filas', () => {
    for (const [nombre, sql] of TODAS) {
      expect(sql, nombre).not.toMatch(/delete\s+from/i);
      expect(sql, nombre).not.toMatch(/truncate/i);
    }
  });

  it('ninguna toca 0017, 0018 ni 0019', () => {
    for (const [nombre, sql] of TODAS) {
      expect(sql, nombre).not.toContain('assign_payment_proof_to_order(');
      expect(sql, nombre).not.toMatch(/drop\s+table/i);
    }
  });

  it('ninguna reescribe el review histórico de payment_proofs', () => {
    // El backfill COPIA hacia arriba; nunca al revés. La columna vieja queda
    // como constancia de lo que decidió el sistema anterior.
    expect(M0020).not.toMatch(/update public\.payment_proofs[\s\S]{0,200}set review_status/);
    expect(M0021).not.toContain('update public.payment_proofs');
  });

  it('todas son transaccionales: o entran enteras o no entran', () => {
    for (const [nombre, sql] of TODAS) {
      expect(sql.trim().startsWith('begin'), nombre).toBe(true);
      expect(sql.trim().replace(/;$/, '').endsWith('commit'), nombre).toBe(true);
    }
  });

  it('payment_attempts no concede DELETE a nadie', () => {
    const grants = M0020.slice(M0020.indexOf('grant select, insert, update on table public.payment_attempts'));
    expect(grants.slice(0, grants.indexOf(';'))).not.toContain('delete');
    expect(M0020).toContain('alter table public.payment_attempts enable row level security');
  });

  it('las RPC son `security invoker`, nunca definer', () => {
    expect(M0022).not.toMatch(/security\s+definer/i);
    expect((M0022.match(/security invoker/g) ?? []).length).toBe(3);
  });

  /**
   * ── REVOCAR DE `public` NO BASTA EN SUPABASE ─────────────────────────────
   *
   * Supabase trae un DEFAULT ACL que concede EXECUTE **nominalmente** a
   * `anon`, `authenticated` y `service_role` sobre cada función nueva de
   * `public`. Un grant nominal y el implícito de PUBLIC son entradas distintas
   * de la ACL: `revoke ... from public` borra una y deja la otra.
   *
   * Se comprobó sobre Production. Estos tests fijan que los tres roles se
   * nombren, en las seis funciones que estas migraciones crean.
   */
  it('las RPC nuevas revocan de public, anon Y authenticated', () => {
    for (const f of [
      'route_and_claim_payment_proof',
      'decide_payment_attempt',
      'assign_payment_proof_to_order_v2',
    ]) {
      // El `[\s\S]*?` cruza la firma multilínea sin tragarse la sentencia
      // siguiente: `;` cierra antes de que pueda alcanzar otro `revoke`.
      expect(M0022, f).toMatch(
        new RegExp(`revoke all on function public\\.${f}\\(?[^;]*?from public, anon, authenticated;`),
      );
      expect(M0022, f).toMatch(new RegExp(`grant execute on function public\\.${f}[^;]*?to service_role;`));
    }
  });

  it('ninguna función de 0022 se queda con el revoke incompleto', () => {
    // La forma vieja —`from public;` a secas— es la que dejaba abiertos a
    // anon y authenticated. No debe quedar ni una.
    expect(M0022).not.toMatch(/revoke all on function[^;]*from public;/);
  });

  it('el puente de 0020 se cierra a los mismos tres roles', () => {
    for (const f of [
      'reconcile_legacy_payment_proof',
      'bridge_legacy_proof_insert',
      'bridge_legacy_proof_review',
    ]) {
      expect(M0020, f).toMatch(
        new RegExp(`revoke all on function public\\.${f}\\(?[^;]*?from public, anon, authenticated;`),
      );
    }
    expect(M0020).not.toMatch(/revoke all on function[^;]*from public;/);
  });

  it('el puente NO se concede a nadie: lo invocan los triggers', () => {
    // `security invoker` + trigger = corre con los privilegios de quien
    // escribe. Un grant aquí sería autoridad regalada sin motivo.
    for (const f of [
      'reconcile_legacy_payment_proof',
      'bridge_legacy_proof_insert',
      'bridge_legacy_proof_review',
    ]) {
      expect(M0020, f).not.toMatch(new RegExp(`grant execute on function public\\.${f}`));
    }
  });
});
