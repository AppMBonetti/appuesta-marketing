-- Un día que todavía no se ha exportado no es un hueco.
--
-- `bet_coverage` generaba los días hasta CURRENT_DATE y marcaba como
-- «missing» cualquiera sin apuestas. El export de Altenar llega los lunes y
-- los jueves y cubre hasta la víspera, así que los días entre el corte y hoy
-- salían en rojo siempre — hoy entre ellos, que no puede estar exportado por
-- definición. Un aviso encendido todos los días deja de leerse.
--
-- Son dos cosas distintas y ahora se llaman distinto:
--   missing — cero apuestas en un día que el export SÍ cubre. Anomalía real:
--             o nadie apostó, o ese día se quedó fuera del archivo.
--   pending — cero apuestas después del último día exportado. Esperado.
--
-- `covered_to` es el último día con apuestas, que es hasta donde llega el
-- export. La serie sigue llegando a CURRENT_DATE a propósito: si nadie
-- exporta en dos semanas, esos días tienen que seguir viéndose en pantalla,
-- solo que como pendientes y no como huecos. `dashboard_health.missing_bet_days`
-- cuenta `missing`, así que se corrige con la vista.
--
-- Y se agrega una vez por día antes de unir. La forma anterior unía la serie
-- contra `bets` y agregaba el resultado, así que el `count(distinct
-- player_key)` ordenaba las 147,452 filas de apuestas: external merge, 7 MB a
-- disco, 858 ms como `authenticated`. Agregando primero: 698 ms y sin spill.
-- Es la misma lección que el caché de deportes y `player_bet_profile`.
create or replace view public.bet_coverage
with (security_invoker = true) as
  with por_dia as (
    select
      public.local_day(bet_date) as day,
      count(*) as bets,
      count(distinct player_key) as players,
      coalesce(sum(stake) filter (where public.bet_counts_as_wagering(status)), 0) as stake
    from public.bets
    group by 1
  ),
  cobertura as (select max(day) as hasta from por_dia),
  days as (
    select generate_series(
      public.operations_start()::timestamptz,
      current_date::timestamptz,
      '1 day'::interval
    )::date as day
  )
  select
    d.day,
    coalesce(p.bets, 0) as bets,
    coalesce(p.players, 0) as players,
    coalesce(p.stake, 0) as stake,
    -- Sin apuestas y dentro de lo que el export cubre.
    (p.day is null and c.hasta is not null and d.day <= c.hasta) as missing,
    -- Sin apuestas y después del corte, o sin un solo export todavía.
    (p.day is null and (c.hasta is null or d.day > c.hasta)) as pending,
    c.hasta as covered_to
  from days d
  cross join cobertura c
  left join por_dia p on p.day = d.day;

comment on view public.bet_coverage is
  'Un día por jornada desde el inicio de operaciones. missing = cero apuestas dentro de lo que el export cubre (anomalía). pending = cero apuestas después del último día exportado (esperado). covered_to = último día con apuestas.';
