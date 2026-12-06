/**
 * M4a — business hours and holidays: the pure evaluator (weekly, two periods a day,
 * overnight, spill into a holiday, all-day and partial holidays, ranges, DST change days
 * in America/New_York and Europe/London, no hours, 24×7, next_change_at), validation,
 * the staff API (create / duplicate / delete-in-use / closures / check / queue hours,
 * audit on every write) and route permissions (agent token, supervisor without the right).
 *
 * Run: cd backend && npx vitest run src/__tests__/unit/schedules.test.js
 */
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';

const client = { query: vi.fn(), release: vi.fn() };
vi.mock('../../../db/pool.js', () => ({ query: vi.fn(), pool: { connect: vi.fn() } }));
vi.mock('../../../services/auditService.js', () => ({
  writeAudit: vi.fn().mockResolvedValue(1),
  staffActor: (req) => ({ actor: req.user?.username ?? 'unknown', actorRole: req.user?.role ?? 'unknown' }),
}));
vi.mock('../../../services/eslService.js', () => ({ checkQueueDrift: vi.fn(), eslApi: vi.fn(), eslBgapi: vi.fn(), cc: {} }));
vi.mock('../../../utils/queueXml.js', () => ({ writeAndReloadXml: vi.fn(), generateCallcenterXml: vi.fn() }));

import express from 'express';
import jwt from 'jsonwebtoken';
import { query, pool } from '../../../db/pool.js';
import { writeAudit } from '../../../services/auditService.js';
import { config } from '../../../config/index.js';
import { requireAuth, requireAdmin } from '../../../middleware/auth.js';
import {
  evaluate, evaluateAtLocal, validateHours, validateSchedule, validateClosure, validateQueueHours,
} from '../../../services/scheduleService.js';
import * as ctl from '../../../controllers/schedulesController.js';
import schedulesRouter from '../../../routes/schedules.js';
import queuesRouter from '../../../routes/queues.js';

const at = (iso) => Date.parse(iso);
const iso = (s) => new Date(at(s)).toISOString();
const weekdays = (open, close, days = [1, 2, 3, 4, 5]) => days.map((weekday) => ({ weekday, open, close }));

// Asia/Dubai is UTC+4 all year (no DST). 2026-12-07 is a Monday.
const DUBAI = 'Asia/Dubai';
const office = (extra = {}) => ({ timezone: DUBAI, hours: weekdays('09:00', '17:00'), closures: [], ...extra });

function makeRes() {
  return {
    statusCode: 200, body: undefined, headers: {}, ended: false,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    set(k, v) { this.headers[k] = v; return this; },
    end() { this.ended = true; return this; },
  };
}

function sqlRouter(routes) {
  const impl = async (sql, params) => {
    for (const [match, answer] of routes) {
      if (sql.includes(match)) return typeof answer === 'function' ? answer(sql, params) : answer;
    }
    return { rows: [] };
  };
  query.mockImplementation(impl);
  client.query.mockImplementation(impl);
}

beforeEach(() => {
  query.mockReset(); client.query.mockReset(); client.release.mockReset(); writeAudit.mockClear();
  pool.connect.mockReset(); pool.connect.mockResolvedValue(client);
  query.mockResolvedValue({ rows: [] });
  client.query.mockResolvedValue({ rows: [] });
});

// ── Evaluator ────────────────────────────────────────────────────────────────
describe('evaluate — weekly hours', () => {
  it('open inside a period, closed outside; open time inclusive, close time exclusive', () => {
    const s = office();
    expect(evaluate(s, at('2026-12-07T06:00:00Z'))).toEqual({                 // Mon 10:00
      open: true, reason: 'open', closure_name: null, next_change_at: iso('2026-12-07T13:00:00Z'), timezone: DUBAI,
    });
    expect(evaluate(s, at('2026-12-07T05:00:00Z')).open).toBe(true);           // 09:00
    expect(evaluate(s, at('2026-12-07T04:59:00Z')).open).toBe(false);          // 08:59
    const closing = evaluate(s, at('2026-12-07T13:00:00Z'));                     // 17:00
    expect(closing).toMatchObject({ open: false, reason: 'closed', next_change_at: iso('2026-12-08T05:00:00Z') });
  });

  it('Friday evening → next change is Monday 09:00', () => {
    expect(evaluate(office(), at('2026-12-11T14:00:00Z')).next_change_at).toBe(iso('2026-12-14T05:00:00Z'));
  });

  it('two periods a day (lunch break)', () => {
    const s = { timezone: DUBAI, hours: [...weekdays('09:00', '12:00'), ...weekdays('13:00', '17:00')], closures: [] };
    expect(evaluate(s, at('2026-12-07T07:00:00Z'))).toMatchObject({ open: true, next_change_at: iso('2026-12-07T08:00:00Z') });
    expect(evaluate(s, at('2026-12-07T08:30:00Z'))).toMatchObject({ open: false, reason: 'closed', next_change_at: iso('2026-12-07T09:00:00Z') });
  });

  it('overnight period runs past midnight into the next day', () => {
    const s = { timezone: DUBAI, hours: [{ weekday: 5, open: '22:00', close: '06:00' }], closures: [] };
    expect(evaluate(s, at('2026-12-11T19:00:00Z'))).toMatchObject({ open: true, next_change_at: iso('2026-12-12T02:00:00Z') }); // Fri 23:00
    expect(evaluate(s, at('2026-12-11T23:00:00Z'))).toMatchObject({ open: true, reason: 'open' });                             // Sat 03:00
    expect(evaluate(s, at('2026-12-12T02:00:00Z')).open).toBe(false);                                                            // Sat 06:00
  });

  it('a period may close at 24:00', () => {
    const s = { timezone: DUBAI, hours: [{ weekday: 1, open: '18:00', close: '24:00' }], closures: [] };
    expect(evaluate(s, at('2026-12-07T19:59:00Z')).open).toBe(true);           // Mon 23:59
    expect(evaluate(s, at('2026-12-07T15:00:00Z')).next_change_at).toBe(iso('2026-12-07T20:00:00Z'));
  });

  it('no hours and no closures = closed all the time, nothing to change to', () => {
    expect(evaluate({ timezone: DUBAI, hours: [], closures: [] }, at('2026-12-07T06:00:00Z')))
      .toEqual({ open: false, reason: 'closed', closure_name: null, next_change_at: null, timezone: DUBAI });
  });

  it('24×7 = always open, nothing to change to (also across midnight)', () => {
    const s = { timezone: DUBAI, hours: weekdays('00:00', '24:00', [0, 1, 2, 3, 4, 5, 6]), closures: [] };
    expect(evaluate(s, at('2026-12-07T06:00:00Z'))).toMatchObject({ open: true, next_change_at: null });
    expect(evaluate(s, at('2026-12-07T19:59:30Z'))).toMatchObject({ open: true, next_change_at: null });
  });

  it('no time zone set → the business time zone (Asia/Kolkata in tests)', () => {
    const r = evaluate({ timezone: null, hours: weekdays('09:00', '17:00'), closures: [] }, at('2026-12-07T03:30:00Z'));
    expect(r).toMatchObject({ open: true, timezone: 'Asia/Kolkata', next_change_at: iso('2026-12-07T11:30:00Z') });
  });

  it('evaluateAtLocal checks a local wall time in the schedule zone', () => {
    expect(evaluateAtLocal(office(), '2026-12-07', '10:00')).toMatchObject({ open: true, timezone: DUBAI });
    expect(evaluateAtLocal(office(), '2026-12-06', '10:00')).toMatchObject({ open: false, reason: 'closed' }); // Sunday
  });
});

describe('evaluate — holidays and closures', () => {
  it('all-day holiday closes a normal working day', () => {
    const s = office({ closures: [{ name: 'Christmas', start_date: '2026-12-25', end_date: '2026-12-25', open: null, close: null }] });
    expect(evaluate(s, at('2026-12-25T06:00:00Z'))).toEqual({
      open: false, reason: 'holiday', closure_name: 'Christmas', next_change_at: iso('2026-12-28T05:00:00Z'), timezone: DUBAI,
    });
    // The day before: closes at 17:00 as usual (the holiday does not change that).
    expect(evaluate(s, at('2026-12-24T06:00:00Z')).next_change_at).toBe(iso('2026-12-24T13:00:00Z'));
  });

  it('a range of dates is closed on every day of the range', () => {
    const s = office({ closures: [{ name: 'Year end', start_date: '2026-12-24', end_date: '2026-12-29', open: null, close: null }] });
    for (const d of ['2026-12-24', '2026-12-28', '2026-12-29']) {
      expect(evaluate(s, at(`${d}T06:00:00Z`))).toMatchObject({ open: false, reason: 'holiday', closure_name: 'Year end' });
    }
    expect(evaluate(s, at('2026-12-24T06:00:00Z')).next_change_at).toBe(iso('2026-12-30T05:00:00Z'));
  });

  it('partial holiday: open only in the shorter hours (special_hours), closed with the holiday name otherwise', () => {
    const s = office({ closures: [{ name: "New Year's Eve", start_date: '2026-12-31', end_date: '2026-12-31', open: '09:00', close: '13:00' }] });
    expect(evaluate(s, at('2026-12-31T06:00:00Z'))).toMatchObject({
      open: true, reason: 'special_hours', closure_name: "New Year's Eve", next_change_at: iso('2026-12-31T09:00:00Z'),
    });
    expect(evaluate(s, at('2026-12-31T10:00:00Z'))).toMatchObject({
      open: false, reason: 'holiday', closure_name: "New Year's Eve", next_change_at: iso('2027-01-01T05:00:00Z'),
    });
    expect(evaluate(s, at('2026-12-31T04:00:00Z'))).toMatchObject({ open: false, reason: 'holiday', next_change_at: iso('2026-12-31T05:00:00Z') });
  });

  it('special hours can open a day that is normally closed', () => {
    const s = office({ closures: [{ name: 'Sale day', start_date: '2026-12-12', end_date: '2026-12-12', open: '10:00', close: '14:00' }] });
    expect(evaluate(s, at('2026-12-12T07:00:00Z'))).toMatchObject({ open: true, reason: 'special_hours', closure_name: 'Sale day' });
  });

  it('an overnight period that spills into a holiday is cut at midnight', () => {
    const s = { timezone: DUBAI, hours: [{ weekday: 5, open: '22:00', close: '06:00' }],
      closures: [{ name: 'National Day', start_date: '2026-12-12', end_date: '2026-12-12', open: null, close: null }] };
    expect(evaluate(s, at('2026-12-11T19:00:00Z'))).toMatchObject({ open: true, next_change_at: iso('2026-12-11T20:00:00Z') }); // Fri 23:00 → Sat 00:00
    expect(evaluate(s, at('2026-12-11T23:00:00Z'))).toMatchObject({ open: false, reason: 'holiday', closure_name: 'National Day' });
  });

  it('next_change_at is null when nothing changes within 14 days', () => {
    const s = office({ closures: [{ name: 'Renovation', start_date: '2026-12-01', end_date: '2026-12-31', open: null, close: null }] });
    expect(evaluate(s, at('2026-12-07T06:00:00Z'))).toMatchObject({ open: false, reason: 'holiday', next_change_at: null });
  });
});

describe('evaluate — daylight saving change days', () => {
  const NY = 'America/New_York';
  const LON = 'Europe/London';
  const sunday = (open, close, timezone) => ({ timezone, hours: [{ weekday: 0, open, close }], closures: [] });

  it('New York spring forward (2026-03-08): 09:00 is 13:00Z (EDT), not 14:00Z', () => {
    const r = evaluate(sunday('09:00', '17:00', NY), at('2026-03-08T05:00:00Z'));   // 00:00 EST
    expect(r).toMatchObject({ open: false, next_change_at: iso('2026-03-08T13:00:00Z') });
    expect(evaluate(sunday('09:00', '17:00', NY), at('2026-03-08T13:00:00Z')).next_change_at).toBe(iso('2026-03-08T21:00:00Z'));
  });

  it('New York spring forward: a period across the skipped hour is 2 real hours long', () => {
    const s = sunday('01:00', '04:00', NY);
    expect(evaluate(s, at('2026-03-08T05:30:00Z')).next_change_at).toBe(iso('2026-03-08T06:00:00Z')); // opens 01:00 EST
    expect(evaluate(s, at('2026-03-08T06:30:00Z'))).toMatchObject({ open: true, next_change_at: iso('2026-03-08T08:00:00Z') }); // 04:00 EDT
  });

  it('New York spring forward: opening inside the skipped hour opens when the clock jumps (03:00 EDT)', () => {
    const s = sunday('02:30', '05:00', NY);
    expect(evaluate(s, at('2026-03-08T05:00:00Z'))).toMatchObject({ open: false, next_change_at: iso('2026-03-08T07:00:00Z') });
    expect(evaluate(s, at('2026-03-08T07:00:00Z')).open).toBe(true);
  });

  it('New York fall back (2026-11-01): 09:00 is 14:00Z (EST) and 17:00 is 22:00Z', () => {
    const s = sunday('09:00', '17:00', NY);
    expect(evaluate(s, at('2026-11-01T04:00:00Z')).next_change_at).toBe(iso('2026-11-01T14:00:00Z')); // 00:00 EDT
    expect(evaluate(s, at('2026-11-01T14:00:00Z')).next_change_at).toBe(iso('2026-11-01T22:00:00Z'));
  });

  it('New York fall back: a period ending in the repeated hour follows the wall clock', () => {
    const s = sunday('00:00', '01:30', NY);
    expect(evaluate(s, at('2026-11-01T04:00:00Z')).next_change_at).toBe(iso('2026-11-01T05:30:00Z')); // first 01:30 (EDT)
    // 05:45Z = 01:45 EDT closed; at 06:00Z the clock goes back to 01:00 EST → open again until 01:30 EST.
    expect(evaluate(s, at('2026-11-01T05:45:00Z'))).toMatchObject({ open: false, next_change_at: iso('2026-11-01T06:00:00Z') });
    expect(evaluate(s, at('2026-11-01T06:10:00Z'))).toMatchObject({ open: true, next_change_at: iso('2026-11-01T06:30:00Z') });
  });

  it('London spring forward (2026-03-29): 10:00 BST is 09:00Z; London fall back (2026-10-25): 10:00 GMT is 10:00Z', () => {
    const s = sunday('10:00', '16:00', LON);
    expect(evaluate(s, at('2026-03-28T20:00:00Z')).next_change_at).toBe(iso('2026-03-29T09:00:00Z'));
    expect(evaluate(s, at('2026-03-29T09:00:00Z'))).toMatchObject({ open: true, next_change_at: iso('2026-03-29T15:00:00Z') });
    expect(evaluate(s, at('2026-10-25T00:00:00Z')).next_change_at).toBe(iso('2026-10-25T10:00:00Z'));
    expect(evaluate(s, at('2026-10-25T10:00:00Z'))).toMatchObject({ open: true, next_change_at: iso('2026-10-25T16:00:00Z') });
  });

  it('London: an overnight Saturday period over the spring change closes at 06:00 BST (05:00Z)', () => {
    const s = { timezone: LON, hours: [{ weekday: 6, open: '22:00', close: '06:00' }], closures: [] };
    expect(evaluate(s, at('2026-03-28T23:00:00Z'))).toMatchObject({ open: true, next_change_at: iso('2026-03-29T05:00:00Z') });
  });
});

// ── Validation ───────────────────────────────────────────────────────────────
describe('validation', () => {
  it('accepts normal, adjacent, overnight and 24:00 periods', () => {
    const r = validateHours([
      { weekday: 1, open: '09:00', close: '12:00' }, { weekday: 1, open: '12:00', close: '17:00' },
      { weekday: 5, open: '22:00', close: '06:00' }, { weekday: 0, open: '18:00', close: '24:00' },
    ]);
    expect(r.errors).toEqual([]);
    expect(r.value).toHaveLength(4);
  });

  it('rejects overlapping periods on the same day', () => {
    expect(validateHours([{ weekday: 1, open: '09:00', close: '12:00' }, { weekday: 1, open: '11:00', close: '13:00' }]).errors[0])
      .toMatch(/Monday: opening periods overlap/);
  });

  it('rejects a period that overlaps the spill-over from the day before (also Saturday → Sunday)', () => {
    expect(validateHours([{ weekday: 0, open: '22:00', close: '06:00' }, { weekday: 1, open: '05:00', close: '09:00' }]).errors[0])
      .toMatch(/Monday: opening periods overlap/);
    expect(validateHours([{ weekday: 6, open: '22:00', close: '02:00' }, { weekday: 0, open: '01:00', close: '03:00' }]).errors[0])
      .toMatch(/Sunday: opening periods overlap/);
  });

  it('max 6 periods per day', () => {
    const seven = Array.from({ length: 7 }, (_, i) => ({ weekday: 2, open: `0${i}:00`, close: `0${i}:30` }));
    expect(validateHours(seven).errors[0]).toMatch(/Tuesday: no more than 6/);
    expect(validateHours(seven.slice(0, 6)).errors).toEqual([]);
  });

  it('rejects bad times, same open/close, open at 24:00 and bad weekdays', () => {
    for (const h of [
      { weekday: 1, open: '25:00', close: '26:00' }, { weekday: 1, open: '9:00', close: '17:00' },
      { weekday: 1, open: '09:00', close: '09:00' }, { weekday: 1, open: '24:00', close: '23:00' },
      { weekday: 7, open: '09:00', close: '17:00' }, { weekday: null, open: '09:00', close: '17:00' },
    ]) expect(validateHours([h]).errors.length).toBeGreaterThan(0);
    expect(validateHours('nope').errors.length).toBe(1);
  });

  it('schedule: name required (≤ 64), time zone must be known, null = business time zone', () => {
    expect(validateSchedule({ name: ' ', hours: [] }).errors[0]).toMatch(/name/);
    expect(validateSchedule({ name: 'x'.repeat(65) }).errors[0]).toMatch(/64/);
    expect(validateSchedule({ name: 'Office', timezone: 'Mars/Base' }).errors[0]).toMatch(/Time zone/);
    expect(validateSchedule({ name: ' Office ', timezone: null }).value).toEqual({ name: 'Office', timezone: null, hours: [] });
    expect(validateSchedule({ name: 'Office', timezone: 'Europe/London', hours: [] }).value.timezone).toBe('Europe/London');
  });

  it('closure: dates, range ≤ 366 days, shorter hours need both times and close after open', () => {
    const ok = { name: 'Christmas', start_date: '2026-12-25', end_date: '2026-12-25' };
    expect(validateClosure(ok).value).toEqual({ ...ok, open: null, close: null });
    expect(validateClosure({ ...ok, start_date: '2026-02-30', end_date: '2026-02-30' }).errors[0]).toMatch(/Dates/);
    expect(validateClosure({ ...ok, end_date: '2026-12-24' }).errors[0]).toMatch(/before the first/);
    expect(validateClosure({ ...ok, start_date: '2027-01-01', end_date: '2028-01-02' }).errors[0]).toMatch(/366/); // 367 days
    expect(validateClosure({ ...ok, start_date: '2027-01-01', end_date: '2028-01-01' }).errors).toEqual([]);      // 366 days
    expect(validateClosure({ ...ok, start_date: '2028-01-01', end_date: '2028-12-31' }).errors).toEqual([]);     // leap year: 366 days
    expect(validateClosure({ ...ok, open: '09:00' }).errors[0]).toMatch(/both/);
    expect(validateClosure({ ...ok, open: '13:00', close: '09:00' }).errors[0]).toMatch(/close after/);
    expect(validateClosure({ ...ok, open: '09:00', close: '13:00' }).value).toMatchObject({ open: '09:00', close: '13:00' });
    expect(validateClosure({ start_date: '2026-12-25' }).errors[0]).toMatch(/name/);
  });

  it('queue closed action: queue ≠ itself, outside number comes later (4b), message ignores target', () => {
    expect(validateQueueHours({ schedule_id: 1, closed_action: 'queue', closed_target: 'sales' }, 'sales').errors[0]).toMatch(/same queue/);
    expect(validateQueueHours({ schedule_id: 1, closed_action: 'queue' }, 'sales').errors[0]).toMatch(/Pick the queue/);
    expect(validateQueueHours({ schedule_id: 1, closed_action: 'number', closed_target: '+44 20 7946 0000' }, 'q').errors)
      .toEqual(['Sending callers to an outside number comes later.']);
    expect(validateQueueHours({ schedule_id: 1, closed_action: 'voicemail' }, 'q').errors.length).toBe(1);
    expect(validateQueueHours({ schedule_id: 1, closed_target: 'x', closed_message: 'closed.wav' }, 'q').value)
      .toEqual({ schedule_id: 1, closed_action: 'message', closed_target: null, closed_message: 'closed.wav' });
    expect(validateQueueHours({ schedule_id: null }, 'q').value.schedule_id).toBeNull();
    expect(validateQueueHours({ schedule_id: 'x' }, 'q').errors.length).toBe(1);
    expect(validateQueueHours({ schedule_id: 1, closed_message: 'x'.repeat(256) }, 'q').errors[0]).toMatch(/255/);
  });

  it('closed message (4b): empty = standard message; otherwise a sound file name in the cc folder', () => {
    const msg = (closed_message) => validateQueueHours({ schedule_id: 1, closed_message }, 'q');
    expect(msg('').value.closed_message).toBeNull();
    expect(msg('  ').value.closed_message).toBeNull();
    expect(msg(' closed_main_office.wav ').value.closed_message).toBe('closed_main_office.wav');
    expect(msg('Closed-2.mp3').value.closed_message).toBe('Closed-2.mp3');
    for (const bad of ['We are closed', '../x.wav', 'a/b.wav', 'a b.wav', 'x.ogg', '.wav', 'x.wav.txt']) {
      expect(msg(bad).errors).toEqual(['Use a sound file name such as closed_main_office.wav.']);
    }
  });
});

// ── Staff API (controllers) ──────────────────────────────────────────────────
const SCHED_ROW = { id: 7, name: 'Office', timezone: DUBAI };
const admin = { username: 'admin', role: 'admin' };

function scheduleDb({ usedBy = [], exists = true } = {}) {
  sqlRouter([
    ['FROM schedules WHERE id = $1', { rows: exists ? [SCHED_ROW] : [] }],
    ['FROM schedule_hours', { rows: [{ id: 1, schedule_id: 7, weekday: 1, open_time: '09:00:00', close_time: '17:00:00' }] }],
    ['FROM schedule_closures', { rows: [] }],
    ['FROM queue_schedule qs JOIN queues q', { rows: usedBy.map((name) => ({ name })) }],
    ['INSERT INTO schedules', { rows: [{ id: 7 }] }],
  ]);
}

describe('schedules API', () => {
  it('POST creates in one transaction, returns 201 with now + used_by, and writes audit', async () => {
    scheduleDb();
    const res = makeRes();
    await ctl.createSchedule({ user: admin, body: { name: 'Office', timezone: DUBAI, hours: [{ weekday: 1, open: '09:00', close: '17:00' }] } }, res);
    expect(res.statusCode).toBe(201);
    expect(res.body).toMatchObject({ id: 7, name: 'Office', effective_timezone: DUBAI,
      hours: [{ id: 1, weekday: 1, open: '09:00', close: '17:00' }], used_by: { queues: [] } });
    expect(res.body.now).toHaveProperty('open');
    const sqls = client.query.mock.calls.map(([s]) => s);
    expect(sqls[0]).toBe('BEGIN');
    expect(sqls.some((s) => s.includes('INSERT INTO schedule_hours'))).toBe(true);
    expect(sqls.at(-1)).toBe('COMMIT');
    expect(client.release).toHaveBeenCalled();
    expect(writeAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'SCHEDULE_CREATED', entityType: 'schedule', entityId: 7 }));
  });

  it('POST duplicate name → 409, rolled back', async () => {
    client.query.mockImplementation(async (sql) => {
      if (sql.includes('INSERT INTO schedules')) { const e = new Error('dup'); e.code = '23505'; throw e; }
      return { rows: [] };
    });
    const res = makeRes();
    await ctl.createSchedule({ user: admin, body: { name: 'Office', hours: [] } }, res);
    expect(res.statusCode).toBe(409);
    expect(client.query.mock.calls.map(([s]) => s)).toContain('ROLLBACK');
    expect(writeAudit).not.toHaveBeenCalled();
  });

  it('POST with overlapping periods → 400 in plain words, nothing written', async () => {
    const res = makeRes();
    await ctl.createSchedule({ user: admin, body: { name: 'X', hours: [
      { weekday: 1, open: '09:00', close: '12:00' }, { weekday: 1, open: '11:00', close: '13:00' }] } }, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/overlap/);
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('PUT replaces the hours (delete + insert in one transaction) and audits old/new', async () => {
    scheduleDb();
    const res = makeRes();
    await ctl.updateSchedule({ user: admin, params: { id: '7' }, body: { name: 'Office', timezone: DUBAI, hours: [{ weekday: 2, open: '08:00', close: '16:00' }] } }, res);
    expect(res.statusCode).toBe(200);
    const sqls = client.query.mock.calls.map(([s]) => s);
    expect(sqls.some((s) => s.includes('FOR UPDATE'))).toBe(true);
    expect(sqls.some((s) => s.includes('DELETE FROM schedule_hours'))).toBe(true);
    expect(sqls.some((s) => s.includes('INSERT INTO schedule_hours'))).toBe(true);
    expect(writeAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'SCHEDULE_UPDATED', oldValue: expect.objectContaining({ name: 'Office' }) }));
  });

  it('PUT / GET unknown id → 404', async () => {
    scheduleDb({ exists: false });
    let res = makeRes();
    await ctl.updateSchedule({ user: admin, params: { id: '99' }, body: { name: 'X', hours: [] } }, res);
    expect(res.statusCode).toBe(404);
    res = makeRes();
    await ctl.getSchedule({ params: { id: '99' } }, res);
    expect(res.statusCode).toBe(404);
  });

  it('DELETE a schedule a queue uses → 409 with used_by, nothing deleted', async () => {
    scheduleDb({ usedBy: ['sales'] });
    const res = makeRes();
    await ctl.deleteSchedule({ user: admin, params: { id: '7' } }, res);
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ used_by: { queues: ['sales'] } });
    expect(res.body.error).toMatch(/sales/);
    expect(query.mock.calls.some(([s]) => s.startsWith('DELETE FROM schedules'))).toBe(false);
    expect(writeAudit).not.toHaveBeenCalled();
  });

  it('DELETE a free schedule → 204 + audit', async () => {
    scheduleDb();
    const res = makeRes();
    await ctl.deleteSchedule({ user: admin, params: { id: '7' } }, res);
    expect(res.statusCode).toBe(204);
    expect(res.ended).toBe(true);
    expect(writeAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'SCHEDULE_DELETED', entityType: 'schedule' }));
  });

  it('DELETE racing a queue that just picked it (FK) → 409', async () => {
    scheduleDb();
    const base = query.getMockImplementation();
    query.mockImplementation(async (sql, p) => {
      if (sql.startsWith('DELETE FROM schedules')) { const e = new Error('fk'); e.code = '23001'; throw e; } // RESTRICT
      return base(sql, p);
    });
    const res = makeRes();
    await ctl.deleteSchedule({ user: admin, params: { id: '7' } }, res);
    expect(res.statusCode).toBe(409);
  });

  it('closures: create 201, update/delete unknown → 404, every write audited', async () => {
    sqlRouter([
      ['SELECT id, name FROM schedules WHERE id = $1', { rows: [{ id: 7, name: 'Main office hours' }] }],
      ['INSERT INTO schedule_closures', { rows: [{ id: 3, name: 'Christmas', start_date: '2026-12-25', end_date: '2026-12-25', open_time: null, close_time: null }] }],
      ['DELETE FROM schedule_closures', { rows: [{ id: 3, name: 'Christmas', start_date: '2026-12-25', end_date: '2026-12-25', open_time: null, close_time: null }] }],
    ]);
    let res = makeRes();
    await ctl.createClosure({ user: admin, params: { id: '7' }, body: { name: 'Christmas', start_date: '2026-12-25', end_date: '2026-12-25' } }, res);
    expect(res.statusCode).toBe(201);
    expect(res.body).toEqual({ id: 3, name: 'Christmas', start_date: '2026-12-25', end_date: '2026-12-25', open: null, close: null });
    expect(writeAudit).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'SCHEDULE_CLOSURE_CREATED', entityType: 'schedule_closure',
      newValue: expect.objectContaining({ schedule_id: 7, schedule_name: 'Main office hours', name: 'Christmas' }) }));

    res = makeRes();
    await ctl.updateClosure({ user: admin, params: { id: '7', cid: '99' }, body: { name: 'X', start_date: '2026-12-25' } }, res);
    expect(res.statusCode).toBe(404);

    res = makeRes();
    await ctl.deleteClosure({ user: admin, params: { id: '7', cid: '3' } }, res);
    expect(res.statusCode).toBe(204);
    expect(writeAudit).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'SCHEDULE_CLOSURE_DELETED',
      oldValue: expect.objectContaining({ schedule_name: 'Main office hours' }) }));

    res = makeRes();
    await ctl.createClosure({ user: admin, params: { id: '7' }, body: { name: 'X', start_date: '2026-12-25', end_date: '2026-12-20' } }, res);
    expect(res.statusCode).toBe(400);
  });

  it('check a time: validates input, evaluates at the local wall time', async () => {
    scheduleDb();
    let res = makeRes();
    await ctl.checkSchedule({ params: { id: '7' }, query: { date: '2026-13-01', time: '10:00' } }, res);
    expect(res.statusCode).toBe(400);
    res = makeRes();
    await ctl.checkSchedule({ params: { id: '7' }, query: { date: '2026-12-07', time: '10:00' } }, res);  // Monday
    expect(res.body).toEqual({ open: true, reason: 'open', closure_name: null, next_change_at: iso('2026-12-07T13:00:00Z'), timezone: DUBAI });
  });

  it('queue-status lists only queues that follow a schedule', async () => {
    sqlRouter([
      ['SELECT id, name, timezone FROM schedules ORDER', { rows: [SCHED_ROW] }],
      ['FROM schedule_hours', { rows: [] }],
      ['SELECT q.name AS queue', { rows: [{ queue: 'sales', schedule_id: 7 }] }],
    ]);
    const res = makeRes();
    await ctl.queueStatus({}, res);
    expect(res.body).toEqual([{ queue: 'sales', schedule_id: 7, schedule_name: 'Office', open: false, reason: 'closed', closure_name: null, next_change_at: null }]);
  });
});

describe('queue opening hours API', () => {
  const queueDb = (extra = []) => sqlRouter([
    ["FROM queues WHERE name = $1", (_s, p) => ({ rows: ['sales', 'support'].includes(p[0]) ? [{ id: p[0] === 'sales' ? 1 : 2, name: p[0] }] : [] })],
    ...extra,
    ['SELECT id, name FROM schedules WHERE id = $1', (_s, p) => ({ rows: Number(p[0]) === 7 ? [{ id: 7, name: 'Office' }] : [] })],
  ]);

  it('GET with no row → defaults (always open)', async () => {
    queueDb();
    const res = makeRes();
    await ctl.getQueueHours({ params: { queueName: 'sales' } }, res);
    expect(res.body).toEqual({ schedule_id: null, schedule_name: null, closed_action: 'message', closed_target: null, closed_message: null });
  });

  it('unknown queue → 404', async () => {
    queueDb();
    const res = makeRes();
    await ctl.putQueueHours({ user: admin, params: { queueName: 'nope' }, body: {} }, res);
    expect(res.statusCode).toBe(404);
  });

  it('PUT saves, audits only what changed (queue_hours)', async () => {
    queueDb();
    const res = makeRes();
    await ctl.putQueueHours({ user: admin, params: { queueName: 'sales' }, body: { schedule_id: 7, closed_action: 'queue', closed_target: 'support' } }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ schedule_id: 7, schedule_name: 'Office', closed_action: 'queue', closed_target: 'support', closed_message: null });
    expect(query.mock.calls.some(([s]) => s.includes('INSERT INTO queue_schedule'))).toBe(true);
    expect(writeAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'QUEUE_HOURS_UPDATED', entityType: 'queue_hours', entityId: 'sales',
      oldValue: expect.objectContaining({ schedule_id: null }), newValue: expect.objectContaining({ schedule_id: 7, closed_target: 'support' }) }));
  });

  it('PUT refuses a missing schedule, a missing target queue and the queue itself', async () => {
    queueDb();
    for (const body of [
      { schedule_id: 99 },
      { schedule_id: 7, closed_action: 'queue', closed_target: 'ghost' },
      { schedule_id: 7, closed_action: 'queue', closed_target: 'sales' },
    ]) {
      const res = makeRes();
      await ctl.putQueueHours({ user: admin, params: { queueName: 'sales' }, body }, res);
      expect(res.statusCode).toBe(400);
    }
    expect(query.mock.calls.some(([s]) => s.includes('INSERT INTO queue_schedule'))).toBe(false);
    expect(writeAudit).not.toHaveBeenCalled();
  });

  it('PUT schedule_id null removes the row (always open) and audits the removal', async () => {
    queueDb([['FROM queue_schedule qs JOIN schedules s', { rows: [{ schedule_id: 7, schedule_name: 'Office', closed_action: 'message', closed_target: null, closed_message: null }] }]]);
    const res = makeRes();
    await ctl.putQueueHours({ user: admin, params: { queueName: 'sales' }, body: { schedule_id: null } }, res);
    expect(res.body.schedule_id).toBeNull();
    expect(query.mock.calls.some(([s]) => s.startsWith('DELETE FROM queue_schedule'))).toBe(true);
    expect(writeAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'QUEUE_HOURS_REMOVED', entityType: 'queue_hours' }));
  });
});

// ── Route permissions (real express + real JWT check) ────────────────────────
describe('route permissions', () => {
  let server, base;
  const token = (user) => jwt.sign(user, config.jwt.secret);
  const call = (method, path, user, body) => fetch(`${base}${path}`, {
    method, headers: { Authorization: `Bearer ${token(user)}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const supervisor = { id: 2, username: 'sup', role: 'supervisor', permissions: [] };
  const editor = { ...supervisor, permissions: ['manage_business_hours'] };
  const agent = { agent_id: '1001', role: 'agent' };

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api', requireAuth);
    app.use('/api/schedules', schedulesRouter);
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}/api`;
  });
  afterAll(() => new Promise((r) => server.close(r)));

  it('agent token → 403 on reads and writes', async () => {
    expect((await call('GET', '/schedules', agent)).status).toBe(403);
    expect((await call('POST', '/schedules', agent, { name: 'X' })).status).toBe(403);
  });

  it('phone-status (4b): staff only, matched before /:id; without CC_HOURS_DIR → enabled:false', async () => {
    expect((await fetch(`${base}/schedules/phone-status`)).status).toBe(401);
    expect((await call('GET', '/schedules/phone-status', agent)).status).toBe(403);
    const r = await call('GET', '/schedules/phone-status', supervisor);
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(await r.json()).toEqual({ enabled: false, ok: false, last_written_at: null, files: 0, error: null });
    expect(query).not.toHaveBeenCalled();
  });

  it('supervisor without the right can read but not write', async () => {
    expect((await call('GET', '/schedules', supervisor)).status).toBe(200);
    expect((await call('GET', '/schedules/queue-status', supervisor)).status).toBe(200);
    expect((await call('POST', '/schedules', supervisor, { name: 'X', hours: [] })).status).toBe(403);
    expect((await call('PUT', '/schedules/7', supervisor, { name: 'X', hours: [] })).status).toBe(403);
    expect((await call('DELETE', '/schedules/7', supervisor)).status).toBe(403);
    expect((await call('POST', '/schedules/7/closures', supervisor, {})).status).toBe(403);
    expect((await call('PUT', '/schedules/7/closures/1', supervisor, {})).status).toBe(403);
    expect((await call('DELETE', '/schedules/7/closures/1', supervisor)).status).toBe(403);
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('supervisor with manage_business_hours and admins pass the write guard', async () => {
    // Invalid body → 400 proves the request reached the controller.
    expect((await call('POST', '/schedules', editor, { name: '' })).status).toBe(400);
    expect((await call('POST', '/schedules', { username: 'admin', role: 'admin' }, { name: '' })).status).toBe(400);
  });

  it('queue hours: read for any staff, change admin only (like callback settings)', () => {
    const route = (method, path) => queuesRouter.stack.find((l) => l.route?.path === path && l.route.methods[method]);
    expect(route('put', '/:queueName/hours').route.stack[0].handle).toBe(requireAdmin);
    expect(route('get', '/:queueName/hours').route.stack).toHaveLength(1);
  });
});
