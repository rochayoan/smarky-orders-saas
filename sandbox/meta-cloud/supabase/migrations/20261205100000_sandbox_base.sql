-- ============================================================================
-- SANDBOX Meta Cloud API — base (20261205100000_sandbox_base)
--
-- SOLO SANDBOX. Este archivo no pertenece a la cadena de Production
-- (`supabase/migrations/0001…`) ni consume uno de sus números.
--
-- El tenant core de Production (0027) depende de UNA sola pieza anterior a él:
-- `public.set_updated_at()`, definida en 0001 y endurecida en 0028. El sandbox
-- no carga 0001–0026 —son el motor comercial: pedidos, pagos, delivery, agente—
-- así que define aquí esa función, y nada más.
--
-- Cuerpo IDÉNTICO al de 0001 y `search_path` IDÉNTICO al que fija 0028. El test
-- `src/lib/channel/sandbox-schema.test.ts` comprueba las dos cosas: si alguna
-- de las dos cambia en Production, este archivo tiene que cambiar con ella.
-- ============================================================================

begin;

create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

commit;
