import { FormField, inputClass } from '../form.jsx';

// M8 part 3a — per-queue callback rules (admin). Defaults match the backend
// (services/callbackService.js DEFAULT_SETTINGS); the backend validates again.
export const CALLBACK_DEFAULTS = {
  agent_callbacks_enabled: true,
  max_attempts: 3,
  retry_minutes: 15,
  expire_hours: 72,
  calling_hours_enabled: true,
  calling_start: '09:00',
  calling_end: '18:00',
  calling_timezone: null,
  default_owner: 'queue',
};

/** Only the fields the backend accepts (drops effective_timezone etc.). */
export function callbackPayload(v) {
  const out = {};
  for (const k of Object.keys(CALLBACK_DEFAULTS)) out[k] = v?.[k] ?? CALLBACK_DEFAULTS[k];
  out.calling_timezone = v?.calling_timezone || null;
  return out;
}

/** Plain-words check before saving; null when fine. */
export function callbackSettingsError(v) {
  const n = (x, lo, hi) => Number.isInteger(Number(x)) && Number(x) >= lo && Number(x) <= hi;
  if (!n(v.max_attempts, 1, 10)) return 'Callbacks: attempts before giving up must be 1 to 10.';
  if (!n(v.retry_minutes, 1, 1440)) return 'Callbacks: wait between attempts must be 1 to 1440 minutes.';
  if (!n(v.expire_hours, 1, 720)) return 'Callbacks: give up after must be 1 to 720 hours.';
  if (v.calling_hours_enabled && !(v.calling_start < v.calling_end)) return 'Callbacks: calling hours must end after they start.';
  return null;
}

function zones() {
  try { return Intl.supportedValuesOf('timeZone'); } catch { return []; }
}

/**
 * The "Callbacks" section of the queue form. `value` = settings, `onChange(patch)`.
 * `businessZone` = the server's business time zone (used when none is chosen).
 */
export default function CallbackSettingsFields({ value, onChange, businessZone }) {
  const v = value || CALLBACK_DEFAULTS;
  const set = (patch) => onChange({ ...v, ...patch });
  const num = (k) => (e) => set({ [k]: e.target.value === '' ? '' : Number(e.target.value) });
  const enabled = v.agent_callbacks_enabled;

  return (
    <fieldset aria-label="Callbacks" className="border-t border-border pt-4 mt-2">
      <legend className="text-[0.8125rem] font-semibold text-ink mb-3">Callbacks</legend>
      <label className="flex items-center gap-2 mb-4 text-[0.8125rem] text-ink">
        <input type="checkbox" checked={enabled} onChange={(e) => set({ agent_callbacks_enabled: e.target.checked })} />
        Agents can schedule callbacks for this queue
      </label>

      <div className={enabled ? '' : 'opacity-60'}>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4">
          <FormField label="Attempts before giving up" hint="1–10">
            <input type="number" min="1" max="10" step="1" value={v.max_attempts} disabled={!enabled}
              onChange={num('max_attempts')} className={inputClass} />
          </FormField>
          <FormField label="Wait between attempts (minutes)" hint="1–1440">
            <input type="number" min="1" max="1440" step="1" value={v.retry_minutes} disabled={!enabled}
              onChange={num('retry_minutes')} className={inputClass} />
          </FormField>
          <FormField label="Give up if not done within (hours)" hint="1–720 · then the callback is marked Expired">
            <input type="number" min="1" max="720" step="1" value={v.expire_hours} disabled={!enabled}
              onChange={num('expire_hours')} className={inputClass} />
          </FormField>
          <FormField label="Who owns a new callback" hint="Agents can still choose when they schedule">
            <select value={v.default_owner} disabled={!enabled} onChange={(e) => set({ default_owner: e.target.value })}
              className={inputClass}>
              <option value="queue" className="dark:bg-panel-surface bg-white">Anyone in the queue</option>
              <option value="agent" className="dark:bg-panel-surface bg-white">The agent who scheduled it</option>
            </select>
          </FormField>
        </div>

        <label className="flex items-center gap-2 mb-4 text-[0.8125rem] text-ink">
          <input type="checkbox" checked={v.calling_hours_enabled} disabled={!enabled}
            onChange={(e) => set({ calling_hours_enabled: e.target.checked })} />
          Only call back during calling hours
        </label>
        {v.calling_hours_enabled && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4">
            <FormField label="Calling hours" hint="Every day of the week">
              <span className="flex items-center gap-2">
                <input type="time" aria-label="Calling hours start" value={v.calling_start} disabled={!enabled}
                  onChange={(e) => set({ calling_start: e.target.value })} className={inputClass} />
                <span className="text-ink-dim text-sm">to</span>
                <input type="time" aria-label="Calling hours end" value={v.calling_end} disabled={!enabled}
                  onChange={(e) => set({ calling_end: e.target.value })} className={inputClass} />
              </span>
            </FormField>
            <FormField label="Time zone">
              <select value={v.calling_timezone || ''} disabled={!enabled}
                onChange={(e) => set({ calling_timezone: e.target.value || null })} className={inputClass}>
                <option value="" className="dark:bg-panel-surface bg-white">
                  {businessZone ? `${businessZone} (business time zone)` : 'Business time zone'}
                </option>
                {zones().map((z) => <option key={z} value={z} className="dark:bg-panel-surface bg-white">{z}</option>)}
              </select>
            </FormField>
          </div>
        )}
      </div>

      <div className="opacity-60 text-[0.8125rem] text-ink-dim space-y-1">
        <label className="flex items-center gap-2">
          <input type="checkbox" disabled /> Let callers request a callback while waiting (“keep your place”)
        </label>
        <p className="text-xs">Caller ID for callbacks: uses the agent’s normal outbound caller ID.</p>
        <p className="text-xs">Coming soon — needs phone-system setup.</p>
      </div>
    </fieldset>
  );
}
