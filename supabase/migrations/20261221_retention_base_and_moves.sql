-- Retención: la base pagadora contra la meta, la reactivación, el rango de
-- movimiento de etapa, y el corte que explica por qué la grilla mensual y la
-- cohorte no dan lo mismo.
--
-- Los cuatro primeros objetos se aplicaron en la base el 2026-12-20 sin dejar
-- archivo. Este archivo los recoge tal como están y añade el único cambio
-- nuevo: el corte de la base en «nuevos del mes pasado» y «ya venían».
--
-- Por qué el corte. El titular dice que noviembre retuvo 52.0% y la cohorte de
-- octubre lee 48% en el mes +1. Las dos cifras son correctas y comparten el
-- mismo numerador: la diferencia está en el denominador. La base de noviembre
-- son los 637 que depositaron en octubre; la cohorte son solo los 505 que
-- entraron ese mes. Los otros 131 ya venían de antes y vuelven mucho mejor —
-- 67% contra 48%. Sin ese corte el porcentaje mensual sube o baja con la
-- mezcla de adquisición y no con lo bien que retenemos.

-- La meta vive en app_settings, leída por una subconsulta escalar una vez por
-- sentencia. Nunca una función STABLE con SET: es la trampa de inlining que
-- CLAUDE.md documenta cinco veces.
insert into public.app_settings (key, value)
values ('retention_goal_pct', '55')
on conflict (key) do nothing;

create or replace view public.monthly_retention
with (security_invoker = true) as
  with goal as (
    select coalesce(nullif((select value from public.app_settings
                             where key = 'retention_goal_pct'), ''), '55')::numeric as pct
  ),
  anchor as (select d from public.data_through),
  -- Un período que cruza dos meses no se asigna a ninguno: sus depósitos son
  -- un agregado sin fechas dentro y no se pueden repartir.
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
      count(*) filter (where prev.player_id is not null) as base_anterior,
      -- El corte de la base. «Nuevo» aquí quiere decir que su FTD cae en el mes
      -- anterior, es decir que el mes pasado fue su primer mes pagando.
      count(*) filter (
        where prev.player_id is not null
          and coalesce(f.cohorte = (m.mes - interval '1 month')::date, false)
      ) as base_nuevos,
      count(*) filter (
        where cur.player_id is not null and prev.player_id is not null
          and f.cohorte = (m.mes - interval '1 month')::date
      ) as retenidos_nuevos,
      -- Todo lo demás, incluidos los dos jugadores con período de depósito y
      -- sin first_deposit_date — la costura entre los dos reportes que
      -- CLAUDE.md ya documenta. Caen aquí para que los dos lados sumen la base
      -- exacta; nunca cuentan como retenidos, igual que en `retenidos`.
      count(*) filter (
        where prev.player_id is not null
          and not coalesce(f.cohorte = (m.mes - interval '1 month')::date, false)
      ) as base_veteranos,
      count(*) filter (
        where cur.player_id is not null and prev.player_id is not null
          and f.cohorte < (m.mes - interval '1 month')::date
      ) as retenidos_veteranos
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
    f.depositantes,
    f.nuevos,
    f.retenidos,
    f.reactivados,
    f.perdidos,
    f.base_anterior,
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
    (select d from anchor) as data_through,
    f.base_nuevos,
    f.retenidos_nuevos,
    case when f.base_nuevos > 0
         then round(100.0 * f.retenidos_nuevos / f.base_nuevos, 1) end as retention_nuevos_pct,
    f.base_veteranos,
    f.retenidos_veteranos,
    case when f.base_veteranos > 0
         then round(100.0 * f.retenidos_veteranos / f.base_veteranos, 1)
         end as retention_veteranos_pct
  from flujo f
  join cobertura c on c.mes = f.mes;

comment on view public.monthly_retention is
  'Depositantes de cada mes partidos contra el mes anterior: retenidos, reactivados y nuevos, más los perdidos. retention_pct = retenidos / base del mes anterior, contra app_settings.retention_goal_pct. base_nuevos / base_veteranos parten esa base en quienes estrenaron el mes pasado y quienes ya venían, que es lo que la cohorte de FTD mide por separado.';

-- ---------------------------------------------------------------------------
-- Mes +0 pedía dos depósitos mientras los demás pedían uno
--
-- `cohort_retention_monthly` exigía deposits >= 2 cuando el mes era el del
-- propio FTD y >= 1 en todos los demás, así que la primera columna del grid
-- era «¿volvió a depositar dentro de su propio mes de entrada?» disfrazada de
-- retención. Una sola regla ahora: depositó al menos una vez en ese mes. Mes
-- +0 es entonces la cohorte misma y la pantalla lo dibuja como la base, no
-- como un porcentaje.
create or replace view public.cohort_retention_monthly
with (security_invoker = true) as
  with month_periods as (
    select date_trunc('month', period_start)::date as month_start,
           period_start, period_end
    from public.deposit_periods
    where scope = 'primary'
      and date_trunc('month', period_start) = date_trunc('month', period_end)
    group by 1, 2, 3
  ),
  months as (select distinct month_start from month_periods),
  coverage as (
    select m.month_start,
           greatest(m.month_start, public.operations_start()) as first_coverable_day,
           (m.month_start + interval '1 month - 1 day')::date as last_day,
           min(mp.period_start) as covered_from,
           max(mp.period_end)   as covered_to
    from months m join month_periods mp on mp.month_start = m.month_start
    group by m.month_start
  ),
  maturity as (
    select month_start,
           (covered_from <= first_coverable_day and covered_to >= last_day) as mature
    from coverage
  ),
  cohort as (
    select p.id,
           date_trunc('month', public.local_day(p.first_deposit_date))::date as cohort_month,
           p.first_deposit_date
    from public.real_players p
    where public.local_day(p.first_deposit_date) >= public.operations_start()
      and coalesce(p.total_deposit_amount, 0) >= public.min_qualifying_deposit()
  ),
  sizes as (
    select cohort_month, count(*)::int as players from cohort group by 1
  ),
  grid as (
    select s.cohort_month, s.players, m.month_start,
           ((extract(year from m.month_start) - extract(year from s.cohort_month)) * 12
            + (extract(month from m.month_start) - extract(month from s.cohort_month)))::int as month_index
    from sizes s cross join months m
    where m.month_start >= s.cohort_month
  ),
  counts as (
    select c.cohort_month, g.month_start,
           count(distinct c.id) filter (where coalesce(d.deposits, 0) >= 1)::int as retained
    from cohort c
    join grid g on g.cohort_month = c.cohort_month
    left join lateral (
      select sum(dp.deposit_count) as deposits
      from public.deposit_periods dp
      join month_periods mp on mp.period_start = dp.period_start and mp.period_end = dp.period_end
      where dp.scope = 'primary' and dp.player_id = c.id and mp.month_start = g.month_start
    ) d on true
    group by c.cohort_month, g.month_start
  )
  select g.cohort_month, g.players, g.month_index,
         coalesce(cn.retained, 0) as retained,
         case when g.players > 0
              then round(100.0 * coalesce(cn.retained, 0) / g.players, 1)
              else 0 end as pct,
         coalesce(mt.mature, false) as mature,
         g.month_start, cv.covered_from, cv.covered_to, cv.last_day as month_last_day
  from grid g
  left join counts cn on cn.cohort_month = g.cohort_month and cn.month_start = g.month_start
  left join maturity mt on mt.month_start = g.month_start
  left join coverage cv on cv.month_start = g.month_start;

-- ---------------------------------------------------------------------------
-- Las capturas dejaron de ser semanales
--
-- `player_stage_moves` compara a cada jugador contra su propia captura
-- anterior, que era correcto mientras caían los lunes. La del 16 de diciembre
-- es un miércoles, así que la comparación más nueva pasó a ser de cuatro días
-- y la pantalla la seguía ofreciendo como una semana. Esta toma los dos
-- extremos.
create or replace function public.stage_moves_between(p_from date, p_to date)
returns table (
  player_id text, captured_on date, prev_captured_on date,
  lifecycle text, prev_lifecycle text, vip_tier text, prev_vip_tier text,
  rank_change int, direction text, transition text,
  deposits_added numeric, deposits numeric, deposit_count bigint, bets bigint,
  days_since_deposit int, stage_uncertain boolean, estimated boolean,
  name text, username text, email text,
  current_lifecycle text, current_vip_tier text, active_on_balance boolean,
  restricted boolean, restriction_reason text,
  total_deposits numeric, total_deposit_count bigint, ggr numeric,
  cash_balance numeric, bonus_balance numeric, total_balance numeric,
  total_bets bigint, total_stake numeric, avg_stake numeric, open_bets bigint,
  has_live_hook boolean, top_sport text, top_sport_share numeric,
  last_deposit_date timestamptz, last_bet_date timestamptz, last_login_at timestamptz,
  days_since_deposit_now int, days_since_bet int, days_since_login int
)
language sql
stable
as $$
  select
    b.player_id,
    p_to   as captured_on,
    p_from as prev_captured_on,
    b.lifecycle,
    a.lifecycle as prev_lifecycle,
    b.vip_tier,
    a.vip_tier as prev_vip_tier,
    (public.lifecycle_rank(b.lifecycle) - public.lifecycle_rank(a.lifecycle))::int as rank_change,
    case when public.lifecycle_rank(b.lifecycle) > public.lifecycle_rank(a.lifecycle) then 'up'
         else 'down' end as direction,
    (a.lifecycle || ' → ' || b.lifecycle) as transition,
    (coalesce(b.deposits, 0) - coalesce(a.deposits, 0)) as deposits_added,
    b.deposits, b.deposit_count, b.bets, b.days_since_deposit,
    (coalesce(a.stage_uncertain, false) or coalesce(b.stage_uncertain, false)) as stage_uncertain,
    (a.source = 'reconstructed' or b.source = 'reconstructed') as estimated,
    pl.name, pl.username, pl.email,
    pl.lifecycle as current_lifecycle,
    coalesce(pl.vip_tier, 'Prospecto') as current_vip_tier,
    pl.active_on_balance, pl.restricted, pl.restriction_reason,
    pl.deposits as total_deposits, pl.deposit_count as total_deposit_count,
    pl.ggr, pl.cash_balance, pl.bonus_balance, pl.total_balance,
    pl.bets as total_bets, pl.total_stake, pl.avg_stake, pl.open_bets,
    pl.has_live_hook, pl.top_sport, pl.top_sport_share,
    pl.last_deposit_date, pl.last_bet_date, pl.last_login_at,
    pl.days_since_deposit as days_since_deposit_now,
    pl.days_since_bet, pl.days_since_login
  from public.player_stage_history a
  join public.player_stage_history b
    on b.player_id = a.player_id and b.captured_on = p_to
  join public.player_lifecycle pl on pl.id = a.player_id
  where a.captured_on = p_from
    and p_from < p_to
    and b.lifecycle is distinct from a.lifecycle;
$$;

-- ---------------------------------------------------------------------------
-- Un conteo que nadie puede abrir es un conteo sobre el que nadie actúa
create or replace function public.reactivated_players(p_month date)
returns table (
  id text, name text, username text, email text,
  vip_tier text, tier_order int, lifecycle text,
  restricted boolean, restriction_reason text,
  last_active_month date, months_away int,
  deposited_in_month numeric, deposits_in_month bigint,
  first_deposit_date timestamptz,
  lifetime_deposits numeric, lifetime_deposit_count bigint, ggr numeric,
  total_balance numeric, last_login_at timestamptz, days_since_login int
)
language sql
stable
as $$
  with mes_periodo as (
    select date_trunc('month', d.period_start)::date as mes,
           d.player_id,
           sum(d.deposit_amount) as monto,
           sum(d.deposit_count)  as veces
    from public.deposit_periods d
    join public.real_players rp on rp.id = d.player_id
    where d.scope = 'primary'
      and d.deposit_count > 0
      and date_trunc('month', d.period_start) = date_trunc('month', d.period_end)
    group by 1, 2
  ),
  este as (select * from mes_periodo where mes = p_month),
  -- Not in the month before, which is what makes it a return and not a
  -- continuation.
  anterior as (
    select player_id from mes_periodo
    where mes = (p_month - interval '1 month')::date
  ),
  ultimo_antes as (
    select e.player_id, max(mp.mes) as last_active_month
    from este e join mes_periodo mp on mp.player_id = e.player_id and mp.mes < p_month
    group by 1
  )
  select pl.id, pl.name, pl.username, pl.email,
         coalesce(pl.vip_tier, 'Prospecto') as vip_tier,
         t.tier_order,
         pl.lifecycle, pl.restricted, pl.restriction_reason,
         ua.last_active_month,
         ((extract(year from p_month) - extract(year from ua.last_active_month)) * 12
          + (extract(month from p_month) - extract(month from ua.last_active_month)))::int as months_away,
         e.monto as deposited_in_month,
         e.veces as deposits_in_month,
         pl.first_deposit_date,
         pl.deposits as lifetime_deposits,
         pl.deposit_count as lifetime_deposit_count,
         pl.ggr, pl.total_balance, pl.last_login_at, pl.days_since_login
  from este e
  join ultimo_antes ua on ua.player_id = e.player_id
  join public.player_lifecycle pl on pl.id = e.player_id
  join public.vip_tiers t on t.tier_name = coalesce(pl.vip_tier, 'Prospecto')
  where e.player_id not in (select player_id from anterior)
  order by e.monto desc nulls last;
$$;

-- Una función nueva se concede a public por defecto y eso llega a anon por el
-- esquema REST.
revoke execute on function public.stage_moves_between(date, date) from public, anon;
revoke execute on function public.reactivated_players(date) from public, anon;
grant  execute on function public.stage_moves_between(date, date) to authenticated;
grant  execute on function public.reactivated_players(date) to authenticated;
