-- ============================================================================
-- La Fija Orders — Cierre del cutover de intentos de pago (0023)
--
-- Fase 5D.9J. NO modifica 0017, 0018, 0019, 0020, 0021 ni 0022.
--
-- ⚠ ESTA MIGRACIÓN SE APLICA **DESPUÉS** DEL DEPLOY, no antes.
--
-- Es la fase «contract» del expand–migrate–contract:
--
--     0020/0021/0022   EXPAND   el esquema admite los dos códigos a la vez
--     deploy            MIGRATE  el código nuevo pasa a ser el único que escribe
--     0023              CONTRACT se retira el andamio y se cierra la puerta
--
-- ── Requisitos previos, TODOS verificables antes de ejecutar ───────────────
--
--   1. El alias de Production apunta SOLO al deployment nuevo.
--   2. Han pasado > 60 s desde ese instante (`maxDuration` de la ruta del
--      webhook es 60: pasado ese tiempo ninguna ejecución vieja puede seguir
--      viva. Es una propiedad de la plataforma, no una esperanza).
--   3. El replay de comprobantes se ejecutó sobre la ventana [T0, T2) y su
--      segundo `dryRun` devolvió `pendientes = 0`.
--   4. El smoke E2E de QA pasó SIN cambiar ningún `review_status`.
--
-- Si (4) no se hizo, PARAR: este es el punto de no retorno MECÁNICO. A partir
-- del bloque 5 el código viejo ya no puede ni insertar, y volver atrás exige
-- quitar la constraint primero.
--
-- ── Por qué el orden interno es este ───────────────────────────────────────
--
-- Los triggers se retiran ANTES de reconciliar. `drop trigger` toma ACCESS
-- EXCLUSIVE sobre `payment_proofs` y lo mantiene hasta el commit, así que a
-- partir de esa línea nadie más puede escribir en la tabla. El catch-up corre
-- sobre un estado quieto en vez de sobre uno que se mueve.
--
-- ── Debería ser un no-op ───────────────────────────────────────────────────
--
-- El puente de 0020 usa la MISMA función de reconciliación que el bloque 3 de
-- aquí. Si el puente hizo su trabajo, no queda nada que reparar. Que repare
-- algo significa que hubo un hueco, y quiero enterarme: por eso el bloque 3
-- cuenta y avisa en vez de trabajar en silencio.
-- ============================================================================

begin;


-- ── 1. Retirar el puente ────────────────────────────────────────────────────
-- A partir de aquí `payment_proofs` queda bloqueada para escritura hasta el
-- commit, y el resto de la migración corre sobre un estado quieto.

drop trigger trg_bridge_legacy_proof_insert on public.payment_proofs;
drop trigger trg_bridge_legacy_proof_assign on public.payment_proofs;
drop trigger trg_bridge_legacy_proof_review on public.payment_proofs;


-- ── 2. CATCH-UP A · decisiones que el código viejo tomó en la ventana ───────
--
-- Hasta el deploy, la autoridad ERA `payment_proofs.review_status`. Una
-- decisión tomada desde el panel viejo mientras su episodio seguía abierto
-- tiene que subir al episodio; esa es la dirección correcta y la única.
--
-- Antes, la guarda: si dos comprobantes del MISMO episodio llevan decisiones
-- distintas, no hay forma de elegir sin inventarse cuál valía. Eso es una
-- contradicción irresoluble y para.

do $$
declare
  v_attempt uuid;
  v_n       integer;
begin
  select p.attempt_id, count(distinct p.review_status)
    into v_attempt, v_n
    from public.payment_proofs p
   where p.attempt_id is not null
     and p.review_status <> 'pending_review'
   group by p.attempt_id
   having count(distinct p.review_status) > 1
   limit 1;

  if v_attempt is not null then
    raise exception
      '0023 abortada: el episodio % tiene comprobantes con % decisiones distintas del codigo viejo. Resolver a mano cual vale antes de contraer.',
      v_attempt, v_n;
  end if;
end $$;

with decidido as (
  select distinct on (p.attempt_id)
         p.attempt_id,
         p.review_status,
         p.reviewed_at
    from public.payment_proofs p
   where p.attempt_id is not null
     and p.review_status <> 'pending_review'
   order by p.attempt_id, p.reviewed_at desc nulls last, p.id
)
update public.payment_attempts a
   set review_status = d.review_status,
       reviewed_at   = coalesce(d.reviewed_at, now())
  from decidido d
 where a.id = d.attempt_id
   and a.review_status = 'pending_review';


-- ── 3. CATCH-UP B · comprobantes huérfanos de la ventana ───────────────────
--
-- Un comprobante con pedido, sin episodio y sin motivo: lo que deja un INSERT
-- del código viejo que el puente no llegó a ver, o una asignación manual de la
-- RPC de 0019 en el mismo hueco.
--
-- Se repara con `reconcile_legacy_payment_proof`, la misma función que usaba el
-- puente: mismo algoritmo, mismas garantías, misma forma de fallar ante una
-- contradicción real. En orden de llegada, para que el primero de un pedido
-- abra el episodio y los siguientes se le unan.

do $$
declare
  r         record;
  v         record;
  v_n       integer := 0;
begin
  for r in
    select id, order_id, customer_phone, received_at, media_sha256,
           review_status, reviewed_at
      from public.payment_proofs
     where order_id is not null
       and attempt_id is null
       and routing_exception is null
     order by received_at, id
  loop
    select * into v from public.reconcile_legacy_payment_proof(
      r.id, r.order_id, r.customer_phone, r.received_at,
      r.media_sha256, r.review_status, r.reviewed_at
    );

    update public.payment_proofs
       set attempt_id        = v.o_attempt_id,
           duplicate_of_id   = coalesce(duplicate_of_id, v.o_duplicate_of_id),
           routing_exception = v.o_routing_exception
     where id = r.id;

    v_n := v_n + 1;
  end loop;

  if v_n > 0 then
    raise notice
      '0023: el catch-up reparo % comprobantes huerfanos. Esperado 0 si el puente funciono; revisar por que hubo hueco.',
      v_n;
  else
    raise notice '0023: catch-up sin trabajo (esperado).';
  end if;
end $$;


-- ── 4. Verificación antes de cerrar ────────────────────────────────────────
--
-- La constraint del bloque 5 fallaría igual, pero diciendo «check constraint
-- violated» sin señalar la fila. Esto nombra el problema.

do $$
declare
  v_id uuid;
  v_n  integer;
begin
  -- `min(id::text)::uuid` y no `min(id)`: Postgres NO define el agregado `min`
  -- para `uuid`, y escribirlo así aborta la migración entera con «function
  -- min(uuid) does not exist» — en el bloque cuyo trabajo es dar un diagnóstico
  -- claro. El orden lexicográfico del texto no significa nada aquí: solo hace
  -- falta UN ejemplo para nombrar el problema, y cualquiera sirve.
  select count(*), min(id::text)::uuid into v_n, v_id
    from public.payment_proofs
   where order_id is not null
     and attempt_id is null
     and routing_exception is null;

  if v_n > 0 then
    raise exception
      '0023 abortada: quedan % comprobantes con pedido, sin episodio y sin motivo (por ejemplo %). El catch-up no pudo repararlos.',
      v_n, v_id;
  end if;

  select count(*) into v_n
    from public.payment_proofs p
    join public.payment_attempts a on a.id = p.attempt_id
   where p.review_status <> 'pending_review'
     and a.review_status <> p.review_status;

  if v_n > 0 then
    raise exception
      '0023 abortada: % comprobantes decididos discrepan de la decision de su episodio. Revisar antes de contraer.',
      v_n;
  end if;
end $$;


-- ── 5. EL CANDADO ───────────────────────────────────────────────────────────
--
-- **Un comprobante con pedido tiene tarea o tiene motivo. Nunca ninguna de las
-- dos, nunca las dos a la vez.**
--
-- La segunda mitad la garantiza `payment_proofs_exception_coherence` de 0020
-- (un motivo implica que no hay episodio). Esta añade la primera: nada
-- adjudicado puede quedarse sin explicación.
--
-- Es la constraint que hace IMPOSIBLE un estado financiero silencioso, y es la
-- única de toda la fase que el código viejo violaría — cada uno de sus INSERT
-- deja `order_id` puesto y `attempt_id` nulo. Por eso vive aquí y no en 0021.
--
-- Efecto colateral querido: a partir de este commit, la RPC de 0019 —que pone
-- `order_id` sin crear episodio— falla. Nada la llama ya; el panel nuevo usa
-- `assign_payment_proof_to_order_v2`. Se deja existir para no tocar 0019.

alter table public.payment_proofs
  add constraint payment_proofs_adjudication_complete
    check (order_id is null
           or attempt_id is not null
           or routing_exception is not null);


-- ── 6. Retirar el andamio ───────────────────────────────────────────────────
-- Las funciones del puente ya no las usa nadie: los triggers se fueron en el
-- bloque 1 y el catch-up terminó en el 3. Una función de compatibilidad que
-- sobrevive a su compatibilidad es deuda esperando a que alguien la llame.

drop function public.bridge_legacy_proof_insert();
drop function public.bridge_legacy_proof_review();
drop function public.reconcile_legacy_payment_proof(
  uuid, uuid, text, timestamptz, text, text, timestamptz);

commit;
