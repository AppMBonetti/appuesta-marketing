import { Fragment, useEffect, useState } from "react";
import { supabase } from "../lib/supabaseClient";
import { C, alpha } from "../lib/theme";
import { formatMonth } from "../lib/period";
import { fmtMoney } from "../lib/currency";
import { SectionHeading, Panel, Spinner } from "./ui";
import { deriveMonthlyKpis, monthChange, MONTHLY_GROUPS } from "../lib/monthly";
import MonthlyNotes from "./MonthlyNotes";

/**
 * Month against month, every month since operations started, with the two
 * questions a date range cannot answer: what the middle player is worth, and
 * how much of the month rests on the VIPs.
 *
 * The VIP cut is the reason this screen exists. November's headline was GGR up
 * 42%; the same month without its 55 MVP, Leyenda and GOAT players was GGR
 * *down* 6%. Both are true, and only one of them is a plan. So `ggrExVip` and
 * `netCashExVip` are drawn emphasised, and the top of the screen states the
 * share outright rather than leaving it to be worked out from the grid.
 *
 * The tier is today's tier, not the tier the player held that month — nothing
 * stores the latter (CLAUDE.md, "VIP tier history"). That is the right reading
 * for this question anyway: it is about the people who are VIPs now, and what
 * is left if they stop.
 */

const fmtPct = n => (n == null ? "—" : `${(Number(n) * 100).toFixed(1)}%`);

// Spanish writes "noviembre de 2026", so CSS `capitalize` turns the preposition
// into "Noviembre De 2026". Only the first letter should move.
export const titleMonth = (iso, lang) => {
  const text = formatMonth(iso, lang);
  return text.charAt(0).toUpperCase() + text.slice(1);
};

function formatValue(value, format) {
  if (value == null || Number.isNaN(value)) return "—";
  switch (format) {
    case "money": return fmtMoney(value);
    case "money2": return fmtMoney(value, { decimals: 2 });
    case "pct": return fmtPct(value);
    case "x": return `${Number(value).toFixed(2)}x`;
    default: return Number(value).toLocaleString();
  }
}

// Plain sign colouring unless the row says which way is better. Spend and
// payouts have no direction; a cheaper acquisition is an improvement.
function changeColor(change, better) {
  if (change == null || change === 0) return C.inkDim;
  const good = better === "down" ? change < 0 : change > 0;
  if (better == null) return change > 0 ? C.positive : C.negative;
  return good ? C.positive : C.negative;
}

export default function MonthlyRecap({ s, lang }) {
  const [months, setMonths] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [noteMonth, setNoteMonth] = useState(null);

  useEffect(() => {
    let active = true;
    (async () => {
      const { data, error: err } = await supabase
        .from("monthly_kpis").select("*").order("month_start");
      if (!active) return;
      if (err) setError(err.message);
      const rows = (data || []).map(deriveMonthlyKpis);
      setMonths(rows);
      // The notes open on the last month that is actually finished: a month
      // still running has nothing to conclude about yet.
      const closed = [...rows].reverse().find(m => m.complete);
      setNoteMonth(m => m ?? (closed ?? rows[rows.length - 1])?.monthStart ?? null);
      setLoading(false);
    })();
    return () => { active = false; };
  }, []);

  if (loading) {
    return (
      <>
        <SectionHeading title={s.monthly.title} subtitle={s.monthly.sub} />
        <div style={{ display: "flex", justifyContent: "center", padding: 40 }}><Spinner size={20} /></div>
      </>
    );
  }

  if (error) {
    return (
      <>
        <SectionHeading title={s.monthly.title} subtitle={s.monthly.sub} />
        <Panel style={{ color: C.negative }}>{error}</Panel>
      </>
    );
  }

  if (!months.length) {
    return (
      <>
        <SectionHeading title={s.monthly.title} subtitle={s.monthly.sub} />
        <Panel style={{ color: C.inkDim, fontSize: 12.5 }}>{s.monthly.empty}</Panel>
      </>
    );
  }

  // The headline reads from the last finished month, not the running one: a
  // month six days old is not a comparison, it is a fragment.
  const closedMonths = months.filter(m => m.complete);
  const latest = closedMonths[closedMonths.length - 1] ?? months[months.length - 1];
  const previous = months[months.indexOf(latest) - 1] ?? null;
  const ggrExVipChange = previous ? monthChange(latest.ggrExVip, previous.ggrExVip) : null;
  const ggrChange = previous ? monthChange(latest.ggr, previous.ggr) : null;

  const labelCell = {
    position: "sticky", left: 0, zIndex: 2, background: C.panel,
    padding: "9px 14px", fontSize: 12.5, whiteSpace: "nowrap",
    borderRight: `1px solid ${C.panelBorder}`,
  };
  const headCell = {
    padding: "8px 14px", fontSize: 11.5, fontWeight: 600, color: C.inkDim,
    textAlign: "right", whiteSpace: "nowrap",
  };

  return (
    <>
      <SectionHeading title={s.monthly.title} subtitle={s.monthly.sub} />

      {/* Stated at the top rather than left in the grid: the gap between the
          headline and the same month without its VIPs is the one number on
          this screen that changes what you would do. */}
      <Panel style={{ marginBottom: 16, borderColor: alpha(C.accent, 35) }}>
        <div style={{ fontSize: 12, color: C.inkDim, marginBottom: 10 }}>
          {s.monthly.vipHeadline.replace("{month}", titleMonth(latest.monthStart, lang))}
        </div>
        <div style={{ display: "flex", gap: 28, flexWrap: "wrap" }}>
          <Figure label={s.monthly.rows.ggr} value={formatValue(latest.ggr, "money")}
            change={ggrChange} better="up" sub={s.monthly.withVips} />
          <Figure label={s.monthly.rows.ggrExVip} value={formatValue(latest.ggrExVip, "money")}
            change={ggrExVipChange} better="up" sub={s.monthly.withoutVips} emphasis />
          <Figure label={s.monthly.vipShare} value={fmtPct(latest.vipGgrShare)}
            sub={s.monthly.vipCount
              .replace("{vips}", latest.vipPlayers ?? "—")
              .replace("{players}", latest.activePlayers ?? "—")} />
        </div>
        <p style={{ color: C.inkFaint, fontSize: 11.5, margin: "12px 0 0", maxWidth: 860, lineHeight: 1.6 }}>
          {s.monthly.vipNote}
        </p>
      </Panel>

      <div style={{ overflowX: "auto", border: `1px solid ${C.panelBorder}`, borderRadius: 14, background: C.panel, marginBottom: 14 }}>
        <table style={{ borderCollapse: "collapse", width: "100%", minWidth: 640 }}>
          <thead>
            <tr>
              <th style={{ ...labelCell, ...headCell, textAlign: "left", position: "sticky", left: 0, zIndex: 3 }} />
              {months.map(m => (
                <th key={m.monthStart} style={{ ...headCell, borderLeft: `1px solid ${C.panelBorder}` }}>
                  {titleMonth(m.monthStart, lang)}
                  {!m.complete && (
                    <div style={{ fontWeight: 400, color: C.warn, fontSize: 10.5, textTransform: "none" }}>
                      {s.monthly.inProgress.replace("{d}", String(m.coveredTo ?? "").slice(8, 10))}
                    </div>
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {MONTHLY_GROUPS.map(group => (
              // Fragment, not <>, because a shorthand fragment cannot take a
              // key and each group renders a heading row plus its own rows.
              <Fragment key={group.id}>
                <tr>
                  <td colSpan={months.length + 1}
                    style={{ padding: "11px 14px 5px", fontSize: 11, fontWeight: 700, letterSpacing: 0.4,
                             textTransform: "uppercase", color: C.inkFaint, background: C.inset }}>
                    {s.monthly.groups[group.id]}
                  </td>
                </tr>
                {group.rows.map(row => (
                  <tr key={`${group.id}-${row.key}`}>
                    <td style={{ ...labelCell, fontWeight: row.emphasis ? 600 : 500,
                                 color: row.emphasis ? C.ink : undefined }}>
                      {s.monthly.rows[row.key]}
                      {row.prorated && (
                        <span title={s.monthly.proratedHint}
                          style={{ color: C.inkFaint, fontSize: 10, marginLeft: 5 }}>*</span>
                      )}
                    </td>
                    {months.map((m, i) => {
                      const value = m[row.key];
                      const change = i > 0 ? monthChange(value, months[i - 1][row.key]) : null;
                      return (
                        <td key={m.monthStart}
                          style={{ padding: "7px 14px", fontSize: 12.5, textAlign: "right",
                                   borderLeft: `1px solid ${C.panelBorder}`, whiteSpace: "nowrap",
                                   fontVariantNumeric: "tabular-nums",
                                   background: row.emphasis ? alpha(C.accent, 5) : undefined,
                                   color: value == null ? C.inkFaint : C.ink }}>
                          <div style={{ fontWeight: row.emphasis ? 600 : 400 }}>{formatValue(value, row.format)}</div>
                          {change != null && (
                            <div style={{ fontSize: 10.5, color: changeColor(change, row.better) }}>
                              {change > 0 ? "+" : ""}{(change * 100).toFixed(1)}%
                            </div>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>

      <p style={{ color: C.inkFaint, fontSize: 11.5, margin: "0 0 6px", maxWidth: 860, lineHeight: 1.6 }}>
        {s.monthly.restrictedNote}
      </p>
      <p style={{ color: C.inkFaint, fontSize: 11.5, margin: "0 0 6px", maxWidth: 860, lineHeight: 1.6 }}>
        {s.monthly.proratedNote}
      </p>
      <p style={{ color: C.inkFaint, fontSize: 11.5, margin: "0 0 24px", maxWidth: 860, lineHeight: 1.6 }}>
        {s.monthly.sourceNote}
      </p>

      <MonthlyNotes s={s} lang={lang} months={months} month={noteMonth} setMonth={setNoteMonth} />
    </>
  );
}

function Figure({ label, value, change, better, sub, emphasis }) {
  return (
    <div>
      <div style={{ fontSize: 11, color: C.inkDim, textTransform: "uppercase", letterSpacing: 0.4 }}>{label}</div>
      <div style={{ fontSize: emphasis ? 26 : 22, fontWeight: 600, marginTop: 3,
                    color: emphasis ? C.accent : C.ink, fontVariantNumeric: "tabular-nums" }}>
        {value}
      </div>
      <div style={{ fontSize: 11.5, marginTop: 2, color: C.inkFaint }}>
        {change != null && (
          <span style={{ color: changeColor(change, better), marginRight: 6 }}>
            {change > 0 ? "+" : ""}{(change * 100).toFixed(1)}%
          </span>
        )}
        {sub}
      </div>
    </div>
  );
}
