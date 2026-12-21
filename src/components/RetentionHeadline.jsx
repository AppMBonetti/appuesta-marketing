import { useEffect, useMemo, useState } from "react";
import { supabase } from "../lib/supabaseClient";
import { C, alpha } from "../lib/theme";
import { Panel, Spinner } from "../components/ui";
import { formatMonth } from "../lib/period";
import ReactivatedDrill from "./ReactivatedDrill";

/**
 * Retention as a number with a goal attached to it.
 *
 * The cohort grid answers "of the people who joined in August, who is still
 * paying". It cannot answer "are we keeping the players we have", because
 * every row of it has a different denominator. That second question is the one
 * with a target against it, and it was nowhere on the dashboard.
 *
 * `monthly_retention` splits each month's depositors into the only three
 * things they can be against the month before — retained, reactivated, new —
 * and counts what left. `retention_pct` is retained over last month's base.
 *
 * The reactivated column is the one nobody could see before, and it is the one
 * a win-back campaign actually moves: 27 players in December against 9 in
 * November.
 *
 * The two rightmost columns exist because the headline and the cohort grid
 * below it read as contradicting each other. November says 52.0% and the
 * October cohort says 48% at month +1 — same numerator, different denominator.
 * The monthly base is everyone who deposited last month; the cohort is only
 * the players who STARTED last month. Splitting it shows why they differ and
 * what each month is really made of: 48.1% of the 505 who were new in October
 * came back, against 66.7% of the 132 who were already here.
 */
const pct = n => (n == null ? "—" : `${Number(n).toFixed(1)}%`);
const titleMonth = (iso, lang) => {
  const t = formatMonth(iso, lang);
  return t.charAt(0).toUpperCase() + t.slice(1);
};

/** Where this month sits against the goal, drawn rather than described. */
function GoalBar({ value, goal }) {
  if (value == null) return null;
  const top = Math.max(Number(goal) * 1.6, Number(value) * 1.15, 70);
  const w = v => `${Math.min(100, (Number(v) / top) * 100)}%`;
  const good = Number(value) >= Number(goal);
  return (
    <div style={{ position: "relative", height: 8, borderRadius: 5, background: C.inset, marginTop: 8 }}>
      <div style={{ position: "absolute", inset: 0, width: w(value), borderRadius: 5,
                    background: good ? C.positive : C.accent }} />
      {/* The goal is a line across the bar, not a number beside it: the whole
          point is reading "are we over or under" without doing arithmetic. */}
      <div style={{ position: "absolute", top: -3, bottom: -3, left: w(goal), width: 2,
                    background: C.ink, opacity: 0.75, borderRadius: 1 }} />
    </div>
  );
}

export default function RetentionHeadline({ s, lang }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  const [drill, setDrill] = useState(null);
  const t = s.retHead;

  useEffect(() => {
    let alive = true;
    (async () => {
      const { data, error: err } = await supabase
        .from("monthly_retention").select("*").order("month_start");
      if (!alive) return;
      if (err) setError(err.message); else setRows(data || []);
    })();
    return () => { alive = false; };
  }, []);

  const view = useMemo(() => {
    if (!rows?.length) return null;
    const withPct = rows.filter(r => r.retention_pct != null);
    const current = withPct[withPct.length - 1] ?? null;
    // The month with a verdict is the last FINISHED one. December reads 56.2%
    // with eleven days still to load, which is a floor and not a result.
    const lastClosed = [...withPct].reverse().find(r => r.complete) ?? null;
    const closed = withPct.filter(r => r.complete);
    const last3 = closed.slice(-3);
    const avg3 = last3.length
      ? last3.reduce((a, r) => a + Number(r.retention_pct), 0) / last3.length : null;
    const prevClosed = closed.length > 1 ? closed[closed.length - 2] : null;
    return {
      current, lastClosed, avg3, last3, prevClosed,
      goal: Number(rows[0].goal_pct),
      change: lastClosed && prevClosed
        ? Number(lastClosed.retention_pct) - Number(prevClosed.retention_pct) : null,
      dataThrough: rows[0].data_through,
    };
  }, [rows]);

  if (error) return <Panel><div style={{ color: C.negative, fontSize: 13 }}>{error}</div></Panel>;
  if (!rows) return <Panel><Spinner /></Panel>;
  if (!view?.current) return null;

  const { current, lastClosed, avg3, last3, goal, change } = view;
  const tile = (label, value, sub, color, bar, onClick) => (
    <div onClick={onClick}
      style={{ minWidth: 180, cursor: onClick ? "pointer" : "default" }}
      title={onClick ? t.drill.open : undefined}>
      <div style={{ fontSize: 10.5, color: C.inkDim, letterSpacing: 0.4, textTransform: "uppercase" }}>{label}</div>
      <div style={{ fontSize: 28, fontWeight: 600, color, lineHeight: 1.2,
                    textDecoration: onClick ? "underline" : "none",
                    textDecorationStyle: "dotted", textUnderlineOffset: 4 }}>{value}</div>
      <div style={{ fontSize: 11.5, color: C.inkDim }}>{sub}</div>
      {bar}
    </div>
  );

  const th = { padding: "8px 10px", fontSize: 11, color: C.inkDim, fontWeight: 500, whiteSpace: "nowrap" };
  const td = { padding: "8px 10px", fontSize: 12.5, textAlign: "right", fontVariantNumeric: "tabular-nums" };

  /**
   * Half of the base, as a rate with its denominator under it.
   *
   * September's veteran half is 4 players and 0 of them came back. Printing a
   * bare "0.0%" beside November's 66.7% invites the reader to compare them,
   * so the count that the rate was taken over is always on screen.
   */
  const split = (value, base, extra) => (
    <td style={{ ...td, ...extra, color: value == null ? C.inkFaint : C.ink }}>
      {value == null ? "—" : (
        <>
          {pct(value)}
          <div style={{ fontSize: 10.5, color: C.inkFaint, fontWeight: 400 }}>
            {t.ofN.replace("{n}", base)}
          </div>
        </>
      )}
    </td>
  );

  return (
    <>
      <Panel style={{ marginBottom: 14 }}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 34 }}>
          {lastClosed && tile(
            t.lastClosed,
            pct(lastClosed.retention_pct),
            t.ofBase
              .replace("{month}", titleMonth(lastClosed.month_start, lang))
              .replace("{n}", lastClosed.base_anterior),
            Number(lastClosed.retention_pct) >= goal ? C.positive : C.accent,
            <GoalBar value={lastClosed.retention_pct} goal={goal} />
          )}
          {tile(
            t.running,
            pct(current.retention_pct),
            current.complete
              ? titleMonth(current.month_start, lang)
              : t.floorThrough
                  .replace("{month}", titleMonth(current.month_start, lang))
                  .replace("{d}", current.covered_to),
            C.ink,
            <GoalBar value={current.retention_pct} goal={goal} />
          )}
          {tile(t.avg3, pct(avg3), t.closedMonths.replace("{n}", last3.length), C.ink)}
          {tile(
            t.reactivated,
            String(current.reactivados),
            t.reactivatedSub.replace("{month}", titleMonth(current.month_start, lang)),
            C.positive,
            null,
            Number(current.reactivados) > 0 ? () => setDrill(current.month_start) : undefined
          )}
        </div>
        <div style={{ marginTop: 12, fontSize: 11.5, color: C.inkDim, lineHeight: 1.6, maxWidth: 940 }}>
          {t.goalNote.replace("{goal}", String(goal))}
          {change != null && <> {t.changeNote
            .replace("{delta}", `${change > 0 ? "+" : ""}${change.toFixed(1)}`)
            .replace("{month}", titleMonth(lastClosed.month_start, lang))}</>}
          <br />{t.definition}
        </div>
      </Panel>

      <Panel style={{ marginBottom: 18 }}>
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 980 }}>
            <thead>
              {/* The two rightmost columns needed a question over them. Named
                  on their own they read as two more metrics; what they are is
                  one question asked of the two halves of the base. */}
              <tr>
                <th colSpan={8} style={{ ...th, padding: 0 }} />
                <th colSpan={2} style={{ ...th, textAlign: "center", paddingBottom: 2,
                                          borderLeft: `1px solid ${C.panelBorder}`,
                                          color: C.ink, fontWeight: 600, letterSpacing: 0.2 }}>
                  {t.splitGroup}
                </th>
              </tr>
              <tr>
                <th style={{ ...th, textAlign: "left" }}>{t.cols.month}</th>
                <th style={{ ...th, textAlign: "right" }}>{t.cols.base}</th>
                <th style={{ ...th, textAlign: "right" }}>{t.cols.retained}</th>
                <th style={{ ...th, textAlign: "right" }}>{t.cols.reactivated}</th>
                <th style={{ ...th, textAlign: "right" }}>{t.cols.newPlayers}</th>
                <th style={{ ...th, textAlign: "right" }}>{t.cols.lost}</th>
                <th style={{ ...th, textAlign: "right" }}>{t.cols.retention}</th>
                <th style={{ ...th, textAlign: "right" }}>{t.cols.vsGoal}</th>
                <th style={{ ...th, textAlign: "right", paddingTop: 0,
                             borderLeft: `1px solid ${C.panelBorder}` }}
                    title={t.splitNewTip}>{t.cols.retNew}</th>
                <th style={{ ...th, textAlign: "right", paddingTop: 0 }}
                    title={t.splitOldTip}>{t.cols.retOld}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(r => {
                const over = r.vs_goal != null && Number(r.vs_goal) >= 0;
                return (
                  <tr key={r.month_start} style={{ borderTop: `1px solid ${C.panelBorder}` }}>
                    <td style={{ padding: "8px 10px", fontSize: 12.5, color: C.ink, whiteSpace: "nowrap" }}>
                      {titleMonth(r.month_start, lang)}
                      {!r.complete && (
                        <span style={{ marginLeft: 6, fontSize: 10.5, color: C.warn }}>
                          {t.partialTag.replace("{d}", r.covered_to)}
                        </span>
                      )}
                    </td>
                    <td style={{ ...td, color: C.inkDim }}>{r.base_anterior || "—"}</td>
                    <td style={{ ...td, color: C.ink }}>{r.retenidos || "—"}</td>
                    <td
                      onClick={Number(r.reactivados) > 0 ? () => setDrill(r.month_start) : undefined}
                      title={Number(r.reactivados) > 0 ? t.drill.open : undefined}
                      style={{ ...td, color: Number(r.reactivados) > 0 ? C.positive : C.inkFaint,
                               cursor: Number(r.reactivados) > 0 ? "pointer" : "default",
                               textDecoration: Number(r.reactivados) > 0 ? "underline" : "none",
                               textDecorationStyle: "dotted", textUnderlineOffset: 3 }}>
                      {r.reactivados || "—"}
                    </td>
                    <td style={{ ...td, color: C.inkDim }}>{r.nuevos || "—"}</td>
                    <td style={{ ...td, color: Number(r.perdidos) > 0 ? C.accent : C.inkFaint }}>
                      {r.perdidos || "—"}
                    </td>
                    <td style={{ ...td, fontWeight: 600,
                                 color: r.retention_pct == null ? C.inkFaint
                                   : over ? C.positive : C.accent }}>
                      {pct(r.retention_pct)}
                    </td>
                    <td style={{ ...td, color: r.vs_goal == null ? C.inkFaint : over ? C.positive : C.accent,
                                 background: r.vs_goal == null ? undefined
                                   : alpha(over ? C.positive : C.accent, 8) }}>
                      {r.vs_goal == null ? "—"
                        : `${Number(r.vs_goal) > 0 ? "+" : ""}${Number(r.vs_goal).toFixed(1)}`}
                    </td>
                    {split(r.retention_nuevos_pct, r.base_nuevos,
                           { borderLeft: `1px solid ${C.panelBorder}` })}
                    {split(r.retention_veteranos_pct, r.base_veteranos)}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div style={{ marginTop: 10, fontSize: 11, color: C.inkFaint, lineHeight: 1.6, maxWidth: 940 }}>
          {t.tableNote} {t.drill.hint}
          <div style={{ marginTop: 6 }}>{t.splitNote}</div>
        </div>
      </Panel>

      <ReactivatedDrill month={drill} onClose={() => setDrill(null)} s={s} lang={lang} />
    </>
  );
}
