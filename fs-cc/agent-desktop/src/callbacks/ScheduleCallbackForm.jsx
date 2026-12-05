import React, { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { api } from '../api/client.js';
import { schedulePayload } from './callbacks.js';

const INPUT = 'w-full rounded-md border border-panel-border bg-panel-bg px-2 py-1.5 text-sm text-ink';
const LABEL = 'block text-xs font-medium text-ink-dim';

function Chip({ on, children, ...props }) {
  return (
    <button type="button" aria-pressed={on} {...props}
      className={`rounded-full border px-2.5 py-0.5 text-xs ${on ? 'border-brand text-brand' : 'border-panel-border text-ink-dim hover:text-ink'}`}>
      {children}
    </button>
  );
}

/**
 * ScheduleCallbackForm (M8 part 3a) — the agent promises a callback.
 * Number, name and queue are pre-filled from the call; the queue's calling hours are
 * shown as a hint and enforced by the server. `queues` = the agent's own queues
 * (from GET /agent-desk/callbacks), each with enabled/default_owner/calling_hours.
 */
export default function ScheduleCallbackForm({ queues = [], prefill = {}, onDone, onCancel }) {
  const usable = queues.filter((q) => q.enabled);
  const firstQueue = usable.find((q) => q.name === prefill.queue)?.name || usable[0]?.name || '';
  const defaultOwner = (name) => (usable.find((q) => q.name === name)?.default_owner === 'agent' ? 'me' : 'queue');
  const [form, setForm] = useState({
    queue: firstQueue,
    number: prefill.number || '',
    name: prefill.name || '',
    note: '',
    when: 'asap',
    time: '',
    date: '',
    owner: defaultOwner(firstQueue),
    origin_call_uuid: prefill.origin_call_uuid,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const set = (patch) => { setForm((f) => ({ ...f, ...patch })); setError(null); };
  const queue = usable.find((q) => q.name === form.queue);

  if (usable.length === 0) {
    return (
      <div className="space-y-2 rounded border border-panel-border p-3 text-xs text-ink-dim">
        <p>Callbacks are not turned on for any of your queues. Ask your supervisor.</p>
        <button type="button" onClick={onCancel} className="text-ink-dim underline hover:text-ink">Close</button>
      </div>
    );
  }

  async function submit(e) {
    e.preventDefault();
    const { body, error: err } = schedulePayload(form);
    if (err) { setError(err); return; }
    setBusy(true);
    try {
      const r = await api.createCallback(body);
      onDone?.(r);
    } catch (ex) { setError(ex.message || 'Could not schedule the callback.'); }
    finally { setBusy(false); }
  }

  return (
    <form onSubmit={submit} aria-label="Schedule a callback" className="space-y-2.5 rounded border border-panel-border p-3">
      <div className="grid grid-cols-2 gap-2">
        <label className={LABEL}>Number
          <input className={`${INPUT} font-mono`} value={form.number} maxLength={32} required
            onChange={(e) => set({ number: e.target.value })} />
        </label>
        <label className={LABEL}>Name (optional)
          <input className={INPUT} value={form.name} maxLength={128} onChange={(e) => set({ name: e.target.value })} />
        </label>
      </div>
      {usable.length > 1 && (
        <label className={LABEL}>Queue
          <select className={INPUT} value={form.queue}
            onChange={(e) => set({ queue: e.target.value, owner: defaultOwner(e.target.value) })}>
            {usable.map((q) => <option key={q.name} value={q.name}>{q.display_name}</option>)}
          </select>
        </label>
      )}
      <fieldset className="space-y-1.5">
        <legend className={LABEL}>When</legend>
        <div className="flex flex-wrap gap-1.5">
          <Chip on={form.when === 'asap'} onClick={() => set({ when: 'asap' })}>As soon as possible</Chip>
          <Chip on={form.when === 'today'} onClick={() => set({ when: 'today' })}>Today at</Chip>
          <Chip on={form.when === 'date'} onClick={() => set({ when: 'date' })}>Pick date and time</Chip>
        </div>
        {form.when === 'today' && (
          <input type="time" aria-label="Time today" className={`${INPUT} w-32`} value={form.time}
            onChange={(e) => set({ time: e.target.value })} />
        )}
        {form.when === 'date' && (
          <input type="datetime-local" aria-label="Date and time" className={`${INPUT} w-56`} value={form.date}
            onChange={(e) => set({ date: e.target.value })} />
        )}
        {queue?.calling_hours && (
          <p className="text-[0.6875rem] text-ink-faint">
            Calling hours for {queue.display_name}: {queue.calling_hours}{queue.time_zone ? ` (${queue.time_zone})` : ''}
          </p>
        )}
      </fieldset>
      <fieldset className="space-y-1.5">
        <legend className={LABEL}>Who calls back</legend>
        <div className="flex flex-wrap gap-1.5">
          <Chip on={form.owner === 'me'} onClick={() => set({ owner: 'me' })}>Me</Chip>
          <Chip on={form.owner === 'queue'} onClick={() => set({ owner: 'queue' })}>Anyone in {queue?.display_name || 'the queue'}</Chip>
        </div>
      </fieldset>
      <label className={LABEL}>Note (optional)
        <textarea rows={2} maxLength={500} className={`${INPUT} resize-y`} value={form.note}
          onChange={(e) => set({ note: e.target.value })} />
      </label>
      {error && <p role="alert" className="text-xs text-status-error">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="text-sm text-ink-dim hover:text-ink">Cancel</button>
        <button type="submit" disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60">
          {busy && <Loader2 size={14} className="animate-spin" aria-hidden="true" />} Schedule
        </button>
      </div>
    </form>
  );
}
