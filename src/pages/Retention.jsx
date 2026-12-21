import { useEffect, useState } from "react";
import { supabase } from "../lib/supabaseClient";
import { C } from "../lib/theme";
import { formatWeek, formatMonth, dateRangeLabel } from "../lib/period";
import { SectionHeading, Panel, Spinner, EmptyState } from "../components/ui";
import { useSortedRows } from "../lib/sortRows";
import { SortHeader } from "../components/SortHeader";
import CohortDrill from "../components/CohortDrill";
import RetentionHeadline from "../components/RetentionHeadline";

const MONTH_INDEXES = [1, 2, 3, 4];

/**
 * Heat scale for a retention percentage.
 *
 * Three states, not two. A closed window gets full colour. A window still open
 * but already carrying deposits is `partial`: the figure is a floor that can
 * only rise, so it shows muted behind a dashed border rather than either
 * disappearing or passing for settled. Everything else has nothing to say yet.
 */
function cellStyle(pct, mature, partial) {
  if (!mature) {
    if (partial) {
      const v = Math.min(Number(pct) || 0, 100);
      return {
        background: `rgba(228, 2, 43, ${(0.06 + v / 100 * 0.22).toFixed(3)})`,
        color: C.inkDim,
        border: `1px dashed ${C.panelBorder}`,
      };
    }
    return { background: C.emptyCell, color: C.inkFaint, border: `1px dashed ${C.panelBorder}` };
  }
  const value = Number(pct) || 0;
  if (value === 0) return { background: C.panel, color: C.inkFaint, border: `1px solid ${C.panelBorder}` };
  // 0-100% mapped onto the accent, floored so a low-but-real value stays visible.
  const alpha = 0.14 + Math.min(value, 100) / 100 * 0.66;
  return {
    background: `rgba(228, 2, 43, ${alpha.toFixed(3)})`,
    color: value > 45 ? "#fff" : C.ink,
    border: `1px solid ${C.panelBorder}`,
  };
}

function Grid({ rows, indexes, keyField, labelFor, indexLabel, headerFor, onCell, s }) {
  const th = { padding: "9px 12px", fontSize: 11.5, color: C.inkDim, fontWeight: 500, whiteSpace: "nowrap" };
  return (
    <div style={{ overflowX: "auto" }}>
      <table style={{ borderCollapse: "separate", borderSpacing: 3, minWidth: 560 }}>
        <thead>
          <tr>
            <th style={{ ...th, textAlign: "left" }}>{s.ret.cohort}</th>
            <th style={{ ...th, textAlign: "right" }}>{s.ret.players}</th>
            {indexes.map(i => <th key={i} style={th}>{headerFor ? headerFor(i) : `${indexLabel} ${i}`}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map(row => (
            <tr key={row[keyField]}>
              <td style={{ padding: "8px 12px", fontSize: 12.5, whiteSpace: "nowrap", color: C.ink }}>{labelFor(row[keyField])}</td>
              <td style={{ padding: "8px 12px", fontSize: 12.5, textAlign: "right", color: C.inkDim }}>{row.players}</td>
              {indexes.map(i => {
                const cell = row.cells[i];
                // Partial: the window is open but deposits are already in, so
                // there is a real figure to read -- as a floor, not a verdict.
                const partial = Boolean(cell && !cell.mature && !cell.beyondCoverage
                  && Number(cell.retained) > 0);
                const style = cellStyle(cell?.pct, cell?.mature, partial);
                const openable = Boolean(onCell && cell && (cell.mature || partial));
                return (
                  <td key={i}
                    onClick={openable ? () => onCell(row[keyField], i) : undefined}
                    style={{
                    ...style, padding: "8px 10px", fontSize: 12, textAlign: "center",
                    borderRadius: 7, minWidth: 54, fontVariantNumeric: "tabular-nums",
                    cursor: openable ? "pointer" : "default",
                  }}
                  title={cell?.mature ? `${cell.retained} / ${row.players}`
                    : partial ? `${cell.retained} / ${row.players} · ${
                        cell.coveredTo && cell.lastDay
                          ? s.ret.partialThrough.replace("{d}", cell.coveredTo).replace("{e}", cell.lastDay)
                          : s.maturing}`
                    : cell?.beyondCoverage ? s.ret.noCoverage : s.maturing}>
                    {cell?.mature ? `${Number(cell.pct).toFixed(0)}%`
                      : partial ? `${Number(cell.pct).toFixed(0)}%*` : "·"}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Collapses the flat (cohort, index) rows the view returns into one row per cohort. */
function pivot(flatRows, keyField, indexField) {
  const byCohort = new Map();
  for (const row of flatRows) {
    const key = row[keyField];
    if (!byCohort.has(key)) byCohort.set(key, { [keyField]: key, players: row.players, cells: {} });
    byCohort.get(key).cells[row[indexField]] = {
      pct: row.pct, retained: row.retained, mature: row.mature,
      beyondCoverage: row.beyond_coverage === true,
      monthStart: row.month_start ?? null,
      coveredTo: row.covered_to ?? null,
      lastDay: row.month_last_day ?? null,
    };
  }
  return [...byCohort.values()].sort((a, b) => String(a[keyField]).localeCompare(String(b[keyField])));
}

const TIER_SORT_COLUMNS = [
  { key: "tier", kind: "text", label: s => s.vipCols.tier, value: r => r.tier_name },
  { key: "players", label: s => s.ret.players, value: r => r.players },
  { key: "pct", label: s => s.retByTierSub, value: r => r.pct },
];

export default function Retention({ s, lang }) {
  const [view, setView] = useState("total");
  const [granularity, setGranularity] = useState("month");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [monthly, setMonthly] = useState([]);
  const [byTier, setByTier] = useState([]);
  const [periodRows, setPeriodRows] = useState([]);
  const [drill, setDrill] = useState(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    (async () => {
      const [m, t, p] = await Promise.all([
        supabase.from("cohort_retention_monthly").select("*").order("cohort_month"),
        supabase.from("cohort_retention_by_tier").select("*").order("tier_order"),
        supabase.from("cohort_deposit_retention_period").select("*")
          .order("cohort_week").order("period_start"),
      ]);
      if (!active) return;
      const failure = m.error || t.error || p.error;
      if (failure) setError(failure.message);
      setMonthly(pivot(m.data || [], "cohort_month", "month_index"));
      setByTier(t.data || []);
      setPeriodRows(p.data || []);
      setLoading(false);
    })();
    return () => { active = false; };
  }, []);

  const hasMonthly = monthly.some(r => r.players > 0);
  const matureTiers = byTier.filter(r => r.players > 0);
  const { sorted: tierSorted, sort: tierSort, toggle: tierToggle } =
    useSortedRows(matureTiers, TIER_SORT_COLUMNS);
  // Columns are whatever reporting periods have been uploaded, so the grid
  // becomes weekly by itself once weekly payments files arrive.
  const periodKeys = [...new Set(periodRows.map(r => `${r.period_start}|${r.period_end}`))].sort();
  const periodGrid = pivot(
    periodRows.map(r => ({ ...r, _key: `${r.period_start}|${r.period_end}` })),
    "cohort_week", "_key"
  );
  const hasPeriod = periodGrid.some(r => r.players > 0);
  const note = { color: C.inkFaint, fontSize: 11.5, lineHeight: 1.6, margin: "10px 0 0", maxWidth: 760 };

  return (
    <>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
        <SectionHeading title={s.retTitle} subtitle={`${s.retSub} · ${s.ret.anchored}`} />
        <div style={{ display: "flex", gap: 8 }}>
          {view === "total" && (
            <div style={{ display: "flex", background: C.panel, border: `1px solid ${C.panelBorder}`, borderRadius: 9, padding: 3, gap: 2 }}>
              {["month", "period"].map(g => (
                <button key={g} onClick={() => setGranularity(g)} style={{ padding: "6px 14px", borderRadius: 7, border: "none", cursor: "pointer", fontSize: 12.5, fontWeight: 500, background: granularity === g ? C.panelBorder : "transparent", color: granularity === g ? C.ink : C.inkDim }}>{s.granToggle[g]}</button>
              ))}
            </div>
          )}
          <div style={{ display: "flex", background: C.panel, border: `1px solid ${C.panelBorder}`, borderRadius: 9, padding: 3, gap: 2 }}>
            {["total", "segment"].map(v => (
              <button key={v} onClick={() => setView(v)} style={{ padding: "6px 14px", borderRadius: 7, border: "none", cursor: "pointer", fontSize: 12.5, fontWeight: 500, background: view === v ? C.accent : "transparent", color: view === v ? "#fff" : C.inkDim }}>{v === "total" ? s.retToggle.total : s.retToggle.bySegment}</button>
            ))}
          </div>
        </div>
      </div>

      {loading && <div style={{ display: "flex", justifyContent: "center", padding: 60 }}><Spinner size={22} /></div>}
      {error && <Panel style={{ color: C.negative, marginTop: 12 }}>{error}</Panel>}

      {!loading && !error && view === "total" && <RetentionHeadline s={s} lang={lang} />}

      {!loading && !error && view === "total" && (
        granularity === "period" ? (
          !hasPeriod ? <EmptyState s={s} /> : (
            <Panel>
              <Grid rows={periodGrid} indexes={periodKeys} keyField="cohort_week"
                labelFor={v => formatWeek(v, lang)} indexLabel=""
                headerFor={k => dateRangeLabel(k.split("|")[0], k.split("|")[1], lang)}
                onCell={(cohort, key) => {
                  const [start, end] = key.split("|");
                  setDrill({ cohortWeek: cohort, period: { start, end } });
                }} s={s} />
              <p style={note}>{s.ret.periodNote}</p>
              <p style={note}>{s.ret.drill.hint}</p>
            </Panel>
          )
        ) : (
          !hasMonthly ? <EmptyState s={s} /> : (
            <Panel>
              <Grid rows={monthly} indexes={MONTH_INDEXES} keyField="cohort_month"
                labelFor={v => formatMonth(v, lang)} indexLabel={s.ret.month}
                onCell={(cohortMonth, index) => {
                  const cell = monthly.find(r => r.cohort_month === cohortMonth)?.cells?.[index];
                  if (!cell?.monthStart) return;
                  setDrill({ month: { cohortMonth, monthStart: cell.monthStart } });
                }} s={s} />
              <p style={note}>{s.ret.monthNote}</p>
              <p style={note}>{s.ret.partialLegend}</p>
              <p style={note}>{s.ret.drill.hint}</p>
            </Panel>
          )
        )
      )}

      {drill && (
        <CohortDrill s={s} lang={lang} cohortWeek={drill.cohortWeek}
          period={drill.period} month={drill.month} onClose={() => setDrill(null)} />
      )}

      {!loading && !error && view === "segment" && (
        <>
          <SectionHeading title={s.retByTierSub} />
          {matureTiers.length === 0 ? (
            <Panel style={{ color: C.inkDim, fontSize: 12.5 }}>{s.ret.noMature}</Panel>
          ) : (
            <Panel style={{ padding: 4, overflow: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
                <thead>
                  <SortHeader columns={TIER_SORT_COLUMNS} sort={tierSort} toggle={tierToggle} s={s}
                    th={{ padding: "11px 16px", textAlign: "left", color: C.inkDim, fontWeight: 500, fontSize: 12 }} />
                </thead>
                <tbody>
                  {tierSorted.map(row => (
                    <tr key={row.tier_name}>
                      <td style={{ padding: "10px 16px", fontWeight: 500 }}>{row.tier_name}</td>
                      <td style={{ padding: "10px 16px", color: C.inkDim }}>{row.players}</td>
                      <td style={{ padding: "10px 16px" }}>
                        <span style={{ display: "flex", alignItems: "center", gap: 10, maxWidth: 320 }}>
                          <span style={{ flex: 1, background: C.inset, borderRadius: 6, height: 8 }}>
                            <span style={{ display: "block", width: `${Number(row.pct) || 0}%`, height: "100%", borderRadius: 6, background: C.accent }} />
                          </span>
                          <strong>{row.pct == null ? "—" : `${Number(row.pct).toFixed(0)}%`}</strong>
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Panel>
          )}
          <p style={note}>{s.ret.tierNote}</p>
        </>
      )}
    </>
  );
}
