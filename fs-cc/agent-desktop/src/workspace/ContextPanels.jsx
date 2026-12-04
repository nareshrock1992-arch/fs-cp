import React from 'react';
import { UserRound, ListOrdered, AlertOctagon } from 'lucide-react';
import { formatDuration, useElapsed } from './format.js';

const H2 = 'flex items-center gap-2 text-[0.8125rem] font-semibold text-ink';
const ROW = 'flex items-baseline justify-between gap-3 text-xs';

/**
 * CustomerPanel — real data only: number, caller name, queue, direction, interaction id.
 * Earlier calls from the number (all agents, outcome + note) are in the Caller history card
 * (M8 part 2, callerHistory/CallerHistoryCard.jsx). No CRM is connected.
 */
export function CustomerPanel({ interaction }) {
  const number = interaction?.number;
  // dialled number: what the caller dialled (queue calls, from FreeSWITCH) or what the agent dialled (outbound)
  const dialled = interaction?.dnis || (interaction?.direction === 'outbound' ? interaction?.number : undefined);
  const live = interaction?.status === 'connected' || interaction?.status === 'held';
  const talk = useElapsed(live ? (interaction?.answeredAt || interaction?.startedAt) : null);

  return (
    <section aria-label="Customer" className="p-4 space-y-3 border-b border-panel-border">
      <h2 className={H2}><UserRound size={15} className="text-ink-dim" /> Customer</h2>
      {!interaction ? (
        <p className="text-xs text-ink-dim">Customer details appear here during a call.</p>
      ) : (
        <>
          <dl className="space-y-1.5">
            <div className={ROW}><dt className="text-ink-dim">Number</dt><dd className="font-mono text-ink">{number || '—'}</dd></div>
            <div className={ROW}><dt className="text-ink-dim">Caller name</dt><dd className="text-ink truncate">{interaction.name || '—'}</dd></div>
            <div className={ROW}><dt className="text-ink-dim">Direction</dt><dd className="text-ink capitalize">{interaction.direction || '—'}</dd></div>
            <div className={ROW}><dt className="text-ink-dim">Dialled number</dt><dd className="font-mono text-ink">{dialled || '—'}</dd></div>
            <div className={ROW}><dt className="text-ink-dim">Queue</dt><dd className="text-ink">{interaction.queue || '—'}</dd></div>
            <div className={ROW}><dt className="text-ink-dim">Duration</dt><dd className="font-mono text-ink" aria-label="Customer call duration">{live ? formatDuration(talk) : '—'}</dd></div>
            {interaction.callUuid && (
              <div className={ROW}><dt className="text-ink-dim">Interaction ID</dt><dd className="font-mono text-[0.625rem] text-ink-dim truncate max-w-[10rem]" title={interaction.callUuid}>{interaction.callUuid}</dd></div>
            )}
          </dl>
          <p className="text-[0.6875rem] text-ink-faint">No CRM is connected; only call data is shown.</p>
        </>
      )}
    </section>
  );
}

/** My queues as a small table for the context panel (data from the existing 3-s queue poll). */
export function QueueSummary({ queues }) {
  return (
    <section aria-label="My queues" className="p-4 space-y-2">
      <h2 className={H2}><ListOrdered size={15} className="text-ink-dim" /> My queues</h2>
      {queues.length === 0 ? (
        <p className="text-xs text-ink-dim">No queues assigned — ask your supervisor.</p>
      ) : (
        <table className="w-full text-xs table-fixed">
          <thead>
            <tr className="text-[0.6875rem] text-ink-faint">
              <th className="text-left font-medium pb-1">Queue</th>
              <th className="text-right font-medium pb-1 w-10" title="Callers waiting">Wait</th>
              <th className="text-right font-medium pb-1 w-14" title="Longest current wait">Longest</th>
              <th className="text-right font-medium pb-1 w-10" title="Agents available">Free</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-panel-border">
            {queues.map((q) => {
              const waiting = Number(q.waiting) || 0;
              const free = Number(q.available_agents) || 0;
              return (
                <tr key={q.name}>
                  <td className="py-1.5 pr-2 text-ink [overflow-wrap:anywhere]" title={q.name}>{q.display_name || q.name}</td>
                  <td className={`py-1.5 text-right font-mono tabular-nums ${waiting > 0 ? 'font-semibold text-status-ringing' : 'text-ink-dim'}`}>{waiting}</td>
                  <td className="py-1.5 text-right font-mono tabular-nums text-ink-dim">{waiting > 0 ? formatDuration(q.longest_wait_seconds) : '—'}</td>
                  <td className={`py-1.5 text-right font-mono tabular-nums ${free === 0 ? 'text-status-error' : 'text-ink-dim'}`}>{free}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** Today's activity in one line (from GET /agent-desk/performance). */
export function ActivityStrip({ perf }) {
  if (!perf) return null;
  const item = (label, value, tone) => (
    <div className="flex items-baseline gap-1.5">
      <span className={`font-mono text-sm font-semibold ${tone || 'text-ink'}`}>{value}</span>
      <span className="text-[0.6875rem] text-ink-dim">{label}</span>
    </div>
  );
  return (
    <div aria-label="Today's activity" className="flex flex-wrap items-center gap-x-5 gap-y-1 rounded-lg border border-panel-border bg-panel-surface px-4 py-2.5">
      <span className="text-[0.6875rem] font-semibold uppercase tracking-wide text-ink-faint">Today</span>
      {item('handled', perf.calls_handled ?? 0)}
      {item('missed', perf.calls_missed ?? 0, perf.calls_missed > 0 ? 'text-status-error' : undefined)}
      {item('avg talk', formatDuration(perf.avg_talk_seconds ?? 0))}
      {item('total talk', formatDuration(perf.total_talk_seconds ?? 0))}
    </div>
  );
}

/**
 * "Not reachable" — shown when the agent is Available but the browser phone is not registered.
 * Phone type per agent is not known yet (planned admin setting), so the text says what is known.
 */
export function shouldWarnNotReachable({ agentStatus, phone }) {
  if (agentStatus !== 'Available' || !phone) return false;
  if (phone.configError || !phone.eligibility?.eligible) return false;
  return phone.state?.registration !== 'registered';
}

export function NotReachableBanner({ extension }) {
  return (
    <div role="alert" className="flex items-start gap-3 rounded-lg border border-status-error/50 bg-status-error/10 px-4 py-3">
      <AlertOctagon size={18} className="mt-0.5 shrink-0 text-status-error" />
      <div className="text-sm">
        <p className="font-semibold text-status-error">Not reachable: you are Available but your browser phone is not registered</p>
        <p className="text-xs text-ink">
          Queue calls to extension <span className="font-mono">{extension || '—'}</span> will fail unless another phone is registered on it.
          Sign in to the browser phone, or change your status.
        </p>
      </div>
    </div>
  );
}
