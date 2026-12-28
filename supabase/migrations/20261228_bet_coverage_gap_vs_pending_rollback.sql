-- Rollback de 20261228_bet_coverage_gap_vs_pending.sql.
--
-- `create or replace view` solo puede AÑADIR columnas, así que quitar
-- `pending` y `covered_to` exige drop y create. Devuelve también la forma
-- lenta: unir primero y agregar después, con su spill de 7 MB a disco.
drop view if exists public.dashboard_health;
drop view if exists public.bet_coverage;

create view public.bet_coverage
with (security_invoker = true) as
  with days as (
    select generate_series(
      public.operations_start()::timestamptz,
      current_date::timestamptz,
      '1 day'::interval
    )::date as day
  )
  select
    d.day,
    count(b.bet_id) as bets,
    count(distinct b.player_key) as players,
    coalesce(sum(b.stake) filter (where public.bet_counts_as_wagering(b.status)), 0) as stake,
    count(b.bet_id) = 0 as missing
  from days d
  left join public.bets b on public.local_day(b.bet_date) = d.day
  group by d.day;

-- `dashboard_health` depende de `bet_coverage.missing`, así que hay que
-- recrearla desde su propia definición después de este rollback.
