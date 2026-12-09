// The monthly recap's derived figures, checked in the build.
//
// `monthly_kpis` is verified against kpis_for_range in SQL — the migration
// carries that query and its result is zero disagreeing months. What SQL does
// not cover is this file: every ratio on the recap is derived in JavaScript so
// that a missing input reaches the screen as "—" instead of as a zero, and a
// zero in the wrong place is exactly the kind of wrong that looks right.
//
// The case this file exists for is August. The house lost that month: GGR was
// −97,896, of which the VIPs accounted for −333,607 while everyone else
// contributed +235,710. "VIP share of GGR" is then 341%, which is correct
// division and a lie about the business.
import { deriveMonthlyKpis, monthChange, MONTHLY_GROUPS } from "../src/lib/monthly.js";

const failures = [];
let checks = 0;
const check = (label, got, want) => {
  checks += 1;
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    failures.push(`${label}:\n     got      ${JSON.stringify(got)}\n     expected ${JSON.stringify(want)}`);
  }
};
// JSON.stringify(Infinity) is "null", so `check` cannot tell a refusal from a
// division by zero. Anything asserting "this must be null" uses this instead.
const isNull = (label, got) => {
  checks += 1;
  if (got !== null) failures.push(`${label}: got ${got} (${typeof got}), expected null`);
};
const close = (label, got, want) => {
  checks += 1;
  if (got == null || Math.abs(got - want) > 1e-9) {
    failures.push(`${label}: got ${got}, expected ${want}`);
  }
};

// November 2026, from monthly_kpis. Real figures, so a change in the shape of
// the view shows up here as a changed expectation rather than as a silent pass.
const november = {
  month_start: "2026-11-01", month_last_day: "2026-11-30", d_end: "2026-11-30",
  complete: true, deposits_partial: false, spend_prorated: true,
  sessions: 73908, registrations: 2391,
  ftds: 417, ftd_revenue: 1621246, ftd_revenue_known: 417,
  deposit_count: 5392, deposit_amount: 19513788.97, payout_amount: 13268577.78,
  depositors: 755, net_cash: 6245211.19,
  ggr: 8878115.25, cash_ggr: 7594755.86, stake: 77400407.82, active_players: 824,
  median_ggr_per_player: 1482.875, median_deposit_per_player: 3000,
  vip_players: 55, vip_ggr: 6142331, ggr_ex_vip: 2735784,
  net_cash_ex_vip: 1887960, vip_deposit_amount: 8000000,
  median_ggr_ex_vip: 1300,
  restricted_players: 11, restricted_ggr: 181600, restricted_depositors: 10,
  restricted_deposit_amount: 755300, deposit_amount_ex_restricted: 18898489,
  ggr_ex_restricted: 8774695, net_cash_ex_restricted: 6679095,
  spend: 308691.2857142857,
};

const nov = deriveMonthlyKpis(november);

check("the month is carried through", nov.monthStart, "2026-11-01");
check("a finished month says so", nov.complete, true);
close("conversion is FTDs over registrations", nov.cvr, 417 / 2391);
close("the average FTD divides by the FTDs whose value is known",
  nov.avgFtdValue, 1621246 / 417);
close("cost per lead", nov.costPerLead, 308691.2857142857 / 2391);
close("cost per acquisition", nov.costPerAcquisition, 308691.2857142857 / 417);
close("ROAS on GGR", nov.roasGgr, 8878115.25 / 308691.2857142857);
close("the VIP share of GGR", nov.vipGgrShare, 6142331 / 8878115.25);
check("medians come through untouched", [nov.medianGgr, nov.medianDeposit], [1482.875, 3000]);
check("and the ex-VIP median too", nov.medianGgrExVip, 1300);
check("prorated spend is flagged, because a cost built on it is an estimate",
  nov.spendProrated, true);

// The cohort that will not be back. These are not subtracted from anything
// above: a player who deposited ten times before being limited moved the
// business exactly as much as one who was not, and erasing them is the mistake
// this cut exists to replace. The figures sit beside the totals, not inside
// them, so a month can be read as "this is what happened" and "this is the part
// not to expect again" without the two contradicting each other.
close("the restricted share of deposits", nov.restrictedDepositShare, 755300 / 19513788.97);
close("the restricted share of GGR", nov.restrictedGgrShare, 181600 / 8878115.25);
check("the cohort's own figures come through",
  [nov.restrictedDepositors, nov.restrictedDepositAmount, nov.restrictedGgr],
  [10, 755300, 181600]);
check("and the repeatable base beside them",
  [nov.depositAmountExRestricted, nov.ggrExRestricted], [18898489, 8774695]);
// October's deposits were 30% from players now blocked and November's 4%.
// Comparing the two headlines compares months of different quality, which is
// the whole reason the repeatable row is drawn emphasised.
check("the repeatable base is never larger than the total",
  nov.depositAmountExRestricted <= nov.depositAmount, true);

// --- the August case -------------------------------------------------------

const august = {
  month_start: "2026-08-01", complete: true,
  ggr: -97896, vip_ggr: -333607, ggr_ex_vip: 235710, restricted_ggr: -175875,
  deposit_amount: 1000000, vip_deposit_amount: 400000,
  registrations: 100, ftds: 10, spend: 1000,
};
const aug = deriveMonthlyKpis(august);

isNull("a share of a negative total is not a share", aug.vipGgrShare);
check("the two figures survive so the reader can see both",
  [aug.vipGgr, aug.ggrExVip], [-333607, 235710]);
check("a share of a positive total still works in the same month",
  aug.vipDepositShare, 0.4);
// August's GGR was negative, so the restricted share of it is refused for the
// same reason the VIP share is.
isNull("the restricted share of a negative GGR is refused too", aug.restrictedGgrShare);
// ROAS on a negative GGR is a real, negative number and must not be hidden:
// the house lost money against spend, and that is the figure.
close("a negative ROAS is reported, not suppressed", aug.roasGgr, -97.896);

// --- missing inputs stay missing ------------------------------------------

const empty = deriveMonthlyKpis({ month_start: "2026-12-01" });
isNull("no spend means no cost per lead", empty.costPerLead);
isNull("no registrations means no conversion", empty.cvr);
isNull("no FTDs means no average FTD", empty.avgFtdValue);
check("an absent figure is null, never zero",
  [empty.ggr, empty.depositors, empty.medianGgr], [null, null, null]);
check("null in, null out", deriveMonthlyKpis(null), null);

// A month with registrations but no FTDs yet converts at 0, which is a fact,
// not a missing value — it must not be swallowed into "—".
const noFtds = deriveMonthlyKpis({ month_start: "2026-12-01", registrations: 50, ftds: 0, spend: 500 });
check("zero conversions is zero, not unknown", noFtds.cvr, 0);
isNull("but cost per acquisition with no acquisitions is unknown", noFtds.costPerAcquisition);

// A month where not every FTD has a known first-deposit value. This is the
// reason avgFtdValue has its own denominator: dividing 40,000 across ten FTDs
// when only four of them reported a value reads 4,000 where the truth is
// 10,000, and nothing on the screen would look wrong.
const partialFtdValue = deriveMonthlyKpis({
  month_start: "2026-12-01", ftds: 10, ftd_revenue: 40000, ftd_revenue_known: 4,
});
close("the average FTD divides by the known values, not by every FTD",
  partialFtdValue.avgFtdValue, 10000);
check("and the two denominators are both kept",
  [partialFtdValue.ftds, partialFtdValue.ftdRevenueKnown], [10, 4]);

// --- month over month ------------------------------------------------------

close("a rise", monthChange(120, 100), 0.2);
close("a fall", monthChange(80, 100), -0.2);
check("no prior month is no change", monthChange(120, null), null);
check("no current figure is no change", monthChange(null, 100), null);
// Growth from zero is not a percentage. Printing one would invent a number
// that looks like information.
isNull("a prior month of zero gives no percentage", monthChange(120, 0));
// September's net was negative and October's positive. Dividing by the raw
// prior value would flip the sign and report a fall where the business rose.
close("a negative prior month compares by magnitude", monthChange(100, -50), 3);
close("and a further fall from a negative stays negative", monthChange(-100, -50), -1);

// --- the row definitions ---------------------------------------------------

const rows = MONTHLY_GROUPS.flatMap(g => g.rows);
check("every row names a figure deriveMonthlyKpis produces",
  rows.filter(r => !(r.key in nov)).map(r => r.key), []);
check("every group has an id", MONTHLY_GROUPS.filter(g => !g.id).length, 0);
check("row keys are unique", rows.length, new Set(rows.map(r => r.key)).size);
check("a cheaper acquisition is an improvement",
  rows.find(r => r.key === "costPerAcquisition").better, "down");
check("the VIP share has no direction, because a high share is a fact not a failing",
  rows.find(r => r.key === "vipGgrShare").better, null);
check("the month without the VIPs is the row that should go up",
  rows.find(r => r.key === "ggrExVip").better, "up");
// Any row built on spend has to be marked, because weekly_spend has gaps and
// is prorated across month boundaries.
check("every spend-derived row is flagged as prorated",
  rows.filter(r => ["spend", "costPerLead", "costPerAcquisition", "roasGgr"].includes(r.key))
      .every(r => r.prorated === true),
  true);

if (failures.length) {
  console.error(`verify-monthly-kpis: ${failures.length} failure(s)\n  - ${failures.join("\n  - ")}`);
  process.exit(1);
}
console.log(`verify-monthly-kpis: ${checks} cases pass, ratios go null rather than zero and a share of a negative total is refused.`);
