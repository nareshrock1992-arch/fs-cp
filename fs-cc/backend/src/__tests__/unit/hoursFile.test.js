/**
 * M4b — queue calls follow business hours: the hours-file writer and cc_hours.lua.
 *
 *  - buildTimeline golden test: at many instants (a 97-minute grid + every range boundary −1 s / 0 / +1 s)
 *    the timeline says exactly what evaluate() says — weekly, two periods, overnight,
 *    holiday + special hours, both DST days in America/New_York and Europe/London, 24×7,
 *    never open.
 *  - End-to-end parity: the rendered file, decided by the REAL cc_hours.lua (run in fengari,
 *    a Lua VM in JS), gives the same open / closed / holiday as evaluate().
 *  - renderQueueFile exact text, queueFileName (JS == Lua), writeAll (atomic write, cleanup,
 *    coalescing, plain-word errors, off without CC_HOURS_DIR), requestRefresh debounce.
 *  - cc_hours.lua decide() on sample texts and the call flow with a fake FreeSWITCH.
 *
 * Run: cd backend && npx vitest run src/__tests__/unit/hoursFile.test.js
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { promises as fsp, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fengari from 'fengari';

vi.mock('../../../db/pool.js', () => ({ query: vi.fn(), pool: { connect: vi.fn() } }));

import { evaluate } from '../../../services/scheduleService.js';
import {
  buildTimeline, queueFileName, renderQueueFile, createHoursWriter, DEFAULT_MESSAGE, scheduleFileName,
} from '../../../services/hoursFileService.js';

const { lua, lauxlib, lualib, to_luastring } = fengari;
const LUA_FILE = fileURLToPath(new URL('../../../../freeswitch/scripts/cc_hours.lua', import.meta.url));
const LUA_SRC = readFileSync(LUA_FILE, 'utf8');

const at = (iso) => Date.parse(iso);
const S = (iso) => Math.floor(at(iso) / 1000);
const MIN = 60_000;
const DAY = 86_400_000;
const weekdays = (open, close, days = [1, 2, 3, 4, 5]) => days.map((weekday) => ({ weekday, open, close }));
const quietLog = { log: () => {}, warn: () => {}, error: () => {} };

// ── Lua harness (fengari) ────────────────────────────────────────────────────
const toLua = (v) => {
  if (v === null || v === undefined) return 'nil';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'string') return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`;
  return `{${Object.entries(v).map(([k, x]) => `[${toLua(k)}]=${toLua(x)}`).join(',')}}`;
};

function luaState(prelude = '') {
  const L = lauxlib.luaL_newstate();
  lualib.luaL_openlibs(L);
  const run = (code, name) => {
    if (lauxlib.luaL_loadbuffer(L, to_luastring(code), null, to_luastring(name)) !== lua.LUA_OK
      || lua.lua_pcall(L, 0, 0, 0) !== lua.LUA_OK) {
      throw new Error(`Lua: ${lua.lua_tojsstring(L, -1)}`);
    }
  };
  if (prelude) run(prelude, '=prelude');
  run(LUA_SRC, '@cc_hours.lua');
  run(`function __decide(text, now)
         local r = cc_hours_decide(text, now)
         return table.concat({ r.decision, r.reason, r.action, r.target, r.message }, "|")
       end`, '=helpers');
  const callStr = (fn, ...args) => {
    lua.lua_getglobal(L, to_luastring(fn));
    for (const a of args) {
      if (a == null) lua.lua_pushnil(L);
      else if (typeof a === 'number') lua.lua_pushnumber(L, a);
      else lua.lua_pushstring(L, to_luastring(a));
    }
    if (lua.lua_pcall(L, args.length, 1, 0) !== lua.LUA_OK) throw new Error(`Lua: ${lua.lua_tojsstring(L, -1)}`);
    const v = lua.lua_isboolean(L, -1) ? lua.lua_toboolean(L, -1) : lua.lua_tojsstring(L, -1);
    lua.lua_pop(L, 1);
    return v;
  };
  return { callStr, run };
}

let shared;
const lu = () => (shared ??= luaState());
function decide(text, now) {
  const [decision, reason, action, target, message] = lu().callStr('__decide', text, now).split('|');
  return { decision, reason, action, target, message };
}

// ── Schedules for the golden test ────────────────────────────────────────────
const GOLDEN = [
  { name: 'weekly, two periods a day (Dubai)', from: '2026-12-05T00:00:00Z',
    s: { timezone: 'Asia/Dubai', hours: [...weekdays('08:00', '12:00'), ...weekdays('13:00', '17:30')], closures: [] } },
  { name: 'overnight Fri→Sat + Sat→Sun (New York)', from: '2026-12-01T00:00:00Z',
    s: { timezone: 'America/New_York', hours: [{ weekday: 5, open: '22:00', close: '06:00' }, { weekday: 6, open: '20:00', close: '02:00' }], closures: [] } },
  { name: 'holiday range + special hours + overnight spill into a holiday (London)', from: '2026-12-20T00:00:00Z',
    s: { timezone: 'Europe/London', hours: [...weekdays('09:00', '17:00'), { weekday: 3, open: '20:00', close: '02:00' }],
      closures: [
        { name: 'Christmas', start_date: '2026-12-24', end_date: '2026-12-26', open: null, close: null },
        { name: 'Short day', start_date: '2026-12-31', end_date: '2026-12-31', open: '10:00', close: '13:00' },
        { name: 'New Year', start_date: '2027-01-01', end_date: '2027-01-01', open: null, close: null },
      ] } },
  { name: 'spring forward (New York 2026-03-08), hours across the gap', from: '2026-03-01T05:00:00Z',
    s: { timezone: 'America/New_York', hours: [...weekdays('09:00', '17:00'), { weekday: 0, open: '01:30', close: '02:30' }, { weekday: 6, open: '23:00', close: '03:00' }], closures: [] } },
  { name: 'fall back (New York 2026-11-01), hours across the repeat', from: '2026-10-25T04:00:00Z',
    s: { timezone: 'America/New_York', hours: [...weekdays('09:00', '17:00'), { weekday: 0, open: '01:15', close: '01:45' }, { weekday: 6, open: '22:00', close: '02:00' }], closures: [] } },
  { name: 'spring forward (London 2026-03-29) with a holiday on the change day', from: '2026-03-23T00:00:00Z',
    s: { timezone: 'Europe/London', hours: [...weekdays('09:00', '17:00'), { weekday: 6, open: '22:00', close: '03:00' }],
      closures: [{ name: 'Change day', start_date: '2026-03-29', end_date: '2026-03-29', open: '00:30', close: '04:00' }] } },
  { name: 'fall back (London 2026-10-25)', from: '2026-10-19T00:00:00Z',
    s: { timezone: 'Europe/London', hours: [...weekdays('00:00', '24:00', [0, 1, 2, 3, 4]), { weekday: 6, open: '23:30', close: '01:30' }], closures: [] } },
  { name: '24×7 with a holiday', from: '2026-12-20T00:00:00Z',
    s: { timezone: 'Europe/London', hours: weekdays('00:00', '24:00', [0, 1, 2, 3, 4, 5, 6]),
      closures: [{ name: 'Christmas', start_date: '2026-12-25', end_date: '2026-12-25', open: null, close: null }] } },
  { name: 'never open (no hours) with a holiday', from: '2026-12-20T00:00:00Z',
    s: { timezone: 'Asia/Kolkata', hours: [], closures: [{ name: 'Christmas', start_date: '2026-12-25', end_date: '2026-12-26', open: null, close: null }] } },
];

// evaluate() results are memoised per schedule + instant (shared by both golden suites).
const evalMemo = new Map();
function evalAt(g, t) {
  const key = `${g.name}@${t}`;
  if (!evalMemo.has(key)) evalMemo.set(key, evaluate(g.s, t));
  return evalMemo.get(key);
}
const expectedState = (e) => (e.open ? 'open' : e.reason === 'holiday' ? 'holiday' : 'closed');
const stateIn = (tl, t) => tl.find((r) => t >= r.from && t < r.to)?.state ?? 'closed';

function sampleInstants(tl, from, days = 14) {
  const end = from + days * DAY;
  const pts = new Set();
  for (let t = from; t < end; t += 97 * MIN) pts.add(t);              // grid (97 min: odd minutes, all hours)
  for (const r of tl) {
    for (const b of [r.from, r.to]) for (const d of [-1000, 0, 1000]) pts.add(b + d);
  }
  return [...pts].filter((t) => t >= from && t < end).sort((a, b) => a - b);
}

// ── buildTimeline ────────────────────────────────────────────────────────────
describe('buildTimeline — golden test against evaluate()', () => {
  for (const g of GOLDEN) {
    it(g.name, () => {
      const from = at(g.from);
      const tl = buildTimeline(g.s, from);
      // well-formed: sorted, non-overlapping, inside [from, from + 14 d), no empty ranges
      for (let i = 0; i < tl.length; i += 1) {
        expect(tl[i].to).toBeGreaterThan(tl[i].from);
        expect(tl[i].from).toBeGreaterThanOrEqual(i ? tl[i - 1].to : from);
        expect(tl[i].to).toBeLessThanOrEqual(from + 14 * DAY);
      }
      const mismatches = [];
      for (const t of sampleInstants(tl, from)) {
        const want = expectedState(evalAt(g, t));
        const got = stateIn(tl, t);
        if (want !== got) mismatches.push(`${new Date(t).toISOString()} want ${want} got ${got}`);
      }
      expect(mismatches).toEqual([]);
    });
  }

  it('24×7 is one open range; never open without holidays is empty', () => {
    const from = at('2026-12-01T00:00:00Z');
    const all = { timezone: 'UTC', hours: weekdays('00:00', '24:00', [0, 1, 2, 3, 4, 5, 6]), closures: [] };
    expect(buildTimeline(all, from)).toEqual([{ from, to: from + 14 * DAY, state: 'open' }]);
    expect(buildTimeline({ timezone: 'UTC', hours: [], closures: [] }, from)).toEqual([]);
  });

  it('a holiday is its own range (whole local days, closed parts of a special-hours day too)', () => {
    const s = GOLDEN[2].s;                                          // London, winter = UTC
    const tl = buildTimeline(s, at('2026-12-20T00:00:00Z'));
    expect(tl).toContainEqual({ from: at('2026-12-24T00:00:00Z'), to: at('2026-12-27T00:00:00Z'), state: 'holiday' });
    expect(tl).toContainEqual({ from: at('2026-12-31T00:00:00Z'), to: at('2026-12-31T10:00:00Z'), state: 'holiday' });
    expect(tl).toContainEqual({ from: at('2026-12-31T10:00:00Z'), to: at('2026-12-31T13:00:00Z'), state: 'open' });
    // 13:00 on the 31st until the end of New Year's Day: one holiday range (merged)
    expect(tl).toContainEqual({ from: at('2026-12-31T13:00:00Z'), to: at('2027-01-02T00:00:00Z'), state: 'holiday' });
  });
});

// ── File content ─────────────────────────────────────────────────────────────
describe('renderQueueFile', () => {
  const office = { timezone: 'Asia/Dubai', hours: weekdays('09:00', '17:00'),
    closures: [{ name: 'National Day', start_date: '2026-12-09', end_date: '2026-12-09', open: null, close: null }] };
  const nowMs = at('2026-12-07T06:00:30.500Z');                       // Mon 10:00:30 Dubai

  it('exact text: header, open + holiday lines in epoch seconds, end=1', () => {
    const text = renderQueueFile({ queueName: 'sales@default', schedule: office, nowMs,
      hours: { closed_action: 'message', closed_target: null, closed_message: null } });
    const now = Math.floor(nowMs / 1000);
    const day = (d, h1, h2) => `open=${S(`2026-12-${d}T${h1}:00:00Z`)}-${S(`2026-12-${d}T${h2}:00:00Z`)}`;
    expect(text).toBe([
      'version=1', 'queue=sales@default', `generated=${now}`, `valid_until=${now + 14 * 86400}`,
      'action=message', 'target=', 'message=cc_closed_default.wav',
      `open=${now}-${S('2026-12-07T13:00:00Z')}`,
      day('08', '05', '13'),
      `holiday=${S('2026-12-08T20:00:00Z')}-${S('2026-12-09T20:00:00Z')}`,
      day('10', '05', '13'), day('11', '05', '13'),
      day('14', '05', '13'), day('15', '05', '13'), day('16', '05', '13'), day('17', '05', '13'), day('18', '05', '13'),
      `open=${S('2026-12-21T05:00:00Z')}-${now + 14 * 86400}`,
      'end=1', '',
    ].join('\n'));
  });

  it('another queue → action=queue + target; custom message kept', () => {
    const text = renderQueueFile({ queueName: 'sales', schedule: office, nowMs,
      hours: { closed_action: 'queue', closed_target: 'support@default', closed_message: 'closed_main_office.wav' } });
    expect(text).toContain('\naction=queue\ntarget=support@default\nmessage=closed_main_office.wav\n');
  });

  it("'number' (not offered in 4b) → message + warning; invalid or old free-text message → standard message", () => {
    const warn = vi.fn();
    const text = renderQueueFile({ queueName: 'sales', schedule: office, nowMs, log: { warn },
      hours: { closed_action: 'number', closed_target: '+441234', closed_message: 'We are closed, call tomorrow' } });
    expect(text).toContain('\naction=message\ntarget=\nmessage=cc_closed_default.wav\n');
    expect(warn).toHaveBeenCalledTimes(1);
    for (const m of ['../etc/passwd.wav', 'a b.wav', 'x.ogg', '/abs/x.wav', '']) {
      expect(renderQueueFile({ queueName: 'q', schedule: office, nowMs, hours: { closed_action: 'message', closed_message: m } }))
        .toContain(`\nmessage=${DEFAULT_MESSAGE}\n`);
    }
  });
});

describe('queueFileName (JS and Lua agree)', () => {
  const cases = [
    ['support@default', 'support@default.hrs'],
    ['sales-1.uk_2', 'sales-1.uk_2.hrs'],
    ['a b/c\\d', 'a_b_c_d.hrs'],
    ['../x', '.._x.hrs'],
    ['café', 'caf__.hrs'],                                             // é = 2 UTF-8 bytes
    ['q\nx=1', 'q_x_1.hrs'],
  ];
  it.each(cases)('%j → %s', (name, file) => {
    expect(queueFileName(name)).toBe(file);
    expect(lu().callStr('cc_hours_file_name', name)).toBe(file);
  });
});

// ── End-to-end parity: file → real Lua decide() → same as evaluate() ─────────
describe('file + cc_hours.lua decide() say the same as evaluate()', () => {
  for (const g of GOLDEN) {
    it(g.name, () => {
      const nowMs = at(g.from);
      const text = renderQueueFile({ queueName: 'q', schedule: g.s, nowMs, hours: { closed_action: 'message' } });
      const tl = buildTimeline(g.s, nowMs);
      const mismatches = [];
      for (const t of sampleInstants(tl, nowMs)) {
        const sec = Math.floor(t / 1000);
        const want = expectedState(evalAt(g, sec * 1000));
        const got = decide(text, sec).decision;
        if (want !== got) mismatches.push(`${new Date(sec * 1000).toISOString()} want ${want} got ${got}`);
      }
      expect(mismatches).toEqual([]);
    });
  }
});

// ── Lua decide() on sample texts ─────────────────────────────────────────────
describe('cc_hours.lua decide()', () => {
  const NOW = 1_800_000_000;
  const file = (lines) => `${lines.join('\n')}\n`;
  const head = (over = {}) => {
    const kv = { version: '1', queue: 'sales', generated: String(NOW - 60), valid_until: String(NOW + 1000),
      action: 'message', target: '', message: 'cc_closed_default.wav', ...over };
    return Object.entries(kv).filter(([, v]) => v !== null).map(([k, v]) => `${k}=${v}`);
  };
  const body = [`open=${NOW - 100}-${NOW + 100}`, `holiday=${NOW + 200}-${NOW + 400}`, 'end=1'];

  it('open inside an open range (from inclusive, to exclusive)', () => {
    expect(decide(file([...head(), ...body]), NOW)).toMatchObject({ decision: 'open', reason: 'open' });
    expect(decide(file([...head(), ...body]), NOW - 100).decision).toBe('open');
    expect(decide(file([...head(), ...body]), NOW + 100).decision).toBe('closed');
  });
  it('closed between ranges; holiday inside a holiday range', () => {
    expect(decide(file([...head(), ...body]), NOW + 150)).toMatchObject({ decision: 'closed', reason: 'closed' });
    expect(decide(file([...head(), ...body]), NOW + 200)).toMatchObject({ decision: 'holiday', reason: 'holiday' });
  });
  it('never-open schedule (no open lines) → closed', () => {
    expect(decide(file([...head(), 'end=1']), NOW)).toMatchObject({ decision: 'closed', reason: 'no_open_hours' });
  });
  it('closed action and message come from the file; bad message → standard message', () => {
    const r = decide(file([...head({ action: 'queue', target: 'support@default', message: 'closed_main.mp3' }), 'end=1']), NOW);
    expect(r).toEqual({ decision: 'closed', reason: 'no_open_hours', action: 'queue', target: 'support@default', message: 'closed_main.mp3' });
    expect(decide(file([...head({ message: '../../etc/x.wav' }), 'end=1']), NOW).message).toBe('cc_closed_default.wav');
    expect(decide(file([...head({ action: 'queue', target: '' }), 'end=1']), NOW).action).toBe('message');
  });
  it('fails open: missing, stale, missing end, bad version, malformed', () => {
    const fo = (text, reason) => expect(decide(text, NOW)).toMatchObject({ decision: 'failopen', reason });
    fo(null, 'no_file');
    fo('', 'no_file');
    fo(file([...head({ valid_until: String(NOW - 1) }), ...body]), 'stale');
    fo(file([...head(), ...body.slice(0, -1)]), 'no_end');
    fo(file([...head(), `open=${NOW - 100}-`]), 'malformed');                    // truncated mid-line
    fo(file([...head({ version: '2' }), ...body]), 'bad_version');
    fo(file([...head({ version: null }), ...body]), 'bad_version');
    fo(file([...head(), 'garbage line', ...body]), 'malformed');
    fo(file([...head(), `open=${NOW + 100}-${NOW - 100}`, 'end=1']), 'malformed');
    fo(file([...head(), `open=abc-def`, 'end=1']), 'malformed');
    fo(file([...head(), ...body, 'open=1-2']), 'malformed');                       // data after end=1
    fo(file([...head({ valid_until: 'soon' }), ...body]), 'malformed');
    fo(file([...head({ action: 'number' }), ...body]), 'malformed');
  });
  it('CRLF line ends are accepted', () => {
    expect(decide([...head(), ...body].join('\r\n'), NOW).decision).toBe('open');
  });
  it('queue list check matches whole queue names only', () => {
    const list = 'name|strategy|moh_sound\nsupport@default|longest-idle-agent|local_stream://moh\nsales@default|ring-all|x\n+OK\n';
    expect(lu().callStr('cc_hours_queue_listed', list, 'support@default')).toBe(true);
    expect(lu().callStr('cc_hours_queue_listed', list, 'support')).toBe(false);
    expect(lu().callStr('cc_hours_queue_listed', '-ERR no queues', 'support@default')).toBe(false);
  });
});

// ── Lua call flow with a fake FreeSWITCH ─────────────────────────────────────
describe('cc_hours.lua call flow (fake FreeSWITCH)', () => {
  const NOW = 1_800_000_000;
  const DIR = '/var/lib/fs/cc-hours';
  const SOUNDS = '/snd';
  const hrs = (open, extra = []) => `${['version=1', 'queue=sales@default', `generated=${NOW}`, `valid_until=${NOW + 3600}`,
    ...(extra.length ? extra : ['action=message']), open ? `open=${NOW - 10}-${NOW + 10}` : `open=${NOW + 100}-${NOW + 200}`, 'end=1'].join('\n')}\n`;

  function runCall({ globals = {}, vars = {}, files = {}, qlist = '', queue = 'sales@default', broken = false } = {}) {
    const prelude = `
      CALLS = {}
      local G, FILES, QLIST = ${toLua(globals)}, ${toLua(files)}, ${toLua(qlist)}
      VARS = ${toLua(vars)}
      local function rec(s) CALLS[#CALLS + 1] = s end
      os.time = function() return ${NOW} end
      io = { open = function(p) local t = FILES[p]; if t == nil then return nil end
        return { read = function() return t end, close = function() end } end }
      freeswitch = {
        getGlobalVariable = function(k) return G[k] end,
        consoleLog = function(level, msg) rec("log:" .. level .. ":" .. string.gsub(msg, "\\n$", "")) end,
        API = function() return { executeString = function(_, c) rec("api:" .. c); return QLIST end } end,
      }
      session = {
        ready = function() return true end,
        getVariable = function(_, k) ${broken ? 'error("boom")' : 'return VARS[k]'} end,
        setVariable = function(_, k, v) VARS[k] = v; rec("set:" .. k .. "=" .. v) end,
        answer = function() rec("answer") end,
        sleep = function(_, ms) rec("sleep:" .. ms) end,
        streamFile = function(_, f) rec("play:" .. f) end,
        execute = function(_, app, data) rec("exec:" .. app .. " " .. data) end,
        hangup = function() rec("hangup") end,
      }
      argv = { ${toLua(queue)} }
      function __calls() return table.concat(CALLS, "\\n") end`;
    const L = luaState(prelude);
    const out = L.callStr('__calls');
    return out ? out.split('\n') : [];
  }
  const base = { cc_hours_dir: DIR, sounds_dir: SOUNDS };
  const fileOf = (text) => ({ [`${DIR}/sales@default.hrs`]: text });

  it('kill switch CC_HOURS_ENFORCE=false → nothing happens (call goes to the queue)', () => {
    expect(runCall({ globals: { ...base, CC_HOURS_ENFORCE: 'false' }, files: fileOf(hrs(false)) })).toEqual([]);
  });
  it('already checked on this call → nothing happens', () => {
    expect(runCall({ globals: base, vars: { cc_hours_checked: 'true' }, files: fileOf(hrs(false)) })).toEqual([]);
  });
  it('open → marks the call checked, one INFO line, not answered', () => {
    expect(runCall({ globals: base, files: fileOf(hrs(true)) })).toEqual([
      'set:cc_hours_checked=true', 'log:INFO:[cc_hours] queue=sales@default decision=open reason=open',
    ]);
  });
  it('closed → answer, short pause, standard message (custom file missing), hang up', () => {
    const calls = runCall({ globals: base, files: { ...fileOf(hrs(false, ['action=message', 'message=gone.wav'])), [`${SOUNDS}/cc/cc_closed_default.wav`]: 'x' } });
    expect(calls).toEqual([
      'set:cc_hours_checked=true',
      'log:INFO:[cc_hours] queue=sales@default decision=closed reason=closed then_end',
      'set:cc_hours_result=closed', 'answer', 'sleep:300', `play:${SOUNDS}/cc/cc_closed_default.wav`, 'hangup',
    ]);
  });
  it('closed with a custom message that exists → plays it', () => {
    const calls = runCall({ globals: base, files: { ...fileOf(hrs(false, ['action=message', 'message=closed_main.wav'])), [`${SOUNDS}/cc/closed_main.wav`]: 'x' } });
    expect(calls).toContain(`play:${SOUNDS}/cc/closed_main.wav`);
  });
  it('then another queue → message, then callcenter <target> when FreeSWITCH has that queue', () => {
    const files = fileOf(hrs(false, ['action=queue', 'target=support@default', 'message=cc_closed_default.wav']));
    const calls = runCall({ globals: base, files, qlist: 'name|strategy\nsupport@default|ring-all\n+OK' });
    expect(calls.slice(-3)).toEqual(['api:callcenter_config queue list', 'exec:callcenter support@default', 'hangup']);
    const missing = runCall({ globals: base, files, qlist: 'name|strategy\nother@default|ring-all\n+OK' });
    expect(missing).not.toContain('exec:callcenter support@default');
    expect(missing.at(-1)).toBe('hangup');
    expect(missing.some((l) => l.includes('target_queue_missing'))).toBe(true);
  });
  it('no file → fails open with a quiet INFO line (queue without a schedule); stale → WARNING; never answered', () => {
    expect(runCall({ globals: base })).toEqual([
      'set:cc_hours_checked=true', 'log:INFO:[cc_hours] queue=sales@default decision=failopen reason=no_file',
    ]);
    const stale = hrs(true).replace(`valid_until=${NOW + 3600}`, `valid_until=${NOW - 1}`);
    const staleCalls = runCall({ globals: base, files: fileOf(stale) });
    expect(staleCalls.at(-1)).toMatch(/^log:WARNING:.*decision=failopen reason=stale$/);
    expect(staleCalls.some((l) => l.startsWith('answer'))).toBe(false);
  });
  it('default hours folder when cc_hours_dir is not set', () => {
    const calls = runCall({ globals: { sounds_dir: SOUNDS }, files: { '/opt/freeswitch/var/lib/freeswitch/cc-hours/sales@default.hrs': hrs(true) } });
    expect(calls.at(-1)).toMatch(/decision=open/);
  });
  it('no cc_hours_dir: reads <storage_dir>/cc-hours first (any FreeSWITCH layout), then the old folder', () => {
    const st = '/usr/local/freeswitch/storage';
    const calls = runCall({ globals: { sounds_dir: SOUNDS, storage_dir: st }, files: { [`${st}/cc-hours/sales@default.hrs`]: hrs(true) } });
    expect(calls.at(-1)).toMatch(/decision=open/);
    const old = runCall({ globals: { sounds_dir: SOUNDS, storage_dir: st }, files: { '/opt/freeswitch/var/lib/freeswitch/cc-hours/sales@default.hrs': hrs(true) } });
    expect(old.at(-1)).toMatch(/decision=open/);
  });
  it('a set cc_hours_dir is the only folder used', () => {
    const st = '/usr/local/freeswitch/storage';
    const calls = runCall({ globals: { ...base, storage_dir: st }, files: { [`${st}/cc-hours/sales@default.hrs`]: hrs(false) } });
    expect(calls.at(-1)).toMatch(/reason=no_file/);
  });
  it('any script error → fails open (logged), never answered', () => {
    const calls = runCall({ globals: base, files: fileOf(hrs(false)), broken: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/^log:WARNING:\[cc_hours\] queue=sales@default decision=failopen reason=error /);
  });
});

// ── Writer ───────────────────────────────────────────────────────────────────
describe('writeAll / requestRefresh', () => {
  const tmpDirs = [];
  const mkTmp = async () => { const d = await fsp.mkdtemp(path.join(os.tmpdir(), 'cc-hours-')); tmpDirs.push(d); return d; };
  afterEach(async () => {
    vi.useRealTimers();
    for (const d of tmpDirs.splice(0)) await fsp.rm(d, { recursive: true, force: true });
  });
  const SCHED = { id: 7, name: 'Office', timezone: 'Asia/Dubai', hours: weekdays('09:00', '17:00'), closures: [] };
  const LINKS = [
    { queue: 'sales@default', schedule_id: 7, closed_action: 'message', closed_target: null, closed_message: null },
    { queue: 'support desk', schedule_id: 7, closed_action: 'queue', closed_target: 'sales@default', closed_message: null },
  ];
  const NOW = at('2026-12-07T06:00:00Z');

  it('writes one file per scheduled queue, removes old *.hrs only, keeps status', async () => {
    const dir = await mkTmp();
    await fsp.writeFile(path.join(dir, 'old_queue.hrs'), 'version=1\n');
    await fsp.writeFile(path.join(dir, 'README.txt'), 'keep me');
    await fsp.writeFile(path.join(dir, 'sales@default.hrs'), 'stale content');
    const w = createHoursWriter({ getDir: () => dir, loadQueues: async () => LINKS, loadSchedules: async () => [SCHED], now: () => NOW, log: quietLog });
    expect(w.getStatus()).toMatchObject({ enabled: true, ok: false, last_written_at: null });
    await w.writeAll();
    expect((await fsp.readdir(dir)).sort()).toEqual(['README.txt', 'sales@default.hrs', 'schedules', 'support_desk.hrs']);
    const sales = await fsp.readFile(path.join(dir, 'sales@default.hrs'), 'utf8');
    expect(sales).toBe(renderQueueFile({ queueName: 'sales@default', schedule: SCHED, hours: LINKS[0], nowMs: NOW }));
    expect(await fsp.readFile(path.join(dir, 'support_desk.hrs'), 'utf8')).toContain('\naction=queue\ntarget=sales@default\n');
    expect(await fsp.readFile(path.join(dir, 'README.txt'), 'utf8')).toBe('keep me');
    if (process.platform !== 'win32') {
      expect((await fsp.stat(path.join(dir, 'sales@default.hrs'))).mode & 0o777).toBe(0o644);
    }
    expect(w.getStatus()).toEqual({ enabled: true, ok: true, last_written_at: new Date(NOW).toISOString(), files: 2, error: null });
  });

  it('a failed write keeps the previous file whole and leaves no temp file', async () => {
    const dir = await mkTmp();
    await fsp.writeFile(path.join(dir, 'sales@default.hrs'), 'previous good file');
    const broken = { ...SCHED, get hours() { throw new Error('bad schedule'); } };
    const w = createHoursWriter({ getDir: () => dir, loadQueues: async () => [LINKS[0]], loadSchedules: async () => [broken], log: quietLog });
    await w.writeAll();
    expect((await fsp.readdir(dir)).filter((n) => n !== 'schedules')).toEqual(['sales@default.hrs']);
    expect(await fsp.readdir(path.join(dir, 'schedules'))).toEqual([]);   // no temp file left there either
    expect(await fsp.readFile(path.join(dir, 'sales@default.hrs'), 'utf8')).toBe('previous good file');
    expect(w.getStatus()).toMatchObject({ ok: false, error: expect.stringContaining('bad schedule') });
  });

  it('plain-word errors, no stack: missing folder, database down', async () => {
    const w = createHoursWriter({ getDir: () => '/no/such/cc-hours', loadQueues: async () => LINKS, loadSchedules: async () => [SCHED], log: quietLog });
    await w.writeAll();
    const st = w.getStatus();
    expect(st).toMatchObject({ enabled: true, ok: false, error: 'The hours folder /no/such/cc-hours does not exist on the server.' });
    const dir = await mkTmp();
    const db = createHoursWriter({ getDir: () => dir, loadQueues: async () => { throw new Error('ECONNREFUSED'); }, loadSchedules: async () => [], log: quietLog });
    await db.writeAll();
    expect(db.getStatus().error).toBe('The business hours could not be read from the database.');
    expect(db.getStatus().error).not.toMatch(/\n\s+at /);
  });

  it('one run at a time: calls during a run coalesce into exactly one more run', async () => {
    const dir = await mkTmp();
    let release;
    const gate = new Promise((r) => { release = r; });
    const loadQueues = vi.fn(async () => { if (loadQueues.mock.calls.length === 1) await gate; return LINKS; });
    const w = createHoursWriter({ getDir: () => dir, loadQueues, loadSchedules: async () => [SCHED], log: quietLog });
    const p1 = w.writeAll();
    const p2 = w.writeAll();
    const p3 = w.writeAll();
    const p4 = w.writeAll();
    release();
    await Promise.all([p1, p2, p3, p4]);
    expect(loadQueues).toHaveBeenCalledTimes(2);
    await w.writeAll();
    expect(loadQueues).toHaveBeenCalledTimes(3);
  });

  it('requestRefresh is debounced (~1 s) and never throws', async () => {
    vi.useFakeTimers();
    const dir = await mkTmp();
    const loadQueues = vi.fn(async () => []);
    const w = createHoursWriter({ getDir: () => dir, loadQueues, loadSchedules: async () => [], log: quietLog });
    for (let i = 0; i < 5; i += 1) expect(() => w.requestRefresh()).not.toThrow();
    await vi.advanceTimersByTimeAsync(999);
    expect(loadQueues).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(loadQueues).toHaveBeenCalledTimes(1);
  });

  it('off without CC_HOURS_DIR: no writes, no timers, status enabled:false', async () => {
    vi.useFakeTimers();
    const loadQueues = vi.fn(async () => LINKS);
    const w = createHoursWriter({ getDir: () => null, loadQueues, loadSchedules: async () => [SCHED], log: quietLog });
    w.start();
    w.requestRefresh();
    await w.writeAll();
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    expect(loadQueues).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(w.getStatus()).toEqual({ enabled: false, ok: false, last_written_at: null, files: 0, error: null });
  });

  it('start writes once now and then every hour; stop clears the timers', async () => {
    // Only the timers are fake: the folder read is real I/O, so wait until each run is done.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const dir = await mkTmp();
    const loadQueues = vi.fn(async () => []);
    const w = createHoursWriter({ getDir: () => dir, loadQueues, loadSchedules: async () => [],
      now: () => loadQueues.mock.calls.length, log: quietLog });
    const settled = async (n) => {
      for (let i = 0; i < 2000 && w.getStatus().last_written_at !== new Date(n).toISOString(); i += 1) {
        await new Promise((r) => setImmediate(r));
      }
    };
    w.start();
    await settled(1);
    expect(loadQueues).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000 - 1);
    expect(loadQueues).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await settled(2);
    expect(loadQueues).toHaveBeenCalledTimes(2);
    expect(w.getStatus()).toMatchObject({ ok: true, files: 0 });
    w.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ── M4c: one hours file per schedule + cc_hours.lua as a library ─────────────
describe('M4c — schedules/<id>.hrs for every schedule', () => {
  const tmpDirs = [];
  const mkTmp = async () => { const d = await fsp.mkdtemp(path.join(os.tmpdir(), 'cc-hours-')); tmpDirs.push(d); return d; };
  afterEach(async () => {
    for (const d of tmpDirs.splice(0)) await fsp.rm(d, { recursive: true, force: true });
  });
  const OFFICE = { id: 7, name: 'Office', timezone: 'Asia/Dubai', hours: weekdays('09:00', '17:00'), closures: [] };
  const XMAS = { id: 12, name: 'Christmas desk', timezone: 'Europe/London', hours: weekdays('09:00', '17:00'),
    closures: [{ name: 'Christmas', start_date: '2026-12-24', end_date: '2026-12-26', open: null, close: null }] };
  const LINK = { queue: 'sales@default', schedule_id: 7, closed_action: 'queue', closed_target: 'other@default', closed_message: 'closed_x.wav' };
  const NOW = at('2026-12-07T06:00:00Z');

  it('writes a file for every schedule (used by a queue or not) with queue=schedule:<id>, action=message', async () => {
    const dir = await mkTmp();
    const w = createHoursWriter({ getDir: () => dir, loadQueues: async () => [LINK], loadSchedules: async () => [OFFICE, XMAS], now: () => NOW, log: quietLog });
    await w.writeAll();
    expect(scheduleFileName(12)).toBe('12.hrs');
    expect((await fsp.readdir(path.join(dir, 'schedules'))).sort()).toEqual(['12.hrs', '7.hrs']);
    const text = await fsp.readFile(path.join(dir, 'schedules', '12.hrs'), 'utf8');
    expect(text).toBe(renderQueueFile({ queueName: 'schedule:12', schedule: XMAS, hours: { closed_action: 'message' }, nowMs: NOW }));
    expect(text).toContain(`\nqueue=schedule:12\n`);
    expect(text).toContain(`\naction=message\ntarget=\nmessage=${DEFAULT_MESSAGE}\n`);
    expect(text.endsWith('end=1\n')).toBe(true);
    // The queue's own closed action does not leak into the schedule file.
    expect(await fsp.readFile(path.join(dir, 'schedules', '7.hrs'), 'utf8')).not.toContain('other@default');
    // Queue files unchanged: same text as before M4c, status counts queue files only.
    expect(await fsp.readFile(path.join(dir, 'sales@default.hrs'), 'utf8'))
      .toBe(renderQueueFile({ queueName: 'sales@default', schedule: OFFICE, hours: LINK, nowMs: NOW }));
    expect(w.getStatus()).toMatchObject({ ok: true, files: 1, error: null });
  });

  it('removes files of deleted schedules; queue cleanup never touches the schedules folder', async () => {
    const dir = await mkTmp();
    await fsp.mkdir(path.join(dir, 'schedules'));
    await fsp.writeFile(path.join(dir, 'schedules', '99.hrs'), 'old');
    await fsp.writeFile(path.join(dir, 'schedules', 'notes.txt'), 'keep');
    await fsp.writeFile(path.join(dir, 'gone_queue.hrs'), 'old');
    const w = createHoursWriter({ getDir: () => dir, loadQueues: async () => [], loadSchedules: async () => [OFFICE], now: () => NOW, log: quietLog });
    await w.writeAll();
    expect((await fsp.readdir(dir)).sort()).toEqual(['schedules']);
    expect((await fsp.readdir(path.join(dir, 'schedules'))).sort()).toEqual(['7.hrs', 'notes.txt']);
    // Schedule deleted → its file goes on the next run.
    const w2 = createHoursWriter({ getDir: () => dir, loadQueues: async () => [], loadSchedules: async () => [], now: () => NOW, log: quietLog });
    await w2.writeAll();
    expect(await fsp.readdir(path.join(dir, 'schedules'))).toEqual(['notes.txt']);
    expect(w2.getStatus()).toMatchObject({ ok: true });
  });

  it('the schedule file decided by cc_hours.lua says the same as evaluate() (open / closed / holiday)', async () => {
    const text = renderQueueFile({ queueName: 'schedule:12', schedule: XMAS, hours: { closed_action: 'message' }, nowMs: at('2026-12-21T00:00:00Z') });
    for (const [iso, want] of [['2026-12-22T10:00:00Z', 'open'], ['2026-12-22T20:00:00Z', 'closed'], ['2026-12-25T10:00:00Z', 'holiday']]) {
      expect(expectedState(evaluate(XMAS, at(iso)))).toBe(want);
      expect(decide(text, S(iso)).decision).toBe(want);
    }
  });
});

describe('M4c — cc_hours.lua as a library (CC_HOURS_AS_LIBRARY)', () => {
  // A fake FreeSWITCH that records every call: in library mode main must not run at all.
  const prelude = (asLibrary) => `
    CALLS = {}
    local function rec(s) CALLS[#CALLS + 1] = s end
    ${asLibrary ? 'CC_HOURS_AS_LIBRARY = true' : ''}
    freeswitch = {
      getGlobalVariable = function(k) rec("global:" .. k); return nil end,
      consoleLog = function(level, msg) rec("log:" .. level) end,
      API = function() rec("api"); return { executeString = function() return "" end } end,
    }
    session = {
      ready = function() rec("ready"); return true end,
      getVariable = function() rec("get"); return nil end,
      setVariable = function(_, k) rec("set:" .. k) end,
      answer = function() rec("answer") end, sleep = function() end, streamFile = function() end,
      execute = function() rec("exec") end, hangup = function() rec("hangup") end,
    }
    argv = { "sales@default" }
    function __calls() return table.concat(CALLS, ",") end
    function __dirs(a, b) return table.concat(cc_hours_dirs(a, b), ",") end`;

  it('main does not run (no FreeSWITCH or session call) and the functions are available', () => {
    const L = luaState(prelude(true));
    expect(L.callStr('__calls')).toBe('');
    expect(L.callStr('__dirs', '/x/cc-hours', '/st')).toBe('/x/cc-hours');
    expect(L.callStr('__dirs', null, '/st')).toBe('/st/cc-hours,/opt/freeswitch/var/lib/freeswitch/cc-hours');
    const NOW = 1_800_000_000;
    const text = ['version=1', 'queue=schedule:7', `generated=${NOW}`, `valid_until=${NOW + 3600}`, 'action=message',
      'target=', 'message=cc_closed_default.wav', `open=${NOW - 10}-${NOW + 10}`, `holiday=${NOW + 10}-${NOW + 99}`, 'end=1', ''].join('\n');
    const d = (now) => L.callStr('__decide', text, now).split('|')[0];
    expect([d(NOW), d(NOW + 20), d(NOW + 200), d(NOW + 9999)]).toEqual(['open', 'holiday', 'closed', 'failopen']);
  });

  it('without the flag the queue script still runs main inside FreeSWITCH (unchanged)', () => {
    const L = luaState(prelude(false));
    expect(L.callStr('__calls')).toMatch(/^global:CC_HOURS_ENFORCE,ready,get,set:cc_hours_checked/);
  });
});
