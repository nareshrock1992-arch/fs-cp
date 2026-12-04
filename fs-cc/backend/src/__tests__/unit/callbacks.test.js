/**
 * M8 part 3a — callbacks: per-queue rules (retry, give-up, calling hours, time zone),
 * validation, agent scope (own + own-queue only), claim, attempt, cancel, supervisor
 * actions and the per-queue settings API.
 *
 * Run: cd backend && npx vitest run src/__tests__/unit/callbacks.test.js
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../db/pool.js', () => ({ query: vi.fn() }));
vi.mock('../../../services/auditService.js', () => ({
  writeAudit: vi.fn().mockResolvedValue(1),
  staffActor: (req) => ({ actor: req.user?.username ?? 'unknown', actorRole: req.user?.role ?? 'unknown' }),
}));

import { query } from '../../../db/pool.js';
import { writeAudit } from '../../../services/auditService.js';
import {
  DEFAULT_SETTINGS, applyResult, inCallingHours, nextCallableTime, normalizeNumber,
  resolveSchedule, settingsFromRow, validateSettings,
} from '../../../services/callbackService.js';
import {
  agentCallbacks, agentCreateCallback, agentClaimCallback, agentRecordAttempt, agentCancelCallback,
} from '../../../controllers/agentCallbacksController.js';
import {
  listCallbacks, cancelCallback, releaseCallback, getCallbackSettings, putCallbackSettings,
} from '../../../controllers/callbacksController.js';

function makeRes() {
  return {
    statusCode: 200, body: undefined, headers: {},
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    set(k, v) { this.headers[k] = v; return this; },
  };
}

function sqlRouter(routes) {
  query.mockImplementation(async (sql, params) => {
    for (const [match, answer] of routes) {
      if (sql.includes(match)) return typeof answer === 'function' ? answer(sql, params) : answer;
    }
    return { rows: [] };
  });
}

// Fixed zone for the rule tests: Asia/Dubai is UTC+4 all year (no DST).
const DUBAI = { ...DEFAULT_SETTINGS, calling_timezone: 'Asia/Dubai' };
const at = (iso) => Date.parse(iso);

beforeEach(() => { query.mockReset(); writeAudit.mockClear(); });

// ── Rules ────────────────────────────────────────────────────────────────────
describe('calling hours', () => {
  it('inside the window stays as is; before → same day start; after → next day start', () => {
    expect(nextCallableTime(at('2026-12-04T08:00:00Z'), DUBAI)).toBe(at('2026-12-04T08:00:00Z')); // 12:00 local
    expect(nextCallableTime(at('2026-12-04T03:00:00Z'), DUBAI)).toBe(at('2026-12-04T05:00:00Z')); // 07:00 → 09:00
    expect(nextCallableTime(at('2026-12-04T14:00:00Z'), DUBAI)).toBe(at('2026-12-05T05:00:00Z')); // 18:00 → next 09:00
    expect(nextCallableTime(at('2026-12-04T21:30:00Z'), DUBAI)).toBe(at('2026-12-05T05:00:00Z')); // 01:30 next day local
  });
  it('end time is exclusive; start time inclusive', () => {
    expect(inCallingHours(at('2026-12-04T05:00:00Z'), DUBAI)).toBe(true);   // 09:00
    expect(inCallingHours(at('2026-12-04T13:59:00Z'), DUBAI)).toBe(true);   // 17:59
    expect(inCallingHours(at('2026-12-04T14:00:00Z'), DUBAI)).toBe(false);  // 18:00
  });
  it('rule off → any time is callable', () => {
    const off = { ...DUBAI, calling_hours_enabled: false };
    expect(nextCallableTime(at('2026-12-04T22:00:00Z'), off)).toBe(at('2026-12-04T22:00:00Z'));
    expect(inCallingHours(at('2026-12-04T22:00:00Z'), off)).toBe(true);
  });
  it('DST zone: next start is 09:00 local on both sides of the change', () => {
    const ny = { ...DEFAULT_SETTINGS, calling_timezone: 'America/New_York' };
    // 2026-03-08 is the US spring-forward day. 20:00 local on 03-07 (EST, UTC-5) → 09:00 EDT (UTC-4) on 03-08.
    expect(nextCallableTime(at('2026-03-08T01:00:00Z'), ny)).toBe(at('2026-03-08T13:00:00Z'));
  });
  it('no time zone set → the business time zone (Asia/Kolkata in tests)', () => {
    // 03:00Z = 08:30 IST → 09:00 IST = 03:30Z
    expect(nextCallableTime(at('2026-12-04T03:00:00Z'), DEFAULT_SETTINGS)).toBe(at('2026-12-04T03:30:00Z'));
  });
});

describe('retry rules', () => {
  const s = { ...DUBAI, max_attempts: 3, retry_minutes: 15 };
  const now = at('2026-12-04T08:00:00Z'); // 12:00 local
  it('reached → completed; wrong number → failed', () => {
    expect(applyResult({ attempts: 0 }, 'reached', s, now)).toMatchObject({ status: 'completed', attempts: 1 });
    expect(applyResult({ attempts: 0 }, 'wrong_number', s, now)).toMatchObject({ status: 'failed', attempts: 1 });
  });
  it('no answer / busy / left message → next try after the wait time', () => {
    for (const r of ['no_answer', 'busy', 'left_message']) {
      expect(applyResult({ attempts: 0 }, r, s, now))
        .toEqual({ status: 'pending', attempts: 1, next_attempt_at: now + 15 * 60_000 });
    }
  });
  it('last allowed attempt → failed', () => {
    expect(applyResult({ attempts: 2 }, 'no_answer', s, now)).toMatchObject({ status: 'failed', attempts: 3 });
  });
  it('a retry that would fall after calling hours moves to the next start', () => {
    const late = at('2026-12-04T13:50:00Z'); // 17:50 local + 15 min = 18:05 → next day 09:00
    expect(applyResult({ attempts: 0 }, 'busy', s, late).next_attempt_at).toBe(at('2026-12-05T05:00:00Z'));
  });
});

describe('schedule', () => {
  const now = at('2026-12-04T08:00:00Z');
  it('asap → now (inside hours) and gives up after expire_hours', () => {
    expect(resolveSchedule({ when: 'asap' }, DUBAI, now)).toEqual({ due: now, expires: now + 72 * 3_600_000 });
  });
  it('asap outside hours → next start', () => {
    expect(resolveSchedule({ when: 'asap' }, DUBAI, at('2026-12-04T15:00:00Z')).due).toBe(at('2026-12-05T05:00:00Z'));
  });
  it('a chosen time must be valid, future, within 30 days and inside calling hours', () => {
    expect(resolveSchedule({ when: 'at', at: 'nope' }, DUBAI, now).error).toMatch(/Pick a date/);
    expect(resolveSchedule({ when: 'at', at: '2026-12-04T06:00:00Z' }, DUBAI, now).error).toMatch(/future/);
    expect(resolveSchedule({ when: 'at', at: '2027-02-01T06:00:00Z' }, DUBAI, now).error).toMatch(/30 days/);
    expect(resolveSchedule({ when: 'at', at: '2026-12-04T15:00:00Z' }, DUBAI, now).error).toMatch(/calling hours \(09:00–18:00\)/);
    expect(resolveSchedule({ when: 'at', at: '2026-12-04T10:30:00Z' }, DUBAI, now).due).toBe(at('2026-12-04T10:30:00Z'));
    expect(resolveSchedule({}, DUBAI, now).error).toMatch(/Choose when/);
  });
});

describe('settings', () => {
  it('no row → safe defaults', () => {
    expect(settingsFromRow(null)).toEqual(DEFAULT_SETTINGS);
    expect(DEFAULT_SETTINGS).toMatchObject({ max_attempts: 3, retry_minutes: 15, expire_hours: 72, calling_start: '09:00', calling_end: '18:00' });
  });
  it('DB times HH:MM:SS → HH:MM', () => {
    expect(settingsFromRow({ calling_start: '08:30:00', calling_end: '17:00:00' })).toMatchObject({ calling_start: '08:30', calling_end: '17:00' });
  });
  it('validates ranges, times, zone and owner in plain words', () => {
    expect(validateSettings({ max_attempts: 0 }).errors[0]).toMatch(/Attempts before giving up .* 1 to 10/);
    expect(validateSettings({ retry_minutes: 1441 }).errors[0]).toMatch(/1 to 1440/);
    expect(validateSettings({ expire_hours: 2.5 }).errors[0]).toMatch(/1 to 720/);
    expect(validateSettings({ calling_start: '25:00' }).errors[0]).toMatch(/times like 09:00/);
    expect(validateSettings({ calling_start: '18:00', calling_end: '09:00' }).errors[0]).toMatch(/end after they start/);
    expect(validateSettings({ calling_timezone: 'Mars/Base' }).errors[0]).toMatch(/time zone/);
    expect(validateSettings({ default_owner: 'boss' }).errors[0]).toMatch(/queue/);
    expect(validateSettings({ agent_callbacks_enabled: 'yes' }).errors[0]).toBe('Agents can schedule callbacks must be on or off');
  });
  it('partial update merges over current values', () => {
    const { value } = validateSettings({ max_attempts: 5, calling_timezone: '' }, { ...DUBAI });
    expect(value).toMatchObject({ max_attempts: 5, retry_minutes: 15, calling_timezone: null });
  });
});

describe('normalizeNumber', () => {
  it('keeps leading + and zeros, drops spacing and sip parts', () => {
    expect(normalizeNumber(' +971 50-123 4567 ')).toBe('+971501234567');
    expect(normalizeNumber('0501234567')).toBe('0501234567');
    expect(normalizeNumber('sip:1002@pbx.local')).toBe('1002');
  });
  it('refuses letters, too short and too long', () => {
    expect(normalizeNumber('12')).toBeNull();
    expect(normalizeNumber('call me')).toBeNull();
    expect(normalizeNumber('1'.repeat(21))).toBeNull();
    expect(normalizeNumber('050;drop')).toBeNull();
  });
});

// ── Agent API ────────────────────────────────────────────────────────────────
describe('agent API', () => {
  const req = (extra = {}) => ({ agentId: 'agent_1', params: {}, body: {}, query: {}, ...extra });

  it('list: expires overdue first, scopes to own + own-queue callbacks, marks who is calling', async () => {
    const seen = [];
    sqlRouter([
      ["SET status = 'expired'", (sql) => { seen.push('expire'); return { rows: [] }; }],
      ['FROM callbacks c', (sql, p) => { seen.push('list'); expect(sql).toMatch(/c\.owner_agent_id = \$1 OR \(c\.owner_agent_id IS NULL AND c\.queue_id IN/); expect(p).toEqual(['agent_1']);
        return { rows: [
          { id: '7', number: '0501234567', contact_name: 'Maria', queue_name: 'billing', queue_display: 'Billing', owner_agent_id: 'agent_1',
            asap: false, attempts: 1, max_attempts: 3, claimed_by: null, claim_active: null, note: 'refund' },
          { id: '8', number: '0412998877', queue_name: 'support', owner_agent_id: null, attempts: 0, max_attempts: 3,
            claimed_by: 'agent_2', claim_active: true, claimer_name: 'Tom' },
        ] }; }],
      ['FROM agent_tiers t', { rows: [{ id: 1, name: 'billing', display_name: 'Billing', queue_id: null }] }],
    ]);
    const res = makeRes();
    await agentCallbacks(req(), res);
    expect(seen[0]).toBe('expire');
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(res.body.callbacks[0]).toMatchObject({ id: 7, mine: true, queue: 'Billing', attempts: 1, max_attempts: 3, calling_by: null });
    expect(res.body.callbacks[1]).toMatchObject({ id: 8, mine: false, calling_by: 'Tom', calling_by_me: false });
    expect(res.body.queues[0]).toMatchObject({ name: 'billing', enabled: true, default_owner: 'queue', calling_hours: '09:00–18:00' });
  });

  const queueOk = ['FROM queues q', { rows: [{ id: 1, name: 'billing' }] }];
  it('create: only in own queues; plain errors; owner from choice or queue default', async () => {
    const insert = vi.fn(() => ({ rows: [{ id: '11' }] }));
    sqlRouter([queueOk, ['FROM queue_callback_settings', { rows: [{ calling_hours_enabled: false, default_owner: 'agent' }] }], ['INSERT INTO callbacks', insert]]);
    let res = makeRes();
    await agentCreateCallback(req({ body: { queue: 'billing', number: '050 123 4567', when: 'asap', name: 'Maria' } }), res);
    expect(res.statusCode).toBe(201);
    expect(res.body).toMatchObject({ id: 11, owner: 'me' });
    const p = insert.mock.calls[0][1];
    expect(p[2]).toBe('0501234567');
    expect(p[5]).toBe('agent_1');            // owner = default 'agent' → me
    expect(p[6]).toBe(true);                 // asap
    expect(p[10]).toBe('agent_1');           // created_by from the token, never the body

    res = makeRes();
    await agentCreateCallback(req({ body: { queue: 'billing', number: '0501234567', when: 'asap', owner: 'queue' } }), res);
    expect(insert.mock.calls[1][1][5]).toBeNull();

    for (const [body, msg] of [
      [{ queue: 'billing', number: 'x', when: 'asap' }, /3 to 20 digits/],
      [{ queue: 'billing', number: '0501234567', when: 'asap', note: 'n'.repeat(501) }, /at most 500/],
      [{ queue: 'billing', number: '0501234567', when: 'asap', owner: 'boss' }, /me or the queue/],
      [{ queue: 'billing', number: '0501234567' }, /Choose when/],
    ]) {
      res = makeRes();
      await agentCreateCallback(req({ body }), res);
      expect(res.statusCode).toBe(400);
      expect(res.body.error).toMatch(msg);
    }
  });

  it('create: queue the agent is not in → 400; callbacks off → 409', async () => {
    sqlRouter([['FROM queues q', { rows: [] }]]);
    let res = makeRes();
    await agentCreateCallback(req({ body: { queue: 'other', number: '0501234567', when: 'asap' } }), res);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/one of your queues/);

    sqlRouter([queueOk, ['FROM queue_callback_settings', { rows: [{ agent_callbacks_enabled: false }] }]]);
    res = makeRes();
    await agentCreateCallback(req({ body: { queue: 'billing', number: '0501234567', when: 'asap' } }), res);
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toMatch(/turned off/);
  });

  it('claim: free → number returned; taken → names the colleague; closed → 409; unseen → 404', async () => {
    sqlRouter([['UPDATE callbacks c', (sql, p) => { expect(sql).toMatch(/claim_until <= now\(\)/); expect(p).toEqual(['agent_1', 7]);
      return { rows: [{ id: 7, number: '0501234567', contact_name: 'Maria' }] }; }]]);
    let res = makeRes();
    await agentClaimCallback(req({ params: { id: '7' } }), res);
    expect(res.body).toMatchObject({ id: 7, number: '0501234567', name: 'Maria' });

    sqlRouter([['UPDATE callbacks c', { rows: [] }], ['SELECT c.status', { rows: [{ status: 'pending', overdue: false, claim_active: true, claimer_name: 'Tom Becker' }] }]]);
    res = makeRes();
    await agentClaimCallback(req({ params: { id: '7' } }), res);
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toBe('Tom Becker is calling this customer');

    sqlRouter([['UPDATE callbacks c', { rows: [] }], ['SELECT c.status', { rows: [{ status: 'completed' }] }]]);
    res = makeRes();
    await agentClaimCallback(req({ params: { id: '7' } }), res);
    expect(res.body.error).toMatch(/already closed/);

    sqlRouter([['UPDATE callbacks c', { rows: [] }], ['SELECT c.status', { rows: [] }]]);
    res = makeRes();
    await agentClaimCallback(req({ params: { id: '7' } }), res);
    expect(res.statusCode).toBe(404);

    res = makeRes();
    await agentClaimCallback(req({ params: { id: 'abc' } }), res);
    expect(res.statusCode).toBe(404);
  });

  it('attempt: needs the claim; applies the queue rules; logs the try', async () => {
    const upd = vi.fn(() => ({ rows: [{ id: 7 }] }));
    const log = vi.fn(() => ({ rows: [] }));
    sqlRouter([
      ['SELECT c.id, c.queue_id, c.attempts', (sql) => { expect(sql).toMatch(/claimed_by = \$1/); return { rows: [{ id: 7, queue_id: 1, attempts: 2 }] }; }],
      ['FROM queue_callback_settings', { rows: [{ max_attempts: 3 }] }],
      ['UPDATE callbacks', upd], ['INSERT INTO callback_attempts', log],
    ]);
    const res = makeRes();
    await agentRecordAttempt(req({ params: { id: '7' }, body: { result: 'no_answer', note: 'voicemail full' } }), res);
    expect(res.body).toMatchObject({ status: 'failed', attempts: 3, max_attempts: 3, next_attempt_at: null });
    expect(upd.mock.calls[0][1].slice(0, 5)).toEqual(['agent_1', 7, 'failed', 3, 'no_answer']);
    expect(upd.mock.calls[0][1][7]).toBe(2);           // optimistic check on the old attempts
    expect(upd.mock.calls[0][1][8]).toBe('voicemail full');  // note goes into the history row
    expect(upd.mock.calls[0][0]).toMatch(/WITH upd AS \(\s*UPDATE callbacks[\s\S]*INSERT INTO callback_attempts[\s\S]*FROM upd/);  // one statement
    expect(log).not.toHaveBeenCalled();
  });

  it('attempt: bad result 400; not claimed 409; changed meanwhile 409 without logging', async () => {
    let res = makeRes();
    await agentRecordAttempt(req({ params: { id: '7' }, body: { result: 'maybe' } }), res);
    expect(res.statusCode).toBe(400);

    sqlRouter([['SELECT c.id, c.queue_id', { rows: [] }]]);
    res = makeRes();
    await agentRecordAttempt(req({ params: { id: '7' }, body: { result: 'reached' } }), res);
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toMatch(/Press Call/);

    const log = vi.fn(() => ({ rows: [] }));
    sqlRouter([['SELECT c.id, c.queue_id', { rows: [{ id: 7, queue_id: 1, attempts: 0 }] }], ['UPDATE callbacks', { rows: [] }], ['INSERT INTO callback_attempts', log]]);
    res = makeRes();
    await agentRecordAttempt(req({ params: { id: '7' }, body: { result: 'reached' } }), res);
    expect(res.statusCode).toBe(409);
    expect(log).not.toHaveBeenCalled();
  });

  it('cancel: only own personal callbacks or ones the agent scheduled', async () => {
    sqlRouter([['UPDATE callbacks c', (sql, p) => {
      expect(sql).toMatch(/owner_agent_id = \$1 OR \(c\.source = 'agent' AND c\.created_by = \$1\)/);
      // never while a colleague is calling this customer
      expect(sql).toMatch(/NOT \(c\.claimed_by IS NOT NULL AND c\.claimed_by <> \$1 AND c\.claim_until > now\(\)\)/);
      return { rows: [] }; }]]);
    const res = makeRes();
    await agentCancelCallback(req({ params: { id: '7' } }), res);
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toMatch(/no colleague is calling/);
  });
});

// ── Supervisor + settings API ────────────────────────────────────────────────
describe('staff API', () => {
  const staff = (extra = {}) => ({ user: { username: 'sup1', role: 'supervisor' }, params: {}, query: {}, body: {}, ...extra });

  it('list: open by default, unknown filter 400, queue filter is a parameter', async () => {
    sqlRouter([
      ['FROM callbacks c', (sql, p) => { expect(p).toEqual(['pending', 'billing']); return { rows: [
        { id: '3', number: '0501234567', queue_name: 'billing', owner_agent_id: 'agent_1', owner_name: 'Priya', status: 'pending', attempts: 1, max_attempts: 3, claimed_by: 'agent_2', claim_active: true, claimer_name: 'Tom' },
      ] }; }],
      ['count(*)', { rows: [{ open: 12, due: 4 }] }],
    ]);
    let res = makeRes();
    await listCallbacks(staff({ query: { queue: 'billing' } }), res);
    expect(res.body).toMatchObject({ open: 12, due: 4 });
    expect(res.body.callbacks[0]).toMatchObject({ id: 3, owner: 'Priya', calling_by: 'Tom', status: 'pending' });

    res = makeRes();
    await listCallbacks(staff({ query: { status: 'everything' } }), res);
    expect(res.statusCode).toBe(400);
  });

  it('cancel and give-to-queue are audited; closed ones refused', async () => {
    sqlRouter([['UPDATE callbacks', { rows: [{ id: 3, queue_name: 'billing', previous_owner: 'agent_1' }] }]]);
    let res = makeRes();
    await cancelCallback(staff({ params: { id: '3' } }), res);
    expect(res.body.status).toBe('cancelled');
    expect(writeAudit).toHaveBeenLastCalledWith(expect.objectContaining({ actor: 'sup1', action: 'CALLBACK_CANCELLED', entityId: 3 }));

    res = makeRes();
    await releaseCallback(staff({ params: { id: '3' } }), res);
    expect(writeAudit).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'CALLBACK_GIVEN_TO_QUEUE', oldValue: { owner: 'agent_1' } }));

    sqlRouter([['UPDATE callbacks', { rows: [] }]]);
    res = makeRes();
    await cancelCallback(staff({ params: { id: '3' } }), res);
    expect(res.statusCode).toBe(409);
  });

  it('settings: defaults when none saved; update validates, upserts and audits only changed fields', async () => {
    sqlRouter([['FROM queues WHERE name', { rows: [{ id: 1, name: 'billing' }] }], ['FROM queue_callback_settings', { rows: [] }]]);
    let res = makeRes();
    await getCallbackSettings(staff({ params: { queueName: 'billing' } }), res);
    expect(res.body).toMatchObject({ ...DEFAULT_SETTINGS, effective_timezone: 'Asia/Kolkata' });

    const upsert = vi.fn(() => ({ rows: [] }));
    sqlRouter([['FROM queues WHERE name', { rows: [{ id: 1, name: 'billing' }] }], ['SELECT * FROM queue_callback_settings', { rows: [] }], ['INSERT INTO queue_callback_settings', upsert]]);
    res = makeRes();
    await putCallbackSettings(staff({ user: { username: 'admin', role: 'admin' }, params: { queueName: 'billing' }, body: { max_attempts: 5, retry_minutes: 30 } }), res);
    expect(res.body).toMatchObject({ max_attempts: 5, retry_minutes: 30, expire_hours: 72 });
    expect(upsert.mock.calls[0][1].slice(0, 5)).toEqual([1, true, 5, 30, 72]);
    expect(writeAudit).toHaveBeenLastCalledWith(expect.objectContaining({
      action: 'QUEUE_CALLBACK_SETTINGS_UPDATED', oldValue: { max_attempts: 3, retry_minutes: 15 }, newValue: { max_attempts: 5, retry_minutes: 30 } }));

    res = makeRes();
    await putCallbackSettings(staff({ params: { queueName: 'billing' }, body: { max_attempts: 99 } }), res);
    expect(res.statusCode).toBe(400);

    sqlRouter([['FROM queues WHERE name', { rows: [] }]]);
    res = makeRes();
    await putCallbackSettings(staff({ params: { queueName: 'nope' }, body: {} }), res);
    expect(res.statusCode).toBe(404);
  });
});
