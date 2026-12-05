import { hoursState } from '../lib/hoursText.js';

const TONE = {
  open:    'text-lamp-available border-lamp-available/30',
  closed:  'text-lamp-alert border-lamp-alert/30',
  holiday: 'text-lamp-warn border-lamp-warn/30',
  unknown: 'text-ink-faint border-border',
};

/** Open / Closed / "Closed · <holiday>" — one small outlined badge (M4a). */
export default function HoursBadge({ now, label }) {
  const s = hoursState(now);
  return (
    <span className={`inline-flex items-center rounded border px-1.5 text-[0.6875rem] font-medium whitespace-nowrap ${TONE[s.tone]}`}>
      {label || s.label}
    </span>
  );
}
