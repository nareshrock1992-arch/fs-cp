/**
 * M8 part 1 — GET /api/agent-desk/colleagues (read-only colleagues directory).
 *
 * Run: cd backend && npx vitest run src/__tests__/unit/agentColleagues.test.js
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../db/pool.js', () => ({ query: vi.fn() }));

import { query } from '../../../db/pool.js';
import {
  agentColleagues, colleaguePresence, colleagueExtension, PRESENCE,
} from '../../../controllers/agentColleaguesController.js';

function makeRes() {
  return {
    statusCode: 200, body: undefined, headers: {},
    set(k, v) { this.headers[k] = v; return this; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

const NOW = Date.parse('2026-12-04T10:00:00Z');

describe('colleaguePresence', () => {
  it('maps status/state to the five desk labels', () => {
    expect(colleaguePresence({ status: 'Logged Out' }, NOW)).toBe(PRESENCE.OFFLINE);
    expect(colleaguePresence({ status: null }, NOW)).toBe(PRESENCE.OFFLINE);
    expect(colleaguePresence({ status: 'On Break', state: 'Idle' }, NOW)).toBe(PRESENCE.BREAK);
    expect(colleaguePresence({ status: 'Available', state: 'Waiting' }, NOW)).toBe(PRESENCE.AVAILABLE);
    expect(colleaguePresence({ status: 'Available', state: 'In a queue call' }, NOW)).toBe(PRESENCE.ON_CALL);
    expect(colleaguePresence({ status: 'Available', state: 'Receiving' }, NOW)).toBe(PRESENCE.ON_CALL);
  });

  it('wrap-up only while the last call ended less than wrap_up_time ago', () => {
    const base = { status: 'Available', state: 'Waiting', wrap_up_time: 30 };
    expect(colleaguePresence({ ...base, last_call_end: new Date(NOW - 10_000) }, NOW)).toBe(PRESENCE.WRAP_UP);
    expect(colleaguePresence({ ...base, last_call_end: new Date(NOW - 31_000) }, NOW)).toBe(PRESENCE.AVAILABLE);
    expect(colleaguePresence({ ...base, wrap_up_time: 0, last_call_end: new Date(NOW - 1_000) }, NOW)).toBe(PRESENCE.AVAILABLE);
    expect(colleaguePresence({ ...base, wrap_up_time: null, last_call_end: new Date(NOW - 1_000) }, NOW)).toBe(PRESENCE.AVAILABLE);
    expect(colleaguePresence({ ...base, last_call_end: null }, NOW)).toBe(PRESENCE.AVAILABLE);
    // in a call wins over wrap-up
    expect(colleaguePresence({ ...base, state: 'In a queue call', last_call_end: new Date(NOW - 1_000) }, NOW)).toBe(PRESENCE.ON_CALL);
  });
});

describe('colleagueExtension', () => {
  it('internal contact → extension; gateway or unparsable → null', () => {
    expect(colleagueExtension({ agent_type: 'internal', contact: '{sip_cid_type=pid}user/1002@pbx.example' })).toBe('1002');
    expect(colleagueExtension({ agent_type: 'gateway', contact: '{sip_cid_type=pid}sofia/gateway/gw1/0412345678' })).toBeNull();
    expect(colleagueExtension({ agent_type: 'internal', contact: 'garbage' })).toBeNull();
    expect(colleagueExtension({ agent_type: 'internal', contact: null })).toBeNull();
  });
});

describe('GET /agent-desk/colleagues', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('excludes the caller in SQL, only active agents, returns only the four public fields', async () => {
    query.mockResolvedValue({ rows: [
      { agent_id: 'bob', full_name: 'Bob B', agent_type: 'internal', contact: '{sip_cid_type=pid}user/1002@pbx.example',
        status: 'Available', state: 'Waiting', wrap_up_time: 10, last_call_end: null, break_code: 'LUNCH' },
      { agent_id: 'carol', full_name: null, agent_type: 'gateway', contact: 'sofia/gateway/x/0400',
        status: 'On Break', state: 'Idle', wrap_up_time: 10, last_call_end: null },
    ] });
    const res = makeRes();
    await agentColleagues({ agentId: 'alice' }, res);

    const [sql, params] = query.mock.calls[0];
    expect(params).toEqual(['alice']);
    expect(sql).toMatch(/a\.active = true/);
    expect(sql).toMatch(/a\.agent_id <> \$1/);
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(res.body.colleagues).toEqual([
      { agent_id: 'bob', full_name: 'Bob B', extension: '1002', presence: 'available' },
      { agent_id: 'carol', full_name: 'carol', extension: null, presence: 'break' },
    ]);
    for (const c of res.body.colleagues) expect(Object.keys(c).sort()).toEqual(['agent_id', 'extension', 'full_name', 'presence']);
  });

  it('route is mounted behind agent auth (after router.use(requireAgentAuth))', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync(new URL('../../../routes/agentDesk.js', import.meta.url), 'utf8');
    expect(src.indexOf("router.get('/colleagues'")).toBeGreaterThan(src.indexOf('router.use(requireAgentAuth)'));
  });
});
