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

// Two scales, because the two columns answer different questions and sharing
// one palette made them read as the same axis.
//
// `severity` is intensity: the house red, then orange, then gold. Nothing in
// it is grey — a "medio" row is a smaller problem, not an absent one.
const SEV_COLOR = { critico: "#E4022B", alto: "#F2994A", medio: "#C9A227" };

// `window_state` is temperature, and it is literal: hot red while it is
// happening, orange days after, BLUE once it is cooling, slate once it is
// over. Grey for "enfriándose" read as "no data" rather than "cooling down".
// Silence: green while they are still playing, through amber as they go quiet,
// to slate once they have stopped. Green on this page means "not your problem
// today", which is the opposite of every other colour here on purpose.
const SIL_COLOR = { jugando: "#3ECB9E", dudando: "#C9A227", silencio: "#F2994A", perdido: "#7A8696" };

const WIN_COLOR = { activo: "#E4022B", reciente: "#F2994A", enfriando: "#4E8FD4", tarde: "#7A8696" };

const CSV_COLUMNS = [
  { label: "priority", value: p => p.priority },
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
  { label: "silence_state", value: p => p.silence_state },
  { label: "last_deposit_date", value: p => p.last_deposit_date },
  { label: "days_since_deposit", value: p => p.days_since_deposit },
  { label: "last_withdrawal_date", value: p => p.last_withdrawal_date },
  { label: "days_since_withdrawal", value: p => p.days_since_withdrawal },
  { label: "last_event", value: p => p.last_event },
  { label: "days_since_event", value: p => p.days_since_event },
  { label: "net_since_event_dop", value: p => p.net_since_event },
  { label: "recovered_amount_dop", value: p => p.recovered_amount },
  { label: "net_up_30d", value: p => (p.net_up_30d ? "yes" : "no") },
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
      background: soft ? alpha(color, 14) : color,
      border: `1px solid ${alpha(color, soft ? 38 : 100)}`,
    }}>{children}</span>
  );
}

/** A streak drawn as days, so 15 reads as a run and not as a number in a cell. */
function StreakBar({ days, max, color = "#E4022B" }) {
  const n = Math.min(Number(days) || 0, 20);
  return (
    <span style={{ display: "inline-flex", gap: 1.5, verticalAlign: "middle" }}>
      {Array.from({ length: n }, (_, i) => (
        <span key={i} style={{
          width: 3.5, height: 12, borderRadius: 1.5,
          background: alpha(color, 55 + Math.min(i / Math.max(max, 1), 1) * 45),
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
        .order("priority", { ascending: false });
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

  // Display-only, so the clock is the right thing to read here: the question
  // is how old this screen is *right now*. Nothing stored or ranked uses it.
  const daysStale = useMemo(() => {
    if (!totals?.dataThrough) return 0;
    const cut = new Date(`${totals.dataThrough}T12:00:00Z`);
    return Math.max(0, Math.round((Date.now() - cut.getTime()) / 86400000));
  }, [totals]);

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
    { key: "priority", align: "left", label: () => t.cols.priority, value: r => Number(r.priority) },
    { key: "player", kind: "text", align: "left", label: () => t.cols.player, value: r => r.name || r.username },
    { key: "tier", kind: "text", align: "left", label: () => t.cols.tier, value: r => r.vip_tier },
    { key: "streak", align: "left", label: () => t.cols.streak, value: r => r.worst_streak_days },
    { key: "loss", label: () => t.cols.loss, value: r => Number(r.worst_streak_loss) },
    { key: "when", align: "left", label: () => t.cols.when, value: r => -Number(r.days_since_event) },
    { key: "money", align: "left", label: () => t.cols.money, value: r => -Number(r.days_since_login) },
    { key: "net", label: () => t.cols.netToHouse, value: r => Number(r.net_to_house) },
  ], [t]);

  const { sorted, sort, toggle } = useSortedRows(filtered, SORT_COLUMNS, { key: "priority", dir: "desc" });

  const toggleIn = (list, setList, value) =>
    setList(list.includes(value) ? list.filter(v => v !== value) : [...list, value]);

  if (error) return <Panel><div style={{ color: C.negative, fontSize: 13 }}>{error}</div></Panel>;
  if (!rows) return <Panel><Spinner /></Panel>;

  const chip = (active, color) => ({
    padding: "5px 11px", borderRadius: 7, fontSize: 12, cursor: "pointer",
    border: `1px solid ${active ? alpha(color, 55) : C.panelBorder}`,
    background: active ? alpha(color, 14) : "transparent",
    color: active ? color : C.inkDim, fontWeight: active ? 600 : 400,
  });

  return (
    <div>
      <SectionHeading title={t.title} subtitle={t.subtitle} />

      {/* EVERY figure on this page is anchored to `data_through`, never to the
          clock, so the list does not drift between imports — that part was
          already right. What was missing is that the reader cannot tell. The
          reports land Mondays, so by Friday this screen is four days behind
          and a player can have deposited, played and withdrawn in the gap
          without anything here moving. A footnote is invisible to exactly the
          person about to call somebody, so it is a banner. */}
      {totals.dataThrough && (
        <div style={{
          marginBottom: 14, padding: "10px 14px", borderRadius: 10,
          border: `1px solid ${alpha(daysStale >= 3 ? C.warn : C.inkFaint, 38)}`,
          background: alpha(daysStale >= 3 ? C.warn : C.inkFaint, 10),
          fontSize: 12.5, color: C.ink, lineHeight: 1.55,
        }}>
          <strong>{t.asOf.replace("{d}", totals.dataThrough)}</strong>
          {daysStale > 0 && <> · {t.staleDays.replace("{n}", daysStale)}</>}
          <div style={{ color: C.inkDim, fontSize: 11.5, marginTop: 2 }}>{t.staleNote}</div>
        </div>
      )}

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
          <br />{t.priorityNote}
          <br />{t.recoveryNote}
        </div>
      </Panel>

      <Panel style={{ marginBottom: 14 }}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <span style={{ fontSize: 11.5, color: C.inkFaint, marginRight: 2 }}>{t.whenLabel}</span>
          {WINDOWS.map(w => (
            <button key={w} onClick={() => toggleIn(windowFilter, setWindowFilter, w)}
              style={{ ...chip(windowFilter.includes(w), WIN_COLOR[w]),
                       display: "inline-flex", alignItems: "center", gap: 6 }}>
              <span style={{ width: 7, height: 7, borderRadius: 4, background: WIN_COLOR[w],
                             opacity: windowFilter.includes(w) ? 1 : 0.65, flexShrink: 0 }} />
              {t.windows[w]}
              <span style={{ marginLeft: 6, opacity: 0.75 }}>{rows.filter(r => r.window_state === w).length}</span>
            </button>
          ))}
          <span style={{ width: 10 }} />
          <span style={{ fontSize: 11.5, color: C.inkFaint, marginRight: 2 }}>{t.sevLabel}</span>
          {SEVERITIES.map(sv => (
            <button key={sv} onClick={() => toggleIn(sevFilter, setSevFilter, sv)}
              style={{ ...chip(sevFilter.includes(sv), SEV_COLOR[sv]),
                       display: "inline-flex", alignItems: "center", gap: 6 }}>
              <span style={{ width: 7, height: 7, borderRadius: 4, background: SEV_COLOR[sv],
                             opacity: sevFilter.includes(sv) ? 1 : 0.65, flexShrink: 0 }} />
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
              <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 1100 }}>
                <thead>
                  <SortHeader columns={SORT_COLUMNS} sort={sort} toggle={toggle} s={s} lang={lang}
                    th={{ padding: "9px 10px", fontSize: 11.5, color: C.inkDim, fontWeight: 500,
                          whiteSpace: "nowrap", textAlign: "right" }} trailing={1} />
                </thead>
                <tbody>
                  {sorted.map(r => (
                    <tr key={r.id} style={{ borderTop: `1px solid ${C.panelBorder}` }}>
                      <td style={{ padding: "9px 6px 9px 10px", textAlign: "left", verticalAlign: "top" }}>
                        {/* severity x recency x how big the player is. A Leyenda
                            who has deposited a million outranks a Campeón with
                            the same streak, which is the whole point. */}
                        <span style={{
                          display: "inline-block", minWidth: 34, textAlign: "center",
                          padding: "3px 6px", borderRadius: 6, fontSize: 11.5, fontWeight: 600,
                          fontVariantNumeric: "tabular-nums",
                          color: SEV_COLOR[r.severity],
                          background: alpha(SEV_COLOR[r.severity], 14),
                          border: `1px solid ${alpha(SEV_COLOR[r.severity], 34)}`,
                        }}>{Number(r.priority).toFixed(1)}</span>
                      </td>
                      <td style={{ padding: "9px 10px", fontSize: 12.5, textAlign: "left" }}>
                        <div style={{ color: C.ink, display: "flex", gap: 6, alignItems: "center" }}>
                          {r.name || r.username}
                          <Badge soft color={SEV_COLOR[r.severity]}>{t.severities[r.severity]}</Badge>
                          {r.net_up_30d && <Badge soft color={C.positive}>{t.netUp}</Badge>}
                          {r.left_after_streak && <Badge soft color={C.inkDim}>{t.gone}</Badge>}
                          {r.restricted && <Badge soft color={C.negative}>{t.restricted}</Badge>}
                        </div>
                        <div style={{ color: C.inkFaint, fontSize: 11 }}>{fullPlayerId(r.id)} · {r.lifecycle}</div>
                      </td>
                      <td style={{ padding: "9px 10px", fontSize: 12.5, color: C.inkDim, textAlign: "left" }}>{r.vip_tier}</td>
                      <td style={{ padding: "9px 10px", fontSize: 12.5, color: C.ink, whiteSpace: "nowrap", textAlign: "left" }}>
                        <StreakBar days={r.worst_streak_days} max={r.worst_streak_days} color={SEV_COLOR[r.severity]} />
                        <span style={{ marginLeft: 7, fontVariantNumeric: "tabular-nums" }}>
                          {t.losingDays.replace("{n}", r.worst_streak_days)}
                        </span>
                        {/* "15 d" on its own read as "15 days since something".
                            It is 15 days ON WHICH HE BET AND LOST, between two
                            dates, and both halves have to be on screen. */}
                        <div style={{ fontSize: 10.5, color: C.inkFaint }}>
                          {r.worst_streak_start} → {r.worst_streak_end}
                          {r.worst_streak_span_days > r.worst_streak_days
                            && ` · ${t.inSpan.replace("{n}", r.worst_streak_span_days)}`}
                        </div>
                        {r.worst_streak_loss_per_day != null && (
                          <div style={{ fontSize: 10.5, color: C.inkFaint }}>
                            {fmtDOP(r.worst_streak_loss_per_day)}{t.perDaySuffix}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: "9px 10px", fontSize: 12.5, textAlign: "right", color: C.accent,
                                   fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", minWidth: 150 }}>
                        {fmtDOP(r.worst_streak_loss)}
                        {Number(r.worst_day_loss) > 0 && (
                          <div style={{ fontSize: 10.5, fontWeight: 400,
                                        color: Number(r.worst_day_loss) >= 100000 ? C.accent : C.inkFaint }}>
                            {t.worstDayInline
                              .replace("{amount}", fmtDOP(r.worst_day_loss))
                              .replace("{n}", r.days_since_worst_day)}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: "9px 10px", fontSize: 12.5, whiteSpace: "nowrap", textAlign: "left" }}>
                        <Badge soft color={WIN_COLOR[r.window_state] || C.inkDim}>
                          {t.windows[r.window_state]}
                        </Badge>
                        <div style={{ fontSize: 10.5, color: C.inkFaint, marginTop: 2 }}>
                          {t.daysAgo.replace("{n}", r.days_since_event)} · {r.last_event}
                        </div>
                        {/* What happened AFTER the loss. Without it a player who
                            lost 186,850 and then won it back still read as a
                            crisis. */}
                        {Number(r.recovered_amount) > 0 && (
                          <div style={{ fontSize: 10.5, color: C.positive, marginTop: 1 }}>
                            {t.recovered
                              .replace("{amount}", fmtDOP(r.recovered_amount))
                              .replace("{pct}", Math.round(Number(r.recovered_share) * 100))}
                          </div>
                        )}
                      </td>
                      {/* Losing is only half the story: a player still putting
                          money in is not leaving, whatever his streak. El Pibe
                          deposited, withdrew and played two days before the
                          cut-off and outranked a player who had been silent for
                          five. The dates are what tell them apart. */}
                      <td style={{ padding: "9px 10px", fontSize: 12, textAlign: "left", whiteSpace: "nowrap" }}>
                        <Badge soft color={SIL_COLOR[r.silence_state]}>{t.silence[r.silence_state]}</Badge>
                        <div style={{ fontSize: 10.5, color: C.inkFaint, marginTop: 2 }}>
                          {t.lastDep}: {r.last_deposit_date
                            ? `${r.last_deposit_date} · ${t.daysAgo.replace("{n}", r.days_since_deposit)}`
                            : t.never}
                        </div>
                        <div style={{ fontSize: 10.5, color: C.inkFaint }}>
                          {t.lastWd}: {r.last_withdrawal_date
                            ? `${r.last_withdrawal_date} · ${t.daysAgo.replace("{n}", r.days_since_withdrawal)}`
                            : t.never}
                        </div>
                        <div style={{ fontSize: 10.5, marginTop: 1,
                                      color: r.tapped_out ? C.accent : C.inkDim }}>
                          {t.cols.balance}: {fmtDOP(r.total_balance)}
                          {r.tapped_out && ` · ${t.tappedOut}`}
                        </div>
                      </td>
                      <td style={{ padding: "9px 10px", fontSize: 12.5, textAlign: "right", fontVariantNumeric: "tabular-nums",
                                   color: Number(r.net_to_house) > 0 ? C.ink : C.negative }}>
                        {fmtDOP(r.net_to_house)}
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
        <br />{t.footnoteAnchor}
      </div>
    </div>
  );
}
