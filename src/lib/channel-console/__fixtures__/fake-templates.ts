import { vi } from 'vitest';
import type { TemplateAccount, TemplateService } from '@/lib/channel/template-service';
import { parseTemplate, type TemplateDefinition } from '@/lib/channel/templates';
import { WABA_A } from './fake-db';

/** Plantilla aprobada de la WABA A: cuerpo con dos variables. */
export const PEDIDO_LISTO = parseTemplate({
  id: '5550001',
  name: 'pedido_listo',
  language: 'es',
  status: 'APPROVED',
  category: 'UTILITY',
  components: [{ type: 'BODY', text: 'Hola {{1}}, tu pedido {{2}} está listo.' }],
}) as TemplateDefinition;

export const EN_REVISION = { ...PEDIDO_LISTO, id: '5550002', name: 'promo_semana', status: 'PENDING' as const };
export const CON_IMAGEN = {
  ...PEDIDO_LISTO,
  id: '5550003',
  name: 'con_imagen',
  header: { format: 'IMAGE', text: null },
};

/**
 * Servicio de plantillas falso: plantillas POR WABA. Registra con qué cuenta
 * se le llamó, para comprobar que la consola nunca pide la WABA de otro.
 */
export function createFakeTemplateService(porWaba: Record<string, TemplateDefinition[]> = { [WABA_A]: [PEDIDO_LISTO, EN_REVISION, CON_IMAGEN] }) {
  const cuentas: TemplateAccount[] = [];
  const svc: TemplateService = {
    list: vi.fn(async (a: TemplateAccount) => {
      cuentas.push(a);
      return { ok: true as const, templates: porWaba[a.wabaId] ?? [], truncated: false, fetchedAtMs: 0 };
    }),
    find: vi.fn(async (a: TemplateAccount, name: string, language: string) => {
      cuentas.push(a);
      return { ok: true as const, template: (porWaba[a.wabaId] ?? []).find((t) => t.name === name && t.language === language) ?? null };
    }),
    create: vi.fn(async (a: TemplateAccount) => {
      cuentas.push(a);
      return { ok: true as const, id: '777', status: 'PENDING' };
    }),
  };
  return { svc, cuentas };
}
