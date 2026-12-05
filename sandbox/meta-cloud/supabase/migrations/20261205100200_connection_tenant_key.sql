-- ============================================================================
-- SANDBOX Meta Cloud API — clave (tenant_id, id) de whatsapp_connections
-- (20261205100200_connection_tenant_key)
--
-- SOLO SANDBOX. Réplica EXACTA de la sección 1 de Production 0030
-- (`0030_channel_provenance.sql`): la clave referenciable compuesta que exigen
-- las FKs `(tenant_id, whatsapp_connection_id)`.
--
-- Del resto de 0030 no se trae nada: sus columnas cuelgan de `orders`,
-- `payment_proofs`, `payment_attempts`, `menu_sessions` y
-- `agent_conversations`, que son motor comercial y no existen en el sandbox.
--
-- El test `src/lib/channel/sandbox-schema.test.ts` comprueba que la sentencia
-- sigue siendo idéntica a la de 0030.
-- ============================================================================

begin;

alter table public.whatsapp_connections
  add constraint whatsapp_connections_tenant_id_unique unique (tenant_id, id);

commit;
