// Business hours (M4a): plain words for what the API returns. Pure functions, easy to test.

/** Days in the order an admin reads them (Monday first). weekday 0 = Sunday, as the API. */
export const WEEK = [
  { weekday: 1, name: 'Monday' }, { weekday: 2, name: 'Tuesday' }, { weekday: 3, name: 'Wednesday' },
  { weekday: 4, name: 'Thursday' }, { weekday: 5, name: 'Friday' }, { weekday: 6, name: 'Saturday' },
  { weekday: 0, name: 'Sunday' },
];

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export const isTime = (t) => TIME_RE.test(String(t || ''));
export const isCloseTime = (t) => isTime(t) || t === '24:00';

/**
 * What to show for "right now". `now` = { open, reason, closure_name } (or null).
 * tone: open | closed | holiday | unknown
 */
export function hoursState(now) {
  if (!now) return { label: '—', tone: 'unknown' };
  if (now.reason === 'holiday') return { label: now.closure_name ? `Closed · ${now.closure_name}` : 'Closed · holiday', tone: 'holiday' };
  if (now.reason === 'special_hours') return { label: now.closure_name ? `Open · ${now.closure_name} hours` : 'Open · special hours', tone: 'open' };
  return now.open ? { label: 'Open', tone: 'open' } : { label: 'Closed', tone: 'closed' };
}

function parts(ms, timeZone) {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const o = {};
  for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value;
  if (o.hour === '24') o.hour = '00';
  return o;
}
const dayNumber = (p) => Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day)) / 86_400_000;

/**
 * "Closes today 18:00" / "Opens tomorrow 08:00" / "Opens Mon 14 Dec 08:00" — in the schedule's own time zone.
 * No change ahead: says why instead of a blank.
 */
export function describeNextChange(now, timeZone, nowMs = Date.now()) {
  if (!now) return '—';
  const verb = now.open ? 'Closes' : 'Opens';
  if (!now.next_change_at) return now.open ? 'Always open (no closing time ahead)' : 'Does not open in the next 14 days';
  const at = new Date(now.next_change_at).getTime();
  if (!Number.isFinite(at)) return '—';
  let tz = timeZone || undefined;
  let a; let b;
  try { a = parts(at, tz); b = parts(nowMs, tz); } catch { tz = undefined; a = parts(at, tz); b = parts(nowMs, tz); }
  const diff = dayNumber(a) - dayNumber(b);
  const time = `${a.hour}:${a.minute}`;
  if (diff === 0) return `${verb} today ${time}`;
  if (diff === 1) return `${verb} tomorrow ${time}`;
  const day = new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(at));
  return `${verb} ${day} ${time}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** '2027-03-30' -> { d: 30, m: 'Mar', y: 2027 } (no time-zone shifts). */
function ymd(s) {
  const [y, m, d] = String(s).slice(0, 10).split('-').map(Number);
  return { y, m: MONTHS[m - 1] || '?', d };
}
/** "24 Dec 2026" or "30 Mar – 1 Apr 2027". */
export function formatRange(start, end) {
  const a = ymd(start); const b = ymd(end || start);
  if (a.y === b.y && a.m === b.m && a.d === b.d) return `${a.d} ${a.m} ${a.y}`;
  if (a.y === b.y) return `${a.d} ${a.m} – ${b.d} ${b.m} ${b.y}`;
  return `${a.d} ${a.m} ${a.y} – ${b.d} ${b.m} ${b.y}`;
}

/** "Closed all day" / "Open 08:00–12:00 only". */
export function closureHours(c) {
  return c?.open && c?.close ? `Open ${c.open}–${c.close} only` : 'Closed all day';
}

/** Names of the queues using a schedule, or "—". */
export const usedByText = (used) => {
  const q = used?.queues || [];
  return q.length ? q.join(', ') : '—';
};

/**
 * M4c — why a schedule could not be deleted because fs-enrs uses it
 * (409 { error: 'SCHEDULE_IN_USE', used_by: [{ app, kind, ref_name }] }), in plain words:
 * "This schedule can't be deleted. Used by IVR: Main menu, Night line. Used by notification campaign: Outage."
 * Returns null for any other answer.
 */
const USAGE_KIND_WORDS = { ivr: 'IVR', ens: 'notification campaign' };
export function scheduleInUseText(data) {
  if (data?.error !== 'SCHEDULE_IN_USE' || !Array.isArray(data.used_by)) return null;
  const byKind = new Map();
  for (const u of data.used_by) {
    const words = USAGE_KIND_WORDS[u?.kind] || 'another app';
    if (!byKind.has(words)) byKind.set(words, []);
    if (u?.ref_name && !byKind.get(words).includes(u.ref_name)) byKind.get(words).push(u.ref_name);
  }
  const parts = [...byKind].map(([words, names]) => ` Used by ${words}: ${names.join(', ') || 'unnamed'}.`);
  return `This schedule can't be deleted.${parts.join('') || ' It is still in use.'}`;
}

/** Admin sentence for the result of "Check a time" (the next change is shown as a full date: it is relative to the time checked). */
export function describeCheck(r, timeZone) {
  if (!r) return '';
  const st = hoursState(r);
  // The label already names the holiday ("Closed · Eid"), so the sentence does not repeat it.
  const why = r.reason === 'holiday' ? 'Holiday or closure.'
    : r.reason === 'special_hours' ? 'Shorter hours that day.' : '';
  let next = '';
  if (r.next_change_at) {
    const tz = timeZone || r.timezone || undefined;
    const t = new Date(r.next_change_at);
    let when;
    try {
      const day = new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: 'numeric', month: 'short' }).format(t);
      const hm = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(t);
      when = `${day} ${hm}`;
    } catch { when = t.toISOString(); }
    next = `${r.open ? 'Closes' : 'Opens'} ${when}.`;
  }
  return [st.label + '.', why, next].filter(Boolean).join(' ');
}

/** "just now", "5 min ago", "3 h ago", "2 days ago" — for "phone system updated …". "—" when unknown. */
export function updatedAgo(iso, nowMs = Date.now()) {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return '—';
  const min = Math.floor(Math.max(0, nowMs - t) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.floor(h / 24)} days ago`;
}

/**
 * The one status line on the Business hours page, from GET /schedules/phone-status.
 * tone: ok | warn | off. `status` null = could not be checked.
 */
export function phoneStatusLine(status, nowMs = Date.now()) {
  if (!status) return { tone: 'off', text: 'Could not check whether calls follow these hours.', detail: null };
  if (!status.enabled) return { tone: 'off', text: 'Calls do not follow these hours yet (phone system step not switched on).', detail: null };
  if (!status.ok) {
    return { tone: 'warn', text: 'The phone system could not be updated — callers go to the queue as normal.', detail: status.error || null };
  }
  const when = status.last_written_at ? `phone system updated ${updatedAgo(status.last_written_at, nowMs)}` : 'phone system not updated yet';
  return { tone: 'ok', text: `Calls follow these hours · ${when}`, detail: null };
}
