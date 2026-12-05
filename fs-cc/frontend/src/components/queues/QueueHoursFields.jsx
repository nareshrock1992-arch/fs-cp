import { FormField, inputClass } from '../form.jsx';
import HoursBadge from '../HoursBadge.jsx';
import { describeNextChange } from '../../lib/hoursText.js';

// The "Opening hours" section of the queue form (admin). M4b: new callers follow it once the phone-system step is on.
// Defaults match the backend (no row = always open, closed message then end).
// 4b offers: closed message then end, or then another queue. An outside number comes later (the API refuses it).
export const HOURS_DEFAULTS = { schedule_id: null, closed_action: 'message', closed_target: null, closed_message: null };

/** A sound file in the phone system's cc sounds folder, e.g. closed_main_office.wav (same rule as the API). */
export const SOUND_FILE_RE = /^[A-Za-z0-9_-]+\.(wav|mp3)$/;

/**
 * Only the fields the backend accepts. Closed-action details are dropped when they do not apply.
 * "Always open" removes the row, so the rest is sent as defaults. An old "outside number" choice
 * (saved in 4a) is sent as the closed message, which is also what callers get today.
 */
export function hoursPayload(v) {
  if (!v?.schedule_id) return { ...HOURS_DEFAULTS };
  const action = v.closed_action === 'queue' ? 'queue' : 'message';
  return {
    schedule_id: Number(v.schedule_id),
    closed_action: action,
    closed_target: action === 'queue' ? (String(v.closed_target || '').trim() || null) : null,
    closed_message: String(v.closed_message || '').trim() || null,
  };
}

/** Plain-words check before saving; null when fine. The server checks again. */
export function hoursError(v) {
  if (!v?.schedule_id) return null;
  const t = String(v.closed_target || '').trim();
  if (v.closed_action === 'queue' && !t) return 'Opening hours: choose which queue callers go to when you are closed.';
  const msg = String(v.closed_message || '').trim();
  if (msg && !SOUND_FILE_RE.test(msg)) return 'Opening hours: use a sound file name such as closed_main_office.wav, or leave the closed message empty for the standard message.';
  return null;
}

/**
 * `value` = this queue's hours settings, `onChange(next)`.
 * `schedules` = GET /schedules (for the picker and the live hint), `queues` = other queues for "go to another queue".
 */
export default function QueueHoursFields({ value, onChange, schedules = [], queues = [], selfName }) {
  const v = value || HOURS_DEFAULTS;
  const set = (patch) => onChange({ ...v, ...patch });
  const chosen = schedules.find((s) => String(s.id) === String(v.schedule_id));
  const has = Boolean(v.schedule_id);
  const oldNumber = v.closed_action === 'number';
  const action = v.closed_action === 'queue' ? 'queue' : 'message';
  const others = queues.filter((q) => q.name !== selfName);

  return (
    <fieldset aria-label="Opening hours" className="border-t border-border pt-4 mt-2">
      <legend className="text-[0.8125rem] font-semibold text-ink mb-3">Opening hours</legend>
      <FormField label="Opening hours">
        <select className={inputClass} value={v.schedule_id ?? ''} aria-label="Opening hours schedule"
          onChange={(e) => set({ schedule_id: e.target.value ? Number(e.target.value) : null })}>
          <option value="" className="dark:bg-panel-surface bg-white">Always open (no schedule)</option>
          {schedules.map((s) => <option key={s.id} value={s.id} className="dark:bg-panel-surface bg-white">{s.name}</option>)}
        </select>
        {chosen && (
          <span className="flex items-center gap-2 text-xs text-ink-dim mt-1.5">
            Right now: <HoursBadge now={chosen.now} /> {describeNextChange(chosen.now, chosen.effective_timezone || chosen.timezone)}
          </span>
        )}
      </FormField>

      <div className={has ? '' : 'opacity-60'}>
        <p className="text-[0.8125rem] font-medium text-ink mb-2">When you are closed, new callers…</p>
        <div className="space-y-2 mb-4 text-[0.8125rem] text-ink">
          <label className="flex items-center gap-2">
            <input type="radio" name="closed-action" disabled={!has} checked={action === 'message'} onChange={() => set({ closed_action: 'message', closed_target: null })} />
            Hear the closed message, then the call ends
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" name="closed-action" disabled={!has} checked={action === 'queue'} onChange={() => set({ closed_action: 'queue', closed_target: null })} />
            Hear the closed message, then go to another queue
          </label>
          {action === 'queue' && has && (
            <div className="ml-6">
              <select className={inputClass} value={v.closed_target || ''} aria-label="Queue to go to when closed"
                onChange={(e) => set({ closed_target: e.target.value || null })}>
                <option value="" className="dark:bg-panel-surface bg-white">Choose a queue…</option>
                {others.map((q) => <option key={q.name} value={q.name} className="dark:bg-panel-surface bg-white">{q.display_name || q.name}</option>)}
              </select>
              <span className="block text-xs text-ink-dim mt-1">For example a 24×7 overflow team.</span>
            </div>
          )}
          <label className="flex items-center gap-2 opacity-60">
            <input type="radio" name="closed-action" disabled /> Go to an outside number
            <span className="rounded border border-border px-1 text-[0.6875rem] text-ink-faint">Comes later</span>
          </label>
          <label className="flex items-center gap-2 opacity-60">
            <input type="radio" name="closed-action" disabled /> Leave a message or ask for a callback
            <span className="rounded border border-border px-1 text-[0.6875rem] text-ink-faint">Comes later</span>
          </label>
          {oldNumber && has && (
            <p className="ml-6 text-xs text-ink-dim" role="note">
              This queue was set to send callers to an outside number. That comes later, so for now callers hear the closed message and the call ends. Saving keeps it that way.
            </p>
          )}
        </div>

        <FormField label="Closed message" hint="Leave empty for the standard message, or a sound file name such as closed_main_office.wav. Played on holidays too.">
          <input className={inputClass} value={v.closed_message || ''} maxLength={255} disabled={!has}
            aria-label="Closed message" placeholder="Standard message"
            onChange={(e) => set({ closed_message: e.target.value })} />
        </FormField>
        <ul className="text-xs text-ink-dim space-y-0.5" aria-label="Good to know">
          <li>Callers already waiting at closing time stay and are answered.</li>
          <li>If the hours cannot be read, callers go to the queue as normal.</li>
        </ul>
      </div>
    </fieldset>
  );
}
