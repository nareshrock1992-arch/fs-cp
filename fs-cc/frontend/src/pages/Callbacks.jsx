import { useCallback, useEffect, useRef, useState } from 'react';
import { Callbacks as CallbacksApi, Queues as QueuesApi } from '../api/client.js';
import Panel from '../components/Panel.jsx';
import EmptyState from '../components/EmptyState.jsx';
import { inputClass, buttonSecondary } from '../components/form.jsx';

// M8 part 3a — supervisors see open and recent callbacks, cancel them, or give a
// personal callback to the whole queue. Every action is audited by the backend.

const STATUS_FILTERS = [
  { value: 'open', label: 'Open' },
  { value: 'completed', label: 'Completed' },
  { value: 'failed', label: 'Failed' },
  { value: 'expired', label: 'Expired' },
  { value: 'cancelled', label: 'Cancelled' },
];
const RESULT_LABELS = {
  reached: 'Reached', no_answer: 'No answer', busy: 'Busy', left_message: 'Left a message', wrong_number: 'Wrong number',
};
const BADGE = 'inline-flex items-center h-5 px-1.5 rounded border text-[0.6875rem] font-medium';
const TONES = {
  due: 'border-status-ringing/30 text-status-ringing',
  waiting: 'border-border text-ink-dim',
  completed: 'border-status-available/30 text-status-available',
  failed: 'border-status-error/30 text-status-error',
  expired: 'border-border text-ink-dim',
  cancelled: 'border-border text-ink-dim',
};

export function formatWhen(iso, now = new Date()) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  if (d.toDateString() === now.toDateString()) return `Today ${hm}`;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${hm}`;
  return `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${hm}`;
}

/** What the Status column says for one row. */
export function statusOf(c, nowMs = Date.now()) {
  if (c.status !== 'pending') return { key: c.status, label: c.status[0].toUpperCase() + c.status.slice(1) };
  if (c.calling_by) return { key: 'due', label: `Being called by ${c.calling_by}` };
  return Date.parse(c.next_attempt_at) <= nowMs ? { key: 'due', label: 'Due' } : { key: 'waiting', label: 'Waiting' };
}

export default function Callbacks() {
  const [status, setStatus] = useState('open');
  const [queue, setQueue] = useState('');
  const [queues, setQueues] = useState([]);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [busy, setBusy] = useState(null);

  // Only the newest request may update the table (a slow refresh never replaces a newer filter).
  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const r = await CallbacksApi.list({ status, queue: queue || undefined });
      if (mine !== seq.current) return;
      setData(r); setError(null);
    } catch (err) { if (mine === seq.current) setError(err.response?.data?.error || err.message); }
  }, [status, queue]);

  useEffect(() => { load(); const t = setInterval(load, 30_000); return () => clearInterval(t); }, [load]);
  useEffect(() => { QueuesApi.list().then(setQueues).catch(() => setQueues([])); }, []);

  async function act(fn, id) {
    setBusy(id); setActionError(null);
    try { await fn(id); await load(); }
    catch (err) { setActionError(err.response?.data?.error || err.message); }
    finally { setBusy(null); }
  }

  const rows = data?.callbacks || [];
  const open = status === 'open';

  return (
    <div className="space-y-4">
      <Panel
        title="Callbacks"
        eyebrow={data ? `${data.open} open · ${data.due} due now` : undefined}
        noPad
        action={
          <div className="flex items-center gap-2">
            <select aria-label="Queue" value={queue} onChange={(e) => setQueue(e.target.value)} className={inputClass}>
              <option value="" className="dark:bg-panel-surface bg-white">All queues</option>
              {queues.map((q) => <option key={q.name} value={q.name} className="dark:bg-panel-surface bg-white">{q.display_name || q.name}</option>)}
            </select>
            <select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)} className={inputClass}>
              {STATUS_FILTERS.map((s) => <option key={s.value} value={s.value} className="dark:bg-panel-surface bg-white">{s.label}</option>)}
            </select>
          </div>
        }
      >
        {error && <p role="alert" className="px-4 py-3 text-sm text-status-error">Callbacks could not be loaded: {error}</p>}
        {actionError && <p role="alert" className="px-4 py-2 text-sm text-status-error">{actionError}</p>}
        {data && rows.length === 0 && (
          <EmptyState title={open ? 'No open callbacks' : 'Nothing to show'}>
            {open ? 'Callbacks that agents schedule appear here.' : 'No callbacks with this status.'}
          </EmptyState>
        )}
        {rows.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr>
                  <th className="th">Customer</th>
                  <th className="th">Queue</th>
                  <th className="th">Owner</th>
                  <th className="th">{open ? 'Due' : 'Closed'}</th>
                  <th className="th">Attempts</th>
                  <th className="th">Last result</th>
                  <th className="th">Status</th>
                  <th className="th text-right">{open ? 'Actions' : ''}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((c) => {
                  const s = statusOf(c);
                  return (
                    <tr key={c.id} className="border-t border-border">
                      <td className="td text-ink">
                        {c.name && <span className="mr-1.5">{c.name}</span>}
                        <span className="font-mono text-xs text-ink-dim">{c.number}</span>
                        {c.note && <span className="block text-xs text-ink-dim truncate max-w-[22rem]" title={c.note}>{c.note}</span>}
                      </td>
                      <td className="td text-ink-dim">{c.queue}</td>
                      <td className="td text-ink-dim">{c.owner || 'Anyone in queue'}</td>
                      <td className="td font-mono tabular-nums text-ink-dim">
                        {open ? (c.asap && !c.attempts ? 'As soon as possible' : formatWhen(c.next_attempt_at)) : formatWhen(c.closed_at)}
                      </td>
                      <td className="td font-mono tabular-nums text-ink-dim">{c.attempts}{c.max_attempts ? ` of ${c.max_attempts}` : ''}</td>
                      <td className="td text-ink-dim">{RESULT_LABELS[c.last_result] || '—'}</td>
                      <td className="td"><span className={`${BADGE} ${TONES[s.key] || TONES.waiting}`}>{s.label}</span></td>
                      <td className="td text-right whitespace-nowrap">
                        {open && c.owner && (
                          <button type="button" className={`${buttonSecondary} mr-2`} disabled={busy === c.id}
                            onClick={() => act(CallbacksApi.release, c.id)}>Give to queue</button>
                        )}
                        {open && (
                          <button type="button" className={buttonSecondary} disabled={busy === c.id}
                            onClick={() => { if (window.confirm('Cancel this callback? The customer will not be called.')) act(CallbacksApi.cancel, c.id); }}>
                            Cancel
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
