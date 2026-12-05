import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  DELIVERY_STATUSES,
  MESSAGE_DIRECTIONS,
  MESSAGE_STATUSES,
  MESSAGE_TYPES,
  WHATSAPP_PROVIDERS,
  isWhatsAppProviderId,
  toMessageType,
} from './providers';

/**
 * Paridad código ↔ base. Cada lista de `providers.ts` tiene un gemelo en un
 * CHECK de la migración del canal; si divergen, el código aceptaría valores que
 * la base rechaza (o al revés).
 */

const MIGRACION = fileURLToPath(
  new URL(
    '../../../sandbox/meta-cloud/supabase/migrations/20261205100300_whatsapp_channel.sql',
    import.meta.url,
  ),
);
const code = readFileSync(MIGRACION, 'utf8')
  .replace(/\r/g, '')
  .replace(/--[^\n]*/g, '');

/** Valores literales del `in (...)` de un CHECK con nombre. */
function valoresDelCheck(constraint: string, columna: string): string[] {
  const inicio = code.indexOf(`constraint ${constraint}`);
  expect(inicio, `no se encontró el constraint ${constraint}`).toBeGreaterThanOrEqual(0);
  const tramo = code.slice(inicio);
  const m = tramo.match(new RegExp(`${columna}\\s+in\\s*\\(([^)]*)\\)`));
  expect(m, `el constraint ${constraint} no tiene «${columna} in (...)»`).not.toBeNull();
  return [...m![1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
}

describe('paridad con los CHECK de la migración del canal', () => {
  it('proveedores de whatsapp_connections', () => {
    expect(valoresDelCheck('whatsapp_connections_provider_check', 'provider')).toEqual([
      ...WHATSAPP_PROVIDERS,
    ]);
  });

  it('proveedores de whatsapp_messages', () => {
    expect(valoresDelCheck('whatsapp_messages_provider_check', 'provider')).toEqual([
      ...WHATSAPP_PROVIDERS,
    ]);
  });

  it('direcciones', () => {
    expect(valoresDelCheck('whatsapp_messages_direction_check', 'direction')).toEqual([
      ...MESSAGE_DIRECTIONS,
    ]);
  });

  it('tipos de mensaje', () => {
    expect(valoresDelCheck('whatsapp_messages_type_check', 'message_type')).toEqual([
      ...MESSAGE_TYPES,
    ]);
  });

  it('estados de mensaje', () => {
    expect(valoresDelCheck('whatsapp_messages_status_check', 'status')).toEqual([
      ...MESSAGE_STATUSES,
    ]);
  });

  it('los estados de entrega son estados de mensaje salientes (nunca `received`)', () => {
    for (const s of DELIVERY_STATUSES) expect(MESSAGE_STATUSES).toContain(s);
    expect(DELIVERY_STATUSES).not.toContain('received');
    expect(DELIVERY_STATUSES).not.toContain('pending');
  });
});

describe('isWhatsAppProviderId', () => {
  it('acepta los dos proveedores', () => {
    expect(isWhatsAppProviderId('kapso')).toBe(true);
    expect(isWhatsAppProviderId('meta_cloud')).toBe(true);
  });

  it('rechaza todo lo demás, sin normalizar', () => {
    for (const v of ['meta', 'Meta_Cloud', 'KAPSO', '', ' kapso', null, undefined, 1, {}]) {
      expect(isWhatsAppProviderId(v)).toBe(false);
    }
  });
});

describe('toMessageType', () => {
  it('conserva los tipos conocidos', () => {
    for (const t of MESSAGE_TYPES) expect(toMessageType(t)).toBe(t);
  });

  it('lo desconocido es `unsupported`, nunca un error', () => {
    for (const v of ['order', 'system', 'TEXT', '', null, undefined, 42]) {
      expect(toMessageType(v)).toBe('unsupported');
    }
  });
});
