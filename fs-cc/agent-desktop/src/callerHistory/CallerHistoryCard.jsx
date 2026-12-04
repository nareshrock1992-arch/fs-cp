import React, { useEffect, useState } from 'react';
import { History, ChevronDown, ChevronRight } from 'lucide-react';
import { api } from '../api/client.js';
import { Badge } from '../ui/primitives.jsx';
import { digits } from '../interactions/correlate.js';
import { formatClock, formatDuration } from '../workspace/format.js';

const H2 = 'flex items-center gap-2 text-[0.8125rem] font-semibold text-ink';
const MIN_DIGITS = 3;

/** "1 call" / "4 calls" in the last 30 days. */
export function countLabel(n) {
  return `${n} ${n === 1 ? 'call' : 'calls'} in the last 30 days`;
}

/** First line of a note, for the collapsed row. */
export function notePreview(notes) {
  return String(notes || '').split(/\r?\n/).find((l) => l.trim())?.trim() || '';
}

/**
 * CallerHistoryCard (M8 part 2) — has this caller called before? Read-only.
 * Data: GET /agent-desk/caller-history (last 30 days, last 5 calls, all agents, M1
 * outcome + note). Numbers match by the desk's existing digits() rule (server side).
 * The live call is never listed: the API only returns calls that have ended.
 * Notes are shared only from the agent's own queues or own calls (server decides);
 * otherwise the row says so instead of showing the text.
 */
export default function CallerHistoryCard({ interaction }) {
  const number = interaction?.number;
  const key = digits(number);
  const usable = key.length >= MIN_DIGITS;
  // A new interaction from the same number refetches, so the call that just ended shows up.
  const fetchKey = usable ? `${key}|${interaction?.id ?? ''}` : null;
  const [state, setState] = useState({ key: null, data: null, loading: false, error: false });
  const [openIdx, setOpenIdx] = useState(null);

  useEffect(() => {
    setOpenIdx(null);
    if (!fetchKey) { setState({ key: null, data: null, loading: false, error: false }); return undefined; }
    let live = true;
    setState({ key: fetchKey, data: null, loading: true, error: false });
    api.callerHistory(number)
      .then((r) => live && setState({ key: fetchKey, data: r || { calls_30d: 0, calls: [] }, loading: false, error: false }))
      .catch(() => live && setState({ key: fetchKey, data: null, loading: false, error: true }));
    return () => { live = false; };
  }, [fetchKey]); // eslint-disable-line react-hooks/exhaustive-deps -- number is part of fetchKey

  if (!interaction) return null;

  const calls = state.data?.calls || [];
  const total = Number(state.data?.calls_30d) || 0;

  return (
    <section aria-label="Caller history" className="p-4 space-y-2 border-b border-panel-border">
      <div className="flex items-baseline justify-between gap-2">
        <h2 className={H2}><History size={15} className="text-ink-dim" /> Caller history</h2>
        {state.data && total > 0 && (
          <span aria-label="Calls in the last 30 days" className="text-[0.6875rem] text-ink-dim">{countLabel(total)}</span>
        )}
      </div>

      {!usable ? (
        <p className="text-xs text-ink-dim">No caller number on this call.</p>
      ) : (
        <>
          <p className="font-mono text-xs text-ink">{number}</p>
          {state.loading && <p className="text-xs text-ink-dim">Loading…</p>}
          {state.error && <p className="text-xs text-status-error">Caller history is not available right now.</p>}
          {state.data && calls.length === 0 && <p className="text-xs text-ink-dim">First call from this number</p>}
          {calls.length > 0 && (
            <ul className="divide-y divide-panel-border border-t border-panel-border">
              {calls.map((c, i) => (
                <CallRow key={`${c.started_at}-${i}`} call={c} open={openIdx === i}
                  onToggle={() => setOpenIdx((o) => (o === i ? null : i))} />
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

function CallRow({ call, open, onToggle }) {
  const preview = notePreview(call.notes);
  const outcome = call.outcome || (call.answered ? null : 'Not answered');
  const body = (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="text-ink">{formatClock(call.started_at)}</span>
        {outcome
          ? <Badge tone={call.answered ? 'neutral' : 'error'} className="max-w-[10rem] truncate">{outcome}</Badge>
          : <span className="text-ink-faint">—</span>}
      </div>
      <div className="flex items-center justify-between gap-2 text-ink-dim">
        <span className="truncate">{call.queue || '—'} · {call.agent || '—'}</span>
        <span className="font-mono tabular-nums">{call.answered ? formatDuration(call.talk_seconds) : '—'}</span>
      </div>
      {call.note_hidden && (
        <p className="text-ink-faint">Note kept by another team</p>
      )}
      {preview && !open && (
        <p className="flex items-center gap-1 text-ink-dim">
          <ChevronRight size={12} className="shrink-0" aria-hidden="true" />
          <span className="truncate">{preview}</span>
        </p>
      )}
    </>
  );

  if (!call.notes) {
    return <li className="py-1.5 space-y-0.5 text-xs">{body}</li>;
  }
  return (
    <li className="text-xs">
      <button type="button" onClick={onToggle} aria-expanded={open}
        className="w-full py-1.5 space-y-0.5 text-left rounded hover:bg-panel-raised focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand">
        {body}
        {open && (
          <span className="flex items-center gap-1 text-ink-faint">
            <ChevronDown size={12} aria-hidden="true" /> Note
          </span>
        )}
      </button>
      {open && (
        <p aria-label="Full note" className="mb-1.5 rounded border border-panel-border bg-panel-raised px-2 py-1.5 text-ink whitespace-pre-wrap [overflow-wrap:anywhere]">
          {call.notes}
        </p>
      )}
    </li>
  );
}
