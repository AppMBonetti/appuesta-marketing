# Appuesta Marketing Dashboard — working notes

## Deploy

Netlify builds from this repo on every push. `netlify.toml` holds the build
config (`npm run build` → `dist`, Node 22, SPA fallback). Supabase credentials
live in Netlify's env vars (`VITE_SUPABASE_URL`,
`VITE_SUPABASE_PUBLISHABLE_KEY`) — never commit them.

- Push to `main` → deploys to the live dashboard, ~1–2 min.
- Push to any other branch → Netlify deploy preview URL, no production impact.

## Where changes go

**Everything goes to `main` without asking.** Finish the work, verify it, merge
it, and then say what changed and what the figures did. Marcos is told after,
with the numbers, not asked before. Do not open a pull request to request
approval and do not end a turn with "when you approve it I'll send it" — if the
work is verified it ships, and if it is not verified it is not finished.

This replaces an earlier rule that sent anything risky to a preview URL for
Marcos to approve. It was removed on purpose, at his request. What it was
protecting against is real, so the protection moves from his approval to the
checks below — the gate got stricter, not weaker.

## Verify before pushing

`npm run build` and `npm run lint` both pass. There is no test suite, so these
are the floor, not the gate. Each kind of change has its own gate on top, and
the result goes in the commit message or the reply:

| Touching | What proves it |
|---|---|
| `src/lib/importers/` | Re-import the real workbook and tie the totals to it, row counts included. A green import screen is not evidence. |
| RLS, policies, `is_team_member()` | `begin … set local role authenticated … rollback`. A deploy preview **cannot** test this: preview and production share one database. |
| Metric definitions, `src/lib/period.js` | A case in `scripts/verify-period-compare.mjs` that fails without the change. Mutation-test it: break the fix, watch the case go red. |
| A view on a page | Time it as `authenticated`, running **the query the page sends** — `select *` with its real `order by` and `limit`, not `count(*)`. |
| What counts as a player | Before/after counts against `house_totals`, in the reply. A change that moves the book's size says so in numbers. |
| A cache function (`refresh_*`) | An import from the dashboard. Calling it over MCP proves it computes the right rows and nothing about whether the app can run it. |
| Dependency upgrades | Build, lint, and open the pages that use the package. |

Two standing rules the autonomy does not touch:

- **Never commit Supabase credentials.** Local builds take placeholder values on
  the command line; `.env.local` is the only file they may go in.
- **Say when something is unverified.** Shipping with a gap stated plainly is
  fine. Shipping with the gap unmentioned is the one thing that cannot be
  undone by another commit.

Still Marcos's, because nobody else can do them: uploading the weekly reports,
the Google-side GA4 steps, anything that spends money, and anything a player
receives.

## Query performance — the `local_day()` trap

`local_day()` and `local_week()` are `IMMUTABLE` and have **America/Santo_Domingo
hardcoded**. They used to read the timezone from `app_settings` via `report_tz()`,
which made them uninlinable — PostgreSQL skips inlining for `SECURITY DEFINER`
functions and for any function carrying a `SET` clause. Every call then became a
real function invocation that queried a table, once per row, and because the
result is an expression over the column no index could serve the predicate.

That cost `weekly_kpis` 16.4s against an 8s `statement_timeout`, which is what
the "canceling statement due to statement timeout" errors were.

Consequences to remember:

- **Changing the reporting timezone needs a migration**, not an `app_settings`
  update. A guard in `local_day_immutable_and_indexed` fails the migration if the
  stored setting ever stops matching the literal, so the two cannot drift.
- There are expression indexes on `local_day(bet_date)`, `local_week(bet_date)`,
  `local_day(registered_at)` and `local_day(first_deposit_date)`. They only work
  while these functions stay `IMMUTABLE`.
- In new SQL, prefer a plain timestamp range over `local_day(col) between a and b`
  when filtering a large table — `kpis_for_range` converts the window to
  timestamptz once and compares raw columns, which is why it dropped 40x.
- Avoid a correlated `LATERAL` per player over `bets`. `player_bet_profile` used
  three and took 2.3s; aggregating once per player and joining made it 1ms.

Before pushing anything that touches these views, time it:
`explain (analyze, timing) select count(*) from (select * from <view>) x;`

Two traps in that measurement itself:

- **Measure as `authenticated`, not as yourself.** Your connection bypasses RLS;
  the dashboard does not. Wrap the measurement so it matches what the app does:
  ```sql
  begin;
  set local role authenticated;
  set local request.jwt.claims = '{"email":"<a team email>","role":"authenticated"}';
  explain (analyze, timing off) select count(*) from <view>;
  rollback;
  ```
- **`count(*)` lets the planner skip columns it does not need**, including whole
  CTEs. `player_lifecycle` measured 231 ms that way and 2,934 ms once the query
  named `top_sport`, because the sport-legs CTE showed `never executed`. Name
  the expensive columns: `select count(*), count(top_sport) from <view>`.

## The sport legs are a cache now, not a computation

`player_bet_profile` unnested the sport string of every bet on every read —
`cross join lateral unnest(string_to_array(b.sport, chr(10)))`. 42,593 wagering
bets expand to ~87,000 legs and then two HashAggregates, and the plan showed
42,593 Memoize loops over that Function Scan. Measured as `authenticated`, one
page of Segments (1,000 players ordered by deposits):

| | |
|---|---|
| naming no sport column | 13 ms — the CTE reads `never executed` |
| naming `top_sport` | **4,627 ms** |
| after the cache | **337 ms** |

Segments pages through the whole list, so that was five pages, ~23 s in all,
against an 8 s `statement_timeout`. It had been fine at 33,522 bets; the week of
19–25 October took the table past where the shape could carry it.

- `player_sport_counts` holds distinct bets per player per sport, rebuilt by
  `refresh_player_sport_counts()` at the end of the Altenar import, beside
  `refresh_player_ggr()`. **Nothing else keeps it current** — if a future import
  path writes `bets` without calling it, `top_sport` goes quietly stale.
- **A real table, not a materialized view.** A matview has no RLS, and anything
  readable by `authenticated` is readable by the affiliate portal's users too.
  This stays behind `is_team_member()` like everything else.
- Checked against the view it replaced *before* switching: across all 4,403
  players, `top_sport`, `sports_played` and `top_sport_share` matched with zero
  differences.
- The `count(*)` trap bit twice here. The first measurement after the fix read
  173 ms because `count(*)` let the planner skip the sport joins entirely; the
  honest figure, with every sport column named, is 337 ms.

## RLS — the same inlining trap, one level down

`is_team_member()` is `STABLE SECURITY DEFINER` with a `SET` clause, so it has
the same problem `local_day()` had: PostgreSQL will not inline it. Written bare
in a policy qual it is evaluated **once per row**, and each call queries
`team_members`.

Every policy is therefore written as `using ((select public.is_team_member()))`.
The scalar subquery makes the planner hoist it into an `InitPlan`, evaluated
once per statement. Measured as `authenticated`:

| | before | after |
|---|---|---|
| `weekly_kpis` | 5,340 ms | 1,943–3,053 ms |
| `player_lifecycle` | 2,934 ms | 641 ms |

RLS also distorts plan *shape*, not just per-row cost: the `bets` scan was a
Nested Loop of 3,470 iterations and went back to a Hash Join once the qual
stopped being opaque.

- **Keep the `(select ...)` wrapper on every new policy.** Supabase's linter does
  not catch a bare call through a wrapper function like this one, so nothing
  will warn you.
- Hoisting is only safe because `is_team_member()` takes no arguments and reads
  only the JWT, so its value cannot vary between rows. A policy that depends on
  the row (`is_owner(t.user_id)`) must **not** be wrapped this way.
- `ALTER POLICY` takes `ACCESS EXCLUSIVE`, and new queries queue behind it while
  it waits. Set `lock_timeout` and run it when the dashboard is idle — four
  attempts were killed by this lock wait. Apply in small batches if needed; a
  partial state is safe, since both forms grant identical access.
- A deploy preview **cannot** test an RLS change: preview and production share
  one database. Test with `begin … rollback` instead.

`supabase/migrations/` holds the migration and its rollback.

## Recency is measured against the data, not the clock

Reports land weekly. A day counter written as `CURRENT_DATE - last_deposit_date`
therefore grows every day while the data stands still, and since the lifecycle
stage is a set of thresholds on it (8 → Cooling, 15 → At risk, 30 → Churned),
the whole funnel decays on its own between imports and snaps back on import
day. Measured on 2026-10-21 against data through 2026-10-18 — three days, no
new information:

| | today | at the cut-off |
|---|---|---|
| Active | 180 | 212 |
| At risk | 108 | 79 |

Forty-two players had slid down a stage because the calendar moved. The deeper
fault is that `CURRENT_DATE` cannot tell "has not deposited" from "we have not
imported it yet", and quietly assumes the worse of the two.

So day counters anchor to the `data_through` view — one row holding the last
day every player-recency source covers — and `player_lifecycle`,
`player_tier_progress` and `player_directory` cross join it. The VIP tier
window does too: it was `now() - 90 days`, which shrank each VIP's cushion
above their tier floor daily on unchanged data.

- **`data_through` is a view, not a function.** A STABLE function with
  `SECURITY DEFINER` or a `SET` clause cannot be inlined and would run per row —
  the trap above, twice over. As a view it is rewritten into the query and its
  aggregates become InitPlans. Confirmed in the plan; `player_lifecycle` went
  641 ms → 658 ms.
- **New recency columns must use the anchor**, not `CURRENT_DATE`. Nothing warns
  you: the old form looks right and is wrong only between imports.
- **Anchoring a *window* is not a find-and-replace.** `player_tier_progress`
  computed the trailing wager with a correlated subquery per player and
  `bet_date >= now() - '90 days'`. Swapping that constant for bounds arriving
  from a join took the view to **10,321 ms** against the 8s timeout and broke
  the VIP page in production: the planner can fold a constant into
  `bets(bet_date)`, but not a joined value, so it re-scanned the whole index —
  3,467 correlated executions, twice over, since `trailing_wager` appears more
  than once in the select list. One grouped pass over the window joined to the
  players gives the same figures in **378 ms**. Any predicate that stops being
  a constant needs re-timing, not just re-reading.
- The anchor is the *earliest* of the three sources, so a lagging source makes
  the dashboard conservative rather than inventing coverage.
- Screens that show stage counts show the cut-off date beside them
  (`s.dataThrough`), so a figure that has not moved since Monday reads as
  correct rather than stale.
- **Still on `CURRENT_DATE`, deliberately:** `cohort_retention_by_tier`,
  `cohort_deposit_detail`, `cohort_month_detail`,
  `cohort_deposit_retention_period` (cohort maturity, not player recency — the
  question is whether a window has elapsed), and `stale_open_bets`,
  `bet_coverage`, `account_watchlist` (operational chase lists, where
  overstating staleness is the safe direction). Revisit the cohort ones if
  retention starts drifting between imports the same way.

Once reports arrive daily the anchor sits a day behind today and these numbers
converge on what the old form gave; nothing needs undoing.

## The payments report's period is its *Created date* filter

`deposit_periods` is keyed by the range on the report's `Properties` sheet
("Date range"), and that line reflects only the backoffice's **Created date**
filter. A Completed date filter appears nowhere in the file — not in the header,
not in the rows, which are one aggregate per player with no dates at all.

So a report pulled with Created date = the whole month and Completed date = one
week arrives claiming to cover the month. It overlaps the weeks already loaded,
is parked as `validation`, and the week it actually holds stays empty. That is
exactly what happened on 2026-10-26.

- **Every week loaded so far is on the created-date basis.** Switching to
  completed-date is defensible — a deposit created on the 18th and completed on
  the 20th is money that arrived on the 20th — but it cannot be done for one
  week only, or week-on-week comparisons mix two definitions. It needs every
  week re-pulled, and a way to declare the range on upload, since the file
  cannot state it.
- A `validation` period counts toward nothing, so it must never block the next
  upload. It used to: the overlap check looked at every stored period, so one
  month-wide file locked out every week it touched, each correct weekly file
  being demoted in turn. The check now considers `scope = 'primary'` only.
- **A month-straddling week has to be split**, or its days outside the month are
  attributed to nothing: 28/09–04/10 put four days of October into neither
  month. Upload the two halves (28/09–30/09 and 01/10–04/10); both land as
  validation, and `reconcile_deposit_period_scopes()` then sees they tile the
  straddling week exactly, demotes it and promotes both halves.
- **`deposits_weekly` reports a week when its primary periods cover all seven
  days**, not when one period runs Monday to Sunday. The exact-week form made
  splitting a week erase it from the weekly grid. The split week of 2026-09-28
  reassembles from 3 days plus 4 to exactly what the single period gave: 449
  deposits, DOP 1,183,680, 199 depositors.
- `depositors` there counts **distinct** players. One row per player per period
  made `count(*)` distinct by accident; across two periods it double-counts
  anyone who deposited in both halves.

## A month still running is compared against the same days, not a whole month

The current month runs to the 31st on the calendar and to the 25th in the
database, because the reports land weekly. The Overview asked `kpis_for_range`
for the whole month and compared it against a whole previous month — 25 days of
numerator over 30 days of denominator — so every growth figure came out short.

| October 1–25 vs | registrations | FTDs |
|---|---|---|
| all of September (what it showed) | +165% | +196% |
| September 1–25 (like for like) | **+254%** | **+408%** |

Nothing looked wrong: both figures were real, the arithmetic was right, and
only the windows disagreed. Marcos caught it from memory — "we had ~900 reg in
sept, october is not 165%".

- `clampToCoverage()` trims the range at `data_through`, `matchPriorLength()`
  cuts the prior span to the same number of days **from its own start** — month
  to date against the same days of the month before.
- It corrects in both directions. GGR went **down**, +383% → +296%, because
  26–30 September had negative GGR, so the full month was worth less than its
  first 25 days.
- The label names the span it compares against (`vs. 1 sep – 25 sep 2026`)
  rather than saying "the previous N days", which is unreadable once the window
  is not a whole month.
- `scripts/verify-period-compare.mjs` guards it in the build. Confirmed it
  fails: removing the clamp breaks four of its nine cases. A finished month must
  stay untouched, or every historical comparison shifts.

## A banned player's money is still money

`excluded` was doing two incompatible jobs: "this account was never a customer"
(138 disposable-email signups holding zero pesos) and "this customer is banned,
limited or self-excluded" (15 real people, DOP 3,490,350 deposited). Both
vanished from every figure retroactively, so a ban on the 20th rewrote the 3rd.

They are now separate. `excluded` keeps only the first meaning. `restricted`
carries the second: **counts in every financial figure, must never be
contacted.**

- The 15 withdrew 3,629,798 against 3,490,350 deposited, because the balance is
  returned on the ban. Dropping them removed both halves of a real pair of
  transactions, not just the deposit.
- Doing it at the source means the ~25 views built on `real_players` pick the
  money up on their own. Forking the view graph into "financial" and
  "retention" copies would have touched 29 objects.
- **Restricted players are back in every player list**, so the screens must mark
  them — Segments and the VIP tracker show a red *Restringido* badge with the
  reason on hover. Without that, someone calls a banned player.
- `set_player_restricted()` mirrors `set_player_excluded()`, including the
  EXECUTE revoke from `anon`.
- Measured before and after: October deposits 10,209,925 → **11,902,925**
  against the backoffice's 11,956,285 (0.45%); payouts 7,792,954 → **9,138,698**
  against 9,214,774 (0.83%). **September net went 1,089,670 → −82,335** — not an
  error: a banned player's withdrawals land in the month they happened, and that
  month they exceeded what came in.
- The `internal_name_patterns` substring problem noted here — Dominican
  surnames Baldemora and Demota caught by `demo` — was fixed later, in "A
  setting nobody applies is a note, not a rule". Nothing to chase.

## Balances say what a player holds, not what they were worth

The player report gained `Cash Balance`, `Bonus Balance`, `Total Balance` and
`Wallet Last Updated UTC` in the week of 2026-10-19. Every other figure on this
dashboard is cumulative — what someone has deposited, wagered, lost. These are
the only ones that say what is in the account right now, which is what decides
how hard to chase a player who has gone quiet.

- **`wallet_updated_at` is per player, not the report's timestamp.** Values in
  the first file ran from 2025-12-05 to the morning it was generated. It is when
  that wallet last moved, so it can be months older than the import and is a
  recency signal of its own. `days_since_wallet` anchors to `data_through` like
  every other day counter here.
- **The bonus share is not the player's money.** Several of the largest balances
  are mostly a 50,000 promotional bonus, so the screens show the split rather
  than one number — a balance that is all bonus means something quite different
  from one that is all cash.
- **`total_balance` is stored as given, not derived.** Cash + bonus equalled
  total in all 4,403 rows of the first file. The importer counts disagreements
  and the import screen shows them, so a change in what the export means by
  "Total" surfaces instead of being recomputed away.
- The columns flow `players → real_players → player_lifecycle / player_directory`.
  `real_players` lists its columns one by one, so a new column on `players` does
  **not** reach the screens on its own.
- **A balance column that is still empty makes a timing meaningless.** Measuring
  `player_directory` before any file was imported gave 4.6 ms, because every
  `wallet_updated_at` was null, so the `CASE` never reached `dt.d` and the
  `data_through` aggregates read `never executed` — the `count(*)` trap again,
  in a new disguise. Re-timed with real balances loaded: **18.3 ms**, with those
  aggregates actually executing.
- **New columns only arrive if the import ran on code that knows about them.**
  The 2026-10-19 report was uploaded four minutes before the deploy that added
  the balance mapping, so all 4,403 players came in with the four columns null
  and nothing looked wrong — the import reported success. After re-uploading the
  same file: 580 holders, DOP 1,157,145, matching the workbook exactly.

## `bypassPermissions` does nothing in a cloud session

This section used to say that `.claude/settings.json` setting
`permissions.defaultMode` to `bypassPermissions` meant "a session acts without
stopping to ask". **That is false here, and it was false the whole time.** A
cloud session ignores `bypassPermissions` and `dontAsk` outright, and "Bypass
permissions" is not even offered as a mode. The file was committed in #26 and
the prompts kept coming; the reason was never that the file was missing.

What actually decides it:

- **The mode dropdown beside the prompt box**, chosen per task: *Accept edits*,
  *Plan* or *Auto*. **Auto** is the one that runs most tool calls without
  asking, and it is the ceiling in a cloud session. Nothing in the repository
  can set it. No command-line flag changes it either — `--dangerously-skip-
  permissions` and `--permission-mode` do not reach this session.
- **`permissions.allow` in `.claude/settings.json`**, committed, does hold
  across sessions. It is the only half of this file that earns its place, and
  what belongs in it is the MCP servers the work runs on:
  `mcp__Supabase`, `mcp__github`, `mcp__Netlify`.
- Auto has a classifier of its own, and it refuses to let a session edit its
  own permission file — `[Self-Modification]`. That is correct and not worth
  working around: a change to `permissions.allow` is Marcos's to make, in
  GitHub's web editor if that is quicker than a local checkout.

Still true, and the reason the file is committed at all:

- It only takes effect for a session whose **checkout already contains it**.
  Settings are read at startup, so adding or changing the file mid-session does
  nothing until the next one — and it has to be on the branch that session starts
  from, which is usually `main`.
- A cloud session clones the repo fresh, so anything uncommitted does not exist
  when it starts. `.claude/settings.local.json` is gitignored, which is why
  writing the setting there did nothing: the whole `.claude/` directory was gone
  at the next session.
- It applies to **anyone** who opens this repo in Claude Code, not just Marcos.
- `.claude/settings.local.json` stays gitignored, for per-person overrides. It
  loads after this file and wins, so that is where to put a narrower mode for
  yourself without changing it for everybody.

## Hand-typed data is the one kind we cannot re-import

Everything else in this database comes from a weekly report and can be rebuilt
by importing it again. `player_notes` cannot: what the VIP advisor wrote about a
player exists nowhere else. That changes the defaults.

- **No foreign key to `players(id)`.** `on delete cascade` would mean a re-import
  that drops a player row silently deletes notes nobody can get back, and adding
  the constraint takes a lock on `players`, which the dashboard reads constantly
  — the first attempt at the migration timed out waiting for it. An orphaned
  note is a much smaller problem than a deleted one.
- **The byline is stamped by a trigger from `auth.jwt()`, not sent by the
  client.** A log is only worth reading if "Marcos wrote this" is a fact. The
  trigger also holds `created_by` and `created_at` steady on update.
- **Write policies are split.** `select`/`insert` for any team member;
  `update`/`delete` only for the row's author or an admin (`is_team_admin()`,
  which mirrors `is_team_member()` and therefore needs the same `(select ...)`
  wrapper). Once the advisor has a login, the team is no longer two admins who
  trust each other with everything.
- **New SECURITY DEFINER functions are granted to `public` by default**, which
  reaches `anon` through the REST schema. `is_team_member()` does not carry that
  grant; `is_team_admin()` had to have it revoked. The Supabase linter catches
  this one — run `get_advisors` after adding a function.
- `coalesce` and `nullif` are grammar, not catalog functions. Under
  `set search_path = ''` they still resolve bare; writing `pg_catalog.nullif(...)`
  fails at runtime, not at creation, so only an actual insert finds it.
- A note's age is measured against **`CURRENT_DATE`**, unlike every player
  recency counter. Someone typed it at a real moment; the calendar moving is
  news here.

## `count(*)` hides the work a page actually does — the third disguise

The sport-legs cache was signed off at **337 ms a page** and Segments was still
timing out. That figure was measured with `count()`, and `count()` never builds
the output rows. What Segments really runs is

```sql
select * from player_lifecycle order by deposits desc, id asc limit 1000;
```

which measured **3,190 ms**, five pages of it, ~16 s against the 8 s
`statement_timeout`. Naming the expensive columns is not enough once a page
fetches rows rather than counting them: **measure the query the page sends.**

Two causes, both the inlining trap one more level down:

- **`data_through` was re-planned once per textual reference.** The plan carried
  21 separate InitPlan groups, each aggregating `players`. The note above says
  its aggregates "become InitPlans" — true, but one set per mention of `dt.d`,
  and `player_lifecycle` mentions it in a dozen `CASE` arms. Putting the anchor
  in a `MATERIALIZED` CTE collapsed them to one: **3,190 → 2,015 ms**.
- **`min_qualifying_deposit()` is `STABLE` with a `SET` clause**, so it is not
  inlinable and ran **once per row** — 4,159 calls, each querying `app_settings`.
  Hoisted into the same anchor CTE as a column: **2,015 → 91 ms**.

That second one was nearly invisible in the plan. The `Nested Loop` building
`scored` read 876 ms while its children totalled 60 ms; the missing 816 ms was
the projection, which `EXPLAIN` attributes to no node of its own. **A parent
node far slower than the sum of its children means a per-row expression, not a
join.**

- Six views still call `min_qualifying_deposit()` per row — the four cohort
  views, `cohort_deposit_retention_period` and `dashboard_health`. None is on a
  page anyone has reported slow. Fix them when one is, not before.
- `player_bet_profile` also re-aggregated all 42,593 wagering bets on every
  read, `percentile_cont` and all. Same situation the sport legs were in, same
  answer: `player_bet_stats`, rebuilt by `refresh_player_bet_stats()` at the end
  of the Altenar import beside `refresh_player_sport_counts()`. **Nothing else
  keeps it current.** Checked against the live aggregate across all 2,210
  betting players: all eight columns matched with zero differences.

## "Nuevo" now means what Marcos says it means

`New` meant "one deposit and the FTD was under 30 days ago", which put a player
with one deposit and 40 settled bets beside someone who deposited once and never
played. Of the 89 in New, **53 had five or more bets**. It now means: deposited
inside the last 7 days, exactly one deposit ever, fewer than 5 bets. Everyone
else who deposited inside 7 days is Active.

| | before | after |
|---|---|---|
| New | 89 | **36** |
| Active | 265 | **318** |

Those 53 are the only rows that move; checked before switching.

- **`Casual` is gone from the ladder**, and could never have held anyone: it
  required one deposit whose FTD was 30+ days old, but with a single deposit the
  FTD *is* the last deposit. It survives as the `ELSE` in `lifecycle_stage()` so
  nothing falls through to null, and is absent from `STAGES`.
- The stage lives in **`lifecycle_stage(deposit_count, days_since_deposit, bets)`**
  so `player_lifecycle` and `player_tier_progress` cannot drift. `IMMUTABLE`,
  **no `SET` clause** — adding one would stop it inlining, which is the whole
  point. It and `lifecycle_rank()` therefore carry a
  `function_search_path_mutable` warning from the linter, exactly as `local_day`
  and `local_week` do, for the same reason: they touch no table and no
  schema-qualified object, so there is nothing a search path could redirect.
- The two views are checked against each other: the stage agrees on all 4,159
  players.

## Stage history starts the day it is written, and cannot start earlier

`player_stage_history` keeps one row per player per import, keyed by
`data_through` rather than by the clock. `player_stage_moves` compares each
player against **their own** previous capture, so someone who first appears in
the second import has no phantom move.

**It was backfilled, and this note used to say it could not be.** The claim
was: the player report carries only the *latest* deposit date, `deposit_periods`
knows the week but not the day, and the thresholds are 8/15/30 days, so dating a
deposit to its period end would move players across stage lines on invented
precision.

The premises are right and the conclusion does not follow, for a reason that is
arithmetic rather than judgement: **the thresholds are 8, 15 and 30 and a period
is 7 days long**, so a week-wide window usually sits entirely inside one stage.
Deposited in the week ending at the cut → 0–6 days, always under 8. Three weeks
before → 21–27, always At risk. Five weeks or more → always Churned. Only the
2nd, 3rd and 5th weeks back straddle a line at all.

Most players never need the window. Two exact dates are already in the player
report: `last_deposit_date` when it is itself at or before the cut, and
`first_deposit_date` for anyone who had exactly one deposit at that point,
because with one deposit the last one *is* the first one. What is left is 8–28
players a week — 1.1%–12.7% of that week's depositors, under 1% of the book.
They carry `stage_uncertain` and the other reading in `alt_lifecycle`, and the
screens show the count rather than hiding it.

- `reconstruct_player_stages()` writes `source = 'reconstructed'` and only ever
  deletes its own rows, so a genuine capture cannot be lost to it;
  `snapshot_player_stages()` stamps `source = 'import'` on both the insert and
  the conflict update, so a real import upgrades an estimated week in place.
- Checked against the one real capture: of 4,063 players the reconstruction gets
  the stage right for **4,060**. Bets match exactly. The 3 misses are the seam
  between the two reports, not the method — for two players the payments report
  holds no deposit the player report has, and for one the reverse.
- Only Sundays are reconstructed. The month-split period ends (30 Sep, 31 Oct)
  are real periods but not week ends, and including them would put a one-day
  step in the middle of a weekly cadence.
- `vip_tier` is left **null** on reconstructed rows. The tier comes from
  trailing 90-day wagering and nothing stores what it was, so filling it with
  today's tier would show a tier change that never happened. It is
  reconstructible the same way — bets carry real dates — and nobody has asked.
- **`lifecycle_trend` had to start joining `real_players`.** It counted every
  row in a capture, and the 1 November capture holds 669 accounts the
  disposable-domain rule excluded afterwards, so the first comparison would have
  invented a drop of 669 Registered.

- Written by `snapshot_player_stages()` at the end of the **player report**
  import, because that is the only import that moves a stage.
- Keyed on the data cut-off, so re-uploading the same week corrects that week's
  row instead of adding a second one.
- The screens say so rather than showing a zero: with one capture the movement
  panel explains that the next import is what makes the question answerable.
- `lifecycle_rank()` orders stages by health, so a move reads as a direction.
  `Registered` is the floor and `Churned` sits above it — a churned player has
  paid once, and the climb back is shorter.
- No foreign key to `players(id)`, for the two reasons `player_notes` has none.

## A ticket is a bet slip, and the money on it is two kinds

`player_tickets` counts bet slips and splits their value into `stake` (the
player's own money) and `bonus_stake` (promotional), which are additive — the
same pair `player_tier_progress` already sums for the trailing wager. Rolled up
per VIP tier in `vip_tier_summary` and per deposit period in
`deposit_period_tickets`.

- **Bets carry a real `bet_date`; deposits do not.** The payments report sums a
  range with no day on it, so the ticket columns beside each deposit period are
  attributed exactly while the deposits beside them are not.
- The bonus share is worth reading on its own: it ran ~4% through August and
  September and **13–17% across October**.
- `avg_deposit_ticket` is new and `avg_deposit` is not the same thing —
  total deposited over *deposits made*, not over players. The old column
  answered a different question and is no longer shown on the tier table.
- **`vip_tier_summary` was joining `players`, not `real_players`**, so the tier
  table counted 4,298 players and DOP 16,905,042 against the book's 4,159 and
  16,855,042 — 139 internal and excluded accounts, DOP 50,000 of their money, on
  a page that gets checked against the backoffice. It now ties exactly.

## The deposit funnel and "FTDs this month" are two different questions

The funnel follows a **registration cohort**: of the people who signed up in
these days, how many went on to pay. Marcos reads the FTD bar as "this month's
FTDs", which is a different figure — first deposits *made* in the window,
whoever they came from. For October 1–25 that is **427** against the funnel's
**370**, and the gap is September's signups paying in October.

Both are now on screen, the cohort note says which is which, and the growth
figures match the Overview.

- **The period filter is anchored to the data** (`dataAnchoredRange`), not to
  the clock. Picking "this week" off the calendar asked for 26 Oct – 1 Nov
  against data through the 25th, so the week filter rendered an empty page and
  read as broken. Week now means the last week there are numbers for, month the
  month that week sits in, trimmed where the data stops, prior cut to the same
  length.
- **PostgREST cannot call `local_day()`**, so a range filter on a timestamptz
  column has to carry the offset itself. Comparing against a bare date string
  compares in UTC and moves the boundary four hours: the funnel counted 2,268
  registrations for October where `local_day()` counts 2,249. `dayStartUTC()`
  and `dayAfterUTC()` in `period.js` are the only correct way to filter a
  timestamp column by local day from the client.
- **`avg_deposit_amount` is a dead column.** The report stopped supplying it and
  the importer never maps it, so all 4,403 rows are null — which is why that
  card read DOP 0. Derived now from the two figures that are real.
- `scripts/verify-period-compare.mjs` covers the anchoring, 20 cases.
  Mutation-tested: anchoring to the clock breaks 7, dropping the length match
  breaks 2.

## A direct connection cannot see a whole class of failure

CLAUDE.md already says to *measure* as `authenticated` rather than as yourself.
The same applies to *running* a function, and for a different reason:
`authenticator`, the role PostgREST connects as, carries

```
session_preload_libraries = supautils, safeupdate
```

and `safeupdate` rejects a `DELETE` or `UPDATE` with no `WHERE` clause **for the
whole session** — inside a `SECURITY DEFINER` function too, because it is an
executor hook, not a permission check. `SECURITY DEFINER` changes the user, not
the loaded libraries.

So `delete from player_sport_counts;` inside `refresh_player_sport_counts()`
succeeded every time it was called from the MCP connection and failed the first
time the dashboard called it, with **"DELETE requires a WHERE clause"**. The
Altenar import on 2026-11-02 died there; 12,424 bets had already landed, and
only the refreshes after them were lost.

- `LOAD 'safeupdate'` is not permitted from a normal connection, so the guard
  cannot be reproduced from here. **The real proof is an import from the
  dashboard.** Verifying a cache function by calling it over MCP proves it
  computes the right rows and nothing about whether the app can run it.
- Both refresh functions now delete with a predicate on a real `NOT NULL`
  column, not `where true` — it matches every row just the same and does not
  depend on whether a tautology survives constant folding long enough for the
  hook to see it.
- `refresh_player_ggr()`, `assign_vip_tiers()`, `refresh_internal_flags()` and
  `reconcile_deposit_period_scopes()` contain no `DELETE` at all, so nothing
  else in the import path was affected.

## A capture taken while the anchor lags describes nothing

`data_through` is the **earliest** of its three sources. On screen that is the
right kind of conservative — the whole point of the anchor. For a *capture* it
is a trap, and the upload order walks straight into it: player report, payments,
Altenar.

On 2026-11-02 the player report put deposits and logins at 1 November while
`bets` still stopped on 25 October, so `data_through` was still 25 October.
`snapshot_player_stages()` ran at the end of that import and wrote the whole
roster under `captured_on = 2026-10-25`, holding **333 players with a negative
`days_since_deposit`** — down to −7, because they had deposited *after* the
cut-off their stage was measured against.

It also overwrote the genuine 25 October row, the key being
`(player_id, captured_on)`, and the 268 "stage moves" that then appeared against
the 1 November capture were pure artefact. Left alone it would have recurred
every week, each capture a week stale in its key, every comparison between the
wrong pair.

- The function now **returns 0 and writes nothing** while `data_through` is
  behind the newest `last_deposit_date` / `last_login_at` in `real_players`.
- **The Altenar import calls it too**, so whichever upload brings the anchor
  level is the one that records the week. Neither call needs to be "the last
  one" and the order can change without breaking it.
- Verified both ways: it writes when the anchor is level, and returns 0 with the
  bets rolled back behind the player data inside a `begin … rollback`.
- The corrupt row was deleted. **1 November is the first real baseline**, so the
  first stage-movement comparison is the import after it.
- The general shape: anything *stored* keyed by `data_through` has to check that
  the anchor is not lagging. Anything merely *displayed* does not.

## A `SET` clause on a hot predicate costs more than the query it protects

Fourth time now, and the two worst offenders were the oldest functions in the
database. `weekly_kpis` measured **3,753 ms** as `authenticated` — under the 8 s
limit warm, over it cold, and climbing with every week of bets. The whole cost
was two calls in the scan qual over `bets`:

| `weekly_kpis`, as `authenticated` | |
|---|---|
| before | 3,753 ms |
| `bet_counts_as_wagering()` inlined | 2,760 ms |
| `operations_start()` inlined | **870 ms** |

The Seq Scan on `bets` alone went **1,385 ms → 93 ms** for the same 54,699 rows.
One page of Segments fell to 171 ms. Every other view filtering `bets` got the
same benefit for nothing.

- **`bet_counts_as_wagering()` was `IMMUTABLE` with `SET search_path`.** The body
  compares a text value against four literals — it touches no table and no
  schema-qualified object, so the `SET` protected nothing and only blocked
  inlining. Rewritten with a standard SQL body (`BEGIN ATOMIC`), which is parsed
  and bound at creation, so dropping the clause costs nothing even in principle.
- **`operations_start()` was `STABLE SECURITY DEFINER` with a `SET` clause,
  reading `app_settings`.** Either property alone blocks inlining, so
  `local_day(bet_date) >= operations_start()` was a per-row call that queried a
  table — and because the value was opaque, no expression index could serve the
  predicate either. It is now the literal `date '2026-08-10'`, `IMMUTABLE`, with
  a guard in the migration that fails if `app_settings.operations_start_date`
  stops matching — the same shape `local_day()` uses for the timezone.
  It also dropped out of both "definer function reachable by anon /
  authenticated" lints, since it reads nothing and needs no elevated rights.
- Both now carry `function_search_path_mutable`, deliberately, alongside
  `local_day`, `local_week`, `lifecycle_stage` and `lifecycle_rank`.
- Verified: `weekly_kpis` returns identical figures for all 12 weeks, and
  `bet_counts_as_wagering` classifies all 56,839 bets exactly as the
  hand-written predicate, zero disagreements.

**The rule, generalised:** before adding `SET search_path` to a function, ask
whether the body can resolve anything through the search path at all. If it only
touches its own arguments and literals, the clause buys nothing and costs an
inlining opportunity on every row of every scan that calls it.

## The month-straddling week is a standing tax, and the screen has to say so

October read **DOP 11,856,425** where the backoffice read **14,995,928** for the
same month, and the dashboard was right. The week of 26 Oct – 1 Nov was loaded,
primary, worth 3,867,480 — but six of its days are October and one is November,
and the payments report is one aggregate per player with no dates inside the
period, so those days cannot be separated. `deposits_monthly` therefore leaves
the whole period out and October stops at `covered_to = 2026-10-25`.

This recurs **every month**, so it is not a one-off to remember:

- The remedy is unchanged: pull the report twice, 1st-to-month-end and
  1st-of-next-to-Sunday, upload both, and `reconcile_deposit_period_scopes()`
  demotes the straddling week and promotes the pair.
- The screens used to say this only in a hover on a small "(incompleto)" tag.
  A hover is invisible to someone comparing a number against the backoffice,
  which is exactly when it is needed, so `GoalTracker` now renders it as a
  visible line that names the remedy.
- Nothing can fix this in the database. A split needs day-level deposits, which
  only the transaction export has.

## A setting nobody applies is a note, not a rule

`internal_name_patterns` was `test,prueba,demo,qa`, matched as a **substring**
against username and email. Two of those four caught nothing real and three real
players: `demo` inside the surnames **Baldemora** (twice) and **Demota**, and
`qa` inside five random 10-character email prefixes.

**The obvious fix was wrong, and only reading the data showed it.** Matching on
word boundaries would have released the genuine test accounts too, because the
house convention glues the pattern to a name: `cuentatesting`, `josetest10`,
`marcostest1008`, `mbtest6@gmail.com`, `joseurenatesting@gmail.com` — DOP 5,000
and DOP 1,500 of real test deposits among them. What separates the false
positives is **length, not boundaries**. `demo` and `qa` are short enough to
collide with Dominican surnames and random strings; `test` and `prueba` are not.

Every `demo` match in the data was either a surname or the DEMON01..DEMON31
ring, never a genuine demo account, so the pattern is `demon` now — it keeps the
ring and drops the surnames. `qa` is gone entirely.

- Of the 8 accounts released, **three were real players and five were burner
  signups**. Releasing the five into the book would have been a worse error than
  the one being fixed, so they were excluded under the reason that describes
  them. Check what a flag fix *releases*, not only what it stops flagging.

### The bigger thing that fix uncovered

`disposable_email_domains` was being read by nothing. The 138 accounts marked
"Correo desechable — registro fraudulento" were excluded by a one-off sweep in
August, and **adding a domain to `app_settings` did nothing on its own** — so a
whole new domain, tanpony.com, reached 100 accounts unnoticed.

Applied as a rule, with Marcos's approval after seeing the cost:

| | before | after |
|---|---|---|
| book | 4,742 | **4,071** |
| excluded | 145 | 847 |
| October registrations | 2,749 | **2,128** |
| September registrations | 847 | 847 |
| deposits, all time | 20,621,176 | 20,620,776 |

707 accounts across seven domains still taking signups through 1 November,
holding **DOP 400 between all of them**. October growth against September goes
from +224% to **+151%**, and September had none of them — the ring arrived in
October, which is most of why the month looked as good as it did.

- **Only DOP 400 of money moved.** A fraud ring shows up in the registration
  count and the cost per registration, not in deposits, which is exactly what
  makes it easy to miss.
- The rule is **one-directional**: it only ever sets `excluded`, never clears
  it, and skips any row already carrying an `exclusion_reason`, so an operator's
  decision through `set_player_excluded()` is never overwritten.
- A figure this size is the owner's call. It was written, tested in a
  `begin … rollback`, and then put to Marcos rather than shipped as a side
  effect of fixing three surnames.

### And a tier table that could lose a player

`vip_tier_summary` joined `real_players p on p.vip_tier = t.tier_name`, so a
player whose `vip_tier` is null fell out of it entirely — which is every player
until `assign_vip_tiers()` next runs, including anyone just released back into
the book. The tier table read 4,068 players and DOP 20,620,276 against the
book's 4,071 and 20,620,776, DOP 500 of it one real player.

It now coalesces to `'Prospecto'`, which `player_tier_progress` has always done.
**Any new view that groups by `vip_tier` needs the same coalesce**, or it will
silently drop players and stop tying to `house_totals`.

## What is still open

Written down because it lived in one conversation and nowhere else. A session
that starts cold reads this file and nothing else, so an item that is only in a
chat is an item that gets lost.

**The transaction export has an importer and, as far as anyone has said, no
file.** `src/lib/importers/paymentsExport.js` already parses the backoffice
"Payments export" — one row per payment *attempt*, carrying both a `created`
and a `completed` timestamp, keyed on the transaction id so re-exporting an
overlapping range corrects a pending row instead of duplicating it — and the
Imports screen already has its card. It is the only source with day-level
deposits, which makes it the key to four things at once:

- deposits by day, instead of by whatever range the payments report covers;
- the month-straddling week, which otherwise costs a month every single month
  and cannot be fixed in the database at all;
- the deposit-attempt success rate, which no other file carries;
- the created-vs-completed question below, answered from the rows rather than
  by re-pulling twelve weekly files.

Check whether anything has actually landed in `payment_transactions` before
building on it. That was not confirmed when this was written.

**Created date versus completed date.** Every week loaded so far is on the
created-date basis — see "The payments report's period is its *Created date*
filter". Switching is defensible and cannot be done for one week alone. The
transaction export settles it without re-pulling anything, because each row
carries both timestamps.

**VIP tier history — "era Leyenda".** `vip_tier` is null on every
reconstructed stage row, deliberately, because nothing stores what a tier used
to be. It is reconstructible the same way the stage was: the tier is trailing
90-day wagering and `bets` carries a real `bet_date`. Nobody has asked for it
yet, so it has not been built.

**GA4 arrives by hand**, and the reason is money, not Google — see "GA4 stopped
on 18 August because a trial expired" below. Three ways to close it, all
Marcos's: pay Supermetrics, give a GA4 Data API service account, or export from
the GA4 interface and upload. The importer takes all three shapes.

**`player_stage_moves` grows with the history.** It computes its window over
the whole of `player_stage_history` before filtering, so the cost rises with
every weekly capture: 23,084 rows at 88 ms as `authenticated`. Re-time it past
roughly 100k rows.

**`monthly_kpis` re-aggregates every bet on every load.** 108,508 wagering
bets into 3,308 per-player rows, each time the Resumen opens, for 756 ms. The
answer when it stops fitting is the one `player_sport_counts` and
`player_bet_stats` already use: a real table rebuilt by a `refresh_*` function
at the end of the Altenar import, behind `is_team_member()`. Months that are
closed never change, so only the running month would need recomputing. Not
worth building until somebody reports the page slow.

**Six views still call `min_qualifying_deposit()` per row** — the four cohort
views, `cohort_deposit_retention_period` and `dashboard_health`. Documented
above; fix one when somebody reports it slow, not before.

**Does `defaultMode: "auto"` work from this file?** `bypassPermissions` is
documented as ignored in a cloud session and `auto` is the mode the dropdown
offers, but whether it is honoured from a settings file was never verified —
settings load at startup, so no session can test its own copy. If a session
starts and the mode dropdown already reads Auto, it works; if it still has to
be set by hand, delete that line and record the answer here.

## Who can get in, and the two gates they pass

Access is a row in `team_members`, and that one row is checked twice by two
different things. Finding this out took reading an auth hook, because the
refusal a locked-out person sees does not come from the app at all.

- **Before the link is sent**, Supabase runs `hook_signup_allowlist(event)` as a
  before-user-created hook. It lowercases and trims the address and looks for it
  in `team_members` *or* `affiliate_users`; anything else comes back as a 403
  carrying the bilingual "Este correo no tiene acceso" message. `Login.jsx` maps
  that status to `s.authNotApproved` — so the text on the login screen is the
  hook's, not the app's, and grepping the front-end for it finds nothing.
- **After they are in**, `is_team_member()` gates every policy, and
  `AuthContext` reads `team_members` to decide between the dashboard and
  `NotAuthorized`.

Consequences:

- **Adding somebody is one insert and nothing else.** No Supabase dashboard
  step, no invite to send: the magic link starts working as soon as the row
  exists, because the hook reads the table live.
- **`role` does not control access.** `is_team_member()` only checks that the
  row exists, whatever the role says. `admin` buys exactly one thing —
  `is_team_admin()`, which lets somebody edit or delete a player note they did
  not write. `advisor` and `member` are labels for people, not permissions.
- **The hook compares lowercased, `is_team_member()` does not.** The hook does
  `lower(t.email) = lower(...)`; the policy function does `email = auth.jwt() ->>
  'email'`. A row stored with a capital letter would therefore let the link
  through and then show NotAuthorized, which reads as a broken login rather than
  a typo. **Store the address lowercase.**
- There is no screen for this. `Settings.jsx` does not touch `team_members`, so
  the list is maintained in SQL.

Members as of 2026-11-18: marcos, jonathan, jose and javier (admin) and braulio
(advisor, the VIP advisor the split note policies were written for). The two
partners were added as `member` and promoted to `admin` the same day, at
Marcos's word — so four of the five can now edit or delete a player note they
did not write, which is the only thing the role decides. Verified both ways for
each new address: the hook returns `{}` rather than a 403, and a simulated
session sees the full book with `is_team_admin()` true.

## GA4 stopped on 18 August because a trial expired

This file used to say GA4 automation was "blocked on Google-side steps that only
Marcos can do". That is half right and the half it misses is the half that
matters. The Supermetrics connection for Google Analytics still reports
`authentication_status: AUTHENTICATED`, and `data_source_discovery` and
`accounts_discovery` both answer normally — so everything looks connected. Every
actual `data_query` comes back

```
[TRIAL_EXPIRED] Your free trial on team Team appuesta has expired on 2026-08-31
```

and `ga4_channel_daily` holds 101 rows ending **2026-08-18**. Those two dates are
one fact, not two. Nothing has been imported since, and nothing can be, through
that connection.

- **Three GA4 properties are on the account**, and they are not interchangeable:
  Appuesta INT (469480048), **Appuesta RD (545967787)** and appuesta-cc6e2
  (551885160). Appuesta RD is the one carrying the funnel — its key events are
  `sign_up`, `kyc_verified`, `first_deposit`, `deposit_completed` and
  `bonus_awarded`, which is registrations and FTDs *by channel*, the one thing
  the backoffice cannot give. Appuesta INT has `Registro★` and a custom
  "Appuesta Channel Grouping" instead. **Which property the 101 loaded rows came
  from was never recorded**, so an export from a different one would splice two
  properties into one table without complaining.
- **GA4 can carry cost** — `advertiserAdCost`, `advertiserAdCostPerClick` — but
  only when Google Ads is linked to the property. In Supermetrics, Google Ads
  (`AW`) and Facebook Ads (`FA`) are both `NOT_AUTHENTICATED`, so no spend
  arrives from there either. The only spend in this database is what somebody
  typed: `weekly_spend` (one total per week, 9 weeks through 2026-11-02, with
  2026-08-31 through 2026-09-21 missing) and now `channel_spend`.
- `budgets` holds August only and every `actual_spend_dop` is 0; `channel_reports`
  has a single row. Neither is maintained — don't build on them.

## A traffic week is one week, and a short week is not a collapse

The channel screen aggregates whatever the period bar selects, which answers
"how much traffic in this range" and cannot answer "is it growing". Growth needs
a fixed grain, so `ga4_weekly_channel`, `ga4_weekly_source_medium` and
`ga4_weekly_totals` bucket with `date_trunc('week', date)::date` — the same
Monday boundary as `weekly_spend.week_start`, `local_week()` and the front end's
`weekStartOf()`. A traffic week is the same seven days as a KPI week.

- **The previous week is joined on `week_start - 7`, never `lag()`.** `lag()`
  compares against the previous week *present in the data*, so a missing week
  would be silently treated as adjacent and the change would be wrong rather
  than absent. Absent is the correct answer, and it renders as "—".
- **`days_with_data` is counted across all channels**, not per channel. GA4
  writes no row for a channel on a day it saw no sessions, so counting one
  channel's days calls a quiet week a short one. Seven means complete.
- **A partial week with a whole week's spend reads as a cost explosion.** The
  week of 2026-08-17 holds 2 days of traffic (837 sessions) against the full
  week's DOP 145,500, which is a cost per session of **173.84** beside 0.00 the
  week before. Nothing is wrong with either number. The screen says so in a
  visible banner, not a hover, because a hover is invisible to exactly the
  person comparing figures.
- Measured as `authenticated`, the query the page sends
  (`select * from ga4_weekly_channel order by week_start desc, sessions desc`):
  **15.7 ms**, with the RLS call hoisted to an InitPlan by the usual
  `(select public.is_team_member())` wrapper. `anon` cannot read any of it —
  it cannot even execute `is_team_member`.

### source/medium, and why the spelling is load-bearing

`ga4_source_medium_daily` is keyed on `(date, source_medium)`, because the export
gives the pair as one string and splitting it is for filtering, not identity.
GA4 writes `google / organic` in the interface and `google/organic` in some API
exports: two spellings of one key is one week of traffic stored twice. The
importer collapses both to `source / medium` with single spaces before the key
is formed. `(direct) / (none)` is left exactly as GA4 writes it, because that is
the row every untagged visit lands in and it gets compared against the interface.

- `channel` is carried on the source/medium rows too — GA4 derives the channel
  grouping from source/medium, so the pair maps to one channel and one table
  answers both questions.
- **No cost column at source/medium.** Spend is entered per channel, and
  splitting a channel's spend across the pairs inside it would invent a split
  nobody supplied.
- **`channel_spend` is hand-entered and optional.** A channel with no figure
  shows "—", never DOP 0, and the footer states what the channels add up to
  against the week total already in `weekly_spend`, because a missing channel
  must not read as a free one.
- `new_users` was added to `ga4_channel_daily` as nullable: the 101 rows loaded
  before it existed would otherwise claim nobody was new those weeks.

### Two importer traps this uncovered, both in shared code

`src/lib/importers/parseWorkbook.js` is used by every importer, so both of these
were failing or would have failed for more than GA4.

- **A GA4 interface export opens with `#` comment lines.** `detectDelimiter`
  read only the *first* line, which in that file contains no delimiter at all,
  so every candidate scored one column, the file was split on the default, and
  every row came out as a single cell. The header then matched nothing,
  `parseXlsxFile` settled on row 0 for want of anything better, and the import
  failed claiming the file had no date column. The delimiter now comes from the
  first line that is neither blank nor a comment.
- **GA4's compact date `20261102` as a *number* was read as an Excel serial**,
  which is the year 57373 — a date nothing rejects and no screen shows, so the
  import would report success and write rows nobody could find. It survives a
  CSV as text, but a spreadsheet stores it as a number. No real Excel serial is
  eight digits (a date this century is around 46,000), so an eight-digit number
  in a plausible date range is now read as the date it plainly is.

Also: the header map now carries the Spanish labels beside the English, because
a GA4 interface export is in the property's language. Google's own Spanish
wording for the channel grouping varies ("grupo de canales predeterminado",
"agrupación de canales predeterminados", "agrupación de canales predeterminada"),
so several spellings are mapped rather than one guess — and when a header still
misses, the refusal **names the headers it did find**, which turns a failed
import into one message instead of a round of guessing.

`scripts/verify-ga4-import.mjs` guards all of it in the build, 49 cases.
Mutation-tested four ways: last-row-wins instead of summing breaks 8, the raw
pair string as the key breaks 5, averaging the engagement rate instead of
weighting it by sessions breaks 2, and taking the delimiter from the first line
again makes the whole script throw.

**Unverified, and it cannot be verified here:** no real GA4 export exists to test
against — the ones in Drive are from 2025 and the live connection is dead. The
importer was checked against two CSVs built to match the interface and
Supermetrics shapes, not against a file Google produced. Marcos's first upload is
the real test, and if a header misses, the error will name it.

## GA4 is connected to Google directly now, and it cost nothing

The section above says the Supermetrics trial expired and that closing the gap
was Marcos's call. He chose the API, did the Google side, and it is live.

- A service account (`ga4-dashboard@…iam.gserviceaccount.com`) with the
  **Google Analytics Data API** enabled, added as a **Viewer** on property
  **545967787 (Appuesta RD)**. No Google Cloud IAM role, no billing — the Data
  API has a free quota and the service account's rights come from GA4, not from
  the Cloud project.
- `supabase/functions/ga4-sync` signs the assertion, runs one report over
  `date × sessionDefaultChannelGroup × sessionSourceMedium`, and upserts both
  tables. `pg_cron` runs it at 06:17 Santo Domingo; `trigger_ga4_sync(start,
  end)` runs it on demand for a team member.
- Secrets live on the function (`GA4_SERVICE_ACCOUNT`, `GA4_PROPERTY_ID`,
  `GA4_SYNC_TOKEN`), and the same token is in Vault as `ga4_sync_token` so the
  schedule can present it. Nothing is in this repository.

The backfill pulled 2026-06-01 → 2026-11-17 in one call: **988 channel rows and
2,091 source/medium rows, 151,453 sessions, 16 July to 17 November, 12 channels
and 66 source/medium pairs.** The property itself starts on 16 July.

### An upsert corrects what the source still reports and cannot remove what it stopped reporting

The backfill covered the trial's whole window, so every row in it should have
been rewritten. 101 rows were stored and Google returned 99. **Two rows
survived**: `Cross-network` on 17 and 18 August, 18 sessions, which GA4 has
since reattributed to another channel. An upsert has no opinion about rows the
new data does not mention, so they sat there looking exactly like real history.

They were found by `new_users is null` — the column did not exist when the trial
loaded, and the API always fills it — and deleted. The general shape, which
applies to any re-import over a window that already has rows: **compare the
stored row count for the span against what the source returns for the same
span.** Equal is the only safe answer; more means something old is still there.

The same comparison also settles which source to believe. For 16 July – 18
August the trial had stored **2,307** sessions and Google's own API says
**2,190** — 5.3% high. Google is the source now.

### Two things the first real pull showed

- **Key events start on 9 November and are zero before it.** 1,762 of them in
  November, none in August, September or October. Nothing is broken: that is
  when `sign_up`, `first_deposit` and the rest were marked as key events in GA4.
  The conversions column on the weekly screens is therefore empty for every
  week before 9 November, and will stay that way.
- **`forms.kycaid.com / referral` is self-referral, not acquisition.** 2,854
  sessions in the week of 9 November — third largest source in the book — and it
  is the KYC provider bouncing players back to the site mid-verification. It
  inflates `Referral` by roughly the same amount. Nothing reads it correctly
  today; a referral exclusion in the GA4 property is the fix, and it is a
  Google-side step.

Worth a look when somebody has time: `tiktok / paid` arrived the week of 9
November with 675 sessions, 663 of them new users, and an engagement rate of
**11.9%** against 71.8% for Direct and 85.2% for Organic Search. Paid traffic
that does not engage is either the wrong audience or not human.

## `excluded` was still being used for banned players, and it cost the book 14 real customers

"A banned player's money is still money" above split the two meanings and
documented `set_player_restricted()`. The split happened; the habit did not. On
2026-12-08, **19 accounts carrying `excluded` had deposits** — the flag was
still being reached for whenever somebody had to be stopped, which is exactly
what the earlier note says it must not mean.

Fourteen of them were real customers and were moved to `restricted`. Measured
before and after:

| `house_totals` | before | after |
|---|---|---|
| players | 6,510 | **6,524** |
| deposits | 43,315,807 | **44,241,954** |
| withdrawals | 31,418,160 | **32,529,107** |
| GGR | 17,000,315 | **17,376,765** |

Five stayed excluded, each for a reason that is genuinely "never was a
customer": three disposable-email signups, one "familia", one marked
"BANEO / Duplicado" — a second account of somebody already in the book, where
counting it would double-count the person.

- **This is why November's closing figures moved after they were first
  reported.** Deposits for the month went to 19,653,789 and GGR to 8,956,295
  once the fourteen came back. Nothing was recomputed wrongly the first time;
  the book was simply 14 customers short.
- The check that finds it is one query — `excluded` with `deposits > 0` — and
  it is worth running whenever somebody has been banning accounts. Nothing in
  the app warns about it, because `set_player_excluded()` is a legitimate
  function and the screen offers both.
- Segments now asks for confirmation before excluding a player who has
  deposited, naming the amount. It does not block it — a disposable-email
  account can have a deposit — but it makes the choice deliberate.

## The monthly recap, and the two things it had to be told about the players

The Overview ends with a month-against-month grid from the first month of
operations: 32 rows in five groups (adquisición, dinero, juego, concentración
en VIPs, actividad que no se repite), plus a notes thread per month.

`monthly_kpis` tied to `kpis_for_range` across all five months and 19 metrics
with zero differences, and both cuts add back to the whole exactly. **756 ms as
`authenticated`**, running the query the page sends.

### Medians and cuts force a per-player aggregate, and that is where it spilled

Every other KPI view aggregates straight to a month. A median and a "without
the VIPs" column cannot: they need one row per player per month first. That
intermediate is 3,308 rows built from 108,508 bet rows, and it went to disk
twice before it stopped:

| | |
|---|---|
| `is_vip` decided inside the aggregate | 1,102 ms, 254 batches, 16 MB |
| `vips` joined after aggregating | 933 ms |
| five numerics per group instead of two | 129 batches, 8 MB |
| cash GGR and open liability as a second pass | **753–756 ms, no spill** |

Two rules out of it, both about `GROUP BY` rather than about this view:

- **A computed expression in the GROUP BY is hashed per row.** `bv.id is not
  null` over 108k rows built a hash table keyed on an expression. Resolving VIP
  membership to a list of ids and joining it against the already-aggregated
  rows gives the same answer against 3,308 rows.
- **Per-group transition state is what decides whether a HashAggregate
  spills**, not the number of groups. Carrying five numerics per group instead
  of two was enough on its own. Month-level figures do not belong in a
  per-player aggregate: a second pass over the same rows into five groups costs
  nothing next to a spill.

`EXPLAIN` names the spill plainly (`Batches: 254`), so time this view again if
a column is ever added to `bet_player` or `dep_player`.

### Restricted players count, and are shown separately

Marcos's rule, and it is the right one: a player who deposited ten times and
was then limited moved the business exactly as much as one who was not. Their
money is in every figure above. What their activity is **not** is a reason to
expect the same next month, so the last group carries the part that does not
repeat — depositors who are restricted today, what they deposited, their share
of the month, and the month's figures with them taken out.

| | depositors restricted today | their deposits | share of month |
|---|---|---|---|
| September | 6 | 382,530 | 14.4% |
| October | **42** | **4,537,567** | **29.8%** |
| November | 10 | 755,300 | 3.8% |

Repeatable deposits therefore grow **10,680,360 → 18,898,489, +77%**, against
the headline's +29%. October was the month that flattered itself.

- **The state is today's, applied backwards.** Nothing stores when a player was
  restricted, so a ban in December re-labels October's row. That is the honest
  reading for the question being asked ("what of this will not come back"), and
  the screen says so rather than leaving it to be discovered.
- The VIP cut works the same way and says so: the tier is today's. November's
  **57 VIPs of 828 who wagered — 6.9% of players, 68.6% of GGR**, and GGR
  without them *fell* 3,022,506 → 2,815,793 (−6.8%) while the headline rose
  41%. That is the single most important number on the page.
- `vip_tier_summary`'s coalesce trap applies here too: `vips` reads
  `coalesce(rp.vip_tier, 'Prospecto')` so a player awaiting
  `assign_vip_tiers()` cannot fall out of both sides of the cut.

### The notes are the point, not the decoration

`monthly_notes` mirrors `player_notes` exactly — byline stamped by a trigger
from `auth.jwt()`, no foreign key to `players`, update and delete only for the
author or an admin — and carries `is_ai` so a note written from this session
reads as such. The figures say what happened and never say why; a month with
GGR up 41% reads as a good month until somebody writes down that it was six
players.

`scripts/verify-monthly-kpis.mjs` guards the arithmetic in the build, 44 cases.
Mutation-tested: changing which denominator the FTD rate uses breaks 3, and
returning zero instead of null on a division by zero breaks 5. Two mutations
did not bite on the first attempt and the fixtures were wrong, not the
mutations — one fixture had the two FTD denominators equal, and
`JSON.stringify(Infinity)` is `"null"`, so a division by zero passed as a
refusal. Both are fixed; a verify script that cannot fail is worth nothing.

## Supervisión requerida: perder no es irse, y la pantalla tiene que distinguirlo

AGENTEX, GOAT, perdió 15 días seguidos entre el 13 y el 27 de noviembre — DOP
1,146,222 — vació su saldo a 159 pesos y se autoexcluyó. El import del lunes 23
ya traía 10 días de racha y 871,406 perdidos: **nueve días antes de que se
fuera**. Cada cifra estaba en `bets` y ninguna pantalla las juntaba, porque
todas preguntan qué nos dio un jugador y ninguna qué le está pasando.

`player_loss_watch` es esa pantalla. Lo que costó llegar a algo que sirva:

- **Sale de apuestas, no de depósitos, y no es preferencia.** El reporte de
  pagos es un agregado por jugador por período sin fechas dentro, y
  `payment_transactions` tiene 0 filas. `bets` trae `bet_date` real.
- **La racha actual sola no sirve: un día bueno la reinicia.** AGENTEX ganó el
  28 de noviembre, así que al 6 de diciembre su racha *actual* leía 3 días y
  58,947 contra los 15 días y 1,146,222 reales. Se usa la **peor** racha de la
  ventana. Una alarma que un martes con suerte apaga no es una alarma.
- **Monto antes que días.** El primer corte exigía 5 días para ser crítico, lo
  que igualaba a MTMS (706,757 en 5 días) con AGENTEX (1,146,222 en 15) y
  archivaba un día de −127,399 como "medio". Un solo día de −100K neto es
  crítico por sí solo: son 14 jugadores en 30 días, lista chica y de señal alta.
- **Una racha ya recuperada no es una crisis.** `tirimbolo` perdió 186,850 en
  tres días, los ganó de vuelta, va arriba 183,058 en el mes y la casa pierde
  202,434 con él de por vida — y salía como crítico. `net_since_event` suma los
  días posteriores al evento; quien va neto arriba en 30 días queda limitado a
  medio.
- **Seguir jugando es la señal más fuerte de que no se va.** Elpibe0734 depositó,
  retiró y jugó dos días antes del corte y pesaba lo mismo que AGENTEX, que
  llevaba cinco en silencio. `silence_state` (jugando / dudando / silencio /
  perdido) multiplica la prioridad por 0.40 / 0.75 / 1.00 / 0.55. lilrich0408
  cayó de 12.4 a 5.0 con eso, y es correcto: entró el día del corte.
- **La ventana para actuar son diez días.** De los jugadores cuyo peor evento
  fue hace 0–3 días, ninguno había dejado de entrar; a 4–10 días, 2 de 27; a
  11–21 días, **8 de 21**. Después de 21 días la severidad baja un nivel.
- **`priority` = severidad × recencia × tamaño × silencio**, con el tamaño en
  logaritmo de los depósitos de por vida para que un depositante de 3.6M no
  aplaste la lista. Ordenar por pérdida sola ponía un Campeón de 100,000 encima
  de un Leyenda de 1,092,080.
- **El `neto a la casa` va al lado a propósito.** Varios críticos son jugadores
  con los que la casa está abajo; mandarles un bono de consuelo sería el error
  contrario al que la pantalla evita.

### Lo que una pantalla anclada todavía tiene que decir

Todo aquí sale de `data_through`, nunca del reloj — comprobado, ni
`player_loss_watch` ni `player_lifecycle` mencionan `current_date` o `now()`.
La lista no se mueve entre importaciones, que es justo lo que Marcos pedía.

**Pero estar anclado no basta si el lector no puede saberlo.** Los reportes
llegan los lunes, así que para el viernes la pantalla va cuatro días atrás y un
jugador pudo haber depositado, jugado y retirado en el hueco sin que nada se
moviera. Eso fue exactamente lo que pasó: El Pibe apareció como prioridad alta
habiendo jugado "ayer", porque ese ayer no está en la base. El aviso es una
**banda visible arriba** con la fecha del corte y cuántos días lleva, no una
nota al pie — la misma lección que la semana que cruza mes.

Esa banda es el único sitio de la pantalla que lee el reloj, y es correcto:
mide cuán vieja es la pantalla *ahora*. Lo que se ordena y lo que se guarda
nunca lo toca.

### Y dos trampas de presentación

- **`alpha(color, pct)` toma porcentaje, no fracción.** Pasarle `0.14` pinta
  0.14% — casi transparente. Siete llamadas así dejaron insignias, chips y
  barras descoloridos y la pantalla parecía rota sin que nada fallara.
- **"15 d" no quiere decir nada por sí solo.** ¿Quince días desde qué? Son
  quince días *en los que apostó y perdió*, entre dos fechas, y las dos mitades
  tienen que estar en pantalla.

## La cohorte y la retención son dos preguntas, y la meta cuelga de la segunda

La página de Retención tenía una sola tabla: la cohorte de FTD. Responde "de
los que entraron en agosto, quién sigue pagando" y **no puede** responder
"estamos reteniendo a los jugadores que tenemos", porque cada fila tiene un
denominador distinto. La segunda es la que lleva meta — 55% — y no estaba.

`monthly_retention` parte los depositantes de cada mes en lo único que pueden
ser contra el mes anterior:

| | |
|---|---|
| **retenidos** | depositaron el mes pasado y este |
| **reactivados** | habían depositado antes, se saltaron el mes pasado, volvieron |
| **nuevos** | primer depósito este mes |

y cuenta los **perdidos**: los del mes pasado que no volvieron.
`retention_pct` = retenidos / base del mes anterior.

| mes | base | retenidos | reactivados | nuevos | perdidos | retención |
|---|---|---|---|---|---|---|
| septiembre | 87 | 42 | 0 | 144 | 43 | 48.3% |
| octubre | 189 | 126 | 5 | 505 | 62 | **66.7%** |
| noviembre | 637 | 331 | 9 | 417 | 305 | 52.0% |
| diciembre* | 758 | 426 | **27** | 140 | 331 | **56.2%** |

- **La columna de reactivados es la que nadie podía ver**, y es la que mueve
  una campaña de recuperación: 27 en diciembre contra 9 en noviembre. De los
  305 perdidos tras noviembre, 23 volvieron en diciembre (7.5%); de los 62
  perdidos tras septiembre, 8 volvieron (12.9%).
- **Y se abre.** Un conteo que nadie puede abrir es un conteo sobre el que
  nadie actúa, así que `reactivated_players(mes)` los nombra. De los 27 de
  diciembre, **23 estuvieron fuera un mes y 4 dos o más**; entre todos
  depositaron DOP 140,555, el mayor 50,000, y uno es VIP. El tiempo fuera va al
  lado del nombre porque decide el mensaje: alguien que vuelve tras un mes
  callado es otra conversación que alguien que vuelve tras tres.
- **Un mes incompleto es un piso, no un veredicto.** Diciembre lee 56.2% con
  once días sin cargar. El titular separa "último mes cerrado" (noviembre,
  52.0%, bajo meta) de "mes en curso", y la tabla marca el mes parcial con la
  fecha hasta donde llega.
- **La meta vive en `app_settings.retention_goal_pct`**, leída por una
  subconsulta escalar una vez por sentencia — nunca por una función `STABLE`
  con `SET`, que es la trampa de inlining que este archivo documenta cinco
  veces. Cambiarla no es una migración.
- La barra del titular dibuja la meta como una línea vertical cruzando la
  barra, no como un número al lado: la pregunta es "estamos arriba o abajo",
  y eso no debería requerir aritmética.

### Mes +0 pedía dos depósitos mientras los demás pedían uno

`cohort_retention_monthly` exigía `deposits >= 2` cuando el mes era el del
propio FTD y `>= 1` en todos los demás. Dos reglas en la misma fila, así que
la primera columna del grid era "¿volvió a depositar dentro de su propio mes de
entrada?" disfrazada de retención. Marcos lo leyó de la forma obvia y no
cuadraba: *"no sé por qué mes 0 no es 100%"*.

Una sola regla ahora: depositó al menos una vez en ese mes. Mes +0 es entonces
la cohorte misma — la base — así que no se dibuja como porcentaje: la columna
«Base (100%)» lleva el conteo y el grid empieza en Mes +1.

- **Da 100.0% en agosto, septiembre y diciembre, y 99.4% / 99.8% en octubre y
  noviembre.** Esos 3 y 1 jugadores son la costura entre los dos reportes que
  "Stage history" ya documenta: el de pagos no tiene un depósito que el de
  jugadores sí. Es pequeña y ahora es visible en vez de estar escondida tras
  una regla distinta.
- El grid mensual es el estado por defecto. El de período existe pero es
  demasiado granular para ser lo primero que se ve.

### Las capturas dejaron de ser semanales, y "la captura anterior" dejó de servir

`player_stage_moves` compara a cada jugador contra **su propia captura
anterior**, que era correcto mientras las capturas caían los lunes. Ya no: la
del 16 de diciembre es un miércoles, porque los reportes empezaron a llegar dos
veces por semana. La comparación más nueva pasó a ser 16 → 20 de diciembre —
cuatro días — y la pantalla la seguía ofreciendo como una semana.

Cuatro días no tienen nada de malo; lo que estaba mal era no poder pedir otra
cosa. `stage_moves_between(desde, hasta)` toma los dos extremos:

| rango | movimientos | suben | bajan |
|---|---|---|---|
| 16 → 20 dic (adyacente) | 182 | 61 | 121 |
| **13 → 20 dic (semana real)** | **336** | 111 | 225 |
| 06 → 20 dic (dos semanas) | 472 | 133 | 339 |

- **El valor inicial es la semana**, no la captura adyacente: la más nueva
  contra la última que esté al menos siete días atrás. El span en días va al
  lado y se pinta en ámbar cuando no son siete, porque "182 movimientos" sin
  saber sobre cuántos días no significa nada.
- La etapa sale de las dos capturas; **todo lo demás es el jugador como está
  hoy**, porque decidir qué hacer con un movimiento necesita lo que el jugador
  tiene ahora, no lo que tenía en el corte.
- La pestaña se llamaba "Movimiento semanal". Ya no lo es.
- `EXECUTE` revocado de `public` y `anon`, concedido a `authenticated` — una
  función nueva se concede a `public` por defecto y eso llega a `anon` por el
  esquema REST.

### 52% arriba y 48% abajo son el mismo numerador

Marcos leyó el titular de noviembre (52.0%) contra el «Mes +1» de la cohorte de
octubre (48%) y no cuadraba. Las dos cifras eran correctas y **comparten los
mismos jugadores retenidos**; lo que cambia es el denominador:

| | base | volvieron | |
|---|---|---|---|
| titular de noviembre | 637 — todo el que depositó en octubre | 331 | **52.0%** |
| cohorte de octubre, mes +1 | 508 — solo los que *entraron* en octubre | 243 | **47.8%** |

Los 243 son un subconjunto de los 331. La cohorte nunca es la base entera: es
la mitad nueva de ella.

Y la otra mitad es la noticia. Partida la base en quien estrenó el mes pasado y
quien ya venía de antes, el patrón se repite todos los meses:

| vuelven en | estrenaron el mes pasado | ya venían |
|---|---|---|
| octubre | 61.8% (144) | 82.2% (45) |
| noviembre | **48.1% (505)** | **66.7% (132)** |
| diciembre* | 42.0% (417) | 73.6% (341) |

- **El porcentaje mensual se mueve con la mezcla de adquisición, no solo con lo
  bien que retenemos.** Noviembre leyó 52.0% contra el 66.7% de octubre sobre
  todo porque su base era 505 novatos contra 132 veteranos, mientras que la de
  octubre era 144 contra 45. Diciembre sube a 56.2% con la mezcla al revés.
- Las columnas van en `monthly_retention` (`base_nuevos`, `retenidos_nuevos`,
  `base_veteranos`, `retenidos_veteranos` y sus porcentajes) y **teselan exacto**
  en los cinco meses: las dos bases suman `base_anterior` y los dos retenidos
  suman `retenidos`. Los dos jugadores con período de depósito y sin
  `first_deposit_date` — la costura entre los dos reportes — caen del lado
  «ya venían» y nunca cuentan como retenidos, igual que en `retenidos`.
- **Cada porcentaje lleva su denominador debajo.** Septiembre tiene 4 veteranos
  y ninguno volvió; un «0.0%» suelto al lado del 66.7% de noviembre invita a
  compararlos.
- **Dos columnas nombradas no son una pregunta.** Salieron como «Ret. ·
  estrenaron» y «Ret. · ya venían» y Marcos preguntó qué eran: leídas solas
  parecen dos métricas más. Llevan una cabecera que las abarca —
  «De la base del mes anterior, ¿quién volvió?» — y debajo solo «los que
  estrenaron» y «los que ya venían». Son una pregunta hecha a las dos mitades
  de la base, no dos indicadores nuevos.
- La base de la cohorte (508 en octubre) y el denominador «estrenaron» (505)
  difieren en los 3 de la costura entre los dos reportes, la misma que el Mes +0
  enseña como 99.4%. Se ven como 48% y 48.1%.
- La nota de la cohorte apunta hacia arriba y la del titular hacia abajo, porque
  la pregunta nace de ver las dos tablas en la misma pantalla.

### Y la caída a los dos y tres meses es casi toda cobertura parcial

La otra lectura era que la retención se desploma pasados dos o tres meses. En
las celdas **maduras** no ocurre: la cohorte de agosto va 50.6% → 50.6% → 45.8%
en los meses +1, +2 y +3. Lo que se desploma en la esquina del grid son las
celdas de diciembre, que son un piso con once días sin cargar: 37.3%, 38.2%,
37.8% y 41.9%, todas `mature = false`.

- La caída grande es la primera, de la base al mes +1 (100% → ~50%), y después
  la curva se aplana. Esa es la forma normal y es buena noticia.
- **Una celda plana no quiere decir los mismos jugadores.** De los 83 de agosto,
  42 depositaron en septiembre y 42 en octubre, pero solo **37 son los mismos**:
  5 se saltaron septiembre y volvieron. **31 de 83 (37%) han pagado todos los
  meses desde que entraron.**
- Al leer el grid, mirar primero `mature`. Una cifra con asterisco no se compara
  contra una sin él.

### Las migraciones de #59 no estaban en el repo

`monthly_retention`, el arreglo de `cohort_retention_monthly`,
`stage_moves_between()` y `reactivated_players()` se aplicaron a la base por MCP
y **nunca se escribió el archivo**, contra lo que dice este mismo documento.
`supabase/migrations/20261221_retention_base_and_moves.sql` los recoge tal como
están, junto con el corte nuevo. El rollback deshace solo el corte: borrar los
otros cuatro dejaría pantallas vivas sin su vista.

## Una caja de texto no hereda la moneda de la pantalla

El dashboard guarda **todo el dinero en DOP** y lo pinta a través de
`fmtMoney`, que convierte a USD cuando el selector dice USD. Las cajas donde
alguien escribe no hacían ni lo uno ni lo otro: leían el número crudo de la
base, lo ponían al lado de una celda que decía «USD 12», y escribían lo tecleado
tal cual como pesos.

Con la vista en USD, teclear 500 en el gasto de una semana guardaba **DOP 500**,
que la misma pantalla devolvía como USD 8. El error es de 61x y es silencioso:
nada falla, el número simplemente queda dividido por el tipo de cambio.

- `fromDisplayAmount()` es el espejo de `toDisplayAmount()` y tiene que seguir
  siéndolo. Usa el **mismo guardia** (`state.currency === 'USD' && dopPerUsd`),
  así que cuando no hay tipo de cambio la pantalla dice DOP y la escritura
  guarda DOP — las dos no pueden discrepar sobre en qué moneda está el número.
- `editableAmount()` prefija la caja con **lo que la celda está enseñando**, no
  con lo guardado. Abrir la caja no puede cambiar lo que dice.
- Las cajas **no escriben si no se tocaron** (`draft === draft0`). El prefijo se
  redondea a centavos, y volver a pesos movería el valor guardado unos centavos
  cada vez que alguien abre y cierra sin editar.
- Cada caja **dice su moneda al lado**. Era lo único que faltaba para que el
  error fuera imposible de cometer, y no estaba en ninguna.
- Cuatro sitios, no uno: el gasto semanal (`weekly_spend`), el gasto por canal
  (`channel_spend`), el CPA del afiliado (`affiliates.cpa_amount`) y los pagos a
  afiliados (`affiliate_payouts.amount`). Los tres últimos estaban vacíos, así
  que solo una fila real se vio afectada.
- **`ManualCorrections` es el caso contrario y se queda como está.** Esa rejilla
  enseña y guarda la columna cruda sin pasar por `fmtMoney`, así que ya
  redondea bien; lo que le faltaba era decir que es siempre DOP. Las cabeceras
  de las dos columnas de dinero lo dicen ahora.
- `scripts/verify-currency-roundtrip.mjs` lo guarda en el build, 26 casos. La
  invariante es una frase: **lo que una caja prefija, guardado sin tocar, deja
  la cifra donde estaba.** Mutation-tested tres veces: devolver el número tal
  cual (el bug original) rompe 7, prefijar el DOP crudo rompe 4, y convertir sin
  tipo de cambio rompe 1.

## Un día que todavía no se ha exportado no es un hueco

«8 días sin datos: 21–28 de diciembre», justo encima de un historial que ya
listaba el import de Altenar de hace dos minutos. Las apuestas de los días 21
al 27 estaban en la base — 1,448, 1,643, 1,464, 807, 1,466, 1,741, 1,753 — y la
pantalla decía que no.

Dos fallos a la vez, y el segundo es el que lo volvió desconcertante.

### `bet_coverage` llamaba hueco a lo que aún no ha llegado

La vista generaba los días hasta `CURRENT_DATE` y marcaba `missing` cualquiera
sin apuestas. El export de Altenar llega los lunes y los jueves y cubre hasta
la víspera, así que **los días entre el corte y hoy salían en rojo siempre** —
hoy entre ellos, que no puede estar exportado por definición. Un aviso
encendido todos los días deja de leerse, que es lo contrario de lo que una
lista de pendientes tiene que conseguir.

Son dos cosas distintas y ahora se llaman distinto:

| | |
|---|---|
| `missing` | cero apuestas en un día que el export **sí** cubre — o nadie apostó, o ese día se quedó fuera del archivo |
| `pending` | cero apuestas **después** del último día exportado — esperado, entra con el próximo reporte |

- **La serie sigue llegando a `CURRENT_DATE` a propósito.** Cortar en el último
  día con apuestas haría que la pantalla se quedara callada si nadie exporta en
  dos semanas, que es justo el fallo que esta vista existe para detectar. Los
  días posteriores al corte se siguen viendo; lo que cambia es que se ven como
  pendientes y no como huecos.
- `covered_to` va en cada fila, así que la pantalla puede nombrar la fecha del
  corte en vez de dejarla deducir.
- **El resultado real: 0 huecos en los 141 días de operación**, y 1 pendiente
  (hoy). `dashboard_health.missing_bet_days` pasó de 8 a 0 con la misma vista.
- Comprobado contra el crudo día por día antes de cambiar nada: `bets`,
  `players` y `stake` coinciden en los 141 días, cero discrepancias.

### Y agregar una vez por día, no unir y después agregar

La forma anterior unía la serie de días contra `bets` y agregaba el resultado,
así que el `count(distinct player_key)` ordenaba las **147,452** filas de
apuestas: `external merge Disk: 7080kB`, **858 ms** como `authenticated`.
Agregando primero por día y uniendo lo agregado: **698 ms y sin spill**. Misma
lección que el caché de deportes y `player_bet_profile`, tercera vez.

### Los paneles no se enteraban de la importación

`loadLog()` sí se llama al terminar un import — por eso el historial estaba al
día. `DataCoverage` y `DataHealth` tenían `useEffect(..., [])` y **nadie les
decía nada**, así que seguían enseñando lo que leyeron al cargar la página. El
resultado es la peor combinación posible: historial fresco y cobertura vieja en
la misma pantalla.

- `Imports` lleva un `dataVersion` que sube tras cada import y los dos paneles
  lo tienen en sus dependencias.
- **Sube también en la rama de error**, porque un import que falla puede haber
  escrito filas antes de reventar — el de Altenar que murió en `safeupdate` ya
  había metido 12,424 apuestas.
- La regla general: cualquier panel que lea la base en la pantalla de Imports
  necesita esa dependencia. Un `useEffect` vacío ahí es un panel que miente en
  cuanto alguien sube un archivo.

### Y «1 días»

`missingDays` y `pendingDays` eran siempre plurales. Un día pendiente es el
estado normal entre importaciones, así que «1 días pendientes de importar» iba
a ser la cadena más leída del panel.
