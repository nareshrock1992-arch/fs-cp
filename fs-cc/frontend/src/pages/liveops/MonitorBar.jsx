// M3 — the bar a supervisor sees while monitoring a call (listen / whisper / barge).
// Shown above the agent table on Live Operations. All changes go through the backend,
// which checks the role and writes every action to the Activity Log.
import { Headphones, PhoneOff } from 'lucide-react';

export const MONITOR_MODES = [
  { mode: 'listen',  label: 'Listen',  help: 'You hear the call. Nobody hears you.' },
  { mode: 'whisper', label: 'Whisper', help: 'Only the agent hears you. The customer does not.' },
  { mode: 'barge',   label: 'Barge',   help: 'The agent and the customer both hear you.' },
];

/**
 * @param {{ session: { callUuid: string, agentId: string, extension: string, gateway?: string|null, mode: string },
 *           agentName?: string, busy?: boolean,
 *           onMode: (mode: string) => void, onStop: () => void }} props
 */
export default function MonitorBar({ session, agentName, busy = false, onMode, onStop }) {
  if (!session) return null;
  const who = agentName || session.agentId;
  const phone = `ext ${session.extension}${session.gateway ? ` via ${session.gateway}` : ''}`;
  const current = MONITOR_MODES.find(m => m.mode === session.mode) || MONITOR_MODES[0];
  return (
    <section aria-label="Call monitoring"
      className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border border-brand/30 bg-brand/5 px-4 py-3">
      <div className="flex min-w-0 items-center gap-2">
        <Headphones size={16} className="shrink-0 text-brand" aria-hidden="true" />
        <div className="min-w-0 leading-tight">
          <p className="text-sm font-medium text-ink">Monitoring {who}</p>
          <p className="text-xs text-ink-dim" role="status">
            {session.mode === 'listen'
              ? `Your phone (${phone}) rings — answer it to hear the call. ${current.help}`
              : `On your phone (${phone}). ${current.help}`}
          </p>
        </div>
      </div>
      <div className="ml-auto flex items-center gap-2">
        <div role="group" aria-label="Monitoring mode" className="inline-flex overflow-hidden rounded-md border border-border">
          {MONITOR_MODES.map(m => (
            <button key={m.mode} type="button" disabled={busy}
              aria-pressed={session.mode === m.mode} title={m.help}
              onClick={() => { if (session.mode !== m.mode) onMode(m.mode); }}
              className={`px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus/50 ${
                session.mode === m.mode ? 'bg-brand text-white' : 'bg-surface text-ink hover:bg-surface-2'}`}>
              {m.label}
            </button>
          ))}
        </div>
        <button type="button" disabled={busy} onClick={onStop}
          className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-status-error hover:bg-surface-2 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/50">
          <PhoneOff size={13} aria-hidden="true" /> Stop
        </button>
      </div>
    </section>
  );
}
