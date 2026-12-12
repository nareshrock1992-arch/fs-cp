import { useCallback, useEffect, useState } from 'react';
import { Clock, Plus, Trash2 } from 'lucide-react';
import { Schedules } from '../api/client.js';
import Panel from '../components/Panel.jsx';
import Modal from '../components/Modal.jsx';
import EmptyState from '../components/EmptyState.jsx';
import HoursBadge from '../components/HoursBadge.jsx';
import { FormField, inputClass, buttonPrimary, buttonSecondary } from '../components/form.jsx';
import {
  WEEK, isTime, isCloseTime, describeNextChange, formatRange, closureHours, usedByText, describeCheck, phoneStatusLine,
  scheduleInUseText,
} from '../lib/hoursText.js';

const errText = (e, fallback) => e?.response?.data?.error || e?.message || fallback;
const linkBtn = 'text-xs text-primary hover:underline disabled:opacity-50';
const timeStyle = { width: '4.75rem' };

function zones() {
  try { return Intl.supportedValuesOf('timeZone'); } catch { return []; }
}
const todayLocal = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

// ---- weekly hours <-> API -------------------------------------------------
export function daysFromHours(hours) {
  const days = {};
  for (const d of WEEK) days[d.weekday] = [];
  for (const h of hours || []) days[h.weekday]?.push({ open: h.open, close: h.close });
  for (const d of WEEK) days[d.weekday].sort((a, b) => a.open.localeCompare(b.open));
  return days;
}
export function hoursFromDays(days) {
  const out = [];
  for (const d of WEEK) for (const p of days[d.weekday] || []) out.push({ weekday: d.weekday, open: p.open.trim(), close: p.close.trim() });
  return out;
}
/** Plain-words check before saving; null when fine. The server checks again (overlaps etc.). */
export function scheduleError(name, days) {
  if (!name.trim()) return 'Give the schedule a name.';
  for (const d of WEEK) {
    for (const p of days[d.weekday] || []) {
      if (!isTime(p.open.trim()) || !isCloseTime(p.close.trim())) return `${d.name}: write times like 08:00 (24-hour).`;
      if (p.open.trim() === p.close.trim()) return `${d.name}: opening and closing time cannot be the same.`;
    }
  }
  return null;
}

function TimeBox({ value, onChange, label }) {
  return (
    <input className={`${inputClass} text-center tabular-nums`} style={timeStyle} value={value} maxLength={5}
      placeholder="08:00" aria-label={label} onChange={(e) => onChange(e.target.value)} />
  );
}

// ---- holiday dialog ----------------------------------------------------------
function ClosureDialog({ scheduleId, closure, onClose, onSaved }) {
  const [f, setF] = useState(() => ({
    name: closure?.name || '', start: closure?.start_date?.slice(0, 10) || '', end: closure?.end_date?.slice(0, 10) || '',
    short: !!(closure?.open && closure?.close), open: closure?.open || '08:00', close: closure?.close || '12:00',
  }));
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    if (!f.name.trim()) return setErr('Give the holiday a name.');
    if (!f.start) return setErr('Choose the first day.');
    const end = f.end || f.start;
    if (end < f.start) return setErr('The last day cannot be before the first day.');
    if (f.short && (!isTime(f.open.trim()) || !isTime(f.close.trim()) || f.open.trim() >= f.close.trim())) {
      return setErr('Shorter hours: write times like 08:00, and closing must be after opening.');
    }
    const payload = {
      name: f.name.trim(), start_date: f.start, end_date: end,
      open: f.short ? f.open.trim() : null, close: f.short ? f.close.trim() : null,
    };
    setBusy(true); setErr(null);
    try {
      if (closure) await Schedules.updateClosure(scheduleId, closure.id, payload);
      else await Schedules.addClosure(scheduleId, payload);
      await onSaved(closure ? `Updated "${payload.name}".` : `Added "${payload.name}".`);
    } catch (ex) { setErr(errText(ex, 'Could not save the holiday.')); setBusy(false); }
  }

  return (
    <Modal open title={closure ? 'Edit holiday or closure' : 'Add holiday or closure'} onClose={() => !busy && onClose()}
      footer={<>
        <button type="button" className={buttonSecondary} onClick={onClose} disabled={busy}>Cancel</button>
        <button type="submit" form="closure-form" className={buttonPrimary} disabled={busy}>{closure ? 'Save' : 'Add'}</button>
      </>}>
      <form id="closure-form" onSubmit={submit}>
        {err && <p role="alert" className="text-sm text-lamp-alert mb-3">{err}</p>}
        <FormField label="Name" hint="Shown in reports and on this page.">
          <input className={inputClass} value={f.name} placeholder="Eid al-Fitr" aria-label="Holiday name"
            onChange={(e) => setF({ ...f, name: e.target.value })} />
        </FormField>
        <div className="grid grid-cols-2 gap-x-3">
          <FormField label="From">
            <input type="date" className={inputClass} value={f.start} aria-label="From date"
              onChange={(e) => setF({ ...f, start: e.target.value })} />
          </FormField>
          <FormField label="To" hint="Leave empty for one day">
            <input type="date" className={inputClass} value={f.end} aria-label="To date"
              onChange={(e) => setF({ ...f, end: e.target.value })} />
          </FormField>
        </div>
        <label className="flex items-center gap-2 text-[0.8125rem] text-ink mb-2">
          <input type="radio" name="closure-kind" checked={!f.short} onChange={() => setF({ ...f, short: false })} /> Closed all day
        </label>
        <label className="flex items-center gap-2 text-[0.8125rem] text-ink flex-wrap">
          <input type="radio" name="closure-kind" checked={f.short} onChange={() => setF({ ...f, short: true })} /> Open shorter hours
          <TimeBox value={f.open} label="Shorter hours from" onChange={(v) => setF({ ...f, open: v, short: true })} />–
          <TimeBox value={f.close} label="Shorter hours until" onChange={(v) => setF({ ...f, close: v, short: true })} />
        </label>
        <p className="text-xs text-ink-dim mt-3">A holiday always wins over the weekly hours.</p>
      </form>
    </Modal>
  );
}

// ---- the one-page editor ---------------------------------------------------------
function Editor({ id, onBack, onChanged }) {
  const isNew = id === 'new';
  const [loading, setLoading] = useState(!isNew);
  const [loadErr, setLoadErr] = useState(null);
  const [saved, setSaved] = useState(null); // full object from the API
  const [name, setName] = useState('');
  const [tz, setTz] = useState('');
  const [days, setDays] = useState(() => daysFromHours([]));
  const [err, setErr] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [dlg, setDlg] = useState(null); // { closure|null }
  const [check, setCheck] = useState({ date: todayLocal(), time: '12:00', result: null, error: null });

  const fill = useCallback((s) => {
    setSaved(s); setName(s.name); setTz(s.timezone || ''); setDays(daysFromHours(s.hours));
  }, []);

  const load = useCallback(async (sid) => {
    try { fill(await Schedules.get(sid)); setLoadErr(null); }
    catch (e) { setLoadErr(errText(e, 'Could not load this schedule.')); }
    finally { setLoading(false); }
  }, [fill]);

  useEffect(() => { if (!isNew) load(id); }, [id, isNew, load]);

  const setDay = (wd, list) => setDays((d) => ({ ...d, [wd]: list }));
  const editSlot = (wd, i, key, v) => setDay(wd, days[wd].map((p, j) => (j === i ? { ...p, [key]: v } : p)));
  const addSlot = (wd) => setDay(wd, [...days[wd], { open: '08:00', close: '18:00' }]);
  const dropSlot = (wd, i) => setDay(wd, days[wd].filter((_, j) => j !== i));
  const copyMonday = () => setDays((d) => ({ ...d, 2: [...d[1].map((p) => ({ ...p }))], 3: d[1].map((p) => ({ ...p })), 4: d[1].map((p) => ({ ...p })), 5: d[1].map((p) => ({ ...p })) }));

  async function save(e) {
    e.preventDefault();
    const v = scheduleError(name, days);
    if (v) { setErr(v); return; }
    const payload = { name: name.trim(), timezone: tz || null, hours: hoursFromDays(days) };
    setBusy(true); setErr(null); setNotice(null);
    try {
      const s = isNew ? await Schedules.create(payload) : await Schedules.update(id, payload);
      fill(s);
      setNotice(`Saved "${s.name}".`);
      onChanged(isNew ? s.id : null);
    } catch (ex) { setErr(errText(ex, 'Could not save the schedule.')); }
    finally { setBusy(false); }
  }

  async function afterClosure(msg) {
    setDlg(null); setNotice(msg); setErr(null);
    try {
      const s = await Schedules.get(saved.id);
      setSaved(s); onChanged(null);
    } catch {
      // The change itself was saved; only the refresh failed. Say so instead of reporting a failed save.
      setErr('Saved, but the list could not be refreshed. Reload the page to see it.');
    }
  }
  async function removeClosure(c) {
    if (!window.confirm(`Remove "${c.name}"?`)) return;
    try { await Schedules.removeClosure(saved.id, c.id); await afterClosure(`Removed "${c.name}".`); }
    catch (ex) { setErr(errText(ex, 'Could not remove the holiday.')); }
  }
  async function runCheck() {
    setCheck((c) => ({ ...c, error: null, result: null }));
    if (!isTime(check.time.trim())) { setCheck((c) => ({ ...c, error: 'Write the time like 13:30.' })); return; }
    try {
      const r = await Schedules.check(saved.id, check.date, check.time.trim());
      setCheck((c) => ({ ...c, result: r }));
    } catch (ex) { setCheck((c) => ({ ...c, error: errText(ex, 'Could not check that time.') })); }
  }

  if (loading) return <p className="text-sm text-ink-dim">Loading…</p>;
  if (loadErr) return (
    <div className="space-y-3">
      <p role="alert" className="text-sm text-lamp-alert">{loadErr}</p>
      <button className={buttonSecondary} onClick={onBack}>Back to the list</button>
    </div>
  );

  const hasHours = hoursFromDays(days).length > 0;
  const closures = saved?.closures || [];
  const usedBy = saved?.used_by?.queues || [];
  const effTz = saved?.effective_timezone || saved?.timezone || undefined;

  return (
    <>
    <form onSubmit={save} className="space-y-4" aria-label="Edit schedule">
      <Panel title={isNew ? 'New schedule' : name || 'Schedule'}
        eyebrow={!isNew ? (usedBy.length ? `Used by ${usedBy.length} queue${usedBy.length === 1 ? '' : 's'}` : 'Not used yet') : undefined}>
        {err && <p role="alert" className="text-sm text-lamp-alert mb-3">{err}</p>}
        {notice && <p role="status" className="text-sm text-lamp-available mb-3">{notice}</p>}

        <h3 className="text-[0.8125rem] font-semibold text-ink mb-3">1 · Name and time zone</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4">
          <FormField label="Name">
            <input className={inputClass} value={name} placeholder="Main office hours" maxLength={64}
              aria-label="Schedule name" onChange={(e) => setName(e.target.value)} />
          </FormField>
          <FormField label="Time zone" hint="Summer time is handled for you.">
            <select className={inputClass} value={tz} aria-label="Time zone" onChange={(e) => setTz(e.target.value)}>
              <option value="" className="dark:bg-panel-surface bg-white">
                {saved?.effective_timezone && !saved?.timezone ? `${saved.effective_timezone} (business time zone)` : 'Business time zone'}
              </option>
              {zones().map((z) => <option key={z} value={z} className="dark:bg-panel-surface bg-white">{z}</option>)}
            </select>
          </FormField>
        </div>

        <h3 className="text-[0.8125rem] font-semibold text-ink mt-2 mb-2 border-t border-border pt-4">2 · Weekly opening hours</h3>
        <div className="space-y-1">
          {WEEK.map((d) => (
            <div key={d.weekday} className="grid grid-cols-[6rem_1fr] gap-2 items-center py-1" data-day={d.name}>
              <span className="text-[0.8125rem] text-ink">{d.name}</span>
              <span className="flex items-center gap-1.5 flex-wrap">
                {days[d.weekday].length === 0 && (
                  <span className="inline-flex rounded border border-lamp-alert/30 px-1.5 text-[0.6875rem] font-medium text-lamp-alert">Closed all day</span>
                )}
                {days[d.weekday].map((p, i) => (
                  <span key={i} className="inline-flex items-center gap-1">
                    <TimeBox value={p.open} label={`${d.name} opens`} onChange={(v) => editSlot(d.weekday, i, 'open', v)} />–
                    <TimeBox value={p.close} label={`${d.name} closes`} onChange={(v) => editSlot(d.weekday, i, 'close', v)} />
                    <button type="button" className="p-1 text-ink-faint hover:text-lamp-alert" aria-label={`Remove ${d.name} hours`}
                      onClick={() => dropSlot(d.weekday, i)}><Trash2 size={13} /></button>
                  </span>
                ))}
                <button type="button" className={linkBtn} disabled={days[d.weekday].length >= 6}
                  onClick={() => addSlot(d.weekday)} aria-label={`Add hours on ${d.name}`}>+ add hours</button>
              </span>
            </div>
          ))}
        </div>
        <p className="text-xs text-ink-dim mt-2">
          <button type="button" className={linkBtn} onClick={copyMonday}>Copy Monday to all weekdays</button>
          {' '}· Use 00:00–24:00 for open all day. Night shifts such as 22:00–06:00 are allowed.
        </p>
        {!hasHours && closures.length === 0 && (
          <p className="text-xs text-lamp-warn mt-2">This schedule is never open. Add opening hours above.</p>
        )}

        <div className="flex justify-end gap-2 mt-4">
          <button type="button" className={buttonSecondary} onClick={onBack} disabled={busy}>{isNew ? 'Cancel' : 'Back to the list'}</button>
          <button type="submit" className={buttonPrimary} disabled={busy}>{busy ? 'Saving…' : 'Save schedule'}</button>
        </div>
      </Panel>

      {isNew ? (
        <p className="text-xs text-ink-dim">Save the schedule first — then you can add holidays and check a time.</p>
      ) : (
        <>
          <Panel title="3 · Holidays and closures" action={
            <button type="button" className={linkBtn} onClick={() => setDlg({ closure: null })}>+ Add holiday or closure</button>}>
            {closures.length === 0 ? (
              <p className="text-sm text-ink-dim">No holidays yet. A holiday always wins over the weekly hours.</p>
            ) : (
              <table className="data-table">
                <thead><tr>{['When', 'Name', 'Hours that day', ''].map((h, i) => <th key={i} className="th">{h}</th>)}</tr></thead>
                <tbody>
                  {closures.map((c) => (
                    <tr key={c.id} className="tr-row">
                      <td className="td whitespace-nowrap">{formatRange(c.start_date, c.end_date)}</td>
                      <td className="td">{c.name}</td>
                      <td className="td text-ink-dim">{closureHours(c)}</td>
                      <td className="td text-right whitespace-nowrap">
                        <button type="button" className={linkBtn} onClick={() => setDlg({ closure: c })} aria-label={`Edit ${c.name}`}>Edit</button>
                        <button type="button" className={`${linkBtn} ml-3 !text-lamp-alert`} onClick={() => removeClosure(c)} aria-label={`Remove ${c.name}`}>Remove</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Panel>

          <Panel title="4 · Check a time">
            <div className="flex items-center gap-2 flex-wrap">
              <input type="date" className={inputClass} style={{ width: '10rem' }} value={check.date} aria-label="Date to check"
                onChange={(e) => setCheck({ ...check, date: e.target.value, result: null })} />
              <TimeBox value={check.time} label="Time to check" onChange={(v) => setCheck({ ...check, time: v, result: null })} />
              <button type="button" className={buttonSecondary} onClick={runCheck}>Check</button>
            </div>
            {check.error && <p role="alert" className="text-sm text-lamp-alert mt-2">{check.error}</p>}
            {check.result && (
              <div className="mt-3 rounded-md border border-border bg-surface-2 px-3 py-2 text-sm flex items-center gap-2" aria-label="Check result">
                <HoursBadge now={check.result} />
                <span>{describeCheck(check.result, effTz)}</span>
              </div>
            )}
          </Panel>
        </>
      )}

    </form>
    {dlg && (
      <ClosureDialog scheduleId={saved.id} closure={dlg.closure} onClose={() => setDlg(null)} onSaved={afterClosure} />
    )}
    </>
  );
}

// ---- "do calls follow these hours?" (M4b) ----------------------------------------
const TONE = {
  ok:   'text-lamp-available',
  warn: 'text-lamp-warn',
  off:  'text-ink-dim',
};
export function PhoneStatusLine() {
  const [state, setState] = useState({ loading: true, status: null });
  useEffect(() => {
    let live = true;
    Schedules.phoneStatus()
      .then((s) => live && setState({ loading: false, status: s }))
      .catch(() => live && setState({ loading: false, status: null }));
    return () => { live = false; };
  }, []);
  if (state.loading) return null;
  const line = phoneStatusLine(state.status);
  return (
    <div role="status" aria-label="Do calls follow these hours" data-tone={line.tone}
      className={`rounded-md border px-3 py-2 text-[0.8125rem] ${line.tone === 'warn' ? 'border-lamp-warn/40' : 'border-border'}`}>
      <span className={`font-medium ${TONE[line.tone]}`}>{line.text}</span>
      {line.detail && <span className="block text-xs text-ink-dim mt-0.5">Details for IT: {line.detail}</span>}
    </div>
  );
}

// ---- list -----------------------------------------------------------------------------
export default function BusinessHours() {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [editing, setEditing] = useState(null); // null = list, 'new', or an id

  const load = useCallback(async () => {
    try { setRows(await Schedules.list()); setError(null); }
    catch (e) { setError(errText(e, 'Could not load business hours.')); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  async function remove(r) {
    if (!window.confirm(`Delete "${r.name}"?`)) return;
    try { await Schedules.remove(r.id); setNotice(`Deleted "${r.name}".`); setError(null); await load(); }
    catch (e) {
      const inUse = scheduleInUseText(e.response?.data);    // M4c: used by an IVR / campaign
      if (inUse) { setError(inUse); return; }
      const used = e.response?.data?.used_by;
      const names = Array.isArray(used) ? used : used?.queues;
      setError(`${errText(e, 'Could not delete.')}${names?.length ? ` (used by: ${names.join(', ')})` : ''}`);
    }
  }

  if (editing != null) {
    return <Editor id={editing} key={editing}
      onBack={() => { setEditing(null); load(); }}
      onChanged={(newId) => { if (newId) setEditing(newId); load(); }} />;
  }

  return (
    <div className="space-y-4">
      <PhoneStatusLine />
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <p className="text-sm text-ink-dim">When each team is open, with holidays. Choose a schedule in a queue's Opening hours.</p>
        <button className={buttonPrimary} onClick={() => setEditing('new')}><Plus size={15} /> New schedule</button>
      </div>
      {notice && <p role="status" className="text-sm text-lamp-available">{notice}</p>}
      {error && <p role="alert" className="text-sm text-lamp-alert">{error}</p>}
      <Panel noPad>
        {loading ? <p className="p-4 text-sm text-ink-dim">Loading…</p>
          : rows.length === 0 ? (
            <EmptyState icon={Clock} title="No business hours yet"
              body="Add a schedule, then choose it in a queue's Opening hours."
              action={<button className={buttonPrimary} onClick={() => setEditing('new')}><Plus size={15} /> New schedule</button>} />
          ) : (
            <div className="overflow-x-auto">
              <table className="data-table">
                <thead><tr>{['Schedule', 'Time zone', 'Right now', 'Next change', 'Used by', ''].map((h, i) => <th key={i} className="th whitespace-nowrap">{h}</th>)}</tr></thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id} className="tr-row">
                      <td className="td font-medium">{r.name}</td>
                      <td className="td text-ink-dim">{r.effective_timezone || r.timezone || '—'}</td>
                      <td className="td"><HoursBadge now={r.now} /></td>
                      <td className="td text-ink-dim">{describeNextChange(r.now, r.effective_timezone || r.timezone)}</td>
                      <td className="td text-ink-dim">{usedByText(r.used_by)}</td>
                      <td className="td text-right whitespace-nowrap">
                        <button className={linkBtn} onClick={() => setEditing(r.id)} aria-label={`Edit ${r.name}`}>Edit</button>
                        <button className={`${linkBtn} ml-3 !text-lamp-alert`} onClick={() => remove(r)} aria-label={`Delete ${r.name}`}>Delete</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </Panel>
    </div>
  );
}
