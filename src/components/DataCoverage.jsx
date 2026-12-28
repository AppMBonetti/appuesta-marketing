import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, CalendarClock, Clock } from "lucide-react";
import { supabase } from "../lib/supabaseClient";
import { C, alpha } from "../lib/theme";
import { SectionHeading, Panel, Spinner, fmtDOP } from "./ui";
import { useSortedRows } from "../lib/sortRows";
import { SortHeader } from "./SortHeader";

/**
 * Altenar exports are bounded by whatever date range the person running them
 * picked, so a day nobody exported looks identical to a day with no betting.
 * Neither gap is recoverable after the fact, so both are surfaced here rather
 * than left to be discovered in a wrong revenue figure weeks later.
 *
 * Futures stay Open for months by design, so only bets whose event has already
 * been played count as a missing settlement.
 *
 * A day after the export's last day is NOT a gap. The Altenar export lands on
 * Mondays and Thursdays and covers up to the day before, so the days between
 * the cut-off and today used to come out red every single day — today among
 * them, which cannot be exported by definition. A warning that is lit every
 * day stops being read, so the two are now separate: `missing` is a day with
 * no bets inside what the export covers, `pending` is one after it.
 */
// Sorting by stake or potential payout is how you find the settlement worth
// chasing first, which is the point of this list.
const STALE_SORT_COLUMNS = [
  { key: "player", kind: "text", label: s => s.playerCol, value: b => b.player_username || b.external_user_id },
  { key: "day", kind: "date", label: s => s.coverage.dayCol, value: b => b.event_date || b.bet_date },
  { key: "stake", label: s => s.coverage.stakeCol, value: b => b.stake },
  { key: "potential", label: s => s.coverage.potentialCol, value: b => b.potential_payout },
  { key: "daysOpen", label: s => s.coverage.openDays, value: b => b.days_since_event },
];

// `version` is bumped by the Imports screen after every successful import.
// Without it this panel kept the answer it fetched when the page loaded, so
// importing a file and then reading "8 days with no data" right above a
// history that already listed that import was the normal outcome.
export default function DataCoverage({ s, lang, version = 0 }) {
  const [loading, setLoading] = useState(true);
  const [missing, setMissing] = useState([]);
  const [pending, setPending] = useState([]);
  const [stale, setStale] = useState([]);

  useEffect(() => {
    let active = true;
    (async () => {
      const [coverageRes, pendingRes, staleRes] = await Promise.all([
        supabase.from("bet_coverage").select("*").eq("missing", true).order("day"),
        supabase.from("bet_coverage").select("*").eq("pending", true).order("day"),
        supabase.from("stale_open_bets").select("*").limit(25),
      ]);
      if (!active) return;
      setMissing(coverageRes.data || []);
      setPending(pendingRes.data || []);
      setStale(staleRes.data || []);
      setLoading(false);
    })();
    return () => { active = false; };
  }, [version]);

  const { sorted: staleSorted, sort: staleSort, toggle: staleToggle } =
    useSortedRows(stale, STALE_SORT_COLUMNS);

  if (loading) return <div style={{ display: "flex", justifyContent: "center", padding: 30 }}><Spinner size={20} /></div>;

  const staleTotal = stale.reduce((sum, b) => sum + (Number(b.potential_payout) || 0), 0);
  // Every row of the view carries it, so either list can name the cut-off.
  const coveredTo = missing[0]?.covered_to ?? pending[0]?.covered_to ?? null;
  // One day is the normal state between imports, so "1 días" would be the
  // most-read string on this panel.
  const plural = (n, one, many) => (n === 1 ? one : many);
  const noteStyle = { fontSize: 11.5, color: C.inkFaint, margin: "8px 0 0", lineHeight: 1.6, maxWidth: 760 };

  return (
    <>
      <SectionHeading title={s.coverage.title} subtitle={s.coverage.sub} />

      {missing.length === 0 ? (
        <Panel style={{ marginBottom: 20, padding: "12px 16px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, color: C.positive }}>
            <CheckCircle2 size={14} /> {s.coverage.allCovered}
          </div>
          {coveredTo && (
            <div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 6 }}>
              {s.coverage.coveredTo.replace("{d}", coveredTo)}
            </div>
          )}
        </Panel>
      ) : (
        <Panel style={{ marginBottom: 20, borderColor: `${alpha(C.negative, 25)}` }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, color: C.negative, fontSize: 13, fontWeight: 600, marginBottom: 10 }}>
            <AlertTriangle size={15} /> {missing.length}{" "}
            {plural(missing.length, s.coverage.missingDay, s.coverage.missingDays)}
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {missing.map(d => (
              <span key={d.day} style={{ background: C.dangerSoft, border: `1px solid ${alpha(C.negative, 25)}`, color: C.negative, borderRadius: 7, padding: "4px 9px", fontSize: 12, fontVariantNumeric: "tabular-nums" }}>
                {d.day}
              </span>
            ))}
          </div>
          <p style={noteStyle}>{s.coverage.missingHint}</p>
        </Panel>
      )}

      {/* Expected, not wrong, so it is a quiet line and never red. */}
      {pending.length > 0 && coveredTo && (
        <Panel style={{ marginBottom: 20, padding: "10px 16px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, color: C.inkDim }}>
            <Clock size={14} /> {pending.length}{" "}
            {plural(pending.length, s.coverage.pendingDay, s.coverage.pendingDays)}
          </div>
          <p style={{ ...noteStyle, marginTop: 5 }}>
            {s.coverage.pendingHint.replace("{d}", coveredTo)}
          </p>
        </Panel>
      )}

      <SectionHeading title={s.coverage.staleTitle} />
      {stale.length === 0 ? (
        <Panel style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, color: C.positive, marginBottom: 24, padding: "12px 16px" }}>
          <CheckCircle2 size={14} /> {s.coverage.staleNone}
        </Panel>
      ) : (
        <Panel style={{ marginBottom: 24, borderColor: `${alpha(C.negative, 25)}` }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, color: C.negative, fontSize: 13, fontWeight: 600, marginBottom: 10 }}>
            <CalendarClock size={15} /> {stale.length} · {fmtDOP(staleTotal)} {s.coverage.potentialCol.toLowerCase()}
          </div>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5 }}>
            <thead>
              <SortHeader columns={STALE_SORT_COLUMNS} sort={staleSort} toggle={staleToggle} s={s}
                th={{ padding: "8px 12px", textAlign: "left", color: C.inkDim, fontWeight: 500, fontSize: 11.5 }} />
            </thead>
            <tbody>
              {staleSorted.map(b => (
                <tr key={b.bet_id}>
                  <td style={{ padding: "7px 12px" }}>{b.player_username || b.external_user_id || "—"}</td>
                  <td style={{ padding: "7px 12px", color: C.inkDim }}>{String(b.event_date || b.bet_date).slice(0, 10)}</td>
                  <td style={{ padding: "7px 12px" }}>{fmtDOP(b.stake)}</td>
                  <td style={{ padding: "7px 12px" }}>{fmtDOP(b.potential_payout)}</td>
                  <td style={{ padding: "7px 12px", color: C.negative }}>{b.days_since_event} {s.coverage.openDays}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p style={noteStyle}>{s.coverage.staleHint}</p>
        </Panel>
      )}
    </>
  );
}
