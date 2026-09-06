import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import {
  TenantResolverUnavailableError,
  type TenantConnectionRecord,
  type TenantResolverRepository,
} from './resolver';

/**
 * ADAPTADOR SUPABASE del resolver de tenant — Fase 2C.1.
 *
 * Es el único archivo del módulo que habla con la base, y hace EXACTAMENTE una
 * cosa: un `select`. No hay `insert`, ni `update`, ni `upsert`, ni `delete`, ni
 * `rpc` en todo el módulo, y hay un test que falla si aparecen.
 *
 * ── Por qué está separado del resolver ──────────────────────────────────────
 *
 * Para que las reglas —qué estado vale, qué hacer con dos filas— se puedan
 * probar sin base de datos ni mocks de PostgREST. Aquí solo queda la forma de
 * la consulta, que es lo poco que sí necesita a Supabase para tener sentido.
 *
 * ── Sobre `service_role` ────────────────────────────────────────────────────
 *
 * `getSupabaseAdmin()` salta RLS. Da igual para lo que hace este módulo: la
 * resolución del tenant es, por definición, la operación que ocurre ANTES de
 * saber qué tenant filtrar. Lo que importa es que solo lee.
 */

/** Columnas de `whatsapp_connections` + el estado de su tenant, en un viaje. */
const COLUMNAS =
  'id, tenant_id, location_id, status, ' +
  // Embed por el NOMBRE EXACTO de la FK, igual que `orders_menu_session_id_fk`
  // en `notifications/service.ts`. `whatsapp_connections` tiene dos claves
  // foráneas —una a `tenants` y otra a `locations`—, así que nombrarla evita
  // que PostgREST tenga que adivinar y que un cambio futuro de esquema
  // convierta esta consulta en ambigua sin que nadie se entere.
  'tenant:tenants!whatsapp_connections_tenant_id_fkey ( status )';

/**
 * Se piden DOS filas, no una.
 *
 * `uq_whatsapp_connections_phone_number_id` hace que solo pueda haber una,
 * pero `.single()` o `.maybeSingle()` convertirían una violación de integridad
 * en un error genérico de PostgREST indistinguible de otros. Con dos, el
 * resolver ve `length > 1` y puede decir exactamente qué pasó.
 */
const LIMITE_CARDINALIDAD = 2;

/** Fila cruda tal como la devuelve PostgREST, con el embed ya resuelto. */
type FilaConexion = {
  id: string;
  tenant_id: string;
  location_id: string | null;
  status: string;
  /**
   * PostgREST devuelve objeto para una relación muchos-a-uno, pero un array
   * cuando no puede inferir la cardinalidad. Se aceptan las dos formas: si esto
   * cambiara con una versión del cliente, la alternativa sería resolver todo el
   * tráfico como `tenant_not_active`, y eso es un incidente, no un bug menor.
   */
  tenant: { status: string } | { status: string }[] | null;
};

/** Estado del tenant desde cualquiera de las dos formas del embed. */
function estadoTenant(embed: FilaConexion['tenant']): string {
  const fila = Array.isArray(embed) ? (embed[0] ?? null) : embed;
  // Cadena vacía si el embed no vino: el resolver la rechazará como
  // `tenant_not_active`, que es la lectura fail-closed correcta. Nunca se
  // asume `'active'`.
  return typeof fila?.status === 'string' ? fila.status : '';
}

export function createTenantResolverRepository(
  supabase: SupabaseClient = getSupabaseAdmin(),
): TenantResolverRepository {
  return {
    async findByPhoneNumberId(phoneNumberId: string): Promise<TenantConnectionRecord[]> {
      const { data, error } = await supabase
        .from('whatsapp_connections')
        .select(COLUMNAS)
        // Igualdad EXACTA sobre la columna del canal. Nunca
        // `display_phone_number`, ni `provider_customer_id`, ni el slug: son
        // datos de presentación o de facturación, no la clave del enrutado.
        .eq('phone_number_id', phoneNumberId)
        .limit(LIMITE_CARDINALIDAD);

      if (error) {
        // Todo fallo de la consulta es REINTENTABLE: desde aquí no se puede
        // distinguir un corte de red de un esquema roto, y tratar un corte
        // como terminal perdería el evento de un cliente. Solo viaja el código
        // corto de PostgREST, nunca `error.message`, que puede llevar
        // fragmentos de la consulta.
        throw new TenantResolverUnavailableError(error.code ?? undefined);
      }

      const filas = (data ?? []) as unknown as FilaConexion[];

      return filas.map((f) => ({
        connectionId: f.id,
        tenantId: f.tenant_id,
        locationId: f.location_id,
        // Los dos estados viajan CRUDOS. Quien decide si valen es el resolver.
        connectionStatus: f.status,
        tenantStatus: estadoTenant(f.tenant),
      }));
    },
  };
}
