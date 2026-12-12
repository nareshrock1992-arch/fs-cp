import { FormField, inputClass } from '../form.jsx';

// "When nobody answers" section of the queue form (admin): what a caller gets when the
// queue lets them go (no agent logged in, or the max wait ran out). The phone system runs
// it through freeswitch/scripts/cc_overflow.lua, placed after the queue's callcenter line.
// Defaults match the backend (services/overflowFileService.js): off.

export const OVERFLOW_DEFAULTS = {
  enabled: false, announce_message: null, announce_text: null, retries: 0, skip_retries_no_agent: true,
  final_action: 'hangup', final_target: null, final_context: null, final_message: null, final_text: null,
};

const KEYS = Object.keys(OVERFLOW_DEFAULTS);
export const SOUND_FILE_RE = /^[A-Za-z0-9_-]+\.(wav|mp3)$/;

const ACTIONS = [
  { value: 'hangup',    label: 'Play the message, then end the call' },
  { value: 'voicemail', label: 'Leave a voicemail' },
  { value: 'transfer',  label: 'Transfer to an extension, IVR or outside number' },
  { value: 'queue',     label: 'Go to another queue' },
  { value: 'callback',  label: 'Add a callback request, then end the call' },
];

/** Only the fields the backend takes. */
export function overflowPayload(v) {
  const out = {};
  for (const k of KEYS) out[k] = v?.[k] ?? OVERFLOW_DEFAULTS[k];
  for (const k of ['announce_message', 'announce_text', 'final_message', 'final_text', 'final_target', 'final_context']) {
    out[k] = String(out[k] ?? '').trim() || null;
  }
  out.retries = Number(out.retries) || 0;
  return out;
}

/** Plain-words check before saving; null when fine. The server checks again. */
export function overflowError(v) {
  if (!v?.enabled) return null;
  const p = overflowPayload(v);
  if (!Number.isInteger(p.retries) || p.retries < 0 || p.retries > 10) return 'When nobody answers: retries must be 0 to 10.';
  for (const k of ['announce_message', 'final_message']) {
    if (p[k] && !SOUND_FILE_RE.test(p[k])) return 'When nobody answers: use a sound file name such as all_agents_busy.wav.';
  }
  if (p.final_action === 'voicemail' && !p.final_target) return 'When nobody answers: enter the voicemail box.';
  if (p.final_action === 'transfer' && !p.final_target) return 'When nobody answers: enter where callers are transferred to.';
  if (p.final_action === 'queue' && !p.final_target) return 'When nobody answers: choose the other queue.';
  return null;
}

/** A message the admin either types (Piper) or names as a recording. */
function Message({ label, hint, text, file, onText, onFile, disabled, ttsAvailable, placeholder }) {
  const typed = text !== null && text !== undefined && (ttsAvailable || text);
  return (
    <FormField label={label} hint={hint}>
      <span className="flex gap-2">
        <select className={`${inputClass} w-36 shrink-0`} disabled={disabled} aria-label={`${label}: typed or recorded`}
          value={typed ? 'text' : 'file'}
          onChange={(e) => { if (e.target.value === 'text') { onText(''); onFile(null); } else { onText(null); } }}>
          {ttsAvailable && <option value="text" className="dark:bg-panel-surface bg-white">Typed text</option>}
          <option value="file" className="dark:bg-panel-surface bg-white">Recording</option>
        </select>
        {typed
          ? <input className={inputClass} value={text} maxLength={300} disabled={disabled} aria-label={label}
              placeholder={placeholder} onChange={(e) => onText(e.target.value)} />
          : <input className={inputClass} value={file || ''} maxLength={64} disabled={disabled} aria-label={`${label} file`}
              placeholder="None, or e.g. all_agents_busy.wav" onChange={(e) => onFile(e.target.value || null)} />}
      </span>
    </FormField>
  );
}

/** `value` = rule, `onChange(next)`; `queues` for "another queue"; `selfName` = this queue. */
export default function QueueOverflowFields({ value, onChange, queues = [], selfName, ttsAvailable = false, status = null }) {
  const v = value || OVERFLOW_DEFAULTS;
  const set = (patch) => onChange({ ...v, ...patch });
  const on = Boolean(v.enabled);
  const others = queues.filter((q) => q.name !== selfName);
  const name = selfName || 'support@default';

  return (
    <fieldset aria-label="When nobody answers" className="border-t border-border pt-4 mt-2">
      <legend className="text-[0.8125rem] font-semibold text-ink mb-3">When nobody answers</legend>
      <p className="text-xs text-ink-dim mb-3">
        The queue lets a caller go when no agent is logged in (see “Max wait with no agent logged in”) or when the
        max wait time runs out. Choose what happens next.
      </p>
      <label className="flex items-center gap-2 mb-4 text-[0.8125rem] text-ink">
        <input type="checkbox" checked={on} onChange={(e) => set({ enabled: e.target.checked })} />
        Use these steps for this queue
      </label>

      <div className={on ? '' : 'opacity-60'}>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4">
          <FormField label="Try the queue again" hint="0–10 more times before the final step.">
            <input type="number" min="0" max="10" step="1" className={inputClass} disabled={!on} value={v.retries}
              aria-label="Retries" onChange={(e) => set({ retries: e.target.value === '' ? '' : Number(e.target.value) })} />
          </FormField>
          <div className="flex items-center">
            <label className="flex items-start gap-2 mb-4 text-[0.8125rem] text-ink">
              <input type="checkbox" className="mt-0.5" disabled={!on} checked={v.skip_retries_no_agent}
                onChange={(e) => set({ skip_retries_no_agent: e.target.checked })} />
              <span>No retries when nobody is logged in<span className="block text-xs text-ink-dim">Go straight to the final step.</span></span>
            </label>
          </div>
        </div>
        <Message label="Before each retry, play" disabled={!on || !Number(v.retries)} ttsAvailable={ttsAvailable}
          text={v.announce_text} file={v.announce_message}
          onText={(t) => set({ announce_text: t })} onFile={(f) => set({ announce_message: f })}
          placeholder="All our agents are busy. Please stay on the line." />

        <p className="text-[0.8125rem] font-medium text-ink mb-2">Then</p>
        <div className="space-y-2 mb-4 text-[0.8125rem] text-ink">
          {ACTIONS.map((a) => (
            <label key={a.value} className="flex items-center gap-2">
              <input type="radio" name="overflow-final" disabled={!on} checked={v.final_action === a.value}
                onChange={() => set({ final_action: a.value, final_target: null, final_context: null })} />
              {a.label}
            </label>
          ))}
        </div>
        {v.final_action === 'voicemail' && (
          <FormField label="Voicemail box" hint="The mailbox number, e.g. 1000.">
            <input className={inputClass} disabled={!on} value={v.final_target || ''} maxLength={64} aria-label="Voicemail box"
              onChange={(e) => set({ final_target: e.target.value })} />
          </FormField>
        )}
        {v.final_action === 'transfer' && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4">
            <FormField label="Transfer to" hint="Extension, IVR extension or number.">
              <input className={inputClass} disabled={!on} value={v.final_target || ''} maxLength={64} aria-label="Transfer to"
                onChange={(e) => set({ final_target: e.target.value })} />
            </FormField>
            <FormField label="Dialplan context" hint="Empty = default.">
              <input className={inputClass} disabled={!on} value={v.final_context || ''} maxLength={64} aria-label="Dialplan context"
                placeholder="default" onChange={(e) => set({ final_context: e.target.value })} />
            </FormField>
          </div>
        )}
        {v.final_action === 'queue' && (
          <FormField label="Other queue">
            <select className={inputClass} disabled={!on} value={v.final_target || ''} aria-label="Other queue"
              onChange={(e) => set({ final_target: e.target.value || null })}>
              <option value="" className="dark:bg-panel-surface bg-white">Choose a queue…</option>
              {others.map((q) => <option key={q.name} value={q.name} className="dark:bg-panel-surface bg-white">{q.display_name || q.name}</option>)}
            </select>
          </FormField>
        )}
        {v.final_action === 'callback' && (
          <p className="text-xs text-ink-dim mb-3">
            The caller's number goes on this queue's callback list (Callbacks page), due at the next calling-hours time.
            One open callback per number.
          </p>
        )}
        <Message label="Final message" disabled={!on} ttsAvailable={ttsAvailable}
          text={v.final_text} file={v.final_message}
          onText={(t) => set({ final_text: t })} onFile={(f) => set({ final_message: f })}
          placeholder={v.final_action === 'callback' ? 'Thank you. We will call you back as soon as possible.' : 'Sorry, nobody can take your call right now.'} />

        <div className="text-xs text-ink-dim space-y-1 mb-2" aria-label="Phone system setup">
          <p>Needs this line right after the queue's callcenter line in the dialplan (once per queue):</p>
          <code className="block font-mono text-[0.6875rem] bg-surface-2 dark:bg-panel-raised rounded px-2 py-1 break-all">
            {`<action application="lua" data="cc_overflow.lua ${name}"/>`}
          </code>
          {!ttsAvailable && <p>Typed text needs the Piper service (PIPER_URL on the portal server); recordings work without it.</p>}
          {status?.enabled === false && <p>The overflow files are off: CC_HOURS_DIR is not set on the portal server.</p>}
          {status?.error && <p className="text-lamp-alert">{status.error}</p>}
        </div>
      </div>
    </fieldset>
  );
}
