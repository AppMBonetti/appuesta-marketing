-- ---------------------------------------------------------------------------
-- player_loss_watch — supervisión requerida
-- ---------------------------------------------------------------------------
-- AGENTEX (100002247, GOAT) lost on 15 consecutive betting days between 13 and
-- 27 November, DOP 1,146,222, emptied his balance to DOP 159 and self-excluded.
-- By the Altenar import of Monday 23 November the streak was already 10 days
-- and DOP 871,406 — nine days before he left. Nothing on the dashboard said so:
-- every other screen asks what a player gave us, none asks what is happening to
-- them.
--
-- WHY THIS READS BETS AND NOT DEPOSITS. The ask was "deposited heavily over 3-5
-- days and lost a large part of it". The first half cannot be computed: the
-- payments report is one aggregate per player per period with no dates inside
-- it, and `payment_transactions` — the only day-level source — holds 0 rows.
-- Bets carry a real `bet_date`, so the loss is exact even though the deposit
-- behind it is not, and the loss is what decides whether somebody quits.
--
-- THREE MEASURES OF LOSS, because each caught cases the others missed:
--
--   worst_day_loss    A single day of -100K net. 14 players in 30 days, and on
--                     its own enough for `critico`. Losing 127,399 in one
--                     session is not a "medium" event, and the streak measures
--                     buried it because that streak was one day long.
--   worst_streak_*    The sustained bleed, using the WORST streak in the window
--                     rather than the current one: AGENTEX won once on 28
--                     November, so his *current* streak on 6 December read 3
--                     days and DOP 58,947 against the real 15 and 1,146,222.
--                     An alarm a lucky Tuesday can switch off is not an alarm.
--   loss_7d/14d/30d   The total, for a player who bleeds steadily without ever
--                     stringing losing days together.
--
-- SEVERITY READS AMOUNT FIRST, day count second. The first cut required >= 5
-- days before anything could be `critico`, which rated MTMS (706,757 over 5
-- days) the same as AGENTEX (1,146,222 over 15) and filed a 127,399 single-day
-- loss under `medio`.
--
-- AND IT STOPS AT `medio` FOR A PLAYER WHO IS NET UP OVER 30 DAYS. Marcos:
-- "pero si despues se fue en una racha de ganar tambien lo cuenta y sale aca?"
-- It did. `tirimbolo` lost 186,850 across three days, won it back, is up
-- 183,058 over the month and the house is down 202,434 on him lifetime — and
-- he was `critico`. `net_since_event` sums every day after the worst event, so
-- the screen can say what came back; `net_up_30d` caps the severity. They lost,
-- the day stays visible, but they are not losing, and this page is about
-- players who are.
--
-- RECENCY IS A SEPARATE AXIS, and it is what makes this a worklist instead of a
-- report. Of players whose worst event was 0-3 days ago, NONE has stopped
-- logging in; at 4-10 days, 2 of 27; at 11-21 days, 8 of 21. The window to act
-- is the first ten days. `window_state` carries it and severity ages down one
-- level past 21 days — nothing is dropped, a stale streak just stops shouting
-- over a fresh one. `last_event` is the NEWER of the worst streak's end and the
-- worst day: a player whose worst day was yesterday is a live case even if his
-- worst streak ended three weeks ago.
--
-- PRIORITY IS severity x recency x how big the player is, with size in logs so
-- a DOP 3.6M depositor does not flatten everything below him. Ordering by loss
-- alone put a Campeón with DOP 100,000 above lilrich0408 (Leyenda, DOP
-- 1,092,080 deposited); it does not any more.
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
-- Dropped and recreated rather than replaced: `create or replace view` can only
-- append columns, and these belong beside the measures they qualify.
--
-- MEASURED as `authenticated` with the query the page sends: 551 ms against an
-- 8 s statement_timeout. The HashAggregate building `dias` spills to disk
-- (Batches: 5, Disk Usage: 1808kB). Going from four aggregates to three was
-- tried for the reason the monthly-recap note gives and did NOT help — byte for
-- byte the same. 10,180 groups over 72,414 rows does not fit work_mem here.
-- Left as is on purpose; 1.8 MB of temp file is not worth contorting the query
-- for. If the window widens past 45 days or the book grows several times over,
-- the fix is a cache table rebuilt at the end of the Altenar import, the
-- `player_bet_stats` pattern.

drop view if exists public.player_loss_watch;

create view public.player_loss_watch
with (security_invoker = true) as
with anchor as materialized (
  select d from public.data_through
),
-- 45 days, so a streak that began before the 30-day window is not truncated
-- into looking shorter than it was. A plain timestamp range on `bet_date`, not
-- `local_day(bet_date) between`, so the index serves the predicate.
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
-- Every streak, so the worst one can be picked rather than whichever happens
-- to be running.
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
-- Whichever of the two is newer. A full join because a player can have a worst
-- day without a qualifying streak and the other way round.
evento as (
  select coalesce(pe.id, pd.id) as id,
         greatest(pe.worst_streak_end, pd.worst_day) as last_event
  from peor pe full join peor_dia pd on pd.id = pe.id
),
-- What happened AFTER the worst event. Without this a player who lost 186,850
-- and then won it back still read as a crisis.
despues as (
  select e.id,
         sum(d.perdida)   as net_since_event,
         count(*)::int    as bet_days_since_event
  from evento e join dias d on d.id = e.id and d.dia > e.last_event
  group by 1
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
         ev.last_event,
         ((select d from anchor) - ev.last_event)::int as days_since_event,
         coalesce(ds.net_since_event, 0)      as net_since_event,
         coalesce(ds.bet_days_since_event, 0) as bet_days_since_event,
         greatest(-coalesce(ds.net_since_event, 0), 0) as recovered_amount,
         case when greatest(coalesce(pe.worst_streak_loss,0),
                            coalesce(pd.worst_day_loss,0)) > 0
              then round(greatest(-coalesce(ds.net_since_event,0), 0)
                   / greatest(coalesce(pe.worst_streak_loss,0),
                              coalesce(pd.worst_day_loss,0)), 4)
         end as recovered_share,
         coalesce(v.loss_7d, 0)   as loss_7d,
         coalesce(v.loss_14d, 0)  as loss_14d,
         coalesce(v.loss_30d, 0)  as loss_30d,
         (coalesce(v.loss_30d, 0) <= 0) as net_up_30d,
         coalesce(v.stake_30d, 0) as stake_30d,
         coalesce(v.bets_30d, 0)  as bets_30d,
         ((select d from anchor) - v.ultimo_dia_apostado)::int as days_since_bet,
         pl.days_since_login, pl.days_since_deposit,
         -- Losing is only half the story. A player still putting money in is
         -- not leaving, whatever his streak: Elpibe0734 deposited, withdrew and
         -- played two days before the cut-off and outranked AGENTEX, who had
         -- been silent for five. These dates are what tell them apart, and the
         -- player report carries them per player, unlike the deposit amounts.
         public.local_day(pl.last_deposit_date) as last_deposit_date,
         public.local_day(w.last_withdrawal_date) as last_withdrawal_date,
         ((select d from anchor) - public.local_day(w.last_withdrawal_date))::int
           as days_since_withdrawal,
         public.local_day(pl.last_login_at) as last_login_date,
         pl.cash_balance, pl.bonus_balance, pl.total_balance,
         pl.deposits, pl.deposit_count,
         -- Day-level withdrawals do not exist either, so "has not taken
         -- anything out" is a lifetime fact and is labelled that way on screen.
         coalesce(w.total_withdrawal_amount, 0) as withdrawals,
         coalesce(w.total_withdrawal_count, 0)  as withdrawal_count,
         (coalesce(w.total_withdrawal_count, 0) = 0) as never_withdrew,
         -- What the house is up on this player, all time. Several `critico`
         -- rows are players the house is DOWN on; the column sits beside the
         -- loss so nobody sends them a consolation bonus.
         (pl.deposits - coalesce(w.total_withdrawal_amount, 0)) as net_to_house,
         (coalesce(pl.total_balance, 0) < 1000 and coalesce(v.loss_30d, 0) >= 40000) as tapped_out,
         (select d from anchor) as data_through
  from public.player_lifecycle pl
  join public.vip_tiers t on t.tier_name = coalesce(pl.vip_tier, 'Prospecto')
  join public.players w on w.id = pl.id
  left join racha r     on r.id = pl.id
  left join peor pe     on pe.id = pl.id
  left join peor_dia pd on pd.id = pl.id
  left join evento ev   on ev.id = pl.id
  left join despues ds  on ds.id = pl.id
  left join ventanas v  on v.id = pl.id
  where coalesce(v.loss_30d, 0) >= 40000
     or coalesce(pd.worst_day_loss, 0) >= 100000
     or coalesce(pe.worst_streak_loss, 0) >= 100000
     or (coalesce(pe.worst_streak_days,0) >= 3 and coalesce(pe.worst_streak_loss,0) >= 40000)
),
scored as (
  select b.*,
         case
           when b.last_event is null       then null
           when b.days_since_event <= 3    then 'activo'
           when b.days_since_event <= 10   then 'reciente'
           when b.days_since_event <= 21   then 'enfriando'
           else                                 'tarde'
         end as window_state,
         -- Still playing is not leaving. 0-1 days quiet and they are simply
         -- here; 4-10 is the dangerous middle, where they have lost and gone
         -- quiet but not yet left; past 11 they have mostly decided.
         case
           when coalesce(b.days_since_login, 99) <= 1  then 'jugando'
           when coalesce(b.days_since_login, 99) <= 3  then 'dudando'
           when coalesce(b.days_since_login, 99) <= 10 then 'silencio'
           else                                             'perdido'
         end as silence_state,
         -- The AGENTEX shape: the loss happened and they never came back.
         (b.last_event is not null
          and coalesce(b.days_since_login, 999) >= 7
          and coalesce(b.days_since_login, 999) <= b.days_since_event + 2) as left_after_streak,
         case
           when b.net_up_30d then 'medio'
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
  from base b
)
select s.*,
       round(
         (case s.severity when 'critico' then 3 when 'alto' then 2 else 1 end)
         * (case s.window_state when 'activo' then 1.0 when 'reciente' then 0.9
                                when 'enfriando' then 0.5 else 0.25 end)
         * (1 + ln(1 + greatest(coalesce(s.deposits, 0), 0) / 50000.0))
         * (case s.silence_state when 'jugando' then 0.40 when 'dudando' then 0.75
                                 when 'silencio' then 1.00 else 0.55 end)
       , 3) as priority
from scored s;

comment on view public.player_loss_watch is
  'Jugadores perdiendo de forma sostenida y en riesgo de irse. Severidad por monto primero (un dia de -100K neto es critico por si solo) y limitada a medio si el jugador va neto arriba en 30 dias. priority ordena por severidad x recencia x tamano del jugador. priority = severidad x recencia de la perdida x tamano del jugador x silencio: quien entro el dia del corte no se esta yendo. Todo esta anclado a data_through, nunca al reloj: la pantalla no cambia entre importaciones.';
