-- The monthly recap: one row per month, the same figures the Overview shows for
-- a range, plus two things a range cannot answer — what the median player is
-- worth, and how much of the month rests on the VIPs.
--
-- Why a view rather than calling kpis_for_range() once per month: the VIP cut
-- and the medians need per-player figures inside each month, which the function
-- aggregates away before it returns. Everything here is therefore recomputed
-- set-based — and because two definitions of GGR would be worse than none,
-- `scripts/verify-monthly-kpis.sql` is not a thing: the check is in the reply,
-- and it is that every month in this view equals kpis_for_range(d_start, d_end)
-- for the same bounds. Run it again after touching either side:
--
--   select m.month_start, m.ggr, k.ggr, m.deposit_amount, k.deposit_amount
--   from monthly_kpis m, lateral kpis_for_range(m.d_start, m.d_end) k
--   where m.ggr is distinct from k.ggr
--      or m.deposit_amount is distinct from k.deposit_amount;
--
-- An empty result is the pass.

create or replace view public.monthly_kpis
with (security_invoker = true) as
with anchor as (
  -- Months end where the data ends, the same clamp clampToCoverage() applies on
  -- screen. Without it the running month is divided by a whole month's days.
  select d from public.data_through
),
vips as (
  -- The players who are MVP, Leyenda or GOAT today: tier_order 4 and up, read
  -- from the table rather than spelled out, so renaming a tier or adding one
  -- above GOAT does not quietly leave it out of the VIP cut.
  --
  -- Resolved to player ids here, once, rather than tested per bet row. Deciding
  -- it inside the per-player aggregate put a computed boolean in the GROUP BY,
  -- and a hash table keyed on an expression over 107,743 bet rows spilled to
  -- disk: 254 batches, 16 MB written, 1,102 ms. Joined afterwards against the
  -- 3,290 already-aggregated rows instead, nothing spills.
  select rp.id
  from public.real_players rp
  join public.vip_tiers t on t.tier_name = coalesce(rp.vip_tier, 'Prospecto')
  where t.tier_order >= 4
),
restricted_now as (
  -- Players who are blocked, limited or self-excluded today. Their money stays
  -- in every figure — it happened, and a player who deposited ten times before
  -- being limited moved the business exactly as much as one who was not. What
  -- their activity is NOT is a reason to expect the same next month, so it is
  -- carried as its own cut: the part of the month that does not repeat.
  select rp.id from public.real_players rp where rp.restricted
),
months as (
  select generate_series(
           date_trunc('month', public.operations_start())::date,
           date_trunc('month', (select d from anchor))::date,
           interval '1 month')::date as month_start
),
win as (
  select m.month_start,
         (m.month_start + interval '1 month' - interval '1 day')::date as month_last_day,
         greatest(m.month_start, public.operations_start())             as d_start,
         least((m.month_start + interval '1 month' - interval '1 day')::date,
               (select d from anchor))                                  as d_end,
         (greatest(m.month_start, public.operations_start()))::timestamp
           at time zone public.report_tz()                              as ts_start,
         ((least((m.month_start + interval '1 month' - interval '1 day')::date,
                 (select d from anchor)) + 1))::timestamp
           at time zone public.report_tz()                              as ts_end
  from months m
),

-- One row per player per month. Everything below is an aggregate of this, which
-- is what makes the VIP cut and the medians possible at all.
-- Only the two figures the per-player cut actually needs. Every extra aggregate
-- here is per-group transition state in a hash table of 3,290 groups built from
-- 107,743 bet rows, and carrying five numerics instead of two spilled it to
-- disk (129 batches, 8 MB). Cash GGR and open liability are month-level only,
-- so they are a second pass over the same rows into five groups, which costs
-- nothing by comparison.
bet_player as (
  select w.month_start,
         bt.player_key,
         sum(coalesce(bt.stake, 0) + coalesce(bt.bonus_stake, 0)) as stake,
         coalesce(sum(coalesce(bt.winnings, 0) + coalesce(bt.bonus_winnings, 0))
                  filter (where bt.status is distinct from 'Open'), 0) as settled_win
  from public.bets bt
  join public.real_players rp on rp.id = bt.player_key
  join win w on bt.bet_date >= w.ts_start and bt.bet_date < w.ts_end
  where public.bet_counts_as_wagering(bt.status)
  group by 1, 2
),
bet_totals as (
  select w.month_start,
         coalesce(sum(coalesce(bt.stake, 0))
                  - sum(coalesce(bt.winnings, 0))
                    filter (where bt.status is distinct from 'Open'), 0) as cash_ggr,
         coalesce(sum(coalesce(bt.winnings, 0) + coalesce(bt.bonus_winnings, 0))
                  filter (where bt.status = 'Open'), 0) as open_liability
  from public.bets bt
  join public.real_players rp on rp.id = bt.player_key
  join win w on bt.bet_date >= w.ts_start and bt.bet_date < w.ts_end
  where public.bet_counts_as_wagering(bt.status)
  group by 1
),
bet_month as (
  select bp.month_start,
         count(*)::bigint                                   as active_players,
         sum(bp.stake)                                      as stake,
         sum(bp.stake - bp.settled_win)                     as ggr,
         max(btot.cash_ggr)                                 as cash_ggr,
         max(btot.open_liability)                           as open_liability,
         percentile_cont(0.5) within group
           (order by (bp.stake - bp.settled_win)::double precision) as median_ggr_per_player,

         count(*) filter (where (bv.id is not null))::bigint          as vip_players,
         coalesce(sum(bp.stake)                  filter (where (bv.id is not null)), 0) as vip_stake,
         coalesce(sum(bp.stake - bp.settled_win) filter (where (bv.id is not null)), 0) as vip_ggr,

         count(*) filter (where bv.id is null)::bigint      as active_players_ex_vip,
         coalesce(sum(bp.stake)                  filter (where bv.id is null), 0) as stake_ex_vip,
         coalesce(sum(bp.stake - bp.settled_win) filter (where bv.id is null), 0) as ggr_ex_vip,
         -- percentile_cont ignores nulls, so the CASE is how the VIPs are left
         -- out of the median without a second pass over the rows.
         percentile_cont(0.5) within group (order by
           case when bv.id is null then (bp.stake - bp.settled_win)::double precision end
         ) as median_ggr_ex_vip,

         count(*) filter (where br.id is not null)::bigint                        as restricted_players,
         coalesce(sum(bp.stake)                  filter (where br.id is not null), 0) as restricted_stake,
         coalesce(sum(bp.stake - bp.settled_win) filter (where br.id is not null), 0) as restricted_ggr,
         coalesce(sum(bp.stake - bp.settled_win) filter (where br.id is null), 0)     as ggr_ex_restricted,
         coalesce(sum(bp.stake)                  filter (where br.id is null), 0)     as stake_ex_restricted
  from bet_player bp
  left join vips bv on bv.id = bp.player_key
  left join restricted_now br on br.id = bp.player_key
  join bet_totals btot on btot.month_start = bp.month_start
  group by 1
),

-- Deposits are attributed only when a whole primary period falls inside the
-- month, exactly as kpis_for_range does it. A period that straddles the month
-- end belongs to neither month until it is split — see CLAUDE.md, "The
-- month-straddling week is a standing tax".
dep_player as (
  select w.month_start,
         d.player_id,
         sum(d.deposit_count) as deposit_count,
         sum(d.deposit_amount) as deposit_amount,
         sum(d.payout_count) as payout_count,
         sum(d.payout_amount) as payout_amount
  from public.deposit_periods d
  join public.real_players rp on rp.id = d.player_id
  join win w on d.period_start >= w.d_start and d.period_end <= w.d_end
  where d.scope = 'primary'
  group by 1, 2
),
dep_month as (
  select dp.month_start,
         sum(dp.deposit_count)::bigint                      as deposit_count,
         sum(dp.deposit_amount)                             as deposit_amount,
         sum(dp.payout_count)::bigint                       as payout_count,
         sum(dp.payout_amount)                              as payout_amount,
         count(*) filter (where dp.deposit_count > 0)::bigint as depositors,
         percentile_cont(0.5) within group (order by
           case when dp.deposit_count > 0 then dp.deposit_amount::double precision end
         ) as median_deposit_per_player,

         count(*) filter (where (dv.id is not null) and dp.deposit_count > 0)::bigint as vip_depositors,
         coalesce(sum(dp.deposit_amount) filter (where (dv.id is not null)), 0)       as vip_deposit_amount,
         coalesce(sum(dp.payout_amount)  filter (where (dv.id is not null)), 0)       as vip_payout_amount,
         coalesce(sum(dp.deposit_amount) filter (where dv.id is null), 0)   as deposit_amount_ex_vip,
         coalesce(sum(dp.payout_amount)  filter (where dv.id is null), 0)   as payout_amount_ex_vip,

         count(*) filter (where dr.id is not null and dp.deposit_count > 0)::bigint as restricted_depositors,
         coalesce(sum(dp.deposit_amount) filter (where dr.id is not null), 0) as restricted_deposit_amount,
         coalesce(sum(dp.payout_amount)  filter (where dr.id is not null), 0) as restricted_payout_amount,
         coalesce(sum(dp.deposit_amount) filter (where dr.id is null), 0)     as deposit_amount_ex_restricted,
         coalesce(sum(dp.payout_amount)  filter (where dr.id is null), 0)     as payout_amount_ex_restricted
  from dep_player dp
  left join vips dv on dv.id = dp.player_id
  left join restricted_now dr on dr.id = dp.player_id
  group by 1
),

-- A period that overlaps the month without sitting inside it. Its money is in
-- neither month, so the screen has to say the month is not whole yet.
straddling as (
  select w.month_start, count(*) > 0 as deposits_partial
  from win w
  join public.deposit_periods d
    on d.scope = 'primary'
   and d.period_start <= w.d_end and d.period_end >= w.d_start
   and (d.period_start < w.d_start or d.period_end > w.d_end)
  group by 1
),

ga as (
  select w.month_start,
         sum(g.sessions)::bigint     as sessions,
         sum(g.active_users)::bigint as users,
         sum(g.new_users)::bigint    as new_users,
         sum(g.conversions)          as ga4_conversions
  from win w join public.ga4_channel_daily g on g.date between w.d_start and w.d_end
  group by 1
),
regs as (
  select w.month_start, count(*)::bigint as registrations
  from win w join public.real_players p
    on p.registered_at >= w.ts_start and p.registered_at < w.ts_end
  group by 1
),
ftd as (
  select w.month_start,
         count(*)::bigint as ftds,
         sum(p.first_deposit_amount) as ftd_revenue,
         count(p.first_deposit_amount)::bigint as ftd_revenue_known
  from win w join public.real_players p
    on p.first_deposit_date >= w.ts_start and p.first_deposit_date < w.ts_end
  group by 1
),
spend_calc as (
  -- Spend is captured per week, so a week straddling the month boundary is
  -- split across its days. `spend_prorated` says when that happened, because a
  -- cost per anything built on a prorated figure is an estimate, not a fact.
  select w.month_start,
         sum(ws.spend_dop * ((least(ws.week_start + 6, w.d_end)
                              - greatest(ws.week_start, w.d_start) + 1)::numeric / 7)) as spend,
         bool_or(ws.week_start < w.d_start or ws.week_start + 6 > w.d_end) as spend_prorated
  from win w join public.weekly_spend ws
    on ws.week_start <= w.d_end and ws.week_start + 6 >= w.d_start
  group by 1
)

select w.month_start,
       w.month_last_day,
       w.d_start,
       w.d_end,
       (w.d_end >= w.month_last_day) as complete,

       ga.sessions, ga.users, ga.new_users, ga.ga4_conversions,
       regs.registrations,
       ftd.ftds, ftd.ftd_revenue, ftd.ftd_revenue_known,

       dep.deposit_count, dep.deposit_amount, dep.depositors,
       dep.payout_count, dep.payout_amount,
       (coalesce(dep.deposit_amount, 0) - coalesce(dep.payout_amount, 0)) as net_cash,
       coalesce(st.deposits_partial, false) as deposits_partial,
       dep.median_deposit_per_player,

       bm.ggr, bm.cash_ggr, bm.stake, bm.open_liability, bm.active_players,
       bm.median_ggr_per_player,

       -- The VIP cut. `vip_*` is what the MVP, Leyenda and GOAT players did;
       -- `*_ex_vip` is the month without them. The tier is today's tier, not
       -- the tier they held that month — nothing stores the latter (CLAUDE.md,
       -- "VIP tier history"), and the question this answers is about the people
       -- who are VIPs now: if they stop, what is left.
       bm.vip_players, bm.vip_ggr, bm.vip_stake,
       bm.active_players_ex_vip, bm.ggr_ex_vip, bm.stake_ex_vip,
       bm.median_ggr_ex_vip,
       dep.vip_depositors, dep.vip_deposit_amount, dep.vip_payout_amount,
       dep.deposit_amount_ex_vip, dep.payout_amount_ex_vip,
       (coalesce(dep.deposit_amount_ex_vip, 0) - coalesce(dep.payout_amount_ex_vip, 0)) as net_cash_ex_vip,

       sc.spend, coalesce(sc.spend_prorated, false) as spend_prorated,

       -- The cohort that will not be back. Everything above counts their money,
       -- because it moved the business; these columns say how much of the month
       -- came from players who can no longer play, which is the part not to
       -- carry into next month's expectation.
       --
       -- Appended last so `create or replace view` accepts them: it can add a
       -- column at the end of the select list but cannot reorder the ones
       -- already there, and putting these before `spend` moved it.
       bm.restricted_players, bm.restricted_ggr, bm.restricted_stake,
       bm.ggr_ex_restricted, bm.stake_ex_restricted,
       dep.restricted_depositors, dep.restricted_deposit_amount, dep.restricted_payout_amount,
       dep.deposit_amount_ex_restricted, dep.payout_amount_ex_restricted,
       (coalesce(dep.deposit_amount_ex_restricted, 0)
        - coalesce(dep.payout_amount_ex_restricted, 0)) as net_cash_ex_restricted
from win w
left join ga        on ga.month_start   = w.month_start
left join regs      on regs.month_start = w.month_start
left join ftd       on ftd.month_start  = w.month_start
left join dep_month dep on dep.month_start = w.month_start
left join bet_month bm  on bm.month_start  = w.month_start
left join straddling st on st.month_start  = w.month_start
left join spend_calc sc on sc.month_start  = w.month_start;

-- ---------------------------------------------------------------------------
-- Notes, one thread per month
-- ---------------------------------------------------------------------------
-- The figures say what happened; they never say why. A month with GGR up 42%
-- and FTDs down 16% reads as a good month until somebody writes down that the
-- growth came from six players. That sentence exists nowhere else, so it is
-- hand-typed data and takes the same defaults `player_notes` has.
create table if not exists public.monthly_notes (
  id          bigint generated always as identity primary key,
  month_start date   not null,
  -- 'ai' is written when the month is closed and the figures are read; 'team'
  -- is somebody typing. Kept apart so a generated note is never mistaken for a
  -- decision somebody made.
  kind        text   not null default 'team' check (kind in ('ai', 'team')),
  body        text   not null check (length(btrim(body)) > 0),
  created_by  text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz
);

create index if not exists monthly_notes_month_idx on public.monthly_notes (month_start desc, created_at desc);

-- The byline is stamped from the JWT, not sent by the client, for the reason
-- player_notes does it: a log is only worth reading if "Marcos wrote this" is a
-- fact. An insert with no JWT — the month-close note written over MCP — keeps
-- whatever created_by it was given.
create or replace function public.monthly_notes_stamp()
returns trigger
language plpgsql
set search_path to ''
as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := pg_catalog.now();
    new.created_by := coalesce(nullif(auth.jwt() ->> 'email', ''), new.created_by);
  else
    new.created_at := old.created_at;
    new.created_by := old.created_by;
  end if;
  new.updated_at := pg_catalog.now();
  return new;
end $$;

drop trigger if exists monthly_notes_stamp on public.monthly_notes;
create trigger monthly_notes_stamp
  before insert or update on public.monthly_notes
  for each row execute function public.monthly_notes_stamp();

alter table public.monthly_notes enable row level security;

drop policy if exists monthly_notes_read   on public.monthly_notes;
drop policy if exists monthly_notes_insert on public.monthly_notes;
drop policy if exists monthly_notes_update on public.monthly_notes;
drop policy if exists monthly_notes_delete on public.monthly_notes;

create policy monthly_notes_read on public.monthly_notes
  for select using ((select public.is_team_member()));

create policy monthly_notes_insert on public.monthly_notes
  for insert with check ((select public.is_team_member()));

-- Edit and delete follow player_notes: your own, or an admin's.
create policy monthly_notes_update on public.monthly_notes
  for update using (
    (select public.is_team_member())
    and (created_by = (select auth.jwt() ->> 'email') or (select public.is_team_admin()))
  ) with check ((select public.is_team_member()));

create policy monthly_notes_delete on public.monthly_notes
  for delete using (
    (select public.is_team_member())
    and (created_by = (select auth.jwt() ->> 'email') or (select public.is_team_admin()))
  );
