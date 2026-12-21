import { useEffect, useState } from "react";
import { X, Download } from "lucide-react";
import { supabase } from "../lib/supabaseClient";
import { fullPlayerId } from "../lib/playerId";
import { C, alpha } from "../lib/theme";
import { formatMonth } from "../lib/period";
import { downloadCsv } from "../lib/csv";
import { Spinner, fmtDOP } from "./ui";
import { useSortedRows } from "../lib/sortRows";
import { SortHeader } from "./SortHeader";

/**
 * The players behind the `reactivados` count.
 *
 * A win-back campaign is the only lever that moves that column, and a count
 * nobody can open is a count nobody acts on. "How long were they away" sits
 * beside the name because it decides the message: somebody back after one
 * quiet month is a different conversation from somebody back after three.
 */
const CSV_COLUMNS = [
  { label: "player_id", value: p => fullPlayerId(p.id) },
  { label: "username", value: p => p.username },
  { label: "email", value: p => p.email },
  { label: "vip_tier", value: p => p.vip_tier },
  { label: "lifecycle", value: p => p.lifecycle },
  { label: "restricted", value: p => (p.restricted ? "yes" : "no") },
  { label: "last_active_month", value: p => p.last_active_month },
  { label: "months_away", value: p => p.months_away },
  { label: "deposited_in_month_dop", value: p => p.deposited_in_month },
  { label: "deposits_in_month", value: p => p.deposits_in_month },
  { label: "first_deposit_date", value: p => p.first_deposit_date },
  { label: "lifetime_deposits_dop", value: p => p.lifetime_deposits },
  { label: "lifetime_deposit_count", value: p => p.lifetime_deposit_count },
  { label: "ggr_dop", value: p => p.ggr },
  { label: "total_balance_dop", value: p => p.total_balance },
  { label: "last_login", value: p => p.last_login_at },
  { label: "days_since_login", value: p => p.days_since_login },
];

export default function ReactivatedDrill({ month, onClose, s, lang }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  const t = s.retHead.drill;

  useEffect(() => {
    if (!month) return undefined;
    let alive = true;
    setRows(null);
    (async () => {
      const { data, error: err } = await supabase.rpc("reactivated_players", { p_month: month });
      if (!alive) return;
      if (err) setError(err.message); else setRows(data || []);
    })();
    return () => { alive = false; };
  }, [month]);

  const SORT_COLUMNS = [
    { key: "player", kind: "text", align: "left", label: () => t.cols.player,
      value: p => p.username || p.name || fullPlayerId(p.id) },
    { key: "tier", kind: "text", align: "left", label: () => t.cols.tier, value: p => p.vip_tier },
    { key: "away", label: () => t.cols.away, value: p => p.months_away },
    { key: "amount", label: () => t.cols.amount, value: p => Number(p.deposited_in_month) },
    { key: "times", label: () => t.cols.times, value: p => Number(p.deposits_in_month) },
    { key: "lifetime", label: () => t.cols.lifetime, value: p => Number(p.lifetime_deposits) },
    { key: "balance", label: () => t.cols.balance, value: p => Number(p.total_balance) },
    { key: "login", kind: "date", label: () => t.cols.lastLogin, value: p => p.last_login_at },
  ];
  const { sorted, sort, toggle } = useSortedRows(rows || [], SORT_COLUMNS,
    { key: "amount", dir: "desc" });

  if (!month) return null;
  const td = { padding: "8px 10px", fontSize: 12.5, textAlign: "right", fontVariantNumeric: "tabular-nums" };

  return (
    <div onClick={onClose}
      style={{ position: "fixed", inset: 0, background: C.overlay, zIndex: 50, display: "flex",
               alignItems: "center", justifyContent: "center", padding: 24 }}>
      <div onClick={e => e.stopPropagation()}
        style={{ background: C.panel, border: `1px solid ${C.panelBorder}`, borderRadius: 14,
                 width: "min(1120px, 100%)", maxHeight: "86vh", display: "flex",
                 flexDirection: "column", overflow: "hidden" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12,
                      padding: "16px 18px", borderBottom: `1px solid ${C.panelBorder}` }}>
          <div>
            <div style={{ fontSize: 14.5, fontWeight: 600 }}>
              {t.title.replace("{month}", formatMonth(month, lang))}
            </div>
            <div style={{ fontSize: 12, color: C.inkDim, marginTop: 2 }}>{t.sub}</div>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            {rows?.length > 0 && (
              <button onClick={() => downloadCsv(`reactivados-${month}.csv`, CSV_COLUMNS, sorted)}
                style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "6px 11px",
                         borderRadius: 8, cursor: "pointer", background: "transparent",
                         border: `1px solid ${C.panelBorder}`, color: C.inkDim, fontSize: 12 }}>
                <Download size={13} />{t.export}
              </button>
            )}
            <button onClick={onClose}
              style={{ background: "transparent", border: "none", cursor: "pointer", color: C.inkDim, padding: 4 }}>
              <X size={18} />
            </button>
          </div>
        </div>

        <div style={{ overflow: "auto", padding: "4px 6px 10px" }}>
          {error ? <div style={{ padding: 18, color: C.negative, fontSize: 13 }}>{error}</div>
            : !rows ? <div style={{ padding: 24 }}><Spinner /></div>
            : rows.length === 0 ? <div style={{ padding: 18, color: C.inkDim, fontSize: 13 }}>{t.none}</div>
            : (
              <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 940 }}>
                <thead>
                  <SortHeader columns={SORT_COLUMNS} sort={sort} toggle={toggle} s={s} lang={lang}
                    th={{ padding: "9px 10px", fontSize: 11.5, color: C.inkDim, fontWeight: 500,
                          whiteSpace: "nowrap", textAlign: "right" }} />
                </thead>
                <tbody>
                  {sorted.map(p => (
                    <tr key={p.id} style={{ borderTop: `1px solid ${C.panelBorder}` }}>
                      <td style={{ padding: "8px 10px", fontSize: 12.5, textAlign: "left" }}>
                        <div style={{ color: C.ink, display: "flex", gap: 6, alignItems: "center" }}>
                          {p.username || p.name}
                          {p.restricted && (
                            <span style={{ fontSize: 10, fontWeight: 600, padding: "2px 6px", borderRadius: 5,
                                           color: C.negative, background: alpha(C.negative, 14),
                                           border: `1px solid ${alpha(C.negative, 38)}` }}>
                              {t.restricted}
                            </span>
                          )}
                        </div>
                        <div style={{ color: C.inkFaint, fontSize: 11 }}>
                          {fullPlayerId(p.id)} · {p.lifecycle}
                        </div>
                      </td>
                      <td style={{ padding: "8px 10px", fontSize: 12.5, textAlign: "left", color: C.inkDim }}>
                        {p.vip_tier}
                      </td>
                      {/* The gap decides the message, so it leads rather than
                          hiding inside a date. */}
                      <td style={{ ...td, color: Number(p.months_away) >= 3 ? C.warn : C.ink }}>
                        {t.monthsAway.replace("{n}", p.months_away)}
                        <div style={{ fontSize: 10.5, color: C.inkFaint }}>
                          {t.lastSeen.replace("{month}", formatMonth(p.last_active_month, lang))}
                        </div>
                      </td>
                      <td style={{ ...td, color: C.positive, fontWeight: 600 }}>
                        {fmtDOP(p.deposited_in_month)}
                      </td>
                      <td style={{ ...td, color: C.inkDim }}>{p.deposits_in_month}</td>
                      <td style={{ ...td, color: C.inkDim }}>{fmtDOP(p.lifetime_deposits)}</td>
                      <td style={{ ...td, color: C.inkDim }}>{fmtDOP(p.total_balance)}</td>
                      <td style={{ ...td, color: C.inkDim }}>
                        {p.days_since_login == null ? "—" : t.daysAgo.replace("{n}", p.days_since_login)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
        </div>
      </div>
    </div>
  );
}
