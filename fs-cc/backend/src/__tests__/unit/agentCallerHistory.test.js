/**
 * M8 part 2 — GET /api/agent-desk/caller-history (read-only caller history card).
 *
 * Run: cd backend && npx vitest run src/__tests__/unit/agentCallerHistory.test.js
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../db/pool.js', () => ({ query: vi.fn() }));

import { query } from '../../../db/pool.js';
import {
  agentCallerHistory, callerDigits, MAX_ROWS, WINDOW_DAYS,
} from '../../../controllers/agentCallerHistoryController.js';
import { createAgentRateLimiter } from '../../../services/relayTicketStore.js';

function makeRes() {
  return {
    statusCode: 200, body: undefined, headers: {},
    set(k, v) { this.headers[k] = v; return this; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

describe('callerDigits (same rule as the desk digits())', () => {
  it('keeps digits, drops sip:/@domain and leading zeros', () => {
    expect(callerDigits('0501234567')).toBe('501234567');
    expect(callerDigits('+971 50 123 4567')).toBe('971501234567');
    expect(callerDigits('sip:1001@pbx.example')).toBe('1001');
    expect(callerDigits('(04) 123-456')).toBe('4123456');
    expect(callerDigits(null)).toBe('');
  });
});

describe('GET /agent-desk/caller-history', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('400 for a missing, too-short or oversized number — no query', async () => {
    for (const number of [undefined, '', '00', '12', 'abc', '9'.repeat(65), ['0501234567']]) {
      const res = makeRes();
      await agentCallerHistory({ agentId: 'alice', query: { number } }, res);
      expect(res.statusCode).toBe(400);
    }
    expect(query).not.toHaveBeenCalled();
  });

  it('queries by normalised digits with the 30-day window, ended inbound calls and the suffix rule', async () => {
    query.mockResolvedValue({ rows: [] });
    const res = makeRes();
    await agentCallerHistory({ agentId: 'alice', query: { number: '+971 50-123-4567' } }, res);
    const [sql, params] = query.mock.calls[0];
    expect(params).toEqual(['971501234567', 'alice']);
    expect(sql).toContain('x.agent_id = $2 OR EXISTS');
    expect(sql).toMatch(/agent_tiers/);
    expect(sql).toContain(`interval '${WINDOW_DAYS} days'`);
    expect(sql).toMatch(/c\.end_time IS NOT NULL/);
    expect(sql).toMatch(/'inbound'/);
    expect(sql).toMatch(/length\(\$1\) >= 6 AND length\(m\.d\) >= 6/);
    expect(sql).toMatch(new RegExp(`LIMIT ${MAX_ROWS}`));
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(res.body).toEqual({ calls_30d: 0, calls: [] });
  });

  it('returns only the card fields; unanswered calls have no agent/duration; notes only from my queues or my calls', async () => {
    query.mockResolvedValue({ rows: [
      { total: '7', start_time: '2026-12-03T14:12:00Z', agent_answer_time: '2026-12-03T14:12:20Z', talk_seconds: 271,
        queue: 'Sales', agent: 'Priya Shah', outcome: 'Billing question', notes: 'Refund promised', note_shared: true,
        call_uuid: 'secret-uuid', ani: '0501234567' },
      { total: '7', start_time: '2026-11-28T09:40:00Z', agent_answer_time: null, talk_seconds: 0,
        queue: 'Sales', agent: 'bob', outcome: null, notes: null, note_shared: false },
      { total: '7', start_time: '2026-11-20T09:00:00Z', agent_answer_time: '2026-11-20T09:00:10Z', talk_seconds: 30,
        queue: 'Billing', agent: 'Carol', outcome: 'Resolved', notes: 'Card ending 1234 replaced', note_shared: false },
    ] });
    const res = makeRes();
    await agentCallerHistory({ agentId: 'alice', query: { number: '0501234567' } }, res);
    expect(res.body.calls_30d).toBe(7);
    expect(res.body.calls).toEqual([
      { started_at: '2026-12-03T14:12:00Z', queue: 'Sales', agent: 'Priya Shah', talk_seconds: 271,
        answered: true, outcome: 'Billing question', notes: 'Refund promised', note_hidden: false },
      { started_at: '2026-11-28T09:40:00Z', queue: 'Sales', agent: null, talk_seconds: null,
        answered: false, outcome: null, notes: null, note_hidden: false },
      { started_at: '2026-11-20T09:00:00Z', queue: 'Billing', agent: 'Carol', talk_seconds: 30,
        answered: true, outcome: 'Resolved', notes: null, note_hidden: true },
    ]);
    for (const c of res.body.calls) {
      expect(Object.keys(c).sort()).toEqual(['agent', 'answered', 'note_hidden', 'notes', 'outcome', 'queue', 'started_at', 'talk_seconds']);
    }
  });
});

describe('caller-history route wiring', () => {
  it('sits behind requireAgentAuth and a per-agent rate limit', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync(new URL('../../../routes/agentDesk.js', import.meta.url), 'utf8');
    const authAt = src.indexOf('router.use(requireAgentAuth)');
    const routeAt = src.indexOf("router.get('/caller-history'");
    expect(authAt).toBeGreaterThan(-1);
    expect(routeAt).toBeGreaterThan(authAt);
    expect(src.slice(routeAt, routeAt + 250)).toMatch(/createAgentRateLimiter\(\{ max: 60/);
  });

  it('rate limiter uses the given message, default unchanged', () => {
    const res = makeRes();
    const lim = createAgentRateLimiter({ max: 0, message: 'Too many caller history requests. Try again shortly.' });
    lim({ agentId: 'a' }, res, () => {});
    expect(res.statusCode).toBe(429);
    expect(res.body.error).toMatch(/caller history/);
    const res2 = makeRes();
    createAgentRateLimiter({ max: 0 })({ agentId: 'a' }, res2, () => {});
    expect(res2.body.error).toMatch(/phone connection/);
  });
});
