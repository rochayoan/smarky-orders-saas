-- ============================================================================
-- La Fija Orders — Métodos de asociación del routing nuevo (0021)
--
-- Fase 5D.9J. NO modifica 0017, 0018, 0019 ni 0020.
--
-- Se aplica INMEDIATAMENTE DESPUÉS de 0020 y ANTES del deploy: depende de
-- `routing_exception` y de `attempt_id`, que nacen allí.
--
-- ── TODO lo de aquí es compatible con el código VIEJO ───────────────────────
--
-- Es la razón de que esta migración pueda ir antes del deploy. Verificado rama
-- por rama contra lo que el código viejo escribe hoy:
--
--   · el dominio de `match_method` solo se AMPLÍA;
--   · `reply_to_qr` se AFLOJA (deja de exigir conteo);
--   · `single_open_qr_order` se aprieta a `= 1`, que es exactamente lo que el
--     código viejo ya escribe — y además no hay ni una fila histórica con ese
--     método, así que no puede romper el backfill;
--   · `attached` y `duplicate` exigen `attempt_id`, pero el código viejo NUNCA
--     escribe esos métodos: la exigencia es vacua para él;
--   · `unresolved` idem.
--
-- La constraint que el código viejo SÍ violaría —«un comprobante con pedido
-- tiene tarea o motivo»— no está aquí. Vive en 0023, después del deploy.
--
-- ── Qué añade ───────────────────────────────────────────────────────────────
--
--   current_qr_order   había varios QR abiertos del mismo teléfono y se eligió
--                      aquel cuya confirmación se envió MÁS RECIENTEMENTE,
--                      dentro de la ventana de asociación automática.
--
--   attached           no se eligió nada: el pedido ya tenía un episodio de
--                      pago ABIERTO y este archivo se une a él.
--
--   duplicate          no se eligió nada: este archivo es byte a byte otro que
--                      ya recibimos del mismo teléfono, y hereda su episodio.
--
--   unresolved         no se pudo determinar ningún pedido. El motivo concreto
--                      está en `routing_exception` (0020).
--
-- ── Por qué `current_qr_order` es un valor propio ───────────────────────────
--
-- Reutilizar `single_open_qr_order` habría sido más barato y habría mentido:
-- aquel valor afirma «había exactamente UNO». Aquí había dos o más y el
-- sistema eligió. Cuando dentro de un mes alguien pregunte por qué este pago
-- se imputó a este pedido, `match_method` tiene que poder responderlo — y la
-- respuesta «lo elegimos nosotros» es distinta de «no había alternativa».
--
-- ── Por qué `unresolved` y no NULL ──────────────────────────────────────────
--
-- NULL sería semánticamente correcto —no hubo método porque no hubo pedido—
-- pero tiene una trampa: un CHECK que evalúa a NULL PASA. La coherencia entera
-- quedaría desactivada justo en las filas más raras del sistema. Un valor
-- explícito mantiene el CHECK vivo para todas.
--
-- ── Lo que NO cambia ────────────────────────────────────────────────────────
--
-- `ambiguous` sigue en el dominio: hay filas históricas con ese valor y no se
-- reescriben. El código nuevo deja de generarlo, pero borrarlo del dominio
-- rompería el pasado.
-- ============================================================================

begin;


-- ── A · Dominio ─────────────────────────────────────────────────────────────

alter table public.payment_proofs
  drop constraint payment_proofs_match_method_check;

alter table public.payment_proofs
  add constraint payment_proofs_match_method_check
    check (match_method in (
      'reply_to_qr',
      'single_open_qr_order',
      'current_qr_order',
      'attached',
      'duplicate',
      'ambiguous',
      'manual',
      'unresolved'
    ));


-- ── B · Coherencia ──────────────────────────────────────────────────────────
--
-- La regla central de 0017 sigue siendo la misma —un comprobante sin pedido no
-- puede fingir que lo tiene, y al revés— con las ramas nuevas.
--
-- ══ `candidate_count` NO SIGNIFICA LO MISMO EN TODAS LAS RAMAS ═════════════
--
-- Auditado en `resolveAssociation` (association.ts), rama por rama:
--
--   reply_to_qr           `candidateCount: 1`  ← LITERAL, escrito a mano.
--                         El nivel 1 devuelve ANTES de llamar a
--                         `structuralCandidates`, así que ese 1 no cuenta
--                         candidatos: significa «una respuesta exacta casó».
--                         Vale 1 SIEMPRE — con el pedido ya pagado, con el
--                         pedido cancelado y con el QR de hace tres días,
--                         porque el nivel 1 no filtra por nada de eso.
--
--   single_open_qr_order  `candidateCount: 1` cuando `candidatos.length === 1`.
--                         Aquí el número SÍ es un conteo real.
--
--   ambiguous             `candidatos.length`, siempre >= 2. Conteo real.
--
-- Consecuencia para `reply_to_qr`: exigirle `candidate_count >= 1` era un CHECK
-- VACÍO. Comparaba una constante contra un umbral que esa constante cumple por
-- construcción, así que no podía fallar nunca y no verificaba nada.
--
-- Y era algo peor que inútil: era una trampa armada. El día que alguien
-- «mejorara» el nivel 1 para que informara el conteo estructural de verdad
-- —un cambio razonable— la constante pasaría a 0 en el caso más importante que
-- existe, un comprobante que responde al QR de un pedido YA PAGADO, y la
-- constraint rechazaría exactamente la fila de excepción que hay que conservar.
--
-- Por eso `reply_to_qr` pasa a exigir solo lo que de verdad afirma:
-- `order_id is not null`. El match no nació de contar candidatos.
--
-- Los conteos que sí lo son se APRIETAN, no se aflojan:
--
--   · `single_open_qr_order` pasa de `>= 1` a `= 1`. Es literalmente lo que el
--     código garantiza, y ahora el CHECK lo comprueba: si alguien lo hiciera
--     elegir uno entre varios conservando el nombre, el INSERT fallaría.
--
--   · `current_qr_order` exige `>= 2`. Por construcción solo nace de un empate;
--     con un único candidato el valor correcto es `single_open_qr_order`.
--
--   · `attached` y `duplicate` no lo restringen: no se adjudicaron mirando
--     candidatos, heredaron el episodio. Exigirles un conteo sería pedirles que
--     justifiquen una elección que no hicieron. Lo que SÍ se les exige es el
--     episodio que dicen haber heredado — sin `attempt_id` no heredaron nada, y
--     el valor estaría mintiendo sobre sí mismo.
--
--   · `unresolved` tampoco. Vale 0 cuando no hubo candidatos, y ese 0 es
--     información, no una violación.
--
--   · `manual` PIERDE su `>= 2` de 0019, y esto es una corrección, no un
--     descuido. Aquel umbral codificaba «la asignación manual solo ocurre sobre
--     un `ambiguous`», que era cierto cuando se escribió y ha dejado de serlo:
--     ahora también resuelve excepciones de routing, y un `expired_target`
--     tiene `candidate_count = 0` porque NO hubo candidatos estructurales.
--     Mantener el umbral haría imposible asignar a mano justo las filas que más
--     necesitan una persona. Y el número describe lo que vio el routing
--     AUTOMÁTICO, no lo que hizo el humano: condicionar la decisión humana a él
--     nunca fue lo correcto. La fila histórica con `manual` tiene 2 y sigue
--     pasando.
--
-- Nota: exigir `attempt_id is not null` ya implica `routing_exception is null`,
-- por `payment_proofs_exception_coherence` de 0020. No se repite aquí — sería,
-- como dice 0017, preguntar dos veces lo mismo.

alter table public.payment_proofs
  drop constraint payment_proofs_match_coherence;

alter table public.payment_proofs
  add constraint payment_proofs_match_coherence check (
    (
      match_method = 'reply_to_qr'
      and order_id is not null
    )
    or (
      match_method = 'single_open_qr_order'
      and order_id is not null
      and candidate_count = 1
    )
    or (
      match_method = 'current_qr_order'
      and order_id is not null
      and candidate_count >= 2
    )
    or (
      match_method in ('attached', 'duplicate')
      and order_id is not null
      and attempt_id is not null
    )
    or (
      match_method = 'ambiguous'
      and order_id is null
      and candidate_count >= 2
    )
    or (
      match_method = 'manual'
      and order_id is not null
    )
    or (
      match_method = 'unresolved'
      and order_id is null
    )
  );


-- ── C · `unresolved` nunca se queda sin explicar ────────────────────────────
--
-- IMPLICACIÓN EN UNA SOLA DIRECCIÓN, y el matiz importa:
--
--     unresolved  ⟹  hay routing_exception
--
-- «No sé de qué pedido es» sin decir por qué sería un archivo perdido sin
-- explicación, y eso queda prohibido.
--
-- La dirección contraria NO se impone. El mismo motivo aparece con identidad y
-- sin ella, y las dos filas son legítimas:
--
--   reply al QR de ORD-A, que ya está pagado
--     → reply_to_qr · order_id = ORD-A · payment_already_accepted · sin intento
--
--   archivo suelto, y el único pedido en ventana ya está pagado
--     → unresolved  · order_id = null  · payment_already_accepted · sin intento
--
-- Un bicondicional habría obligado a marcar la primera como `unresolved` —o
-- sea, a borrar la identidad— para poder registrar el motivo. Habría convertido
-- una constraint de integridad en una máquina de perder evidencia.
--
-- Quien garantiza la otra mitad es `payment_proofs_exception_coherence` de
-- 0020: todo motivo implica `attempt_id is null`. Las dos constraints juntas
-- dicen lo que hay que decir —una excepción NUNCA genera tarea, y un
-- `unresolved` NUNCA es inexplicado— sin que ninguna obligue a mentir.

alter table public.payment_proofs
  add constraint payment_proofs_unresolved_coherence
    check (match_method <> 'unresolved' or routing_exception is not null);

commit;
