-- ============================================================================
-- La Fija Orders — Seed del menú
-- Aplicar DESPUÉS de la migración 0001_init.sql.
-- Idempotente: on conflict (code) no duplica ni pisa manualmente.
-- Precios en Bs. (BOB). Fuente de verdad de precios (IDEA.md §3, §9).
-- ============================================================================

-- Precios y catálogo actualizados en 0026 (dos hamburguesas nuevas y cuatro
-- precios). Este archivo solo BOOTSTRAPEA un entorno vacío: el `on conflict do
-- nothing` de abajo hace que jamás pise una base ya cargada, así que en
-- Production el cambio lo aplica la migración 0026, no este seed. Los dos se
-- mantienen de acuerdo a propósito — si divergen, un entorno nuevo nacería con
-- un catálogo distinto al real.
--
-- Las dos hamburguesas nuevas van en 31 y 32: el hueco que ya existía entre
-- Hat Trick (30) y Lomito Jackpot (40), así que ningún producto se renumera.
insert into menu_items (code, name, category, price, sort_order) values
  -- Platos
  ('la_fija',                 'La Fija',                    'plato',  25, 10),
  ('doble_o_nada',            'Doble o Nada',               'plato',  35, 20),
  ('hat_trick',               'Hat Trick',                  'plato',  45, 30),
  ('hamburguesa_pina',        'Hamburguesa de piña',        'plato',  30, 31),
  ('hamburguesa_tocino_bbq',  'Hamburguesa de tocino BBQ',  'plato',  30, 32),
  ('lomito_jackpot',          'Lomito Jackpot',             'plato',  30, 40),
  -- Bebidas
  ('gaseosa_2l',       'Gaseosa 2 L',       'bebida', 18, 50),
  ('gaseosa_personal', 'Gaseosa personal',  'bebida',  8, 60),
  ('gaseosa_pequena',  'Gaseosa pequeña',   'bebida',  5, 70),
  -- Extras
  ('tocino',           'Tocino',            'extra',   5, 80),
  ('porcion_papas',    'Porción de papas',  'extra',  10, 90)
on conflict (code) do nothing;
