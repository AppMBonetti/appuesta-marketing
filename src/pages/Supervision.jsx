import { useEffect, useMemo, useState } from "react";
import { Download } from "lucide-react";
import { supabase } from "../lib/supabaseClient";
import { C, alpha } from "../lib/theme";
import { SectionHeading, Panel, Spinner, EmptyState, fmtDOP } from "../components/ui";
import { downloadCsv } from "../lib/csv";
import { useSortedRows } from "../lib/sortRows";
import { SortHeader } from "../components/SortHeader";
import { fullPlayerId, playerIdHaystack } from "../lib/playerId";
import RestrictButton from "../components/RestrictButton";

/**
 * Supervisión requerida — players losing heavily enough to be worth a call.
 *
 * AGENTEX (GOAT) lost on 15 consecutive betting days in November, DOP
 * 1,146,222, emptied his balance and self-excluded. Every figure needed to see
 * it coming was already in `bets`; nothing on the dashboard put them together,
 * because every other screen asks what a player gave us and none asks what is
 * happening to them.
 *
 * Two axes, and the second is the one that makes the list a worklist rather
 * than a report:
 *
 *  - `severity` is how bad the streak was.
 *  - `window_state` is how long ago it ended. Measured across the book, nobody
 *    whose streak ended in the last 3 days has stopped logging in; between 11
 *    and 21 days, 8 of 22 have. The window to act is the first ten days, so
 *    the page opens on exactly that and everything older is one click away.
 */
const WINDOWS = ["activo", "reciente", "enfriando", "tarde"];
const SEVERITIES = ["critico", "alto", "medio"];

const SEV_COLOR = { critico: C.accent, alto: C.warn, medio: C.inkDim };

const CSV_COLUMNS = [
  { label: "player_id", value: p => fullPlayerId(p.id) },
  { label: "name", value: p => p.name },
  { label: "username", value: p => p.username },
  { label: "email", value: p => p.email },
  { label: "vip_tier", value: p => p.vip_tier },
  { label: "lifecycle", value: p => p.lifecycle },
  { label: "severity", value: p => p.severity },
  { label: "window_state", value: p => p.window_state },
  { label: "worst_day_loss_dop", value: p => p.worst_day_loss },
  { label: "worst_day", value: p => p.worst_day },
  { label: "worst_streak_days", value: p => p.worst_streak_days },
  { label: "worst_streak_loss_per_day_dop", value: p => p.worst_streak_loss_per_day },
  { label: "worst_streak_loss_dop", value: p => p.worst_streak_loss },
  { label: "worst_streak_start", value: p => p.worst_streak_start },
  { label: "worst_streak_end", value: p => p.worst_streak_end },
  { label: "days_since_worst_streak", value: p => p.days_since_worst_streak },
  { label: "loss_7d_dop", value: p => p.loss_7d },
  { label: "loss_30d_dop", value: p => p.loss_30d },
  { label: "total_balance_dop", value: p => p.total_balance },
  { label: "days_since_bet", value: p => p.days_since_bet },
  { label: "days_since_login", value: p => p.days_since_login },
  { label: "left_after_streak", value: p => (p.left_after_streak ? "yes" : "no") },
  { label: "never_withdrew", value: p => (p.never_withdrew ? "yes" : "no") },
  { label: "lifetime_deposits_dop", value: p => p.deposits },
  { label: "lifetime_withdrawals_dop", value: p => p.withdrawals },
  { label: "net_to_house_dop", value: p => p.net_to_house },
];

function normalize(text) {
  return String(text || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

function Badge({ children, color, soft }) {
  return (
    <span style={{
      display: "inline-block", padding: "2px 7px", borderRadius: 5, fontSize: 10.5,
      fontWeight: 600, letterSpacing: 0.2, whiteSpace: "nowrap",
      color: soft ? color : "#fff",
      background: soft ? alpha(color, 0.14) : color,
      border: `1px solid ${alpha(color, soft ? 0.35 : 1)}`,
    }}>{children}</span>
  );
}

/** A streak drawn as days, so 15 reads as a run and not as a number in a cell. */
function StreakBar({ days, max }) {
  const n = Math.min(Number(days) || 0, 20);
  return (
    <span style={{ display: "inline-flex", gap: 1.5, verticalAlign: "middle" }}>
      {Array.from({ length: n }, (_, i) => (
        <span key={i} style={{
          width: 3, height: 11, borderRadius: 1,
          background: alpha(C.accent, 0.35 + Math.min(i / Math.max(max, 1), 1) * 0.6),
        }} />
      ))}
    </span>
  );
}

export default function Supervision({ s, lang }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  const [windowFilter, setWindowFilter] = useState(["activo", "reciente"]);
  const [sevFilter, setSevFilter] = useState(["critico", "alto"]);
  const [query, setQuery] = useState("");

  useEffect(() => {
    let alive = true;
    (async () => {
      const { data, error: err } = await supabase
        .from("player_loss_watch").select("*")
        .order("worst_streak_loss", { ascending: false });
      if (!alive) return;
      if (err) setError(err.message); else setRows(data || []);
    })();
    return () => { alive = false; };
  }, []);

  const t = s.supervision;

  const totals = useMemo(() => {
    if (!rows) return null;
    const act = rows.filter(r => ["activo", "reciente"].includes(r.window_state)
      && ["critico", "alto"].includes(r.severity));
    return {
      act: act.length,
      actLoss: act.reduce((a, r) => a + Number(r.worst_streak_loss || 0), 0),
      actVip: act.filter(r => Number(r.tier_order) >= 4).length,
      cooling: rows.filter(r => r.window_state === "enfriando").length,
      bigDays: rows.filter(r => Number(r.worst_day_loss) >= 100000).length,
      left: rows.filter(r => r.left_after_streak).length,
      leftValue: rows.filter(r => r.left_after_streak)
        .reduce((a, r) => a + Number(r.net_to_house || 0), 0),
      dataThrough: rows[0]?.data_through ?? null,
    };
  }, [rows]);

  const filtered = useMemo(() => {
    if (!rows) return [];
    const q = normalize(query).trim();
    return rows.filter(r =>
      windowFilter.includes(r.window_state)
      && sevFilter.includes(r.severity)
      && (!q || normalize(r.name).includes(q) || normalize(r.username).includes(q)
          || normalize(r.email).includes(q) || playerIdHaystack(r.id).includes(q)));
  }, [rows, windowFilter, sevFilter, query]);

  const SORT_COLUMNS = useMemo(() => [
    { key: "player", kind: "text", align: "left", label: () => t.cols.player, value: r => r.name || r.username },
    { key: "tier", kind: "text", align: "left", label: () => t.cols.tier, value: r => r.vip_tier },
    { key: "streak", align: "left", label: () => t.cols.streak, value: r => r.worst_streak_days },
    { key: "loss", label: () => t.cols.loss, value: r => Number(r.worst_streak_loss) },
    { key: "perDay", label: () => t.cols.perDay, value: r => Number(r.worst_streak_loss_per_day) },
    { key: "worstDay", label: () => t.cols.worstDay, value: r => Number(r.worst_day_loss) },
    { key: "when", align: "left", label: () => t.cols.when, value: r => -Number(r.days_since_event) },
    { key: "balance", label: () => t.cols.balance, value: r => Number(r.total_balance) },
    { key: "login", label: () => t.cols.lastLogin, value: r => -Number(r.days_since_login) },
    { key: "net", label: () => t.cols.netToHouse, value: r => Number(r.net_to_house) },
  ], [t]);

  const { sorted, sort, toggle } = useSortedRows(filtered, SORT_COLUMNS, { key: "loss", dir: "desc" });

  const toggleIn = (list, setList, value) =>
    setList(list.includes(value) ? list.filter(v => v !== value) : [...list, value]);

  if (error) return <Panel><div style={{ color: C.negative, fontSize: 13 }}>{error}</div></Panel>;
  if (!rows) return <Panel><Spinner /></Panel>;

  const chip = (active, color) => ({
    padding: "5px 11px", borderRadius: 7, fontSize: 12, cursor: "pointer",
    border: `1px solid ${active ? alpha(color, 0.5) : C.panelBorder}`,
    background: active ? alpha(color, 0.13) : "transparent",
    color: active ? color : C.inkDim, fontWeight: active ? 600 : 400,
  });

  return (
    <div>
      <SectionHeading title={t.title} subtitle={t.subtitle} />

      {/* The three numbers that decide whether anyone opens this page today. */}
      <Panel style={{ marginBottom: 14 }}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 28 }}>
          <div>
            <div style={{ fontSize: 10.5, color: C.inkDim, letterSpacing: 0.4, textTransform: "uppercase" }}>{t.actNow}</div>
            <div style={{ fontSize: 26, fontWeight: 600, color: C.accent, lineHeight: 1.25 }}>{totals.act}</div>
            <div style={{ fontSize: 11.5, color: C.inkDim }}>
              {t.actNowSub.replace("{vips}", totals.actVip).replace("{loss}", fmtDOP(totals.actLoss))}
            </div>
          </div>
          <div>
            <div style={{ fontSize: 10.5, color: C.inkDim, letterSpacing: 0.4, textTransform: "uppercase" }}>{t.cooling}</div>
            <div style={{ fontSize: 26, fontWeight: 600, color: C.warn, lineHeight: 1.25 }}>{totals.cooling}</div>
            <div style={{ fontSize: 11.5, color: C.inkDim }}>{t.coolingSub}</div>
            <div style={{ fontSize: 11.5, color: C.inkDim, marginTop: 2 }}>
              {t.bigDays.replace("{n}", totals.bigDays)}
            </div>
          </div>
          <div>
            <div style={{ fontSize: 10.5, color: C.inkDim, letterSpacing: 0.4, textTransform: "uppercase" }}>{t.alreadyGone}</div>
            <div style={{ fontSize: 26, fontWeight: 600, color: C.ink, lineHeight: 1.25 }}>{totals.left}</div>
            <div style={{ fontSize: 11.5, color: C.inkDim }}>
              {t.alreadyGoneSub.replace("{value}", fmtDOP(totals.leftValue))}
            </div>
          </div>
        </div>
        <div style={{ marginTop: 12, fontSize: 11.5, color: C.inkDim, lineHeight: 1.6, maxWidth: 940 }}>
          {t.windowNote}
          <br />{t.severityNote}
        </div>
      </Panel>

      <Panel style={{ marginBottom: 14 }}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <span style={{ fontSize: 11.5, color: C.inkFaint, marginRight: 2 }}>{t.whenLabel}</span>
          {WINDOWS.map(w => (
            <button key={w} onClick={() => toggleIn(windowFilter, setWindowFilter, w)}
              style={chip(windowFilter.includes(w), w === "activo" || w === "reciente" ? C.accent : C.inkDim)}>
              {t.windows[w]}
              <span style={{ marginLeft: 6, opacity: 0.75 }}>{rows.filter(r => r.window_state === w).length}</span>
            </button>
          ))}
          <span style={{ width: 10 }} />
          <span style={{ fontSize: 11.5, color: C.inkFaint, marginRight: 2 }}>{t.sevLabel}</span>
          {SEVERITIES.map(sv => (
            <button key={sv} onClick={() => toggleIn(sevFilter, setSevFilter, sv)}
              style={chip(sevFilter.includes(sv), SEV_COLOR[sv])}>
              {t.severities[sv]}
              <span style={{ marginLeft: 6, opacity: 0.75 }}>{rows.filter(r => r.severity === sv).length}</span>
            </button>
          ))}
          <div style={{ marginLeft: "auto", display: "flex", gap: 8, alignItems: "center" }}>
            <input value={query} onChange={e => setQuery(e.target.value)} placeholder={t.search}
              style={{ background: C.field, color: C.ink, border: `1px solid ${C.panelBorder}`,
                       padding: "6px 10px", fontSize: 12.5, borderRadius: 7, minWidth: 180 }} />
            <button onClick={() => downloadCsv(`supervision-${totals.dataThrough || "hoy"}.csv`, CSV_COLUMNS, sorted)}
              style={{ ...chip(false, C.inkDim), display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Download size={13} />{t.export}
            </button>
          </div>
        </div>
      </Panel>

      <Panel>
        {sorted.length === 0
          ? <EmptyState s={s} />
          : (
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 940 }}>
                <thead>
                  <SortHeader columns={SORT_COLUMNS} sort={sort} toggle={toggle} s={s} lang={lang}
                    th={{ padding: "9px 10px", fontSize: 11.5, color: C.inkDim, fontWeight: 500,
                          whiteSpace: "nowrap", textAlign: "right" }} trailing={1} />
                </thead>
                <tbody>
                  {sorted.map(r => (
                    <tr key={r.id} style={{ borderTop: `1px solid ${C.panelBorder}` }}>
                      <td style={{ padding: "9px 10px", fontSize: 12.5, textAlign: "left" }}>
                        <div style={{ color: C.ink, display: "flex", gap: 6, alignItems: "center" }}>
                          {r.name || r.username}
                          <Badge soft color={SEV_COLOR[r.severity]}>{t.severities[r.severity]}</Badge>
                          {r.left_after_streak && <Badge soft color={C.inkDim}>{t.gone}</Badge>}
                          {r.restricted && <Badge soft color={C.negative}>{t.restricted}</Badge>}
                        </div>
                        <div style={{ color: C.inkFaint, fontSize: 11 }}>{fullPlayerId(r.id)} · {r.lifecycle}</div>
                      </td>
                      <td style={{ padding: "9px 10px", fontSize: 12.5, color: C.inkDim, textAlign: "left" }}>{r.vip_tier}</td>
                      <td style={{ padding: "9px 10px", fontSize: 12.5, color: C.ink, whiteSpace: "nowrap", textAlign: "left" }}>
                        <StreakBar days={r.worst_streak_days} max={r.worst_streak_days} />
                        <span style={{ marginLeft: 7, fontVariantNumeric: "tabular-nums" }}>
                          {t.daysN.replace("{n}", r.worst_streak_days)}
                        </span>
                        {r.worst_streak_span_days > r.worst_streak_days && (
                          <div style={{ fontSize: 10.5, color: C.inkFaint }}>
                            {t.inSpan.replace("{n}", r.worst_streak_span_days)}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: "9px 10px", fontSize: 12.5, textAlign: "right", color: C.accent, fontVariantNumeric: "tabular-nums" }}>
                        {fmtDOP(r.worst_streak_loss)}
                      </td>
                      <td style={{ padding: "9px 10px", fontSize: 12.5, textAlign: "right", color: C.inkDim, fontVariantNumeric: "tabular-nums" }}>
                        {r.worst_streak_loss_per_day == null ? "—" : fmtDOP(r.worst_streak_loss_per_day)}
                      </td>
                      <td style={{ padding: "9px 10px", fontSize: 12.5, textAlign: "right", fontVariantNumeric: "tabular-nums",
                                   color: Number(r.worst_day_loss) >= 100000 ? C.accent : C.inkDim,
                                   fontWeight: Number(r.worst_day_loss) >= 100000 ? 600 : 400 }}>
                        {Number(r.worst_day_loss) > 0 ? fmtDOP(r.worst_day_loss) : "—"}
                        {r.worst_day && (
                          <div style={{ fontSize: 10.5, color: C.inkFaint }}>
                            {t.daysAgo.replace("{n}", r.days_since_worst_day)}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: "9px 10px", fontSize: 12.5, whiteSpace: "nowrap", textAlign: "left" }}>
                        <Badge soft color={["activo", "reciente"].includes(r.window_state) ? C.accent : C.inkDim}>
                          {t.windows[r.window_state]}
                        </Badge>
                        <div style={{ fontSize: 10.5, color: C.inkFaint, marginTop: 2 }}>
                          {t.daysAgo.replace("{n}", r.days_since_worst_streak)} · {r.worst_streak_end}
                        </div>
                      </td>
                      <td style={{ padding: "9px 10px", fontSize: 12.5, textAlign: "right", fontVariantNumeric: "tabular-nums",
                                   color: r.tapped_out ? C.accent : C.ink }}>
                        {fmtDOP(r.total_balance)}
                        {r.tapped_out && <div style={{ fontSize: 10.5, color: C.accent }}>{t.tappedOut}</div>}
                      </td>
                      <td style={{ padding: "9px 10px", fontSize: 12.5, textAlign: "right", color: C.inkDim, fontVariantNumeric: "tabular-nums" }}>
                        {t.daysN.replace("{n}", r.days_since_login ?? "—")}
                      </td>
                      <td style={{ padding: "9px 10px", fontSize: 12.5, textAlign: "right", fontVariantNumeric: "tabular-nums",
                                   color: Number(r.net_to_house) > 0 ? C.ink : C.negative }}>
                        {fmtDOP(r.net_to_house)}
                        {r.never_withdrew && <div style={{ fontSize: 10.5, color: C.inkFaint }}>{t.neverWithdrew}</div>}
                      </td>
                      <td style={{ padding: "9px 10px", textAlign: "right" }}>
                        <RestrictButton player={r} s={s} lang={lang} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </Panel>

      <div style={{ marginTop: 10, fontSize: 11, color: C.inkFaint, lineHeight: 1.6, maxWidth: 940 }}>
        {t.footnoteBets}
        <br />{t.footnoteDeposits}
        {totals.dataThrough && <><br />{t.footnoteThrough.replace("{d}", totals.dataThrough)}</>}
      </div>
    </div>
  );
}
