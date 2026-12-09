// The monthly recap's figures and what each one means.
//
// `monthly_kpis` returns raw counts and sums; every ratio is derived here, for
// the reason deriveWeeklyKpis() gives: a null input has to reach the screen as
// "—" rather than as a misleading zero, and a metric's formatting and direction
// belong beside its definition.
//
// scripts/verify-monthly-kpis.mjs checks this file in the build.

const num = v => (v == null ? null : Number(v));

const ratio = (numerator, denominator) =>
  (numerator != null && denominator != null && Number(denominator) !== 0
    ? Number(numerator) / Number(denominator)
    : null);

/**
 * A share of a total, which only means anything when the total is positive.
 *
 * August is why this is not `ratio`. The house lost that month: GGR was
 * −97,896, of which the VIPs accounted for −333,607 while everyone else
 * contributed +235,710. Divided, that is a "VIP share" of 341%, which is
 * arithmetically correct and tells the reader nothing true. A share of a
 * negative total is not a share, so it reads "—" and the two figures are shown
 * side by side instead.
 */
const share = (part, total) =>
  (part != null && total != null && Number(total) > 0 ? Number(part) / Number(total) : null);

/**
 * Expands one `monthly_kpis` row into every figure the recap shows.
 *
 * The VIP figures are the point of the exercise: `ggrExVip` is the month with
 * the MVP, Leyenda and GOAT players taken out, which is the only honest answer
 * to "what happens if they stop". It is a real subtraction, not an estimate —
 * the view sums the same bets, split by who placed them.
 */
export function deriveMonthlyKpis(row) {
  if (!row) return null;

  const spend = num(row.spend);
  const sessions = num(row.sessions);
  const registrations = num(row.registrations);
  const ftds = num(row.ftds);
  const ftdRevenue = num(row.ftd_revenue);
  // How many of the month's FTDs have a known first-deposit value. The average
  // divides by that, not by every FTD, or a month with gaps reads low.
  const ftdRevenueKnown = num(row.ftd_revenue_known);

  const depositCount = num(row.deposit_count);
  const depositAmount = num(row.deposit_amount);
  const payoutAmount = num(row.payout_amount);
  const depositors = num(row.depositors);
  const netCash = num(row.net_cash);

  const ggr = num(row.ggr);
  const cashGgr = num(row.cash_ggr);
  const stake = num(row.stake);
  const activePlayers = num(row.active_players);

  const restrictedPlayers = num(row.restricted_players);
  const restrictedGgr = num(row.restricted_ggr);
  const restrictedDepositAmount = num(row.restricted_deposit_amount);
  const restrictedDepositors = num(row.restricted_depositors);
  const depositAmountExRestricted = num(row.deposit_amount_ex_restricted);
  const ggrExRestricted = num(row.ggr_ex_restricted);

  const vipPlayers = num(row.vip_players);
  const vipGgr = num(row.vip_ggr);
  const ggrExVip = num(row.ggr_ex_vip);
  const netCashExVip = num(row.net_cash_ex_vip);
  const vipDepositAmount = num(row.vip_deposit_amount);

  return {
    monthStart: row.month_start,
    complete: row.complete === true,
    coveredTo: row.d_end,
    monthLastDay: row.month_last_day,
    depositsPartial: row.deposits_partial === true,
    spendProrated: row.spend_prorated === true,

    spend, sessions, registrations, ftds, ftdRevenue, ftdRevenueKnown,
    depositCount, depositAmount, payoutAmount, depositors, netCash,
    ggr, cashGgr, stake, activePlayers,
    vipPlayers, vipGgr, ggrExVip, netCashExVip,
    restrictedPlayers, restrictedGgr, restrictedDepositors, restrictedDepositAmount,
    depositAmountExRestricted, ggrExRestricted,
    netCashExRestricted: num(row.net_cash_ex_restricted),

    medianDeposit: num(row.median_deposit_per_player),
    medianGgr: num(row.median_ggr_per_player),
    medianGgrExVip: num(row.median_ggr_ex_vip),

    avgFtdValue: ratio(ftdRevenue, ftdRevenueKnown),
    // Of the people who signed up this month, the share that went on to pay.
    // Not the same question as "FTDs this month" — see CLAUDE.md, "The deposit
    // funnel and 'FTDs this month' are two different questions" — but over a
    // whole closed month the two converge enough to read as a conversion rate.
    cvr: ratio(ftds, registrations),
    costPerLead: ratio(spend, registrations),
    costPerAcquisition: ratio(spend, ftds),
    costPerSession: ratio(spend, sessions),
    roasGgr: ratio(ggr, spend),
    roasDeposits: ratio(depositAmount, spend),
    avgDeposit: ratio(depositAmount, depositCount),

    // The share of the month that rests on 67 people.
    vipGgrShare: share(vipGgr, ggr),
    vipDepositShare: share(vipDepositAmount, depositAmount),

    // And the share that came from players who can no longer play. Their money
    // counts in every figure above — it moved the business, and a player who
    // deposited ten times before being limited moved it exactly as much as one
    // who was not. What it is not is a reason to expect the same next month.
    restrictedDepositShare: share(restrictedDepositAmount, depositAmount),
    restrictedGgrShare: share(restrictedGgr, ggr),
  };
}

/**
 * Month over month, as a fraction. Null when there is no prior month, or when
 * the prior month was zero — a change from nothing is not a percentage, and
 * printing one would invent a number.
 */
export function monthChange(current, previous) {
  if (current == null || previous == null) return null;
  const prev = Number(previous);
  if (prev === 0) return null;
  return (Number(current) - prev) / Math.abs(prev);
}

/**
 * The rows of the recap, in the order they are read.
 *
 * `better` drives the red/green: spend and payouts have no inherent direction,
 * a cheaper acquisition is an improvement, and the VIP share is deliberately
 * neutral — a high share is a fact about the business, not a failing.
 */
export const MONTHLY_GROUPS = [
  {
    id: "acquisition",
    rows: [
      { key: "sessions", format: "int", better: "up" },
      { key: "registrations", format: "int", better: "up" },
      { key: "ftds", format: "int", better: "up" },
      { key: "cvr", format: "pct", better: "up" },
      { key: "avgFtdValue", format: "money", better: "up" },
      { key: "spend", format: "money", better: null, prorated: true },
      { key: "costPerLead", format: "money2", better: "down", prorated: true },
      { key: "costPerAcquisition", format: "money2", better: "down", prorated: true },
    ],
  },
  {
    id: "money",
    rows: [
      { key: "depositors", format: "int", better: "up" },
      { key: "depositCount", format: "int", better: "up" },
      { key: "depositAmount", format: "money", better: "up" },
      { key: "payoutAmount", format: "money", better: null },
      { key: "netCash", format: "money", better: "up" },
      { key: "medianDeposit", format: "money", better: "up" },
    ],
  },
  {
    id: "play",
    rows: [
      { key: "activePlayers", format: "int", better: "up" },
      { key: "stake", format: "money", better: "up" },
      { key: "ggr", format: "money", better: "up" },
      { key: "cashGgr", format: "money", better: "up" },
      { key: "medianGgr", format: "money", better: "up" },
      { key: "roasGgr", format: "x", better: "up", prorated: true },
    ],
  },
  {
    id: "vip",
    rows: [
      { key: "vipPlayers", format: "int", better: null },
      { key: "vipGgr", format: "money", better: null },
      { key: "vipGgrShare", format: "pct", better: null },
      // The three that answer the question. A month whose ex-VIP figures are
      // flat or falling grew on the VIPs alone, whatever the headline says.
      { key: "ggrExVip", format: "money", better: "up", emphasis: true },
      { key: "netCashExVip", format: "money", better: "up", emphasis: true },
      { key: "medianGgrExVip", format: "money", better: "up" },
    ],
  },
  {
    id: "restricted",
    rows: [
      { key: "restrictedDepositors", format: "int", better: null },
      { key: "restrictedDepositAmount", format: "money", better: null },
      { key: "restrictedDepositShare", format: "pct", better: null },
      { key: "restrictedGgr", format: "money", better: null },
      // The repeatable base. October's deposits were 30% from players who are
      // now blocked; November's were 4%. Comparing the headlines compares two
      // months of different quality, and this row is the like-for-like one.
      { key: "depositAmountExRestricted", format: "money", better: "up", emphasis: true },
      { key: "ggrExRestricted", format: "money", better: "up", emphasis: true },
    ],
  },
];
