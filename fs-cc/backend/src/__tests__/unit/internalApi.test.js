/**
 * M4c — internal API for fs-enrs (/internal/v1, X-Internal-Key) and the admin delete
 * refusal when an fs-enrs IVR / campaign uses a schedule.
 *
 *  - auth: key not configured → 503 INTERNAL_API_DISABLED; missing / wrong key → 401;
 *    right key → 200; the staff login (JWT) is neither needed nor accepted instead.
 *  - GET /schedules (sorted by name, effective time zone), GET /schedules/:id/status
 *    (open / closed / holiday + next_change, same evaluate() as the admin screen), 404.
 *  - PUT /schedule-usage/:app: validation, replace in one transaction, unknown app.
 *  - DELETE /api/schedules/:id → 409 SCHEDULE_IN_USE with used_by.
 *
 * Run: cd backend && npx vitest run src/__tests__/unit/internalApi.test.js
 */
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll, afterEach } from 'vitest';

const client = { query: vi.fn(), release: vi.fn() };
vi.mock('../../../db/pool.js', () => ({ query: vi.fn(), pool: { connect: vi.fn() } }));
vi.mock('../../../services/auditService.js', () => ({
  writeAudit: vi.fn().mockResolvedValue(1),
  staffActor: (req) => ({ actor: req.user?.username ?? 'unknown', actorRole: req.user?.role ?? 'unknown' }),
}));

import express from 'express';
import { query, pool } from '../../../db/pool.js';
import { writeAudit } from '../../../services/auditService.js';
import { config } from '../../../config/index.js';
import { requireAuth } from '../../../middleware/auth.js';
import { keyMatches } from '../../../middleware/internalKey.js';
import { validateUsage, stateOf, MAX_USAGE_ITEMS } from '../../../controllers/internalController.js';
import internalRouter from '../../../routes/internal.js';
import * as ctl from '../../../controllers/schedulesController.js';

const KEY = 'test-internal-key-0123456789abcdef';
const DUBAI = 'Asia/Dubai';                         // UTC+4 all year; 2026-12-07 is a Monday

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

// Schedule 7 "Office": Mon–Fri 09:00–17:00 Dubai, closed all day on 2026-12-08 (National Day).
function officeDb({ exists = true } = {}) {
  sqlRouter([
    ['FROM schedules WHERE id = $1', { rows: exists ? [{ id: 7, name: 'Office', timezone: DUBAI }] : [] }],
    ['FROM schedules ORDER BY', { rows: [{ id: 3, name: 'Branch', timezone: null }, { id: 7, name: 'Office', timezone: DUBAI }] }],
    ['FROM schedule_hours', { rows: [1, 2, 3, 4, 5].map((wd) => ({ id: wd, schedule_id: 7, weekday: wd, open_time: '09:00:00', close_time: '17:00:00' })) }],
    ['FROM schedule_closures', { rows: [{ id: 1, schedule_id: 7, name: 'National Day', start_date: '2026-12-08', end_date: '2026-12-08', open_time: null, close_time: null }] }],
  ]);
}

let server, base;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/internal/v1', internalRouter);
  app.use('/api', requireAuth);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((r) => server.close(r)));

const savedKey = config.internalApi.key;
beforeEach(() => {
  query.mockReset(); client.query.mockReset(); client.release.mockReset(); writeAudit.mockClear();
  pool.connect.mockReset(); pool.connect.mockResolvedValue(client);
  query.mockResolvedValue({ rows: [] });
  client.query.mockResolvedValue({ rows: [] });
  config.internalApi.key = KEY;
});
afterEach(() => { config.internalApi.key = savedKey; vi.useRealTimers(); });

const call = (method, path, { key = KEY, body, headers = {} } = {}) => fetch(`${base}${path}`, {
  method,
  headers: { ...(key == null ? {} : { 'X-Internal-Key': key }), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
  body: body ? JSON.stringify(body) : undefined,
});

// ── Auth ─────────────────────────────────────────────────────────────────────
describe('internal API — X-Internal-Key', () => {
  it('key not configured → 503 INTERNAL_API_DISABLED on every route, no database access', async () => {
    config.internalApi.key = null;
    for (const [m, p] of [['GET', '/internal/v1/schedules'], ['GET', '/internal/v1/schedules/7/status'], ['PUT', '/internal/v1/schedule-usage/enrs']]) {
      const r = await call(m, p, { body: m === 'PUT' ? { items: [] } : undefined });
      expect(r.status).toBe(503);
      expect(await r.json()).toEqual({ error: 'INTERNAL_API_DISABLED' });
    }
    expect(query).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('missing or wrong key → 401, key never echoed; a staff JWT is no substitute', async () => {
    officeDb();
    for (const key of [null, '', 'wrong', `${KEY}x`, KEY.slice(0, -1), KEY.toUpperCase()]) {
      const r = await call('GET', '/internal/v1/schedules', { key });
      expect(r.status).toBe(401);
      const text = await r.text();
      expect(JSON.parse(text)).toEqual({ error: 'UNAUTHORIZED' });
      expect(text).not.toContain(KEY);
    }
    const jwtOnly = await call('GET', '/internal/v1/schedules', { key: null, headers: { Authorization: 'Bearer x' } });
    expect(jwtOnly.status).toBe(401);
    expect(query).not.toHaveBeenCalled();
  });

  it('right key → 200 (no staff login needed)', async () => {
    officeDb();
    expect((await call('GET', '/internal/v1/schedules')).status).toBe(200);
  });

  it('keyMatches compares whole keys (timing-safe on digests)', () => {
    expect(keyMatches(KEY, KEY)).toBe(true);
    expect(keyMatches('a', 'b')).toBe(false);
    expect(keyMatches('', '')).toBe(false);
    expect(keyMatches(undefined, KEY)).toBe(false);
    expect(keyMatches(KEY, null)).toBe(false);
  });
});

// ── Schedules ────────────────────────────────────────────────────────────────
describe('internal API — schedules', () => {
  it('GET /schedules → { schedules: [{ id, name, time_zone }] } sorted by name, business zone when none set', async () => {
    officeDb();
    const r = await call('GET', '/internal/v1/schedules');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(await r.json()).toEqual({ schedules: [
      { id: 3, name: 'Branch', time_zone: 'Asia/Kolkata' },     // BUSINESS_TIMEZONE of the test config
      { id: 7, name: 'Office', time_zone: DUBAI },
    ] });
    expect(query.mock.calls[0][0]).toMatch(/ORDER BY lower\(name\), id/);
  });

  const statusAt = async (isoNow, id = 7) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(isoNow));
    const r = await call('GET', `/internal/v1/schedules/${id}/status`);
    return { status: r.status, body: await r.json() };
  };

  it('status open → next_change is the closing time', async () => {
    officeDb();
    expect(await statusAt('2026-12-07T06:00:00Z')).toEqual({ status: 200,
      body: { id: 7, state: 'open', next_change: '2026-12-07T13:00:00.000Z' } });
  });

  it('status closed → next_change is the next opening (skips the holiday)', async () => {
    officeDb();
    expect(await statusAt('2026-12-07T14:00:00Z')).toEqual({ status: 200,
      body: { id: 7, state: 'closed', next_change: '2026-12-09T05:00:00.000Z' } });
  });

  it('status holiday on a closed-all-day closure', async () => {
    officeDb();
    expect(await statusAt('2026-12-08T06:00:00Z')).toEqual({ status: 200,
      body: { id: 7, state: 'holiday', next_change: '2026-12-09T05:00:00.000Z' } });
  });

  it('never-open schedule → closed, next_change null', async () => {
    sqlRouter([['FROM schedules WHERE id = $1', { rows: [{ id: 9, name: 'Never', timezone: DUBAI }] }]]);
    expect(await statusAt('2026-12-07T06:00:00Z', 9)).toEqual({ status: 200, body: { id: 9, state: 'closed', next_change: null } });
  });

  it('unknown or bad id → 404', async () => {
    officeDb({ exists: false });
    for (const id of ['99', 'abc', '0', '-1', '1.5']) {
      const r = await call('GET', `/internal/v1/schedules/${id}/status`);
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({ error: 'SCHEDULE_NOT_FOUND' });
    }
  });

  it('stateOf: special hours count as open while open, closed outside them is "holiday" (as the hours file)', () => {
    expect(stateOf({ open: true, reason: 'special_hours' })).toBe('open');
    expect(stateOf({ open: false, reason: 'holiday' })).toBe('holiday');
    expect(stateOf({ open: false, reason: 'closed' })).toBe('closed');
  });
});

// ── Usage ────────────────────────────────────────────────────────────────────
describe('internal API — PUT /schedule-usage/:app', () => {
  const ITEMS = [
    { schedule_id: 7, kind: 'ivr', ref_id: 'flow-12', ref_name: 'Main menu' },
    { schedule_id: 3, kind: 'ivr', ref_id: 'flow-12', ref_name: 'Main menu' },       // same IVR, second schedule
    { schedule_id: 7, kind: 'ens', ref_id: 44, ref_name: 'Water outage' },
    { schedule_id: 7, kind: 'ivr', ref_id: 'flow-12', ref_name: 'Main menu' },       // exact duplicate
  ];

  it('replaces all rows of the app in one transaction → { ok, count }', async () => {
    client.query.mockImplementation(async (sql) => (sql.includes('INSERT INTO schedule_usage')
      ? { rowCount: 3, rows: [{}, {}, {}] } : { rows: [] }));
    const r = await call('PUT', '/internal/v1/schedule-usage/enrs', { body: { items: ITEMS } });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, count: 3, ignored: 0 });
    const calls = client.query.mock.calls;
    const sqls = calls.map(([s]) => s);
    expect(sqls[0]).toBe('BEGIN');
    expect(sqls[1]).toMatch(/pg_advisory_xact_lock/);
    expect(calls[2]).toEqual(['DELETE FROM schedule_usage WHERE app = $1', ['enrs']]);
    const [insSql, insParams] = calls[3];
    expect(insSql).toMatch(/INSERT INTO schedule_usage/);
    expect(insSql).toMatch(/JOIN schedules s ON s\.id = u\.schedule_id/);       // unknown schedules skipped
    expect(insParams).toEqual(['enrs', ['ivr', 'ivr', 'ens'], ['flow-12', 'flow-12', '44'],
      ['Main menu', 'Main menu', 'Water outage'], [7, 3, 7]]);
    expect(sqls.at(-1)).toBe('COMMIT');
    expect(client.release).toHaveBeenCalled();
  });

  it('empty list clears the app (DELETE only); items for deleted schedules are reported as ignored', async () => {
    let r = await call('PUT', '/internal/v1/schedule-usage/enrs', { body: { items: [] } });
    expect(await r.json()).toEqual({ ok: true, count: 0, ignored: 0 });
    expect(client.query.mock.calls.map(([s]) => s).some((s) => s.includes('INSERT'))).toBe(false);
    expect(client.query.mock.calls.map(([s]) => s)).toContain('DELETE FROM schedule_usage WHERE app = $1');

    client.query.mockReset();
    client.query.mockImplementation(async (sql) => (sql.includes('INSERT INTO schedule_usage') ? { rowCount: 1, rows: [{}] } : { rows: [] }));
    r = await call('PUT', '/internal/v1/schedule-usage/enrs', { body: { items: ITEMS.slice(0, 2) } });
    expect(await r.json()).toEqual({ ok: true, count: 1, ignored: 1 });
  });

  it('a database error rolls back (old rows kept) and answers 500', async () => {
    client.query.mockImplementation(async (sql) => {
      if (sql.includes('INSERT INTO schedule_usage')) throw new Error('db down');
      return { rows: [] };
    });
    const app = express();
    app.use(express.json());
    app.use('/internal/v1', internalRouter);
    app.use((err, _req, res, _next) => res.status(500).json({ error: 'x' }));
    const s = await new Promise((resolve) => { const x = app.listen(0, '127.0.0.1', () => resolve(x)); });
    try {
      const r = await fetch(`http://127.0.0.1:${s.address().port}/internal/v1/schedule-usage/enrs`, {
        method: 'PUT', headers: { 'X-Internal-Key': KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ items: ITEMS }) });
      expect(r.status).toBe(500);
    } finally { await new Promise((r) => s.close(r)); }
    expect(client.query.mock.calls.map(([s]) => s)).toContain('ROLLBACK');
    expect(client.query.mock.calls.map(([s]) => s)).not.toContain('COMMIT');
  });

  it('only app "enrs" → otherwise 400 UNKNOWN_APP, nothing written', async () => {
    const r = await call('PUT', '/internal/v1/schedule-usage/cc', { body: { items: [] } });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: 'UNKNOWN_APP' });
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('invalid body → 400 INVALID_BODY with details, nothing written', async () => {
    for (const body of [{}, { items: 'x' }, { items: [null] }, { items: [{ ...ITEMS[0], kind: 'queue' }] },
      { items: [{ ...ITEMS[0], schedule_id: '7' }] }, { items: [{ ...ITEMS[0], schedule_id: 0 }] },
      { items: [{ ...ITEMS[0], ref_id: '' }] }, { items: [{ ...ITEMS[0], ref_id: 'x'.repeat(65) }] },
      { items: [{ ...ITEMS[0], ref_name: '  ' }] }, { items: [{ ...ITEMS[0], ref_name: 'n'.repeat(129) }] }]) {
      const r = await call('PUT', '/internal/v1/schedule-usage/enrs', { body });
      expect(r.status).toBe(400);
      const j = await r.json();
      expect(j.error).toBe('INVALID_BODY');
      expect(j.details.length).toBeGreaterThan(0);
    }
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('validateUsage: trims, one line names, numeric ref_id as text, dedupes, size limit', () => {
    expect(validateUsage({ items: [{ schedule_id: 1, kind: 'ens', ref_id: ' 5 ', ref_name: ' A\nB ' }] }).value)
      .toEqual([{ schedule_id: 1, kind: 'ens', ref_id: '5', ref_name: 'A B' }]);
    expect(validateUsage({ items: [ITEMS[0], ITEMS[3]] }).value).toHaveLength(1);
    expect(validateUsage({ items: Array(MAX_USAGE_ITEMS + 1).fill(ITEMS[0]) }).errors).toHaveLength(1);
  });
});

// ── Admin delete refuses while fs-enrs uses the schedule ─────────────────────
describe('DELETE /api/schedules/:id — used by fs-enrs', () => {
  const makeRes = () => ({
    statusCode: 200, body: undefined, ended: false,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    set() { return this; },
    end() { this.ended = true; return this; },
  });
  const admin = { username: 'admin', role: 'admin' };
  const withUsage = (usage, queues = []) => sqlRouter([
    ['FROM schedules WHERE id = $1', { rows: [{ id: 7, name: 'Office', timezone: DUBAI }] }],
    ['FROM queue_schedule qs JOIN queues q', { rows: queues.map((name) => ({ name })) }],
    ['FROM schedule_usage WHERE schedule_id = $1', { rows: usage }],
  ]);

  it('409 SCHEDULE_IN_USE with used_by [{ app, kind, ref_name }], nothing deleted, no audit', async () => {
    withUsage([{ app: 'enrs', kind: 'ens', ref_name: 'Water outage' }, { app: 'enrs', kind: 'ivr', ref_name: 'Main menu' }]);
    const res = makeRes();
    await ctl.deleteSchedule({ user: admin, params: { id: '7' } }, res);
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: 'SCHEDULE_IN_USE', used_by: [
      { app: 'enrs', kind: 'ens', ref_name: 'Water outage' }, { app: 'enrs', kind: 'ivr', ref_name: 'Main menu' }] });
    expect(query.mock.calls.some(([s]) => s.startsWith('DELETE FROM schedules'))).toBe(false);
    expect(writeAudit).not.toHaveBeenCalled();
  });

  it('a queue using it keeps the existing queue message (checked first)', async () => {
    withUsage([{ app: 'enrs', kind: 'ivr', ref_name: 'Main menu' }], ['sales']);
    const res = makeRes();
    await ctl.deleteSchedule({ user: admin, params: { id: '7' } }, res);
    expect(res.statusCode).toBe(409);
    expect(res.body.used_by).toEqual({ queues: ['sales'] });
  });

  it('no usage rows → deleted (204) as before', async () => {
    withUsage([]);
    const res = makeRes();
    await ctl.deleteSchedule({ user: admin, params: { id: '7' } }, res);
    expect(res.statusCode).toBe(204);
  });
});
