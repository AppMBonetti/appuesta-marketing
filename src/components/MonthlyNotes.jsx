import { useCallback, useEffect, useState } from "react";
import { Plus, Trash2, Pencil, Check, X, Sparkles } from "lucide-react";
import { supabase } from "../lib/supabaseClient";
import { useAuth } from "../lib/AuthContext";
import { C, alpha } from "../lib/theme";
import { titleMonth } from "./MonthlyRecap";
import { Panel, SectionHeading, Spinner } from "./ui";

/**
 * What happened this month, in words, kept beside the figures.
 *
 * The grid above says GGR rose 42%. It cannot say that the rise came from 55
 * players, that one of them has since been restricted, or that the bonus budget
 * moved from acquisition to retention. That is the sentence somebody has to
 * write, and it exists nowhere else — which makes these notes the same kind of
 * thing `player_notes` is, with the same defaults: the byline is stamped from
 * the JWT by a trigger, and you may edit your own or, as an admin, anyone's.
 *
 * Two kinds, kept apart on purpose:
 *
 *   `ai`   written at month close, reading the figures. It is an observation,
 *          never a decision, and it is badged so nobody mistakes it for one.
 *   `team` somebody typing. Decisions, context, what was tried.
 *
 * Nothing here writes itself. An `ai` note arrives when the month is closed and
 * the numbers are gone through; the screen does not generate them.
 */
export default function MonthlyNotes({ s, lang, months, month, setMonth }) {
  const { member } = useAuth();
  const [notes, setNotes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [draft, setDraft] = useState("");
  const [adding, setAdding] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [editDraft, setEditDraft] = useState("");

  const isAdmin = member?.role === "admin";
  const mine = row => isAdmin || (member?.email && row.created_by === member.email);

  const load = useCallback(async () => {
    if (!month) return;
    setLoading(true);
    const { data, error: err } = await supabase
      .from("monthly_notes").select("*").eq("month_start", month)
      .order("created_at", { ascending: false });
    if (err) setError(err.message);
    setNotes(data || []);
    setLoading(false);
  }, [month]);

  useEffect(() => { load(); }, [load]);

  async function addNote() {
    const body = draft.trim();
    if (!body) return;
    setSaving(true);
    const { error: err } = await supabase.from("monthly_notes")
      .insert({ month_start: month, kind: "team", body });
    setSaving(false);
    if (err) { setError(err.message); return; }
    setDraft(""); setAdding(false); load();
  }

  async function saveEdit(id) {
    const body = editDraft.trim();
    if (!body) return;
    setSaving(true);
    const { error: err } = await supabase.from("monthly_notes").update({ body }).eq("id", id);
    setSaving(false);
    if (err) { setError(err.message); return; }
    setEditingId(null); load();
  }

  async function removeNote(row) {
    if (!window.confirm(s.monthly.notes.deleteConfirm)) return;
    const { error: err } = await supabase.from("monthly_notes").delete().eq("id", row.id);
    if (err) { setError(err.message); return; }
    load();
  }

  const dateOf = iso => (iso ? new Date(iso).toLocaleDateString(lang === "es" ? "es-DO" : "en-US",
    { day: "numeric", month: "short", year: "numeric" }) : "");

  return (
    <>
      <SectionHeading title={s.monthly.notes.title} subtitle={s.monthly.notes.sub} />

      <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 14, flexWrap: "wrap" }}>
        <select value={month ?? ""} onChange={e => setMonth(e.target.value)}
          style={{ background: C.inset, border: `1px solid ${C.panelBorder}`, borderRadius: 8,
                   color: C.ink, padding: "7px 10px", fontSize: 12.5 }}>
          {[...months].reverse().map(m => (
            <option key={m.monthStart} value={m.monthStart}>
              {titleMonth(m.monthStart, lang)}{m.complete ? "" : ` · ${s.monthly.notes.openMonth}`}
            </option>
          ))}
        </select>
        {!adding && (
          <button onClick={() => setAdding(true)}
            style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "7px 12px",
                     borderRadius: 8, border: `1px solid ${C.panelBorder}`, background: C.inset,
                     color: C.ink, fontSize: 12.5, cursor: "pointer" }}>
            <Plus size={13} /> {s.monthly.notes.add}
          </button>
        )}
      </div>

      {error && <Panel style={{ color: C.negative, marginBottom: 12, fontSize: 12.5 }}>{error}</Panel>}

      {adding && (
        <Panel style={{ marginBottom: 12 }}>
          <textarea
            autoFocus value={draft} onChange={e => setDraft(e.target.value)}
            placeholder={s.monthly.notes.placeholder} rows={4}
            style={{ width: "100%", background: C.inset, border: `1px solid ${C.panelBorder}`,
                     borderRadius: 8, color: C.ink, padding: "9px 11px", fontSize: 12.5,
                     lineHeight: 1.6, resize: "vertical", fontFamily: "inherit", boxSizing: "border-box" }}
          />
          <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
            <button onClick={addNote} disabled={saving || !draft.trim()}
              style={{ padding: "7px 14px", borderRadius: 8, border: "none", background: C.accent,
                       color: "#fff", fontSize: 12.5, fontWeight: 500,
                       cursor: saving || !draft.trim() ? "default" : "pointer",
                       opacity: saving || !draft.trim() ? 0.5 : 1 }}>
              {saving ? <Spinner /> : s.monthly.notes.save}
            </button>
            <button onClick={() => { setAdding(false); setDraft(""); }}
              style={{ padding: "7px 14px", borderRadius: 8, border: `1px solid ${C.panelBorder}`,
                       background: "transparent", color: C.inkDim, fontSize: 12.5, cursor: "pointer" }}>
              {s.monthly.notes.cancel}
            </button>
          </div>
        </Panel>
      )}

      {loading ? <div style={{ display: "flex", justifyContent: "center", padding: 24 }}><Spinner size={18} /></div>
        : notes.length === 0 ? (
          <Panel style={{ color: C.inkDim, fontSize: 12.5, lineHeight: 1.7, marginBottom: 26 }}>
            {s.monthly.notes.none}
          </Panel>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 10, marginBottom: 26 }}>
            {notes.map(row => (
              <Panel key={row.id} style={row.kind === "ai" ? { borderColor: alpha(C.accent, 30) } : undefined}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginBottom: 7 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11.5, color: C.inkDim }}>
                    {row.kind === "ai" ? (
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: C.accent,
                                     border: `1px solid ${alpha(C.accent, 40)}`, borderRadius: 5, padding: "1px 6px", fontSize: 10.5 }}>
                        <Sparkles size={10} /> {s.monthly.notes.aiBadge}
                      </span>
                    ) : null}
                    <span>{row.created_by || s.monthly.notes.unknownAuthor}</span>
                    <span style={{ color: C.inkFaint }}>· {dateOf(row.created_at)}</span>
                    {row.updated_at && row.updated_at !== row.created_at && (
                      <span style={{ color: C.inkFaint }}>· {s.monthly.notes.edited}</span>
                    )}
                  </div>
                  {mine(row) && editingId !== row.id && (
                    <div style={{ display: "flex", gap: 6 }}>
                      <IconButton onClick={() => { setEditingId(row.id); setEditDraft(row.body); }}
                        title={s.monthly.notes.edit}><Pencil size={12} /></IconButton>
                      <IconButton onClick={() => removeNote(row)} title={s.monthly.notes.delete}
                        danger><Trash2 size={12} /></IconButton>
                    </div>
                  )}
                </div>
                {editingId === row.id ? (
                  <>
                    <textarea autoFocus value={editDraft} onChange={e => setEditDraft(e.target.value)} rows={5}
                      style={{ width: "100%", background: C.inset, border: `1px solid ${C.panelBorder}`,
                               borderRadius: 8, color: C.ink, padding: "9px 11px", fontSize: 12.5,
                               lineHeight: 1.6, resize: "vertical", fontFamily: "inherit", boxSizing: "border-box" }} />
                    <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
                      <IconButton onClick={() => saveEdit(row.id)} title={s.monthly.notes.save}><Check size={12} /></IconButton>
                      <IconButton onClick={() => setEditingId(null)} title={s.monthly.notes.cancel}><X size={12} /></IconButton>
                    </div>
                  </>
                ) : (
                  <div style={{ fontSize: 12.5, lineHeight: 1.7, whiteSpace: "pre-wrap", color: C.ink }}>{row.body}</div>
                )}
              </Panel>
            ))}
          </div>
        )}
    </>
  );
}

function IconButton({ onClick, title, children, danger }) {
  return (
    <button onClick={onClick} title={title}
      style={{ display: "inline-flex", alignItems: "center", padding: 5, borderRadius: 6,
               border: `1px solid ${C.panelBorder}`, background: "transparent",
               color: danger ? C.accent : C.inkDim, cursor: "pointer" }}>
      {children}
    </button>
  );
}
