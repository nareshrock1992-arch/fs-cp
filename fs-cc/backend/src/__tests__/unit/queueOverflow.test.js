/**
 * Queue overflow (what happens when the queue lets a caller go) + all mod_callcenter queue options.
 *  - validateOverflow / renderOverflowFile / overflowFileName (JS == Lua)
 *  - the REAL freeswitch/scripts/cc_overflow.lua (fengari) parses what the backend writes,
 *    and its call flow with a fake FreeSWITCH: retries, skip when nobody is logged in, every final step
 *  - writer: writes enabled rules, removes the rest
 *  - caller callbacks from the fscc::overflow event (dedupe, calling hours)
 *  - validateQueueOptions + queueParamLines (XML export) + drift on the new settings
 *
 * Run: cd backend && npx vitest run src/__tests__/unit/queueOverflow.test.js
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { promises as fsp, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fengari from 'fengari';

vi.mock('../../../db/pool.js', () => ({ query: vi.fn(), pool: { connect: vi.fn() } }));

const { query } = await import('../../../db/pool.js');
const ov = await import('../../../services/overflowFileService.js');
const { validateQueueOptions, queueParamLines, STRATEGIES } = await import('../../../services/queueOptions.js');

const { lua, lauxlib, lualib, to_luastring } = fengari;
const LUA_SRC = readFileSync(fileURLToPath(new URL('../../../../freeswitch/scripts/cc_overflow.lua', import.meta.url)), 'utf8');
const quietLog = { log: () => {}, warn: () => {}, error: () => {} };

const toLua = (v) => {
  if (v === null || v === undefined) return 'nil';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'string') return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`;
  if (Array.isArray(v)) return `{${v.map(toLua).join(',')}}`;
  return `{${Object.entries(v).map(([k, x]) => `[${toLua(k)}]=${toLua(x)}`).join(',')}}`;
};

function luaState(prelude = '') {
  const L = lauxlib.luaL_newstate();
  lualib.luaL_openlibs(L);
  const run = (code, name) => {
    if (lauxlib.luaL_loadbuffer(L, to_luastring(code), null, to_luastring(name)) !== lua.LUA_OK
      || lua.lua_pcall(L, 0, 0, 0) !== lua.LUA_OK) throw new Error(`Lua: ${lua.lua_tojsstring(L, -1)}`);
  };
  if (prelude) run(prelude, '=prelude');
  run(LUA_SRC, '@cc_overflow.lua');
  const callStr = (fn, ...args) => {
    lua.lua_getglobal(L, to_luastring(fn));
    for (const a of args) lua.lua_pushstring(L, to_luastring(a));
    if (lua.lua_pcall(L, args.length, 1, 0) !== lua.LUA_OK) throw new Error(`Lua: ${lua.lua_tojsstring(L, -1)}`);
    const v = lua.lua_tojsstring(L, -1);
    lua.lua_pop(L, 1);
    return v;
  };
  return { run, callStr };
}

const RULE = { ...ov.DEFAULT_OVERFLOW, enabled: true };

// ── Validation ──────────────────────────────────────────────────────────────
describe('validateOverflow', () => {
  it('defaults: off, no retries, then the call ends', () => {
    expect(ov.overflowFromRow(null)).toEqual(ov.DEFAULT_OVERFLOW);
    expect(ov.validateOverflow({}).value).toEqual(ov.DEFAULT_OVERFLOW);
  });
  it('accepts a full rule and drops details that do not apply', () => {
    const { value, errors } = ov.validateOverflow({ enabled: true, retries: 2, announce_message: 'all_busy.wav',
      final_action: 'voicemail', final_target: '1000', final_context: 'x', final_message: 'leave_msg.wav' });
    expect(errors).toEqual([]);
    expect(value).toMatchObject({ retries: 2, final_action: 'voicemail', final_target: '1000', final_context: null });
    expect(ov.validateOverflow({ final_action: 'hangup', final_target: '1000' }).value.final_target).toBeNull();
  });
  it('rejects bad values in plain words', () => {
    const e = (b, self) => ov.validateOverflow(b, ov.DEFAULT_OVERFLOW, self).errors.join(' | ');
    expect(e({ retries: 11 })).toMatch(/0 to 10/);
    expect(e({ retries: 1.5 })).toMatch(/whole number/);
    expect(e({ announce_message: '../etc/passwd' })).toMatch(/sound file name/);
    expect(e({ final_action: 'dial' })).toMatch(/final_action/);
    expect(e({ final_action: 'voicemail' })).toMatch(/voicemail box/);
    expect(e({ final_action: 'transfer', final_target: '1000 XML evil' })).toMatch(/transfer destination/);
    expect(e({ final_action: 'transfer', final_target: '5000', final_context: 'a b' })).toMatch(/context/);
    expect(e({ final_action: 'queue' })).toMatch(/Choose the queue/);
    expect(e({ final_action: 'queue', final_target: 'sales@default' }, 'sales@default')).toMatch(/different queue/);
    expect(e({ enabled: 'yes' })).toMatch(/enabled/);
  });
  it('transfer keeps its context; numbers with + * # are fine', () => {
    expect(ov.validateOverflow({ final_action: 'transfer', final_target: '+4930123', final_context: 'public' }).value)
      .toMatchObject({ final_target: '+4930123', final_context: 'public' });
    expect(ov.validateOverflow({ final_action: 'transfer', final_target: '*98' }).errors).toEqual([]);
  });
});

// ── File + Lua parity ───────────────────────────────────────────────────────
describe('overflow file read by the real cc_overflow.lua', () => {
  const L = luaState();
  L.run(`function __parse(t)
    local c, why = cc_overflow_parse(t)
    if not c then return "nil|" .. why end
    return table.concat({ c.retries, tostring(c.skip_retries_no_agent), c.announce or "", c.final_action,
      c.final_target, c.final_context, c.final_message or "" }, "|")
  end`, '=h');

  it('file name: same rule in JS and Lua', () => {
    for (const n of ['support@default', 'a b/c', 'kö@x', '']) {
      expect(L.callStr('cc_overflow_file_name', n)).toBe(ov.overflowFileName(n));
    }
    expect(ov.overflowFileName('a b/c')).toBe('a_b_c.ovf');
  });
  it('the rendered file parses to the same rule', () => {
    const rule = { ...RULE, retries: 3, skip_retries_no_agent: false, announce_message: 'all_busy.wav',
      final_action: 'transfer', final_target: '5000', final_context: 'public', final_message: 'transferring.wav' };
    const text = ov.renderOverflowFile('support@default', rule);
    expect(text).toBe(['version=1', 'queue=support@default', 'retries=3', 'skip_retries_no_agent=0',
      'announce=all_busy.wav', 'final_action=transfer', 'final_target=5000', 'final_context=public',
      'final_message=transferring.wav', 'end=1', ''].join('\n'));
    expect(L.callStr('__parse', text)).toBe('3|false|all_busy.wav|transfer|5000|public|transferring.wav');
  });
  it('defaults: context "default", no messages, hangup', () => {
    expect(L.callStr('__parse', ov.renderOverflowFile('q', RULE))).toBe('0|true||hangup||default|');
  });
  it('bad or cut files are refused (the dialplan continues as before)', () => {
    const good = ov.renderOverflowFile('q', RULE);
    expect(L.callStr('__parse', '')).toBe('nil|no_file');
    expect(L.callStr('__parse', good.replace('end=1\n', ''))).toBe('nil|no_end');
    expect(L.callStr('__parse', good.replace('version=1', 'version=2'))).toBe('nil|bad_version');
    expect(L.callStr('__parse', good.replace('final_action=hangup', 'final_action=dial'))).toBe('nil|malformed');
    expect(L.callStr('__parse', good.replace('final_action=hangup', 'final_action=transfer'))).toBe('nil|bad_target');
    expect(L.callStr('__parse', good.replace('final_target=', 'final_target=1 XML x').replace('final_action=hangup', 'final_action=transfer')))
      .toBe('nil|bad_target');
  });
});

// ── Lua call flow with a fake FreeSWITCH ────────────────────────────────────
describe('cc_overflow.lua call flow (fake FreeSWITCH)', () => {
  const DIR = '/var/lib/fs/cc-hours';
  const SOUNDS = '/snd';
  const FILE = `${DIR}/overflow/support@default.ovf`;

  /** reasons = cc_cancel_reason after the first callcenter and after each retry ('' = answered). */
  function runCall({ rule = RULE, reasons = ['TIMEOUT'], globals = {}, files = null, qlist = '', ready = true } = {}) {
    const f = files ?? { [FILE]: ov.renderOverflowFile('support@default', rule),
      [`${SOUNDS}/cc/all_busy.wav`]: 'x', [`${SOUNDS}/cc/bye.wav`]: 'x' };
    const prelude = `
      CALLS = {}
      local G, FILES, QLIST, REASONS = ${toLua({ cc_hours_dir: DIR, sounds_dir: SOUNDS, ...globals })}, ${toLua(f)}, ${toLua(qlist)}, ${toLua(reasons)}
      local n = 1
      VARS = { cc_cancel_reason = REASONS[1], caller_id_number = "5551234", caller_id_name = "Ann", uuid = "u-1", domain_name = "pbx.local" }
      local function rec(s) CALLS[#CALLS + 1] = s end
      io = { open = function(p) local t = FILES[p]; if t == nil then return nil end
        return { read = function() return t end, close = function() end } end }
      freeswitch = {
        getGlobalVariable = function(k) return G[k] end,
        consoleLog = function(level, msg) rec("log:" .. level .. ":" .. string.gsub(msg, "\\n$", "")) end,
        API = function() return { executeString = function(_, c) rec("api:" .. c); return QLIST end } end,
        Event = function(kind, sub) local h = {}
          return { addHeader = function(_, k, v) h[#h + 1] = k .. "=" .. v end,
                   fire = function() rec("event:" .. kind .. ":" .. sub .. ":" .. table.concat(h, ",")) end } end,
      }
      session = {
        ready = function() return ${ready} end,
        getVariable = function(_, k) return VARS[k] end,
        setVariable = function(_, k, v) VARS[k] = v; rec("set:" .. k .. "=" .. v) end,
        streamFile = function(_, f) rec("play:" .. f) end,
        execute = function(_, app, data)
          rec("exec:" .. app .. " " .. data)
          if app == "callcenter" then n = n + 1; VARS.cc_cancel_reason = REASONS[n] or "" end
        end,
        hangup = function() rec("hangup") end,
      }
      argv = { "support@default" }
      function __calls() return table.concat(CALLS, "\\n") end`;
    const out = luaState(prelude).callStr('__calls');
    return out ? out.split('\n').filter((l) => !l.startsWith('log:')) : [];
  }

  it('answered / hung up / exit key → nothing at all', () => {
    for (const r of ['', 'NONE', 'BREAK_OUT', 'EXIT_WITH_KEY']) expect(runCall({ reasons: [r] })).toEqual([]);
  });
  it('kill switch → nothing; no file → nothing (dialplan continues)', () => {
    expect(runCall({ globals: { CC_OVERFLOW_ENFORCE: 'false' } })).toEqual([]);
    expect(runCall({ files: {} })).toEqual([]);
  });
  it('no retries, hang up: final message, then the call ends', () => {
    expect(runCall({ rule: { ...RULE, final_message: 'bye.wav' } })).toEqual([
      'set:cc_overflow_result=hangup', `play:${SOUNDS}/cc/bye.wav`, 'hangup']);
  });
  it('retries: announcement, back into the queue; answered on the 2nd try → stops', () => {
    const calls = runCall({ rule: { ...RULE, retries: 3, announce_message: 'all_busy.wav' }, reasons: ['TIMEOUT', 'TIMEOUT', ''] });
    expect(calls).toEqual([
      `play:${SOUNDS}/cc/all_busy.wav`, 'exec:unset cc_cancel_reason', 'exec:callcenter support@default',
      `play:${SOUNDS}/cc/all_busy.wav`, 'exec:unset cc_cancel_reason', 'exec:callcenter support@default',
    ]);
  });
  it('retries used up → final step', () => {
    const calls = runCall({ rule: { ...RULE, retries: 2 }, reasons: ['TIMEOUT', 'TIMEOUT', 'TIMEOUT'] });
    expect(calls.filter((c) => c === 'exec:callcenter support@default')).toHaveLength(2);
    expect(calls.slice(-2)).toEqual(['set:cc_overflow_result=hangup', 'hangup']);
  });
  it('nobody logged in → no retries by default; with the option off it retries', () => {
    const rule = { ...RULE, retries: 2 };
    expect(runCall({ rule, reasons: ['NO_AGENT_TIMEOUT'] })).toEqual(['set:cc_overflow_result=hangup', 'hangup']);
    const retried = runCall({ rule: { ...rule, skip_retries_no_agent: false }, reasons: ['NO_AGENT_TIMEOUT', 'NO_AGENT_TIMEOUT', 'NO_AGENT_TIMEOUT'] });
    expect(retried.filter((c) => c.startsWith('exec:callcenter'))).toHaveLength(2);
  });
  it('voicemail → voicemail default <domain> <box>, then hang up', () => {
    const calls = runCall({ rule: { ...RULE, final_action: 'voicemail', final_target: '1000' } });
    expect(calls.slice(-2)).toEqual(['exec:voicemail default pbx.local 1000', 'hangup']);
  });
  it('transfer → transfer <dest> XML <context>; no hangup (the call goes on there)', () => {
    const calls = runCall({ rule: { ...RULE, final_action: 'transfer', final_target: '5000' } });
    expect(calls.at(-1)).toBe('exec:transfer 5000 XML default');
    const ctx = runCall({ rule: { ...RULE, final_action: 'transfer', final_target: '+4930123', final_context: 'outbound' } });
    expect(ctx.at(-1)).toBe('exec:transfer +4930123 XML outbound');
  });
  it('another queue → only when FreeSWITCH has it', () => {
    const rule = { ...RULE, final_action: 'queue', final_target: 'sales@default' };
    expect(runCall({ rule, qlist: 'name|strategy\nsales@default|ring-all\n' }).slice(-2))
      .toEqual(['exec:callcenter sales@default', 'hangup']);
    const missing = runCall({ rule, qlist: 'name|strategy\nother@default|x\n' });
    expect(missing).not.toContain('exec:callcenter sales@default');
    expect(missing.at(-1)).toBe('hangup');
  });
  it('callback → fscc::overflow event with queue, caller and call id, then hang up', () => {
    const calls = runCall({ rule: { ...RULE, final_action: 'callback', final_message: 'bye.wav' } });
    expect(calls.slice(-2)).toEqual([
      'event:CUSTOM:fscc::overflow:FSCC-Action=callback,FSCC-Queue=support@default,FSCC-Caller-Number=5551234,FSCC-Caller-Name=Ann,FSCC-Call-UUID=u-1',
      'hangup']);
  });
  it('typed text (tts_*.wav) is played from <hours folder>/sounds', () => {
    const files = { [FILE]: ov.renderOverflowFile('support@default', { ...RULE, final_text: 'Bye' }, () => 'tts_abc.wav'),
      [`${DIR}/sounds/tts_abc.wav`]: 'x' };
    expect(runCall({ files })).toEqual(['set:cc_overflow_result=hangup', `play:${DIR}/sounds/tts_abc.wav`, 'hangup']);
  });
  it('a missing sound file is skipped (no error)', () => {
    const calls = runCall({ rule: { ...RULE, final_message: 'nothere.wav' } });
    expect(calls).toEqual(['set:cc_overflow_result=hangup', 'hangup']);
  });
});

// ── Writer ──────────────────────────────────────────────────────────────────
describe('overflow writer', () => {
  const tmp = [];
  afterEach(async () => { for (const d of tmp.splice(0)) await fsp.rm(d, { recursive: true, force: true }); });

  it('writes one file per enabled rule into <dir>/overflow and removes old ones', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cc-ovf-')); tmp.push(dir);
    await fsp.mkdir(path.join(dir, 'overflow'));
    await fsp.writeFile(path.join(dir, 'overflow', 'gone@default.ovf'), 'x');
    await fsp.writeFile(path.join(dir, 'overflow', 'keep.txt'), 'x');
    const w = ov.createOverflowWriter({ getDir: () => dir, log: quietLog,
      loadRules: async () => [{ queue: 'support@default', enabled: true, retries: 1, final_action: 'hangup' }] });
    await w.writeAll();
    expect((await fsp.readdir(path.join(dir, 'overflow'))).sort()).toEqual(['keep.txt', 'support@default.ovf']);
    expect(await fsp.readFile(path.join(dir, 'overflow', 'support@default.ovf'), 'utf8')).toContain('retries=1\n');
    expect(w.getStatus()).toMatchObject({ enabled: true, ok: true, files: 1 });
  });
  it('off without a folder; a write error is a plain status, never thrown', async () => {
    const off = ov.createOverflowWriter({ getDir: () => null, loadRules: async () => { throw new Error('no'); } });
    await off.writeAll();
    expect(off.getStatus()).toMatchObject({ enabled: false });
    const bad = ov.createOverflowWriter({ getDir: () => '/nonexistent/fscc', log: quietLog, loadRules: async () => [] });
    await bad.writeAll();
    expect(bad.getStatus()).toMatchObject({ ok: false });
    expect(bad.getStatus().error).toMatch(/could not be written/);
  });
});

// ── Caller callbacks ────────────────────────────────────────────────────────
describe('caller callbacks from the overflow event', () => {
  const evt = (h) => ({ getHeader: (k) => h[k] });
  const H = { 'Event-Subclass': 'fscc::overflow', 'FSCC-Action': 'callback', 'FSCC-Queue': 'support@default',
    'FSCC-Caller-Number': '+49 30 1234', 'FSCC-Caller-Name': 'Ann', 'FSCC-Call-UUID': 'u-1' };

  function db({ queue = { id: 7, name: 'support@default' }, open = null } = {}) {
    query.mockReset();
    query.mockImplementation(async (sql) => {
      if (sql.includes('FROM queues')) return { rows: queue ? [queue] : [] };
      if (sql.includes("status = 'pending'")) return { rows: open ? [{ id: open }] : [] };
      if (sql.includes('queue_callback_settings')) return { rows: [{ calling_hours_enabled: false, expire_hours: 24 }] };
      if (sql.includes('INSERT INTO callbacks')) return { rows: [{ id: 42 }] };
      return { rows: [] };
    });
  }

  it('adds a pending caller callback, due now (calling hours off), expiring after expire_hours', async () => {
    db();
    const now = Date.parse('2026-12-11T10:00:00Z');
    const r = await ov.createCallerCallback({ queueName: 'support@default', number: '+49 30 1234', name: 'Ann', callUuid: 'u-1' }, { now });
    expect(r).toEqual({ created: true, id: 42 });
    const [sql, params] = query.mock.calls.find(([s]) => s.includes('INSERT INTO callbacks'));
    expect(sql).toContain("'caller'");
    expect(params).toEqual([7, 'support@default', '+49301234', 'Ann', ov.CALLER_CALLBACK_NOTE,
      new Date(now), new Date(now + 24 * 3_600_000), 'u-1']);
  });
  it('one open callback per number and queue; unknown queue or no number → nothing added', async () => {
    db({ open: 5 });
    expect(await ov.createCallerCallback({ queueName: 'support@default', number: '5551234' })).toEqual({ created: false, reason: 'already_open', id: 5 });
    db({ queue: null });
    expect((await ov.createCallerCallback({ queueName: 'x', number: '5551234' })).reason).toBe('unknown_queue');
    expect((await ov.createCallerCallback({ queueName: 'x', number: 'anonymous' })).reason).toBe('no_number');
  });
  it('event handler: only fscc::overflow callback events; never throws', async () => {
    db();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await ov.handleOverflowEvent(evt({ ...H, 'Event-Subclass': 'callcenter::info' }))).toBeNull();
    expect(await ov.handleOverflowEvent(evt({ ...H, 'FSCC-Action': 'other' }))).toBeNull();
    expect(await ov.handleOverflowEvent(evt(H))).toEqual({ created: true, id: 42 });
    query.mockRejectedValue(new Error('db down'));
    expect(await ov.handleOverflowEvent(evt(H))).toBeNull();
  });
});

// ── Queue options (XML export) ──────────────────────────────────────────────
describe('mod_callcenter queue options', () => {
  it('every mod_callcenter strategy is offered', () => {
    expect(STRATEGIES).toEqual(expect.arrayContaining(['longest-idle-agent', 'round-robin', 'top-down', 'ring-all',
      'agent-with-least-talk-time', 'agent-with-fewest-calls', 'sequentially-by-agent-order', 'ring-progressively', 'random']));
  });
  it('validates and maps to columns', () => {
    const { values, errors } = validateQueueOptions({ strategy: 'random', announceSound: 'ivr/busy.wav', announceFrequency: 30,
      tierRulesApply: true, maxWaitTimeNoAgent: 20, timeBaseScore: 'system', recordTemplate: '', mohSound: '' });
    expect(errors).toEqual([]);
    expect(values).toEqual({ announce_sound: 'ivr/busy.wav', announce_frequency: 30, tier_rules_apply: true,
      max_wait_time_w_no_agent: 20, time_base_score: 'system', record_template: null, moh_sound: 'local_stream://moh' });
  });
  it('refuses unknown strategies, bad numbers, quotes', () => {
    const e = validateQueueOptions({ strategy: 'fastest', announceFrequency: -1, tierRulesApply: 'yes',
      announceSound: 'a"b', timeBaseScore: 'x' }).errors.join(' | ');
    expect(e).toMatch(/strategy must be one of/);
    expect(e).toMatch(/announce frequency/);
    expect(e).toMatch(/tier rules apply must be true or false/);
    expect(e).toMatch(/announce sound cannot contain/);
    expect(e).toMatch(/time base score/);
  });
  it('XML params: same values as before for an existing queue (defaults), new ones when set, escaped', () => {
    const before = queueParamLines({ name: 'q', strategy: 'longest-idle-agent', moh_sound: null, max_wait_time: 300,
      max_wait_time_w_no_agent: 0, max_queue_size: 50, agent_no_answer_status: 'On Break' }).join('\n');
    for (const [n, v] of [['strategy', 'longest-idle-agent'], ['moh-sound', 'local_stream://moh'], ['max-wait-time', '300'],
      ['max-wait-time-with-no-agent', '0'], ['max-wait-time-with-no-agent-time-reached', '5'], ['tier-rules-apply', 'false'],
      ['tier-rule-wait-second', '300'], ['tier-rule-no-agent-no-wait', 'true'], ['time-base-score', 'queue'],
      ['agent-no-answer-status', 'On Break'], ['discard-abandoned-after', '60'], ['abandoned-resume-allowed', 'false']]) {
      expect(before).toMatch(new RegExp(`<param name="${n}"\\s+value="${v}"/>`));
    }
    expect(before).not.toContain('announce-sound');
    expect(before).not.toContain('record-template');
    expect(before).not.toContain('ring-progressively-delay');
    const set = queueParamLines({ strategy: 'ring-progressively', announce_sound: 'a&b.wav', announce_frequency: 45,
      record_template: '$${recordings_dir}/${uuid}.wav', ring_progressively_delay: 7 }).join('\n');
    expect(set).toContain('value="a&amp;b.wav"');
    expect(set).toMatch(/announce-frequency"\s+value="45"/);
    expect(set).toContain('value="$${recordings_dir}/${uuid}.wav"');
    expect(set).toMatch(/ring-progressively-delay"\s+value="7"/);
  });
});
