-- Rollback de 20261221_retention_base_and_moves.sql.
--
-- Ese archivo recoge cuatro objetos que ya estaban vivos y añade uno solo:
-- el corte de la base de `monthly_retention` en «nuevos del mes pasado» y
-- «ya venían». Deshacer todo borraría funciones que la pantalla usa, así que
-- esto deshace únicamente lo nuevo.
--
-- `create or replace view` solo puede AÑADIR columnas, nunca quitarlas, así
-- que quitar las seis exige drop y create.
drop view if exists public.monthly_retention;

create view public.monthly_retention
with (security_invoker = true) as
  with goal as (
    select coalesce(nullif((select value from public.app_settings
                             where key = 'retention_goal_pct'), ''), '55')::numeric as pct
  ),
  anchor as (select d from public.data_through),
  mes_periodo as (
    select date_trunc('month', d.period_start)::date as mes,
           d.player_id,
           min(d.period_start) as desde,
           max(d.period_end)   as hasta
    from public.deposit_periods d
    join public.real_players rp on rp.id = d.player_id
    where d.scope = 'primary'
      and d.deposit_count > 0
      and date_trunc('month', d.period_start) = date_trunc('month', d.period_end)
    group by 1, 2
  ),
  meses as (select distinct mes from mes_periodo),
  cobertura as (
    select m.mes,
           (m.mes + interval '1 month' - interval '1 day')::date as ultimo_dia,
           min(mp.desde) as cubierto_desde,
           max(mp.hasta) as cubierto_hasta
    from meses m join mes_periodo mp on mp.mes = m.mes
    group by m.mes
  ),
  ftd as (
    select rp.id,
           date_trunc('month', public.local_day(rp.first_deposit_date))::date as cohorte
    from public.real_players rp
    where rp.first_deposit_date is not null
  ),
  flujo as (
    select
      m.mes,
      count(*) filter (where cur.player_id is not null) as depositantes,
      count(*) filter (where cur.player_id is not null and f.cohorte = m.mes) as nuevos,
      count(*) filter (where cur.player_id is not null and f.cohorte < m.mes
                         and prev.player_id is not null) as retenidos,
      count(*) filter (where cur.player_id is not null and f.cohorte < m.mes
                         and prev.player_id is null) as reactivados,
      count(*) filter (where cur.player_id is null and prev.player_id is not null) as perdidos,
      count(*) filter (where prev.player_id is not null) as base_anterior
    from meses m
    cross join public.real_players rp
    left join mes_periodo cur  on cur.player_id = rp.id and cur.mes = m.mes
    left join mes_periodo prev on prev.player_id = rp.id
                              and prev.mes = (m.mes - interval '1 month')::date
    left join ftd f on f.id = rp.id
    where cur.player_id is not null or prev.player_id is not null
    group by m.mes
  )
  select
    f.mes as month_start,
    c.ultimo_dia as month_last_day,
    c.cubierto_desde as covered_from,
    c.cubierto_hasta as covered_to,
    (c.cubierto_hasta >= c.ultimo_dia) as complete,
    f.depositantes, f.nuevos, f.retenidos, f.reactivados, f.perdidos, f.base_anterior,
    case when f.base_anterior > 0
         then round(100.0 * f.retenidos / f.base_anterior, 1) end as retention_pct,
    case when f.base_anterior > 0
         then round(100.0 * (f.retenidos + f.reactivados) / f.base_anterior, 1)
         end as retention_with_reactivation_pct,
    case when f.base_anterior > 0
         then round(100.0 * f.perdidos / f.base_anterior, 1) end as churn_pct,
    (select pct from goal) as goal_pct,
    case when f.base_anterior > 0
         then round(100.0 * f.retenidos / f.base_anterior, 1) - (select pct from goal)
         end as vs_goal,
    (select d from anchor) as data_through
  from flujo f
  join cobertura c on c.mes = f.mes;
