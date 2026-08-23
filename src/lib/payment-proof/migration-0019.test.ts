import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Verificación ESTÁTICA de 0019_payment_proof_manual_assignment.sql (5D.9I).
 *
 * La migración se aplica a mano en el SQL Editor, así que no hay ningún gate
 * automático que la ejecute antes del deploy. Esto es lo más cerca que el
 * repositorio puede estar de comprobar lo que va a correr en Production: se lee
 * el archivo y se afirma lo que DEBE y lo que NO DEBE contener.
 *
 * Las propiedades que aquí se afirman son exactamente las que, si se rompieran,
 * convertirían una asignación en una confirmación de pago.
 */

const sql = readFileSync(
  fileURLToPath(new URL('../../../supabase/migrations/0019_payment_proof_manual_assignment.sql', import.meta.url)),
  'utf8',
);
/** Sin comentarios: lo que de verdad ejecuta Postgres. */
const code = sql.replace(/--[^\n]*/g, '');

describe('0019 — el dominio y la coherencia', () => {
  it('añade `manual` al dominio de match_method', () => {
    expect(code).toMatch(/payment_proofs_match_method_check[\s\S]*?'manual'/);
    // Y conserva los tres anteriores: esto AMPLÍA, no sustituye.
    for (const v of ['reply_to_qr', 'single_open_qr_order', 'ambiguous']) {
      expect(code, v).toContain(`'${v}'`);
    }
  });

  it('la rama `manual` exige pedido Y candidate_count >= 2', () => {
    // El `>= 2` dice que un `manual` solo puede NACER de un `ambiguous`. Sin
    // esa condición, la asignación manual sería una puerta trasera para
    // adjudicar a mano cualquier comprobante.
    const coherencia = code.slice(code.indexOf('payment_proofs_match_coherence check'));
    const rama = coherencia.slice(coherencia.indexOf("match_method = 'manual'"));

    expect(rama).toContain('order_id is not null');
    expect(rama).toContain('candidate_count >= 2');
  });

  it('conserva la regla de que un ambiguous NO puede tener pedido', () => {
    const coherencia = code.slice(code.indexOf('payment_proofs_match_coherence check'));
    const ambigua = coherencia.slice(coherencia.indexOf("match_method = 'ambiguous'"));

    expect(ambigua).toContain('order_id is null');
  });

  it('no toca ninguna otra constraint de 0017', () => {
    const eliminadas = [...code.matchAll(/drop constraint (\w+)/g)].map((m) => m[1]);

    expect(eliminadas.sort()).toEqual([
      'payment_proofs_match_coherence',
      'payment_proofs_match_method_check',
    ]);
  });

  it('no añade ni quita columnas, y no borra datos', () => {
    expect(code).not.toMatch(/add column|drop column|alter column/i);
    expect(code).not.toMatch(/\bdelete\s+from\b|\btruncate\b|\bdrop table\b/i);
  });

  it('va entero dentro de una transacción', () => {
    expect(code).toMatch(/^\s*begin;/m);
    expect(code.trimEnd()).toMatch(/commit;$/);
  });
});

describe('0019 — la RPC: lo que valida', () => {
  const fn = code.slice(code.indexOf('create function public.assign_payment_proof_to_order'));

  it('bloquea la fila del comprobante antes de mirar nada', () => {
    // Sin el `for update`, dos operadores simultáneos leerían el mismo estado
    // viejo y los dos creerían haber ganado.
    expect(fn).toMatch(/from public\.payment_proofs[\s\S]*?where id = p_proof_id[\s\S]*?for update/);
  });

  it('exige los tres estados de partida', () => {
    expect(fn).toContain("match_method  = 'ambiguous'");
    expect(fn).toContain('order_id      is null');
    expect(fn).toContain("review_status = 'pending_review'");
  });

  it('revalida la candidatura del pedido EN LA MISMA transacción', () => {
    const validacion = fn.slice(fn.indexOf('select exists'), fn.indexOf('into v_ok'));

    expect(validacion).toContain("o.payment_method    = 'qr'");
    expect(validacion).toContain('o.customer_phone    = v_proof.customer_phone');
    expect(validacion).toContain("o.status not in ('cancelled', 'delivered')");
    expect(validacion).toContain("n.notification_type = 'confirmation'");
    expect(validacion).toContain("n.status            = 'sent'");
    expect(validacion).toContain('n.sent_at is not null');
    // Y ningún pago ya aceptado en ese pedido.
    expect(validacion).toContain("a.review_status = 'accepted'");
  });

  it('la ventana entra COMO PARÁMETRO: la política no se duplica en SQL', () => {
    expect(fn).toContain('n.sent_at >= p_confirmation_from');
    expect(fn).toContain('n.sent_at <= p_confirmation_to');
    // Ni un número de horas escrito a mano.
    expect(fn).not.toMatch(/interval\s+'/i);
    expect(fn).not.toMatch(/\b24\s*\*\s*60\b|'24 hours'/);
  });

  it('rechaza límites ausentes o invertidos antes de tocar nada', () => {
    expect(fn).toContain('confirmation bounds required');
    expect(fn).toContain('confirmation bounds inverted');
  });
});

describe('0019 — la RPC: lo que escribe, y lo que NO', () => {
  const fn = code.slice(code.indexOf('create function public.assign_payment_proof_to_order'));
  const update = fn.slice(fn.indexOf('update public.payment_proofs'));
  const set = update.slice(0, update.indexOf('where'));

  it('escribe EXACTAMENTE dos columnas', () => {
    expect(set).toContain('order_id     = p_order_id');
    expect(set).toContain("match_method = 'manual'");
    // Dos asignaciones y ni una más.
    expect(set.split('=').length - 1).toBe(2);
  });

  it('V. no toca `review_status` ni `reviewed_at`: asignar no es confirmar', () => {
    expect(set).not.toContain('review_status');
    expect(set).not.toContain('reviewed_at');
  });

  it('U. no toca `candidate_count`: conserva cuántos candidatos hubo', () => {
    expect(set).not.toContain('candidate_count');
  });

  it('no toca capture_*, analysis_* ni storage_*', () => {
    for (const prefijo of ['capture_', 'analysis_', 'storage_']) {
      expect(set, prefijo).not.toContain(prefijo);
    }
  });

  it('W. la RPC NO escribe en `orders` en ningún punto', () => {
    // Solo la lee, para validar candidatura y sacar el `order_number`.
    expect(fn).not.toMatch(/update\s+public\.orders/i);
    expect(fn).not.toMatch(/insert\s+into\s+public\.orders/i);
    expect(fn).not.toContain("status = 'preparing'");
  });

  it('no borra nada, en ninguna tabla', () => {
    expect(fn).not.toMatch(/\bdelete\b/i);
  });

  it('el UPDATE repite las guardas del CAS, no confía en la lectura previa', () => {
    const where = update.slice(update.indexOf('where'));

    expect(where).toContain('order_id      is null');
    expect(where).toContain("match_method  = 'ambiguous'");
    expect(where).toContain("review_status = 'pending_review'");
  });
});

describe('0019 — la RPC: desenlaces e idempotencia', () => {
  const fn = code.slice(code.indexOf('create function public.assign_payment_proof_to_order'));

  it('el mismo pedido otra vez devuelve `repeated`, sin reescribir', () => {
    const rama = fn.slice(fn.indexOf("v_proof.match_method = 'manual'"));
    expect(rama.slice(0, rama.indexOf('end if'))).toContain("'repeated'");
  });

  it('otro pedido devuelve `conflict` CON el número real vigente', () => {
    expect(fn).toContain("'conflict'");
    expect(fn).toMatch(/order_number into v_number[\s\S]*?v_proof\.order_id/);
  });

  it('un pedido que ya no es candidato devuelve `not_candidate`', () => {
    expect(fn).toContain("'not_candidate'");
  });

  it('un comprobante inexistente devuelve `not_found`, no una excepción', () => {
    expect(fn).toMatch(/if not found then[\s\S]*?'not_found'/);
  });
});

describe('0019 — privilegios de la RPC', () => {
  it('es `security invoker`, nunca `definer`', () => {
    // `definer` regalaría a cualquier rol futuro la capacidad de escribir en
    // payment_proofs a través de esta puerta.
    expect(code).toContain('security invoker');
    expect(code).not.toContain('security definer');
  });

  it('fija `search_path`', () => {
    expect(code).toContain('set search_path = public');
  });

  it('revoca a public/anon/authenticated y concede solo a service_role', () => {
    const firma = 'assign_payment_proof_to_order(uuid, uuid, timestamptz, timestamptz)';
    for (const rol of ['public', 'anon', 'authenticated']) {
      expect(code, rol).toContain(`revoke all on function public.${firma} from ${rol};`);
    }
    expect(code).toContain(`grant execute on function public.${firma} to service_role;`);
    expect(code).not.toMatch(/grant execute[\s\S]*?to (anon|authenticated);/);
  });

  it('no concede DELETE sobre la tabla: un comprobante es evidencia', () => {
    expect(code).not.toMatch(/grant[^;]*delete[^;]*payment_proofs/i);
  });
});
