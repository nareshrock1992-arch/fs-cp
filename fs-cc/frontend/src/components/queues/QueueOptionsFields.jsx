import { FormField, inputClass } from '../form.jsx';

// All mod_callcenter queue settings beyond the basics, plus the position announcement.
// Values use the API's names (camelCase); defaults match the backend (services/queueOptions.js),
// so a queue saved without touching these behaves exactly as before.

export const STRATEGIES = [
  { value: 'longest-idle-agent',          label: 'Longest Idle Agent',        hint: 'The agent who has been free the longest gets the call.' },
  { value: 'round-robin',                 label: 'Round Robin',               hint: 'Agents take turns, starting after the one who got the last call.' },
  { value: 'top-down',                    label: 'Top Down (by tier)',        hint: 'Always starts at the first agent in tier order.' },
  { value: 'agent-with-least-talk-time',  label: 'Least Talk Time',           hint: 'The agent with the least talk time today gets the call.' },
  { value: 'agent-with-fewest-calls',     label: 'Fewest Calls',              hint: 'The agent who answered the fewest calls gets it.' },
  { value: 'sequentially-by-agent-order', label: 'Sequential by Agent Order', hint: 'Agents in tier level and position order, one after another.' },
  { value: 'ring-all',                    label: 'Ring All',                  hint: 'All free agents ring at once; the first to answer gets the call.' },
  { value: 'ring-progressively',          label: 'Ring Progressively',        hint: 'Rings one more agent every few seconds while the earlier ones keep ringing.' },
  { value: 'random',                      label: 'Random',                    hint: 'A random free agent gets the call.' },
];

export const OPTION_DEFAULTS = {
  mohSound: 'local_stream://moh',
  announceSound: '',
  announceFrequency: 0,
  recordTemplate: '',
  timeBaseScore: 'queue',
  maxWaitTimeNoAgent: 0,
  maxWaitTimeNoAgentReached: 5,
  tierRulesApply: false,
  tierRuleWaitSecond: 300,
  tierRuleWaitMultiplyLevel: false,
  tierRuleNoAgentNoWait: true,
  discardAbandonedAfter: 60,
  abandonedResumeAllowed: false,
  ringProgressivelyDelay: 10,
  skipAgentsWithExternalCalls: true,
  positionAnnounceEnabled: false,
  positionAnnounceInterval: 60,
  positionAnnounceText: '',
};

const COLUMNS = {
  mohSound: 'moh_sound', announceSound: 'announce_sound', announceFrequency: 'announce_frequency',
  recordTemplate: 'record_template', timeBaseScore: 'time_base_score', maxWaitTimeNoAgent: 'max_wait_time_w_no_agent',
  maxWaitTimeNoAgentReached: 'max_wait_time_no_agent_reached', tierRulesApply: 'tier_rules_apply',
  tierRuleWaitSecond: 'tier_rule_wait_second', tierRuleWaitMultiplyLevel: 'tier_rule_wait_multiply_level',
  tierRuleNoAgentNoWait: 'tier_rule_no_agent_no_wait', discardAbandonedAfter: 'discard_abandoned_after',
  abandonedResumeAllowed: 'abandoned_resume_allowed', ringProgressivelyDelay: 'ring_progressively_delay',
  skipAgentsWithExternalCalls: 'skip_agents_with_external_calls', positionAnnounceEnabled: 'position_announce_enabled',
  positionAnnounceInterval: 'position_announce_interval', positionAnnounceText: 'position_announce_text',
};

/** A queue row from the API → form values (defaults for anything missing). */
export function optionsFromQueue(q = {}) {
  const out = {};
  for (const [key, col] of Object.entries(COLUMNS)) {
    const v = q[col];
    out[key] = v === undefined || v === null ? OPTION_DEFAULTS[key] : v;
  }
  return out;
}

const SOUND_RE = /^[^\s"<>]{1,255}$/;

/** Plain-words check before saving; null when fine. The server checks again. */
export function optionsError(v) {
  for (const [k, what] of [['mohSound', 'Hold music'], ['announceSound', 'Announcement sound'], ['recordTemplate', 'Recording file name']]) {
    const s = String(v[k] ?? '').trim();
    if (s && !SOUND_RE.test(s)) return `${what} cannot contain spaces, quotes, < or >.`;
  }
  const t = String(v.positionAnnounceText ?? '').trim();
  if (t && !t.includes('{n}')) return 'Position announcement: put {n} where the caller\'s number goes.';
  if (v.positionAnnounceEnabled) {
    const n = Number(v.positionAnnounceInterval);
    if (!Number.isInteger(n) || n < 15 || n > 3600) return 'Position announcement: repeat every 15 to 3600 seconds.';
  }
  return null;
}

function Num({ label, hint, value, onChange, min = 0, max = 86400 }) {
  return (
    <FormField label={label} hint={hint}>
      <input type="number" min={min} max={max} step="1" value={value} aria-label={label}
        onChange={(e) => onChange(e.target.value === '' ? '' : Number(e.target.value))} className={inputClass} />
    </FormField>
  );
}

function Check({ label, hint, checked, onChange }) {
  return (
    <label className="flex items-start gap-2 mb-3 text-[0.8125rem] text-ink">
      <input type="checkbox" className="mt-0.5" checked={Boolean(checked)} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}{hint && <span className="block text-xs text-ink-dim">{hint}</span>}</span>
    </label>
  );
}

const Section = ({ title, children, open = false }) => (
  <details className="border-t border-border pt-3 mt-2 group" open={open}>
    <summary className="cursor-pointer text-[0.8125rem] font-semibold text-ink mb-3 select-none">{title}</summary>
    {children}
  </details>
);

/** `value` = the queue form (with the option keys), `onChange(patch)`. */
export default function QueueOptionsFields({ value, onChange, ttsAvailable = true }) {
  const v = value;
  const set = (k) => (x) => onChange({ [k]: x });

  return (
    <div aria-label="FreeSWITCH queue options">
      <Section title="Waiting and no agents">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4">
          <Num label="Max wait with no agent logged in (sec)" value={v.maxWaitTimeNoAgent} onChange={set('maxWaitTimeNoAgent')}
            hint="0 = keep waiting. After this the caller leaves the queue (then the steps under “When nobody answers”)." />
          <Num label="Turn new callers away for (sec)" value={v.maxWaitTimeNoAgentReached} onChange={set('maxWaitTimeNoAgentReached')}
            hint="After that happened, new callers leave at once for this long." />
        </div>
      </Section>

      <Section title="Caller experience">
        <FormField label="Hold music" hint="local_stream://moh, a file path, or a FreeSWITCH variable such as $${hold_music}.">
          <input value={v.mohSound} onChange={(e) => set('mohSound')(e.target.value)} className={inputClass} aria-label="Hold music" />
        </FormField>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4">
          <FormField label="Repeating announcement" hint="Played over the hold music, e.g. ivr/ivr-hold_connect_call.wav. Empty = none.">
            <input value={v.announceSound} onChange={(e) => set('announceSound')(e.target.value)} className={inputClass}
              aria-label="Repeating announcement" placeholder="None" />
          </FormField>
          <Num label="Every (sec)" value={v.announceFrequency} onChange={set('announceFrequency')} hint="0 = off." />
        </div>
        <FormField label="Record calls to" hint="Empty = not recorded by the queue. Example: $${recordings_dir}/${strftime(%Y-%m-%d)}/${uuid}.wav">
          <input value={v.recordTemplate} onChange={(e) => set('recordTemplate')(e.target.value)} className={inputClass}
            aria-label="Recording file name" placeholder="Not recorded" />
        </FormField>
      </Section>

      <Section title="Position announcement (“you are caller number 4”)">
        <Check label="Tell waiting callers their place in the queue" checked={v.positionAnnounceEnabled}
          onChange={set('positionAnnounceEnabled')} />
        <div className={v.positionAnnounceEnabled ? '' : 'opacity-60'}>
          <Num label="Repeat every (sec)" value={v.positionAnnounceInterval} onChange={set('positionAnnounceInterval')} min={15} max={3600}
            hint="The first time after the caller has waited this long." />
          <FormField label="What callers hear"
            hint={ttsAvailable
              ? 'Spoken by Piper; {n} is the caller\'s place (1 to 20). Empty = your own recordings position_1.wav … position_20.wav in the cc sounds folder.'
              : 'Typed text needs the Piper service (PIPER_URL). Without it, record position_1.wav … position_20.wav into the cc sounds folder and leave this empty.'}>
            <input value={v.positionAnnounceText} maxLength={300} disabled={!v.positionAnnounceEnabled}
              onChange={(e) => set('positionAnnounceText')(e.target.value)} className={inputClass}
              aria-label="Position announcement text" placeholder="You are caller number {n} in the queue." />
          </FormField>
        </div>
      </Section>

      <Section title="Tiers (agent levels)">
        <Check label="Use tier rules" hint="Agents in higher levels are only tried after the caller waited a while."
          checked={v.tierRulesApply} onChange={set('tierRulesApply')} />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4">
          <Num label="Wait per level (sec)" value={v.tierRuleWaitSecond} onChange={set('tierRuleWaitSecond')} />
        </div>
        <Check label="Multiply the wait by the level" hint="Level 3 waits 3 × the time above."
          checked={v.tierRuleWaitMultiplyLevel} onChange={set('tierRuleWaitMultiplyLevel')} />
        <Check label="Skip a level with nobody free" hint="Go to the next level at once when nobody in a level can take calls."
          checked={v.tierRuleNoAgentNoWait} onChange={set('tierRuleNoAgentNoWait')} />
      </Section>

      <Section title="Abandoned calls and other settings">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4">
          <Num label="Keep a hung-up caller's place for (sec)" value={v.discardAbandonedAfter} onChange={set('discardAbandonedAfter')} />
          <FormField label="Waiting time counts from" hint="Matters when callers move between queues.">
            <select value={v.timeBaseScore} onChange={(e) => set('timeBaseScore')(e.target.value)} className={inputClass} aria-label="Waiting time counts from">
              <option value="queue" className="dark:bg-panel-surface bg-white">Joining this queue</option>
              <option value="system" className="dark:bg-panel-surface bg-white">The start of the call</option>
            </select>
          </FormField>
        </div>
        <Check label="Callers who call back within that time keep their place" checked={v.abandonedResumeAllowed}
          onChange={set('abandonedResumeAllowed')} />
        <Check label="Skip agents who are on another (non-queue) call" checked={v.skipAgentsWithExternalCalls}
          onChange={set('skipAgentsWithExternalCalls')} />
        <Num label="Ring Progressively: add an agent every (sec)" value={v.ringProgressivelyDelay} onChange={set('ringProgressivelyDelay')}
          hint="Only used with the Ring Progressively strategy." />
      </Section>
    </div>
  );
}
