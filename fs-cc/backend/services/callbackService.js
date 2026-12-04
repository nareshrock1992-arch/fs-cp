import { query } from '../db/pool.js';
import { config, isValidTimeZone } from '../config/index.js';
import { zonedWallTimeUTC, zonedDateAndMinutes, shiftDate } from '../utils/timezone.js';

// ─────────────────────────────────────────────────────────────────────────────
// Callbacks (M8 part 3a) — rules shared by the agent and supervisor APIs.
//
// Part 3a is agent-scheduled callbacks with preview dialling: the agent claims a due
// callback, the desk loads the number into the browser phone and the agent presses
// Call (the existing outbound path — no FreeSWITCH, dialplan or mod_callcenter change).
// The agent then records how it went; the retry rules below come from the queue's
// callback settings (admin, per queue), never hard-coded.
// ─────────────────────────────────────────────────────────────────────────────

export const DEFAULT_SETTINGS = Object.freeze({
  agent_callbacks_enabled: true,
  max_attempts: 3,
  retry_minutes: 15,
  expire_hours: 72,
  calling_hours_enabled: true,
  calling_start: '09:00',
  calling_end: '18:00',
  calling_timezone: null,          // null = BUSINESS_TIMEZONE
  default_owner: 'queue',          // 'queue' (anyone in the queue) | 'agent' (who scheduled it)
});

export const LIMITS = Object.freeze({
  max_attempts: [1, 10],
  retry_minutes: [1, 1440],
  expire_hours: [1, 720],
});

export const RESULTS = ['reached', 'no_answer', 'busy', 'left_message', 'wrong_number'];
export const RESULT_LABELS = {
  reached: 'Reached', no_answer: 'No answer', busy: 'Busy',
  left_message: 'Left a message', wrong_number: 'Wrong number',
};
export const STATUSES = ['pending', 'completed', 'failed', 'expired', 'cancelled'];
export const CLAIM_MINUTES = 10;
export const MAX_AHEAD_DAYS = 30;
export const NOTE_MAX = 500;
export const NAME_MAX = 128;

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/;

/** 'HH:MM' or 'HH:MM:SS' → minutes after midnight, or null. */
export function timeToMinutes(v) {
  const m = TIME_RE.exec(String(v ?? ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
const hhmm = (v) => {
  const n = timeToMinutes(v);
  return n == null ? null : `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
};

/** A settings row (or nothing) → the API shape, with defaults for anything missing. */
export function settingsFromRow(row) {
  if (!row) return { ...DEFAULT_SETTINGS };
  return {
    agent_callbacks_enabled: row.agent_callbacks_enabled ?? DEFAULT_SETTINGS.agent_callbacks_enabled,
    max_attempts: Number(row.max_attempts ?? DEFAULT_SETTINGS.max_attempts),
    retry_minutes: Number(row.retry_minutes ?? DEFAULT_SETTINGS.retry_minutes),
    expire_hours: Number(row.expire_hours ?? DEFAULT_SETTINGS.expire_hours),
    calling_hours_enabled: row.calling_hours_enabled ?? DEFAULT_SETTINGS.calling_hours_enabled,
    calling_start: hhmm(row.calling_start) ?? DEFAULT_SETTINGS.calling_start,
    calling_end: hhmm(row.calling_end) ?? DEFAULT_SETTINGS.calling_end,
    calling_timezone: row.calling_timezone || null,
    default_owner: row.default_owner === 'agent' ? 'agent' : 'queue',
  };
}

/**
 * Merge a (partial) admin update over the current settings and validate it.
 * @returns {{ value?: object, errors: string[] }}
 */
export function validateSettings(body, current = DEFAULT_SETTINGS) {
  const errors = [];
  const b = body && typeof body === 'object' ? body : {};
  const v = { ...current };

  for (const k of ['agent_callbacks_enabled', 'calling_hours_enabled']) {
    if (b[k] === undefined) continue;
    if (typeof b[k] !== 'boolean') errors.push(`${k === 'agent_callbacks_enabled' ? 'Agents can schedule callbacks' : 'Only call back during calling hours'} must be on or off`);
    else v[k] = b[k];
  }
  const words = {
    max_attempts: 'Attempts before giving up',
    retry_minutes: 'Wait between attempts (minutes)',
    expire_hours: 'Give up after (hours)',
  };
  for (const [k, [lo, hi]] of Object.entries(LIMITS)) {
    if (b[k] === undefined) continue;
    const n = Number(b[k]);
    if (!Number.isInteger(n) || n < lo || n > hi) errors.push(`${words[k]} must be a whole number from ${lo} to ${hi}`);
    else v[k] = n;
  }
  for (const k of ['calling_start', 'calling_end']) {
    if (b[k] === undefined) continue;
    const t = hhmm(b[k]);
    if (!t) errors.push('Calling hours must be times like 09:00');
    else v[k] = t;
  }
  if (b.calling_timezone !== undefined) {
    const tz = b.calling_timezone === '' || b.calling_timezone === null ? null : String(b.calling_timezone);
    if (tz !== null && (tz.length > 64 || !isValidTimeZone(tz))) errors.push('Time zone is not a known time zone');
    else v.calling_timezone = tz;
  }
  if (b.default_owner !== undefined) {
    if (!['queue', 'agent'].includes(b.default_owner)) errors.push('Who owns a new callback must be "queue" or "agent"');
    else v.default_owner = b.default_owner;
  }
  if (timeToMinutes(v.calling_start) >= timeToMinutes(v.calling_end)) {
    errors.push('Calling hours must end after they start');
  }
  return errors.length ? { errors } : { value: v, errors };
}

export function settingsTimeZone(s) {
  return s?.calling_timezone && isValidTimeZone(s.calling_timezone) ? s.calling_timezone : config.businessTimezone;
}

/** True when the instant falls inside the queue's calling hours (always true when the rule is off). */
export function inCallingHours(ms, s) {
  if (!s.calling_hours_enabled) return true;
  const { minutes } = zonedDateAndMinutes(ms, settingsTimeZone(s));
  return minutes >= timeToMinutes(s.calling_start) && minutes < timeToMinutes(s.calling_end);
}

/** The first instant at or after `ms` that is inside calling hours (every day of the week). */
export function nextCallableTime(ms, s) {
  if (!s.calling_hours_enabled) return ms;
  const tz = settingsTimeZone(s);
  const start = timeToMinutes(s.calling_start);
  const end = timeToMinutes(s.calling_end);
  const { date, minutes } = zonedDateAndMinutes(ms, tz);
  if (minutes >= start && minutes < end) return ms;
  const day = minutes < start ? date : shiftDate(date, 1);
  const [y, mo, d] = day.split('-').map(Number);
  return zonedWallTimeUTC(y, mo, d, start, tz).getTime();
}

/** Plain words for the calling hours, e.g. "09:00–18:00". */
export function callingHoursText(s) {
  return s.calling_hours_enabled ? `${s.calling_start}–${s.calling_end}` : null;
}

/**
 * When the first try is due and when the callback gives up, from the agent's choice.
 * when = 'asap' | 'at' (with `at` = ISO time). Returns { due, expires } (ms) or { error }.
 */
export function resolveSchedule({ when, at } = {}, s, nowMs = Date.now()) {
  let due;
  if (when === 'asap') {
    due = nextCallableTime(nowMs, s);
  } else if (when === 'at') {
    const t = Date.parse(at);
    if (!Number.isFinite(t)) return { error: 'Pick a date and time for the callback' };
    if (t < nowMs - 5 * 60_000) return { error: 'Pick a time in the future' };
    if (t > nowMs + MAX_AHEAD_DAYS * 86_400_000) return { error: `Pick a time within the next ${MAX_AHEAD_DAYS} days` };
    if (!inCallingHours(t, s)) return { error: `Pick a time within calling hours (${callingHoursText(s)})` };
    due = Math.max(t, nowMs);
  } else {
    return { error: 'Choose when to call back' };
  }
  return { due, expires: due + s.expire_hours * 3_600_000 };
}

/**
 * The callback after one try. Reached → completed; wrong number → failed; no answer,
 * busy or left a message → counted, next try after the wait time (moved into calling
 * hours), failed after the last allowed attempt.
 */
export function applyResult(cb, result, s, nowMs = Date.now()) {
  const attempts = Number(cb.attempts || 0) + 1;
  if (result === 'reached') return { status: 'completed', attempts, next_attempt_at: null };
  if (result === 'wrong_number') return { status: 'failed', attempts, next_attempt_at: null };
  if (attempts >= s.max_attempts) return { status: 'failed', attempts, next_attempt_at: null };
  return { status: 'pending', attempts, next_attempt_at: nextCallableTime(nowMs + s.retry_minutes * 60_000, s) };
}

/**
 * Number to dial: drop "sip:" and "@domain", keep a leading "+" and the digits
 * (leading zeros are kept — they are part of what is dialled). 3–20 digits.
 */
export function normalizeNumber(raw) {
  const s = String(raw ?? '').trim();
  if (!s || s.length > 64) return null;
  const user = s.replace(/^sips?:/i, '').split('@')[0].trim();
  if (/[^0-9+\s().\-]/.test(user)) return null;
  const digits = user.replace(/\D/g, '');
  if (digits.length < 3 || digits.length > 20) return null;
  return (user.startsWith('+') ? '+' : '') + digits;
}

// ── DB helpers ───────────────────────────────────────────────────────────────

/** Settings for one queue id (defaults when no row). */
export async function loadSettings(queueId) {
  const { rows } = await query(`SELECT * FROM queue_callback_settings WHERE queue_id = $1`, [queueId]);
  return settingsFromRow(rows[0]);
}

/**
 * Mark pending callbacks whose give-up time has passed as expired. Runs before every
 * list read, so no background job is needed. Uses idx_callbacks_pending_expiry.
 */
export async function expireOverdue() {
  await query(
    `UPDATE callbacks SET status = 'expired', closed_at = now(), closed_by = 'system',
            claimed_by = NULL, claim_until = NULL
      WHERE status = 'pending' AND expires_at <= now()`);
}
