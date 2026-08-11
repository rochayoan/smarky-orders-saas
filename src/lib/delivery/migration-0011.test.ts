import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Verificación ESTÁTICA del contrato de 0011_dynamic_delivery_notifications.sql
 * (6D.2C). Fija: reemplazo de las 4 funciones, inversión de gates para dinámico,
 * preservación del camino legacy y el NO-tocar de todo lo demás.
 */

const sql = readFileSync(
  fileURLToPath(
    new URL('../../../supabase/migrations/0011_dynamic_delivery_notifications.sql', import.meta.url),
  ),
  'utf8',
);
const code = sql.replace(/--[^\n]*/g, '');

describe('0011 — reemplaza EXACTAMENTE las 4 funciones acordadas', () => {
  for (const fn of [
    'initialize_order_notifications',
    'claim_order_notification',
    'claim_notification_reconciliation',
    'select_due_notification_orders',
  ]) {
    it(`create or replace de ${fn}`, () => {
      expect(code).toMatch(new RegExp(`create or replace function public\\.${fn}\\(`));
    });
  }
});

describe('0011 — NO toca otras funciones ni el esquema', () => {
  it('no reemplaza mark_* / recover_* / reschedule_* / schedule_* / internal_* / webhook', () => {
    for (const fn of [
      'mark_order_notification_sent',
      'mark_order_notification_failed',
      'mark_location_request_sent',
      'mark_notification_sent_by_webhook',
      'recover_stale_sending_notification',
      'reschedule_notification_reconciliation',
      'schedule_notification_retry',
      'schedule_notification_send',
      'internal_apply_notification_sent',
    ]) {
      expect(code).not.toMatch(new RegExp(`create or replace function public\\.${fn}\\(`));
    }
  });

  it('no altera la tabla ni el CHECK de notification_type', () => {
    expect(code).not.toMatch(/alter table/i);
    expect(code).not.toContain('order_notifications_type_check');
  });
});

describe('0011 — confirmation dinámica bloqueada hasta quoted', () => {
  it('claim rechaza confirmation dinámica no cotizada (quote_not_applied)', () => {
    expect(code).toContain('quote_not_applied');
    expect(code).toMatch(/v_pricing = 'dynamic'\s+and v_quote is distinct from 'quoted'/);
  });

  it('lee delivery_pricing / delivery_quote_status del pedido', () => {
    expect(code).toMatch(/o\.delivery_pricing/);
    expect(code).toMatch(/o\.delivery_quote_status/);
  });
});

describe('0011 — location dinámica NO depende de la confirmación (legacy sí)', () => {
  it('conserva el gate legacy confirmation_not_sent', () => {
    expect(code).toContain('confirmation_not_sent');
  });

  it('en dinámico la ubicación se permite sin confirmation enviada', () => {
    // El branch dinámico no ejecuta el EXISTS de confirmation 'sent'.
    expect(code).toMatch(/if v_pricing = 'dynamic' then\s+null;/);
  });
});

describe('0011 — initialize deja la confirmation dinámica DORMIDA', () => {
  it('confirmation + dynamic → next_attempt_at NULL; el resto now()', () => {
    expect(code).toMatch(
      /v_type = 'confirmation' and v_order\.delivery_pricing = 'dynamic'[\s\S]*?v_next_attempt := null/,
    );
    expect(code).toMatch(/v_next_attempt := now\(\)/);
  });
});

describe('0011 — select_due: descubrimiento dinámico', () => {
  it('no descubre la confirmation de un dinámico aún no cotizado', () => {
    expect(code).toMatch(
      /o\.delivery_pricing = 'dynamic'\s+and o\.delivery_quote_status is distinct from 'quoted'/,
    );
  });

  it('descubre la confirmation dinámica una vez quoted (aunque next_attempt_at sea NULL)', () => {
    expect(code).toMatch(
      /o\.delivery_pricing = 'dynamic'\s+and o\.delivery_quote_status = 'quoted'\s+and o\.status = 'confirmed'/,
    );
  });

  it('la ubicación dinámica es descubrible sin confirmation enviada', () => {
    expect(code).toMatch(/or exists \(\s*select 1 from public\.orders o\s+where o\.id = n\.order_id\s+and o\.delivery_pricing = 'dynamic'/);
  });
});

describe('0011 — grants (solo service_role) para las 4 funciones', () => {
  for (const fn of [
    'initialize_order_notifications',
    'claim_order_notification',
    'claim_notification_reconciliation',
    'select_due_notification_orders',
  ]) {
    it(`${fn}: revoca anon/authenticated y otorga service_role`, () => {
      expect(code).toMatch(new RegExp(`revoke all on function public\\.${fn}[\\s\\S]*?from anon`));
      expect(code).toMatch(
        new RegExp(`grant execute on function public\\.${fn}[\\s\\S]*?to service_role`),
      );
    });
  }
});
