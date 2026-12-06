import { query, pool } from '../db/pool.js';
import { config, isValidTimeZone } from '../config/index.js';
import { zonedWallTimeUTC, zonedDateAndMinutes, shiftDate } from '../utils/timezone.js';

// ─────────────────────────────────────────────────────────────────────────────
// Business hours and holidays (M4a) — rules + database helpers.
//
// The evaluator (`evaluate`) is pure: it takes a schedule object and an instant and
// says whether the schedule is open, why, and when that next changes. All time-zone
// work goes through utils/timezone.js (zonedDateAndMinutes / zonedWallTimeUTC) — no
// fixed offsets, no second time-zone implementation.
//
// Since 4b the phone system follows them: services/hoursFileService.js turns
// evaluate() into hours files that freeswitch/scripts/cc_hours.lua reads.
// ─────────────────────────────────────────────────────────────────────────────

export const MAX_WINDOWS_PER_DAY = 6;
export const MAX_CLOSURE_DAYS = 366;
export const SEARCH_DAYS = 14;
export const NAME_MAX = 64;
export const CLOSED_MESSAGE_MAX = 255;
export const CLOSED_ACTIONS = ['message', 'queue', 'number'];
export const CLOSED_MESSAGE_RE = /^[A-Za-z0-9_-]+\.(wav|mp3)$/;
export const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const DAY = 1440;
const MIN_MS = 60_000;
const TIME_RE = /^(\d{2}):(\d{2})(?::(\d{2}))?$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

// ── Small helpers ────────────────────────────────────────────────────────────

/**
 * "HH:MM" (or "HH:MM:SS" from the database) → minutes after midnight, or null.
 * 00:00–23:59; with allow24 also exactly 24:00 (= 1440, end of the day).
 */
export function parseTime(v, { allow24 = false } = {}) {
  const m = TIME_RE.exec(String(v ?? '').trim());
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2]), s = Number(m[3] ?? 0);
  if (h === 24 && mi === 0 && s === 0) return allow24 ? DAY : null;
  if (h > 23 || mi > 59 || s > 59) return null;
  return h * 60 + mi;
}

/** minutes → "HH:MM" (1440 → "24:00"). */
export function minutesToTime(n) {
  return `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
}

/** True for a real calendar date "YYYY-MM-DD". */
export function isValidDate(v) {
  const m = DATE_RE.exec(String(v ?? ''));
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

function weekdayOf(dateStr) {
  const [y, mo, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
}

function daysBetween(a, b) {
  const p = (s) => { const [y, mo, d] = s.split('-').map(Number); return Date.UTC(y, mo - 1, d); };
  return Math.round((p(b) - p(a)) / 86_400_000);
}

/** The time zone a schedule really uses (its own, or the business time zone). */
export function effectiveTimeZone(tz) {
  return tz && isValidTimeZone(tz) ? tz : config.businessTimezone;
}

// ── Validation ───────────────────────────────────────────────────────────────

/**
 * Weekly opening periods → { value: [{weekday, open, close}] ('HH:MM'), errors }.
 * Rules: weekday 0–6 (0 = Sunday); open 00:00–23:59; close 00:00–24:00 and ≠ open
 * (close before open = runs past midnight); max 6 periods per day; periods on one day
 * must not overlap, including the part of yesterday's period that runs past midnight.
 */
export function validateHours(hours) {
  const errors = [];
  if (hours === undefined || hours === null) return { value: [], errors };
  if (!Array.isArray(hours)) return { errors: ['Opening hours must be a list of periods'] };

  const value = [];
  for (const h of hours) {
    if (!h || typeof h !== 'object') { errors.push('Each opening period needs a day, an opening and a closing time'); continue; }
    const wd = typeof h.weekday === 'number' || (typeof h.weekday === 'string' && h.weekday !== '') ? Number(h.weekday) : NaN;
    if (!Number.isInteger(wd) || wd < 0 || wd > 6) {
      errors.push('Day of the week must be 0 (Sunday) to 6 (Saturday)'); continue;
    }
    const open = parseTime(h.open);
    const close = parseTime(h.close, { allow24: true });
    if (open == null || close == null) { errors.push(`${WEEKDAY_NAMES[wd]}: times must look like 09:00 (closing may be 24:00)`); continue; }
    if (open === close) { errors.push(`${WEEKDAY_NAMES[wd]}: opening and closing time cannot be the same`); continue; }
    value.push({ weekday: wd, open: minutesToTime(open), close: minutesToTime(close), o: open, c: close });
  }
  if (errors.length) return { errors };

  // Per-day count and overlap (each period is split into the part on its own day and the
  // part that runs past midnight into the next day).
  const segs = Array.from({ length: 7 }, () => []);
  const count = Array(7).fill(0);
  for (const w of value) {
    count[w.weekday] += 1;
    if (w.c > w.o) segs[w.weekday].push([w.o, w.c]);
    else {
      segs[w.weekday].push([w.o, DAY]);
      if (w.c > 0) segs[(w.weekday + 1) % 7].push([0, w.c]);
    }
  }
  for (let d = 0; d < 7; d += 1) {
    if (count[d] > MAX_WINDOWS_PER_DAY) errors.push(`${WEEKDAY_NAMES[d]}: no more than ${MAX_WINDOWS_PER_DAY} opening periods a day`);
    const s = segs[d].slice().sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < s.length; i += 1) {
      if (s[i][0] < s[i - 1][1]) { errors.push(`${WEEKDAY_NAMES[d]}: opening periods overlap`); break; }
    }
  }
  if (errors.length) return { errors };
  value.sort((a, b) => a.weekday - b.weekday || a.o - b.o);
  return { value: value.map(({ weekday, open, close }) => ({ weekday, open, close })), errors };
}

/** Schedule body { name, timezone|null, hours } → { value, errors }. */
export function validateSchedule(body) {
  const b = body && typeof body === 'object' ? body : {};
  const errors = [];
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!name) errors.push('Give the schedule a name');
  else if (name.length > NAME_MAX) errors.push(`Name can be at most ${NAME_MAX} characters`);
  let timezone = null;
  if (b.timezone !== undefined && b.timezone !== null && b.timezone !== '') {
    timezone = String(b.timezone);
    if (timezone.length > 64 || !isValidTimeZone(timezone)) errors.push('Time zone is not a known time zone');
  }
  const h = validateHours(b.hours);
  errors.push(...h.errors);
  return errors.length ? { errors } : { value: { name, timezone, hours: h.value }, errors };
}

/** Closure body { name, start_date, end_date, open|null, close|null } → { value, errors }. */
export function validateClosure(body) {
  const b = body && typeof body === 'object' ? body : {};
  const errors = [];
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!name) errors.push('Give the holiday or closure a name');
  else if (name.length > NAME_MAX) errors.push(`Name can be at most ${NAME_MAX} characters`);
  const start = b.start_date, end = b.end_date ?? b.start_date;
  if (!isValidDate(start) || !isValidDate(end)) errors.push('Dates must look like 2026-12-25');
  else if (end < start) errors.push('The last day cannot be before the first day');
  else if (daysBetween(start, end) + 1 > MAX_CLOSURE_DAYS) errors.push(`A closure can cover at most ${MAX_CLOSURE_DAYS} days`);

  const hasOpen = b.open !== undefined && b.open !== null && b.open !== '';
  const hasClose = b.close !== undefined && b.close !== null && b.close !== '';
  let open = null, close = null;
  if (hasOpen || hasClose) {
    const o = parseTime(b.open), c = parseTime(b.close, { allow24: true });
    if (!hasOpen || !hasClose) errors.push('Shorter hours need both an opening and a closing time');
    else if (o == null || c == null) errors.push('Times must look like 09:00 (closing may be 24:00)');
    else if (c <= o) errors.push('Shorter hours must close after they open on the same day');
    else { open = minutesToTime(o); close = minutesToTime(c); }
  }
  return errors.length ? { errors }
    : { value: { name, start_date: start, end_date: end, open, close }, errors };
}

// ── Evaluator (pure) ─────────────────────────────────────────────────────────

function prepare(schedule) {
  const tz = effectiveTimeZone(schedule?.timezone);
  const hours = (schedule?.hours || []).map((h) => ({
    weekday: Number(h.weekday), o: parseTime(h.open ?? h.open_time), c: parseTime(h.close ?? h.close_time, { allow24: true }),
  })).filter((h) => h.o != null && h.c != null && h.o !== h.c);
  const closures = (schedule?.closures || []).map((c) => {
    const o = parseTime(c.open ?? c.open_time), cl = parseTime(c.close ?? c.close_time, { allow24: true });
    return { name: c.name, start: c.start_date, end: c.end_date, o: o != null && cl != null ? o : null, c: o != null && cl != null ? cl : null };
  }).sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  return { tz, hours, closures };
}

/** The state at a local wall date + minutes after midnight. */
function stateAtWall(p, date, minutes) {
  const closure = p.closures.find((c) => c.start <= date && date <= c.end);
  if (closure) {
    if (closure.o == null) return { open: false, reason: 'holiday', closure_name: closure.name };
    const inside = minutes >= closure.o && minutes < closure.c;
    return { open: inside, reason: inside ? 'special_hours' : 'holiday', closure_name: closure.name };
  }
  const wd = weekdayOf(date);
  const yd = (wd + 6) % 7;
  let open = false;
  for (const h of p.hours) {
    if (h.weekday === wd) {
      if (h.c > h.o ? minutes >= h.o && minutes < h.c : minutes >= h.o) { open = true; break; }
    } else if (h.weekday === yd && h.c < h.o && minutes < h.c) { open = true; break; }
  }
  return { open, reason: open ? 'open' : 'closed', closure_name: null };
}

function stateAtInstant(p, ms) {
  const { date, minutes } = zonedDateAndMinutes(ms, p.tz);
  return stateAtWall(p, date, minutes);
}

// UTC offset (whole minutes, in ms) of the zone at an instant, read back through
// zonedDateAndMinutes — the shared helper stays the only time-zone implementation.
function offsetAt(p, ms) {
  const { date, minutes } = zonedDateAndMinutes(ms, p.tz);
  const [y, mo, d] = date.split('-').map(Number);
  return Math.round((Date.UTC(y, mo - 1, d) + minutes * MIN_MS - ms) / MIN_MS) * MIN_MS;
}

/**
 * Every real instant on local date `date` at which the state might change: each
 * boundary wall time (0, 1 or 2 instants — DST gaps/repeats) plus the DST jump itself.
 */
function dayCandidates(p, date) {
  const [y, mo, d] = date.split('-').map(Number);
  const dayStart = zonedWallTimeUTC(y, mo, d, 0, p.tz).getTime();
  const nd = shiftDate(date, 1).split('-').map(Number);
  const dayEnd = zonedWallTimeUTC(nd[0], nd[1], nd[2], 0, p.tz).getTime();
  const offA = offsetAt(p, dayStart);
  const offB = offsetAt(p, dayEnd - MIN_MS);
  const out = new Set([dayStart]);

  const marks = new Set([0]);
  const wd = weekdayOf(date), yd = (wd + 6) % 7;
  for (const h of p.hours) {
    if (h.weekday === wd) { marks.add(h.o); if (h.c < DAY && h.c > h.o) marks.add(h.c); }
    if (h.weekday === yd && h.c < h.o) marks.add(h.c);
  }
  for (const c of p.closures) {
    if (c.o != null && c.start <= date && date <= c.end) { marks.add(c.o); if (c.c < DAY) marks.add(c.c); }
  }
  const naiveDay = Date.UTC(y, mo - 1, d);
  for (const m of marks) {
    const wall = naiveDay + m * MIN_MS;
    for (const off of new Set([offA, offB])) {
      const t = wall - off;
      if (offsetAt(p, t) === off) out.add(t);       // the wall time really exists at t
    }
  }
  if (offA !== offB) {
    // The DST jump: binary search (minute resolution) for the first instant on the new offset.
    let lo = dayStart, hi = dayEnd - MIN_MS;
    while (hi - lo > MIN_MS) {
      const mid = lo + Math.floor((hi - lo) / 2 / MIN_MS) * MIN_MS;
      if (offsetAt(p, mid) === offA) lo = mid; else hi = mid;
    }
    out.add(hi);
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * Is the schedule open at `atMs`?
 * @param {{timezone?: string|null, hours: object[], closures: object[]}} schedule
 * @returns {{ open: boolean, reason: 'open'|'closed'|'holiday'|'special_hours',
 *             closure_name: string|null, next_change_at: string|null, timezone: string }}
 */
export function evaluate(schedule, atMs = Date.now()) {
  const p = prepare(schedule);
  const now = stateAtInstant(p, atMs);
  const limit = atMs + SEARCH_DAYS * 1440 * MIN_MS;
  let next = null;
  let date = zonedDateAndMinutes(atMs, p.tz).date;
  search:
  for (let i = 0; i <= SEARCH_DAYS + 1; i += 1, date = shiftDate(date, 1)) {
    for (const t of dayCandidates(p, date)) {
      if (t <= atMs) continue;
      if (t > limit) break search;
      if (stateAtInstant(p, t).open !== now.open) { next = t; break search; }
    }
  }
  return { ...now, next_change_at: next == null ? null : new Date(next).toISOString(), timezone: p.tz };
}

/** Evaluate at a local wall date + time ("YYYY-MM-DD", "HH:MM") in the schedule's zone. */
export function evaluateAtLocal(schedule, date, time) {
  const tz = effectiveTimeZone(schedule?.timezone);
  const [y, mo, d] = date.split('-').map(Number);
  return evaluate(schedule, zonedWallTimeUTC(y, mo, d, parseTime(time), tz).getTime());
}

// ── Queue closed action ──────────────────────────────────────────────────────

export const DEFAULT_QUEUE_HOURS = Object.freeze({
  schedule_id: null, schedule_name: null, closed_action: 'message', closed_target: null, closed_message: null,
});

/**
 * Body of PUT /api/queues/:queueName/hours → { value, errors }. Existence of the
 * schedule / target queue is checked by the controller.
 */
export function validateQueueHours(body, queueName) {
  const b = body && typeof body === 'object' ? body : {};
  const errors = [];
  let schedule_id = null;
  if (b.schedule_id !== undefined && b.schedule_id !== null && b.schedule_id !== '') {
    schedule_id = Number(b.schedule_id);
    if (!Number.isSafeInteger(schedule_id) || schedule_id <= 0) errors.push('Pick a schedule from the list');
  }
  const closed_action = b.closed_action === undefined || b.closed_action === null || b.closed_action === '' ? 'message' : b.closed_action;
  if (!CLOSED_ACTIONS.includes(closed_action)) errors.push('When closed, callers can hear a message or go to another queue');
  // M4b: the phone system plays a message or moves the caller to another queue.
  // 'number' stays valid in the database (CHECK unchanged) but is not offered yet.
  else if (closed_action === 'number') errors.push('Sending callers to an outside number comes later.');
  let closed_target = null;
  const rawTarget = typeof b.closed_target === 'string' ? b.closed_target.trim() : (b.closed_target == null ? '' : String(b.closed_target));
  if (closed_action === 'queue') {
    if (!rawTarget) errors.push('Pick the queue callers go to when closed');
    else if (rawTarget === queueName) errors.push('Callers cannot be sent to the same queue when it is closed');
    else if (rawTarget.length > 64) errors.push('Pick the queue callers go to when closed');
    else closed_target = rawTarget;
  }
  let closed_message = null;
  if (b.closed_message !== undefined && b.closed_message !== null && String(b.closed_message).trim() !== '') {
    closed_message = String(b.closed_message).trim();
    if (closed_message.length > CLOSED_MESSAGE_MAX) errors.push(`The closed message can be at most ${CLOSED_MESSAGE_MAX} characters`);
    // A sound file name in the phone system's `cc` sounds folder (no paths).
    else if (!CLOSED_MESSAGE_RE.test(closed_message)) errors.push('Use a sound file name such as closed_main_office.wav.');
  }
  return errors.length ? { errors } : { value: { schedule_id, closed_action, closed_target, closed_message }, errors };
}

// ── Database helpers ─────────────────────────────────────────────────────────

/** Run `fn(client)` in one transaction. */
export async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}

const HOURS_SQL = `SELECT id, schedule_id, weekday, open_time::text AS open_time, close_time::text AS close_time
                     FROM schedule_hours`;
const CLOSURES_SQL = `SELECT id, schedule_id, name, to_char(start_date, 'YYYY-MM-DD') AS start_date,
                             to_char(end_date, 'YYYY-MM-DD') AS end_date,
                             open_time::text AS open_time, close_time::text AS close_time
                        FROM schedule_closures`;

const hourOut = (r) => ({ id: Number(r.id), weekday: Number(r.weekday),
  open: minutesToTime(parseTime(r.open_time)), close: minutesToTime(parseTime(r.close_time, { allow24: true })) });
const closureOut = (r) => ({ id: Number(r.id), name: r.name, start_date: r.start_date, end_date: r.end_date,
  open: r.open_time ? minutesToTime(parseTime(r.open_time)) : null,
  close: r.close_time ? minutesToTime(parseTime(r.close_time, { allow24: true })) : null });

/** One schedule with hours, closures and the queues that use it, or null. */
export async function loadSchedule(id, q = query) {
  const { rows } = await q(`SELECT id, name, timezone FROM schedules WHERE id = $1`, [id]);
  if (!rows[0]) return null;
  const [h, c, u] = await Promise.all([
    q(`${HOURS_SQL} WHERE schedule_id = $1 ORDER BY weekday, open_time, id`, [id]),
    q(`${CLOSURES_SQL} WHERE schedule_id = $1 ORDER BY start_date, id`, [id]),
    q(`SELECT q.name FROM queue_schedule qs JOIN queues q ON q.id = qs.queue_id WHERE qs.schedule_id = $1 ORDER BY q.name`, [id]),
  ]);
  return {
    id: Number(rows[0].id), name: rows[0].name, timezone: rows[0].timezone || null,
    hours: h.rows.map(hourOut), closures: c.rows.map(closureOut),
    used_by: { queues: u.rows.map((r) => r.name) },
  };
}

/** All schedules with hours, closures and used_by (one query per table). */
export async function loadAllSchedules() {
  const [s, h, c, u] = await Promise.all([
    query(`SELECT id, name, timezone FROM schedules ORDER BY lower(name), id`),
    query(`${HOURS_SQL} ORDER BY schedule_id, weekday, open_time, id`),
    query(`${CLOSURES_SQL} ORDER BY schedule_id, start_date, id`),
    query(`SELECT qs.schedule_id, q.name FROM queue_schedule qs JOIN queues q ON q.id = qs.queue_id ORDER BY q.name`),
  ]);
  const by = new Map(s.rows.map((r) => [Number(r.id), {
    id: Number(r.id), name: r.name, timezone: r.timezone || null, hours: [], closures: [], used_by: { queues: [] },
  }]));
  for (const r of h.rows) by.get(Number(r.schedule_id))?.hours.push(hourOut(r));
  for (const r of c.rows) by.get(Number(r.schedule_id))?.closures.push(closureOut(r));
  for (const r of u.rows) by.get(Number(r.schedule_id))?.used_by.queues.push(r.name);
  return [...by.values()];
}

/** API shape of one schedule incl. its state right now. */
export function scheduleOut(s, nowMs = Date.now()) {
  const { open, reason, closure_name, next_change_at } = evaluate(s, nowMs);
  return {
    id: s.id, name: s.name, timezone: s.timezone, effective_timezone: effectiveTimeZone(s.timezone),
    hours: s.hours, closures: s.closures,
    now: { open, reason, closure_name, next_change_at },
    used_by: s.used_by,
  };
}
