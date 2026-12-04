// Callbacks (M8 part 3a) — small pure helpers for the Agent Desktop card and form.

export const RESULTS = [
  { value: 'reached', label: 'Reached' },
  { value: 'no_answer', label: 'No answer' },
  { value: 'busy', label: 'Busy' },
  { value: 'left_message', label: 'Left a message' },
  { value: 'wrong_number', label: 'Wrong number' },
];

const CALLBACK_RE = /call[\s_-]*back/i;

/** True for an outcome that promises a callback (e.g. M1 "Callback needed"). */
export function isCallbackOutcome(nameOrCode) {
  return CALLBACK_RE.test(String(nameOrCode || ''));
}

/** Split open callbacks into "due now" and "later" (by next try time). */
export function groupCallbacks(list = [], nowMs = Date.now()) {
  const due = [];
  const later = [];
  for (const c of list) {
    const t = Date.parse(c.next_attempt_at);
    (Number.isFinite(t) && t > nowMs ? later : due).push(c);
  }
  return { due, later };
}

/** "Attempt 2 of 3" — the attempt the next call will be. */
export function attemptLabel(c) {
  const next = (Number(c.attempts) || 0) + 1;
  return c.max_attempts ? `Attempt ${Math.min(next, c.max_attempts)} of ${c.max_attempts}` : `Attempt ${next}`;
}

const pad = (n) => String(n).padStart(2, '0');

/** Short local time: "14:30" today, "Tue 14:30" within a week, else "5 Dec 14:30". */
export function whenLabel(iso, nowMs = Date.now()) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const now = new Date(nowMs);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return hm;
  const days = (d - now) / 86_400_000;
  if (days > -6 && days < 6) return `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${hm}`;
  return `${d.getDate()} ${d.toLocaleDateString(undefined, { month: 'short' })} ${hm}`;
}

/** What to show for "due": "as soon as possible" for ASAP callbacks never tried yet. */
export function dueLabel(c, nowMs = Date.now()) {
  if (c.asap && !c.attempts) return 'as soon as possible';
  return `due ${whenLabel(c.next_attempt_at, nowMs)}`;
}

/**
 * The API body for the schedule form.
 * form = { queue, number, name, note, when: 'asap'|'today'|'date', time: 'HH:MM', date: 'YYYY-MM-DDTHH:MM', owner }
 * Times are the agent's local (browser) time. Returns { body } or { error }.
 */
export function schedulePayload(form, now = new Date()) {
  const base = {
    queue: form.queue,
    number: String(form.number || '').trim(),
    name: String(form.name || '').trim() || undefined,
    note: String(form.note || '').trim() || undefined,
    owner: form.owner,
    origin_call_uuid: form.origin_call_uuid || undefined,
  };
  if (!base.queue) return { error: 'Choose a queue for this callback.' };
  if (!base.number) return { error: 'Enter the number to call back.' };
  if (form.when === 'asap') return { body: { ...base, when: 'asap' } };
  if (form.when === 'today') {
    const m = /^(\d{2}):(\d{2})$/.exec(form.time || '');
    if (!m) return { error: 'Choose a time.' };
    const d = new Date(now);
    d.setHours(Number(m[1]), Number(m[2]), 0, 0);
    return { body: { ...base, when: 'at', at: d.toISOString() } };
  }
  if (form.when === 'date') {
    const d = new Date(form.date || '');
    if (Number.isNaN(d.getTime())) return { error: 'Choose a date and time.' };
    return { body: { ...base, when: 'at', at: d.toISOString() } };
  }
  return { error: 'Choose when to call back.' };
}
