-- ============================================================================
-- La Fija Orders — Índice de análisis en vuelo (0018)
--
-- UN índice parcial. Cero columnas nuevas, cero cambios de tipo, cero cambios
-- de constraint, cero cambios de privilegios, cero datos tocados. La tabla
-- `payment_proofs` de 0017 queda EXACTAMENTE igual salvo por este índice.
--
-- ── Por qué hace falta ──────────────────────────────────────────────────────
--
-- 0017 dejó escrito, en el bloque de `analysis_status`, que «la recuperación de
-- un `processing` colgado es problema de 5D.7». Este es ese problema.
--
-- Un worker que muere a mitad del análisis deja la fila en `processing` con su
-- `analysis_claim_token` puesto. Nadie la vuelve a mirar: los dos índices de
-- descubrimiento que sí existen cubren `pending` y los reintentos vivos, y
-- ninguno contiene un `processing`. Para recuperarla hay que buscarla:
--
--     analysis_status     = 'processing'
--     analysis_claimed_at <= :stale_before
--
-- Sin índice, eso es un recorrido secuencial de la tabla ENTERA en cada tick
-- del cron. Hoy no se nota —`payment_proofs` está vacía— y por eso conviene
-- crearlo hoy: dentro de un año la tabla tendrá el histórico de todos los
-- comprobantes y el coste crecerá con él, en silencio y una vez por minuto.
--
-- ── Por qué `analysis_claimed_at` y nada más ────────────────────────────────
--
-- Es la única columna del WHERE que discrimina, porque `analysis_status` ya
-- está en el predicado del índice: dentro de él todas las filas son
-- `processing`, así que incluirlo otra vez como columna no separaría nada.
--
-- Tampoco se añade `id`: Postgres llega a la fila por el índice y de ahí al
-- heap; meterlo solo engorda cada entrada. Y no se añaden columnas «por si
-- acaso» para un index-only scan que nadie ha medido que haga falta.
--
-- ── Por qué parcial ─────────────────────────────────────────────────────────
--
-- Mismo criterio que los dos índices de análisis de 0017: el conjunto
-- `processing` es diminuto por construcción —solo lo que está volando ahora
-- mismo— y se vacía solo. Una fila entra al reclamarla y sale al cerrarla, así
-- que el índice no crece con el histórico: se poda a sí mismo.
--
-- Un índice completo sobre `analysis_claimed_at` haría lo contrario: guardaría
-- una entrada por cada comprobante que alguna vez se analizó, para responder
-- una consulta que solo pregunta por los que están en vuelo.
--
-- ── One-shot y fail-loud ────────────────────────────────────────────────────
--
-- Sin `if not exists`. Si el índice ya existiera, esta migración DEBE fallar:
-- significaría que el estado remoto no es el que creemos, y enterarse es
-- justamente el objetivo. Todo dentro de una transacción — si algo falla, no
-- queda nada a medias.
--
-- `create index` (no `concurrently`) a propósito: `concurrently` no puede
-- ejecutarse dentro de una transacción, y sobre una tabla que hoy está vacía
-- el bloqueo de escritura dura lo que tarda en no hacer nada.
-- ============================================================================

begin;

create index ix_payment_proofs_analysis_processing
  on public.payment_proofs (analysis_claimed_at)
  where analysis_status = 'processing';

commit;
