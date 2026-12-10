-- ---------------------------------------------------------------------------
-- player_loss_watch — supervisión requerida
-- ---------------------------------------------------------------------------
-- AGENTEX (100002247, GOAT) lost on 15 consecutive betting days between 13 and
-- 27 November, DOP 1,146,222, emptied his balance to DOP 159 and self-excluded.
-- By the Altenar import of Monday 23 November the streak was already 10 days
-- and DOP 871,406 — nine days before he left. Nothing on the dashboard said
-- so: every other screen asks what a player gave us, none asks what is
-- happening to them.
--
-- WHY THIS READS BETS AND NOT DEPOSITS. The ask was "deposited heavily over
-- 3-5 days and lost a large part of it". The first half cannot be computed:
-- the payments report is one aggregate per player per period with no dates
-- inside it, and `payment_transactions` — the only day-level source — holds 0
-- rows. Bets carry a real `bet_date`, so the loss is exact even though the
-- deposit behind it is not, and the loss is what actually decides whether
-- somebody quits.
--
-- THREE MEASURES, NOT ONE. Each caught cases the others missed:
--
--   worst_day_loss    A single day of -100K net. 14 players in 30 days. On its
--                     own enough for `critico`: losing 127,399 in one session
--                     is not a "medium" event, and the streak measures buried
--                     it because the streak was one day long.
--   worst_streak_*    The sustained bleed. AGENTEX, 15 days.
--   loss_7d/14d/30d   The total, for a player who loses steadily without ever
--                     stringing days together.
--
-- Severity reads AMOUNT FIRST and day count second. The first cut required
-- >= 5 days before anything could be `critico`, which rated MTMS (706,757 in
-- 5 days) the same as AGENTEX (1,146,222 in 15) and filed a 127,399 single-day
-- loss under `medio`.
--
-- RECENCY IS A SEPARATE AXIS, and it is what makes this a worklist instead of
-- a report. Measured across the book, of players whose worst event was 0-3
-- days ago, NONE has stopped logging in; at 4-10 days, 2 of 27; at 11-21 days,
-- 8 of 21. The window to act is the first ten days. `window_state` carries it
-- and severity ages down one level past 21 days — nothing is dropped, a stale
-- streak just stops shouting over a fresh one.
--
-- A streak counts DAYS THE PLAYER BET, not calendar days, and both are
-- published: 6 betting days inside a 9-day span is a different story from 6 in
-- a row, and collapsing them would invent intensity that is not there.
--
-- No thresholds live in `app_settings`. A STABLE function with a SET clause
-- reading a table is the inlining trap this file documents five times over; it
-- would run once per row of every scan. They are literals here, and the screen
-- filters on the raw figures the view also publishes.
--
-- Dropped and recreated rather than replaced: `create or replace view` can
-- only append columns, and `worst_day_loss` belongs beside the other loss
-- measures, not bolted onto the end.
drop view if exists public.player_loss_watch;

create view public.player_loss_watch
with (security_invoker = true) as
with anchor as materialized (
  select d from public.data_through
),
-- 45 days, so a streak that began before the 30-day window is not truncated
-- into looking shorter than it was. A plain timestamp range on `bet_date`,
-- not `local_day(bet_date) between`, so the index serves the predicate.
dia_bruto as (
  select b.player_key as id,
         public.local_day(b.bet_date) as dia,
         sum(coalesce(b.stake,0) + coalesce(b.bonus_stake,0)) as apostado,
         coalesce(sum(coalesce(b.winnings,0) + coalesce(b.bonus_winnings,0))
                  filter (where b.status is distinct from 'Open'), 0) as ganado,
         count(*) as apuestas
  from public.bets b
  join public.real_players rp on rp.id = b.player_key
  where public.bet_counts_as_wagering(b.status)
    and b.bet_date >= (((select d from anchor) - 44))::timestamp at time zone public.report_tz()
  group by 1, 2
),
-- Three aggregates above, not four: `perdida` is derived here rather than
-- being its own sum.
--
-- MEASURED, AND IT DID NOT HELP. The monthly-recap note says per-group
-- transition state is what decides a spill, so this was tried for that reason.
-- The HashAggregate still reports `Batches: 5, Memory Usage: 4465kB, Disk
-- Usage: 1808kB` — byte for byte what four aggregates gave. 10,180 groups over
-- 72,414 rows simply does not fit work_mem here, and dropping one numeric was
-- not the margin.
--
-- Left as it is on purpose. The whole view runs in 551 ms as `authenticated`
-- against an 8 s statement_timeout, and 1.8 MB of temp file is not worth
-- contorting the query for. Re-time it if the window widens past 45 days or
-- the book grows several times over; the fix then is a cache table rebuilt at
-- the end of the Altenar import, the `player_bet_stats` pattern.
dias as (
  select id, dia, apostado, apuestas, (apostado - ganado) as perdida
  from dia_bruto
),
peor_dia as (
  select distinct on (id) id, perdida as worst_day_loss, dia as worst_day
  from dias
  where dia >= (select d from anchor) - 29 and perdida > 0
  order by id, perdida desc, dia desc
),
-- The CURRENT streak: walked backwards from the player's most recent betting
-- day. `breaks = 0` is the leading run.
marcado as (
  select d.*,
         sum(case when d.perdida > 0 then 0 else 1 end)
           over (partition by d.id order by d.dia desc
                 rows between unbounded preceding and current row) as breaks
  from dias d
),
racha as (
  select id,
         count(*)::int        as streak_days,
         sum(perdida)         as streak_loss,
         sum(apostado)        as streak_stake,
         sum(apuestas)::int   as streak_bets,
         min(dia)             as streak_start,
         max(dia)             as streak_end,
         (max(dia) - min(dia) + 1)::int as streak_span_days
  from marcado where breaks = 0 group by 1
),
-- The WORST streak in the window. AGENTEX won once on 28 November, so on
-- 6 December his *current* streak read 3 days and DOP 58,947 while his real
-- month was 15 days and DOP 1,146,222. An alarm a lucky Tuesday can switch off
-- is not an alarm.
islas as (
  select d.*,
         sum(case when d.perdida > 0 then 0 else 1 end)
           over (partition by d.id order by d.dia
                 rows between unbounded preceding and current row) as isla
  from dias d
),
todas_las_rachas as (
  select id, isla,
         count(*)::int as dias, sum(perdida) as perdido,
         min(dia) as desde, max(dia) as hasta,
         (max(dia) - min(dia) + 1)::int as span
  from islas where perdida > 0 group by 1, 2
),
peor as (
  select distinct on (id)
         id, dias as worst_streak_days, perdido as worst_streak_loss,
         desde as worst_streak_start, hasta as worst_streak_end,
         span as worst_streak_span_days
  from todas_las_rachas
  where hasta >= (select d from anchor) - 29
  order by id, perdido desc, dias desc
),
ventanas as (
  select d.id,
         sum(d.perdida) filter (where d.dia >= (select d from anchor) - 6)  as loss_7d,
         sum(d.perdida) filter (where d.dia >= (select d from anchor) - 13) as loss_14d,
         sum(d.perdida)                                                     as loss_30d,
         sum(d.apostado) filter (where d.dia >= (select d from anchor) - 29) as stake_30d,
         sum(d.apuestas) filter (where d.dia >= (select d from anchor) - 29) as bets_30d,
         max(d.dia) as ultimo_dia_apostado
  from dias d
  where d.dia >= (select d from anchor) - 29
  group by 1
),
base as (
  select pl.id, pl.name, pl.username, pl.email,
         coalesce(pl.vip_tier, 'Prospecto') as vip_tier,
         t.tier_order, pl.lifecycle, pl.restricted, pl.restriction_reason,
         coalesce(r.streak_days, 0)      as streak_days,
         coalesce(r.streak_loss, 0)      as streak_loss,
         coalesce(r.streak_stake, 0)     as streak_stake,
         coalesce(r.streak_bets, 0)      as streak_bets,
         r.streak_start, r.streak_end,
         coalesce(r.streak_span_days, 0) as streak_span_days,
         coalesce(pd.worst_day_loss, 0)  as worst_day_loss,
         pd.worst_day,
         ((select d from anchor) - pd.worst_day)::int as days_since_worst_day,
         coalesce(pe.worst_streak_days, 0) as worst_streak_days,
         coalesce(pe.worst_streak_loss, 0) as worst_streak_loss,
         -- Intensity, not just duration. MTMS lost 706,757 across 5 days and
         -- AGENTEX 1,146,222 across 15: the first is bleeding three times as
         -- fast, and a weekly chase list has to see that.
         round(pe.worst_streak_loss / nullif(pe.worst_streak_days, 0), 2)
           as worst_streak_loss_per_day,
         pe.worst_streak_start, pe.worst_streak_end,
         coalesce(pe.worst_streak_span_days, 0) as worst_streak_span_days,
         ((select d from anchor) - pe.worst_streak_end)::int as days_since_worst_streak,
         -- Recency is measured against whichever event is newer. A player
         -- whose worst day is yesterday and whose worst streak ended three
         -- weeks ago is a live case, not a cold one.
         greatest(pe.worst_streak_end, pd.worst_day) as last_event,
         ((select d from anchor)
          - greatest(pe.worst_streak_end, pd.worst_day))::int as days_since_event,
         coalesce(v.loss_7d, 0)   as loss_7d,
         coalesce(v.loss_14d, 0)  as loss_14d,
         coalesce(v.loss_30d, 0)  as loss_30d,
         coalesce(v.stake_30d, 0) as stake_30d,
         coalesce(v.bets_30d, 0)  as bets_30d,
         ((select d from anchor) - v.ultimo_dia_apostado)::int as days_since_bet,
         pl.days_since_login, pl.days_since_deposit,
         pl.cash_balance, pl.bonus_balance, pl.total_balance,
         pl.deposits, pl.deposit_count,
         -- Day-level withdrawals do not exist either, so "has not taken
         -- anything out" is a lifetime fact and is labelled that way on screen.
         coalesce(w.total_withdrawal_amount, 0) as withdrawals,
         coalesce(w.total_withdrawal_count, 0)  as withdrawal_count,
         (coalesce(w.total_withdrawal_count, 0) = 0) as never_withdrew,
         public.local_day(w.last_withdrawal_date) as last_withdrawal_date,
         -- What the house is up on this player, all time. A big positive
         -- number beside a long losing streak is the case for a gesture.
         (pl.deposits - coalesce(w.total_withdrawal_amount, 0)) as net_to_house,
         (coalesce(pl.total_balance, 0) < 1000 and coalesce(v.loss_30d, 0) >= 40000) as tapped_out,
         (select d from anchor) as data_through
  from public.player_lifecycle pl
  join public.vip_tiers t on t.tier_name = coalesce(pl.vip_tier, 'Prospecto')
  join public.players w on w.id = pl.id
  left join racha r     on r.id = pl.id
  left join peor pe     on pe.id = pl.id
  left join peor_dia pd on pd.id = pl.id
  left join ventanas v  on v.id = pl.id
  where coalesce(v.loss_30d, 0) >= 40000
     or coalesce(pd.worst_day_loss, 0) >= 100000
     or coalesce(pe.worst_streak_loss, 0) >= 100000
     or (coalesce(pe.worst_streak_days,0) >= 3 and coalesce(pe.worst_streak_loss,0) >= 40000)
)
select b.*,
       case
         when b.last_event is null                   then null
         when b.days_since_event <= 3                then 'activo'
         when b.days_since_event <= 10               then 'reciente'
         when b.days_since_event <= 21               then 'enfriando'
         else                                             'tarde'
       end as window_state,
       -- The AGENTEX shape: the loss happened and they never came back. This
       -- is the one that says a gesture is already too late, and the one to
       -- count when asking what the silence costs.
       (b.last_event is not null
        and coalesce(b.days_since_login, 999) >= 7
        and coalesce(b.days_since_login, 999) <= b.days_since_event + 2) as left_after_streak,
       case
         when coalesce(b.days_since_event, 0) > 21 then
           case
             when b.worst_day_loss    >= 100000 then 'alto'
             when b.worst_streak_loss >= 250000 then 'alto'
             when b.worst_streak_days >= 5 and b.worst_streak_loss >= 100000 then 'alto'
             when b.loss_30d          >= 300000 then 'alto'
             else 'medio'
           end
         when b.worst_day_loss    >= 100000 then 'critico'
         when b.worst_streak_loss >= 250000 then 'critico'
         when b.worst_streak_days >= 5 and b.worst_streak_loss >= 100000 then 'critico'
         when b.loss_30d          >= 300000 then 'critico'
         when b.worst_streak_loss >= 100000 then 'alto'
         when b.worst_streak_days >= 3 and b.worst_streak_loss >= 40000 then 'alto'
         when b.loss_7d           >= 100000 then 'alto'
         when b.loss_30d          >=  40000 then 'medio'
       end as severity
from base b;

comment on view public.player_loss_watch is
  'Jugadores perdiendo de forma sostenida. Severidad por monto primero: un solo dia de -100K neto es critico por si solo, igual que una racha de 250K o cinco dias de 100K. Rachas, dias y perdidas salen de apuestas (fecha real); el lado de depositos es de por vida, porque el reporte de pagos no trae dias.';
