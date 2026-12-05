import React, { useCallback, useEffect, useState } from 'react';
import { PhoneForwarded, Plus, Loader2 } from 'lucide-react';
import { api } from '../api/client.js';
import { Badge } from '../ui/primitives.jsx';
import ScheduleCallbackForm from './ScheduleCallbackForm.jsx';
import { RESULTS, attemptLabel, dueLabel, groupCallbacks, whenLabel } from './callbacks.js';

const H2 = 'flex items-center gap-2 text-[0.8125rem] font-semibold text-ink';
const REFRESH_MS = 30_000;
const LATER_MAX = 5;

/**
 * CallbacksCard (M8 part 3a) — the agent's due and upcoming callbacks: their personal
 * ones plus queue callbacks of their own queues (the server decides what is visible).
 *
 * "Call" reserves the callback for this agent (no colleague can take it for a few
 * minutes) and loads the number into the phone — it never dials by itself; the agent
 * presses Call on the phone. Afterwards the agent records how it went, and the server
 * applies the queue's retry rules.
 *
 * scheduleRequest = { number, name, queue, origin_call_uuid, at } opens the schedule form
 * pre-filled (from the wrap-up panel); `interaction` pre-fills it from the live call.
 */
export default function CallbacksCard({ interaction, onDial, scheduleRequest }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [scheduling, setScheduling] = useState(null);      // prefill object while the form is open
  const [active, setActive] = useState(null);              // { id, number, name } being called by me
  const [result, setResult] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(null);                  // callback id | 'attempt'
  const [message, setMessage] = useState(null);            // { tone, text }

  const load = useCallback(async () => {
    try {
      const r = await api.callbacks();
      setData(r); setError(false); setNow(Date.now());
      return r;
    } catch { setError(true); return null; }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, REFRESH_MS);
    return () => clearInterval(t);
  }, [load]);

  // A wrap-up asked to schedule a callback for the call that just ended.
  useEffect(() => {
    if (scheduleRequest) { setScheduling({ ...scheduleRequest }); setMessage(null); }
  }, [scheduleRequest]);

  // After a page reload, pick up a callback this agent is still calling.
  const list = data?.callbacks || [];
  const mineActive = active || (() => {
    const c = list.find((x) => x.calling_by_me);
    return c ? { id: c.id, number: c.number, name: c.name } : null;
  })();

  async function call(c) {
    setBusy(c.id); setMessage(null);
    try {
      const r = await api.claimCallback(c.id);
      setActive({ id: c.id, number: r.number, name: r.name });
      setResult(''); setNote('');
      onDial?.(r.number);
    } catch (ex) {
      setMessage({ tone: 'error', text: ex.message || 'Could not start this callback.' });
      load();
    } finally { setBusy(null); }
  }

  async function saveAttempt(e) {
    e.preventDefault();
    if (!result) { setMessage({ tone: 'error', text: 'Choose how the call went.' }); return; }
    setBusy('attempt'); setMessage(null);
    try {
      const doneId = mineActive.id;
      const r = await api.callbackAttempt(doneId, result, note.trim());
      // Drop the claim locally too, so the form does not flash back before the reload returns.
      setData((d) => (d ? { ...d, callbacks: d.callbacks.map((x) => (x.id === doneId ? { ...x, calling_by_me: false } : x)) } : d));
      setActive(null); setResult(''); setNote('');
      const text = r.status === 'completed' ? 'Callback completed.'
        : r.status === 'failed' ? 'No more attempts — callback closed.'
          : `We will try again ${whenLabel(r.next_attempt_at)}.`;
      setMessage({ tone: 'ok', text });
      await load();
    } catch (ex) { setMessage({ tone: 'error', text: ex.message || 'Could not save.' }); }
    finally { setBusy(null); }
  }

  const { due, later } = groupCallbacks(list, now);
  const openForm = () => {
    setMessage(null);
    setScheduling({
      number: interaction?.number || '',
      name: interaction?.name || '',
      queue: interaction?.queue || '',
      origin_call_uuid: interaction?.callUuid,
    });
  };

  return (
    <section aria-label="Callbacks" className="p-4 space-y-2 border-b border-panel-border">
      <div className="flex items-center justify-between gap-2">
        <h2 className={H2}><PhoneForwarded size={15} className="text-ink-dim" /> Callbacks</h2>
        <div className="flex items-center gap-2">
          {due.length > 0 && <span className="text-[0.6875rem] text-status-onbreak">{due.length} due now</span>}
          {!scheduling && data && (
            <button type="button" onClick={openForm} title="Schedule a callback"
              className="inline-flex items-center gap-1 rounded border border-panel-border px-1.5 py-0.5 text-[0.6875rem] text-ink-dim hover:text-ink">
              <Plus size={12} aria-hidden="true" /> Schedule
            </button>
          )}
        </div>
      </div>

      {message && (
        <p role={message.tone === 'error' ? 'alert' : 'status'}
          className={`text-xs ${message.tone === 'error' ? 'text-status-error' : 'text-ink-dim'}`}>{message.text}</p>
      )}

      {scheduling && data && (
        <ScheduleCallbackForm
          key={JSON.stringify(scheduling)}
          queues={data.queues || []}
          prefill={scheduling}
          onCancel={() => setScheduling(null)}
          onDone={() => { setScheduling(null); setMessage({ tone: 'ok', text: 'Callback scheduled.' }); load(); }}
        />
      )}

      {mineActive && (
        <form onSubmit={saveAttempt} aria-label="How did it go" className="space-y-2 rounded border border-panel-border bg-panel-raised p-2.5">
          <p className="text-xs text-ink">
            <span className="font-medium">{mineActive.name || mineActive.number}</span>
            {mineActive.name && <span className="ml-1 font-mono text-ink-dim">{mineActive.number}</span>}
          </p>
          <p className="text-[0.6875rem] text-ink-faint">The number is in the phone — press Call. Then tell us how it went.</p>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="How did it go?">
            {RESULTS.map((r) => (
              <button key={r.value} type="button" aria-pressed={result === r.value} onClick={() => setResult(r.value)}
                className={`rounded-full border px-2.5 py-0.5 text-xs ${result === r.value ? 'border-brand text-brand' : 'border-panel-border text-ink-dim hover:text-ink'}`}>
                {r.label}
              </button>
            ))}
          </div>
          <textarea rows={2} maxLength={500} placeholder="Note (optional)" value={note} onChange={(e) => setNote(e.target.value)}
            aria-label="Note about this attempt"
            className="w-full rounded-md border border-panel-border bg-panel-bg px-2 py-1.5 text-sm text-ink resize-y" />
          <div className="flex justify-end">
            <button type="submit" disabled={busy === 'attempt'}
              className="inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1 text-sm font-medium text-white disabled:opacity-60">
              {busy === 'attempt' && <Loader2 size={14} className="animate-spin" aria-hidden="true" />} Save
            </button>
          </div>
        </form>
      )}

      {!data && !error && <p className="text-xs text-ink-dim">Loading…</p>}
      {error && !data && <p className="text-xs text-status-error">Callbacks are not available right now.</p>}
      {data && list.length === 0 && !scheduling && <p className="text-xs text-ink-dim">No callbacks waiting.</p>}

      {due.length > 0 && <Group title="Due now" items={due} now={now} busy={busy} onCall={call} canCall={!mineActive} />}
      {later.length > 0 && (
        <Group title="Later" items={later.slice(0, LATER_MAX)} now={now} busy={busy} onCall={null}
          more={later.length - LATER_MAX} />
      )}
    </section>
  );
}

function Group({ title, items, now, busy, onCall, canCall, more = 0 }) {
  return (
    <div>
      <p className="text-[0.6875rem] font-semibold uppercase tracking-wide text-ink-faint">{title}</p>
      <ul className="divide-y divide-panel-border" aria-label={title}>
        {items.map((c) => (
          <li key={c.id} className="py-1.5 space-y-0.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate text-ink">
                {c.name && <span className="font-medium">{c.name} </span>}
                <span className="font-mono">{c.number}</span>
              </span>
              {c.calling_by
                ? <Badge tone="warn">Being called by {c.calling_by}</Badge>
                : onCall
                  ? (
                    <button type="button" onClick={() => onCall(c)} disabled={!canCall || busy === c.id}
                      title={canCall ? `Load ${c.number} into the phone` : 'Finish the callback you are on first'}
                      className="shrink-0 rounded-md bg-brand px-2.5 py-0.5 text-xs font-medium text-white disabled:opacity-50">
                      Call
                    </button>)
                  : <span className="font-mono text-ink-dim">{whenLabel(c.next_attempt_at, now)}</span>}
            </div>
            <div className="flex items-center justify-between gap-2 text-ink-dim">
              <span className="truncate">
                {c.queue} · {dueLabel(c, now)}{c.mine && <> · <Badge>Mine</Badge></>}
              </span>
              <span className="shrink-0">{attemptLabel(c)}</span>
            </div>
            {c.note && <p className="truncate text-ink-dim">{c.note}</p>}
          </li>
        ))}
      </ul>
      {more > 0 && <p className="text-[0.6875rem] text-ink-faint">and {more} more</p>}
    </div>
  );
}
