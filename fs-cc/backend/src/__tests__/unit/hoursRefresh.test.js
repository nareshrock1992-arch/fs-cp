/**
 * M4b — every successful hours change asks the hours-file writer to rewrite the phone
 * system files (schedule / closure / queue hours writes, queue update / delete), and a
 * refused change does not.
 *
 * Run: cd backend && npx vitest run src/__tests__/unit/hoursRefresh.test.js
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const client = { query: vi.fn(), release: vi.fn() };
vi.mock('../../../db/pool.js', () => ({ query: vi.fn(), pool: { connect: vi.fn() } }));
vi.mock('../../../services/auditService.js', () => ({
  writeAudit: vi.fn().mockResolvedValue(1),
  staffActor: (req) => ({ actor: req.user?.username ?? 'unknown', actorRole: req.user?.role ?? 'unknown' }),
}));
vi.mock('../../../services/eslService.js', () => ({
  cc: { queueSetParam: vi.fn(), queueDel: vi.fn() }, checkQueueDrift: vi.fn(),
}));
vi.mock('../../../services/hoursFileService.js', () => ({
  requestRefresh: vi.fn(),
  getHoursStatus: vi.fn(() => ({ enabled: true, ok: true, last_written_at: '2026-12-05T10:00:00.000Z', files: 2, error: null })),
}));

const { query, pool } = await import('../../../db/pool.js');
const { requestRefresh } = await import('../../../services/hoursFileService.js');
const sc = await import('../../../controllers/schedulesController.js');
const qc = await import('../../../controllers/queuesController.js');

const admin = { username: 'admin', role: 'admin' };
function makeRes() {
  return {
    statusCode: 200, body: undefined, headers: {},
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    set(k, v) { this.headers[k] = v; return this; },
    end() { return this; },
  };
}
function db(routes) {
  const impl = async (sql, params) => {
    for (const [match, answer] of routes) if (sql.includes(match)) return typeof answer === 'function' ? answer(sql, params) : answer;
    return { rows: [] };
  };
  query.mockImplementation(impl);
  client.query.mockImplementation(impl);
}
const CLOSURE = { id: 3, name: 'Christmas', start_date: '2026-12-25', end_date: '2026-12-25', open_time: null, close_time: null };
const ROUTES = [
  ['FROM schedules WHERE id = $1', { rows: [{ id: 7, name: 'Office', timezone: 'Asia/Dubai' }] }],
  ['FROM schedule_hours', { rows: [] }],
  ['FROM schedule_closures WHERE id', { rows: [CLOSURE] }],
  ['FROM schedule_closures', { rows: [] }],
  ['INSERT INTO schedule_closures', { rows: [CLOSURE] }],
  ['UPDATE schedule_closures', { rows: [CLOSURE] }],
  ['DELETE FROM schedule_closures', { rows: [CLOSURE] }],
  ['FROM queue_schedule qs JOIN queues q', { rows: [] }],
  ['INSERT INTO schedules', { rows: [{ id: 7 }] }],
  ['FROM queues WHERE name = $1', (_s, p) => ({ rows: ['sales', 'support'].includes(p[0]) ? [{ id: 1, name: p[0] }] : [] })],
  ['UPDATE queues SET', { rows: [{ id: 1, name: 'sales', previous_values: { id: 1, name: 'sales' } }] }],
  ['DELETE FROM queues', { rows: [{ id: 1, name: 'sales' }] }],
];

beforeEach(() => {
  query.mockReset(); client.query.mockReset(); requestRefresh.mockClear();
  pool.connect.mockReset(); pool.connect.mockResolvedValue(client);
  db(ROUTES);
});

const body = { name: 'Office', timezone: 'Asia/Dubai', hours: [{ weekday: 1, open: '09:00', close: '17:00' }] };
const holiday = { name: 'Christmas', start_date: '2026-12-25' };

describe('requestRefresh after successful writes', () => {
  const cases = [
    ['create schedule', () => sc.createSchedule({ user: admin, body }, makeRes())],
    ['update schedule', () => sc.updateSchedule({ user: admin, params: { id: '7' }, body }, makeRes())],
    ['delete schedule', () => sc.deleteSchedule({ user: admin, params: { id: '7' } }, makeRes())],
    ['create closure', () => sc.createClosure({ user: admin, params: { id: '7' }, body: holiday }, makeRes())],
    ['update closure', () => sc.updateClosure({ user: admin, params: { id: '7', cid: '3' }, body: holiday }, makeRes())],
    ['delete closure', () => sc.deleteClosure({ user: admin, params: { id: '7', cid: '3' } }, makeRes())],
    ['queue hours set', () => sc.putQueueHours({ user: admin, params: { queueName: 'sales' }, body: { schedule_id: 7 } }, makeRes())],
    ['queue hours removed', () => sc.putQueueHours({ user: admin, params: { queueName: 'sales' }, body: { schedule_id: null } }, makeRes())],
    ['queue update', () => qc.updateQueue({ user: admin, params: { queueName: 'sales' }, body: { displayName: 'Sales' } }, makeRes())],
    ['queue delete', () => qc.deleteQueue({ user: admin, params: { queueName: 'sales' } }, makeRes())],
  ];
  it.each(cases)('%s → requestRefresh once', async (_name, run) => {
    await run();
    expect(requestRefresh).toHaveBeenCalledTimes(1);
  });
});

describe('no refresh when the change is refused', () => {
  const cases = [
    ['invalid schedule', () => sc.createSchedule({ user: admin, body: { name: '' } }, makeRes())],
    ['invalid closure', () => sc.createClosure({ user: admin, params: { id: '7' }, body: { name: '' } }, makeRes())],
    ['queue hours: outside number (comes later)', () => sc.putQueueHours({ user: admin, params: { queueName: 'sales' },
      body: { schedule_id: 7, closed_action: 'number', closed_target: '+4412345' } }, makeRes())],
    ['queue hours: message is not a file name', () => sc.putQueueHours({ user: admin, params: { queueName: 'sales' },
      body: { schedule_id: 7, closed_message: 'We are closed' } }, makeRes())],
    ['unknown queue update', () => qc.updateQueue({ user: admin, params: { queueName: 'nope' }, body: { displayName: 'X' } },
      makeRes()).then(() => undefined)],
  ];
  it.each(cases)('%s → no refresh', async (name, run) => {
    if (name === 'unknown queue update') db([['UPDATE queues SET', { rows: [] }]]);
    await run();
    expect(requestRefresh).not.toHaveBeenCalled();
  });

  it('outside number → 400 with the plain message', async () => {
    const res = makeRes();
    await sc.putQueueHours({ user: admin, params: { queueName: 'sales' }, body: { schedule_id: 7, closed_action: 'number', closed_target: '+4412345' } }, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe('Sending callers to an outside number comes later.');
  });
});

describe('GET /api/schedules/phone-status controller', () => {
  it('returns the writer status, not cached', async () => {
    const res = makeRes();
    await sc.phoneStatus({ user: admin }, res);
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(res.body).toEqual({ enabled: true, ok: true, last_written_at: '2026-12-05T10:00:00.000Z', files: 2, error: null });
  });
});
