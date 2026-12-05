// M3: supervisor monitoring (listen / whisper / barge).
import { describe, it, expect, vi, beforeEach } from 'vitest';

const query = vi.fn();
const eslApi = vi.fn();
const eslBgapi = vi.fn();
const agentList = vi.fn();
vi.mock('../../../db/pool.js', () => ({ query }));
vi.mock('../../../config/index.js', () => ({ config: { fs: { sipDomain: '192.168.1.124' } } }));
vi.mock('../../../services/eslService.js', () => ({ eslApi, eslBgapi, cc: { agentList } }));

const m = await import('../../../controllers/monitorController.js');
const { config } = await import('../../../config/index.js');

const CALL = 'ab3bffe7-20c2-474c-a3a8-0926e49b5d74';
const AGENT_LEG = '724e107e-05ec-4f8d-b242-97fe0da4ce27';
const SUP = { id: 7, username: 'sara', role: 'supervisor' };
const res = () => { const r = {}; r.status = vi.fn(() => r); r.json = vi.fn(() => r); return r; };
const req = (extra = {}) => ({ params: { callUuid: CALL }, body: {}, user: SUP, ...extra });

// ESL answers by command prefix.
// uuid_dump mimics FreeSWITCH's plain dump: "Key: value" lines; a live leg has no answer_epoch yet.
function esl({ exists = {}, answerState = 'answered', dtmf = '+OK', kill = '+OK' } = {}) {
  eslApi.mockImplementation(async (cmd) => {
    if (cmd.startsWith('uuid_exists ')) return exists[cmd.slice(12)] === false ? 'false' : 'true';
    if (cmd.startsWith('uuid_dump ')) return `Event-Name: CHANNEL_DATA\nChannel-State: CS_EXECUTE\nAnswer-State: ${answerState}\nvariable_answer_epoch: \n`;
    if (cmd.startsWith('uuid_getvar ')) return '_undef_';
    if (cmd.startsWith('uuid_recv_dtmf ')) return dtmf;
    if (cmd.startsWith('uuid_kill ')) return kill;
    return '-ERR unexpected';
  });
}

/** DB: users lookup, then calls lookup, then any INSERTs. */
function db({ ext = '2001', gw = null, call = { call_uuid: CALL, agent_id: 'wednesday@default', end_time: null } } = {}) {
  query.mockImplementation(async (sql) => {
    if (sql.startsWith('SELECT monitor_extension')) return { rows: ext === undefined ? [] : [{ monitor_extension: ext, monitor_gateway: gw }] };
    if (sql.startsWith('SELECT call_uuid')) return { rows: call ? [call] : [] };
    return { rows: [] };
  });
}

const audits = () => query.mock.calls.filter((c) => c[0].includes('INSERT INTO supervisor_actions')).map((c) => c[1]);

beforeEach(() => {
  query.mockReset(); eslApi.mockReset(); eslBgapi.mockReset(); agentList.mockReset();
  m.__sessions.clear();
  config.fs.sipDomain = '192.168.1.124';
  agentList.mockResolvedValue([{ name: 'wednesday@default', uuid: AGENT_LEG }]);
  esl(); db();
});

describe('buildOriginate', () => {
  it('rings the supervisor extension and eavesdrops on the agent leg, with safe caller-id text', () => {
    const cmd = m.buildOriginate({ monitorUuid: 'MU', extension: '2001', sipDomain: 'pbx.local',
      agentLeg: AGENT_LEG, agentId: "wed'nes,day}@default x" });
    expect(cmd).toBe(`originate {origination_uuid=MU,origination_caller_id_name='Listen wednesday@defaultx',`
      + `origination_caller_id_number=Listen,originate_timeout=30,eavesdrop_enable_dtmf=true,ignore_early_media=true}`
      + `user/2001@pbx.local &eavesdrop(${AGENT_LEG})`);
  });
  it('shows "Listen-<agent ext>" as the caller number (never a dialable agent number)', () => {
    const cmd = m.buildOriginate({ monitorUuid: 'MU', extension: '2001', sipDomain: 'pbx.local',
      agentLeg: AGENT_LEG, agentId: 'wednesday@default', agentExt: '1003' });
    expect(cmd).toContain('origination_caller_id_number=Listen-1003,');
    expect(m.buildOriginate({ monitorUuid: 'MU', extension: '2001', sipDomain: 'p', agentLeg: AGENT_LEG,
      agentId: 'a', agentExt: '1003,x=y' })).toContain('origination_caller_id_number=Listen,');
  });
  it('through a gateway: dials sofia/gateway/<gw>/<number>, name only (no letters in the caller number)', () => {
    const cmd = m.buildOriginate({ monitorUuid: 'MU', extension: '5001', gateway: 'avaya_gw', sipDomain: '',
      agentLeg: AGENT_LEG, agentId: 'wednesday@default', agentExt: '1003' });
    expect(cmd).toBe(`originate {origination_uuid=MU,origination_caller_id_name='Listen wednesday@default',`
      + `originate_timeout=30,eavesdrop_enable_dtmf=true,ignore_early_media=true}`
      + `sofia/gateway/avaya_gw/5001 &eavesdrop(${AGENT_LEG})`);
    expect(cmd).not.toContain('origination_caller_id_number');
  });
  it('validMonitorPhone: digits on this system; gateway name + digits or +E.164 through a gateway', () => {
    expect(m.validMonitorPhone('2001', null)).toBe(true);
    expect(m.validMonitorPhone('+2001', null)).toBe(false);
    expect(m.validMonitorPhone('+4915112345678', 'mobile_gw')).toBe(true);
    expect(m.validMonitorPhone('+491511234567890', 'mobile_gw')).toBe(true);    // full E.164: + and 15 digits (16 chars, column is VARCHAR(16))
    expect(m.validMonitorPhone('+4915112345678901', 'mobile_gw')).toBe(false);
    expect(m.validMonitorPhone('5001', 'gw/../x')).toBe(false);
    expect(m.validMonitorPhone('5001', 'gw,x=y')).toBe(false);
    expect(m.validMonitorPhone('50 01', 'gw')).toBe(false);
  });
  it('reads the agent extension from the mod_callcenter contact', () => {
    expect(m.agentExtOf('{sip_cid_type=pid}user/1003@10.0.0.1')).toBe('1003');
    expect(m.agentExtOf('user/2001@pbx')).toBe('2001');
    expect(m.agentExtOf('sofia/gateway/gw/5551234')).toBeNull();
    expect(m.agentExtOf(undefined)).toBeNull();
  });
  it('mode keys: listen 0, whisper 2 (agent only), barge 3', () => {
    expect(m.MODE_DIGIT).toEqual({ listen: '0', whisper: '2', barge: '3' });
  });
});

describe('startMonitor', () => {
  it('rejects a malformed call id before any lookup', async () => {
    const r = res();
    await m.startMonitor(req({ params: { callUuid: 'x; reloadxml' } }), r);
    expect(r.status).toHaveBeenCalledWith(400);
    expect(query).not.toHaveBeenCalled();
    expect(eslBgapi).not.toHaveBeenCalled();
  });

  it('409 with a clear message when no phone for listening is set', async () => {
    db({ ext: null });
    const r = res();
    await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json.mock.calls[0][0].error).toMatch(/phone for listening/i);
    expect(eslBgapi).not.toHaveBeenCalled();
  });

  it('500 when FS_SIP_DOMAIN is missing or unsafe', async () => {
    config.fs.sipDomain = 'pbx local;x';
    const r = res();
    await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(500);
    expect(eslBgapi).not.toHaveBeenCalled();
  });

  it('404 unknown call; 409 ended call; 409 call not with an agent', async () => {
    db({ call: null }); let r = res(); await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(404);
    db({ call: { call_uuid: CALL, agent_id: 'a', end_time: '2026-12-05T10:00:00Z' } }); r = res(); await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json.mock.calls[0][0].error).toBe('Call already ended');
    db({ call: { call_uuid: CALL, agent_id: null, end_time: null } }); r = res(); await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(eslBgapi).not.toHaveBeenCalled();
  });

  it('409 when the agent leg is gone in FreeSWITCH', async () => {
    esl({ exists: { [AGENT_LEG]: false } });
    const r = res();
    await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(eslBgapi).not.toHaveBeenCalled();
  });

  it('starts: one bgapi originate (never a blocking api), session kept, audit row written', async () => {
    const r = res();
    await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(202);
    expect(eslBgapi).toHaveBeenCalledTimes(1);
    const cmd = eslBgapi.mock.calls[0][0];
    expect(cmd).toMatch(/^originate \{origination_uuid=[0-9a-f-]{36},/);
    expect(cmd).toContain(`}user/2001@192.168.1.124 &eavesdrop(${AGENT_LEG})`);
    expect(cmd).toContain('origination_caller_id_number=Listen,');   // no contact in this mock
    agentList.mockResolvedValue([{ name: 'wednesday@default', uuid: AGENT_LEG,
      contact: '{sip_cid_type=pid}user/1003@192.168.1.124' }]);
    m.__sessions.clear();
    await m.startMonitor(req(), res());
    expect(eslBgapi.mock.calls[1][0]).toContain('origination_caller_id_number=Listen-1003,');
    expect(eslApi.mock.calls.some((c) => c[0].startsWith('originate'))).toBe(false);
    const [row] = audits();
    expect(row[0]).toBe('monitor_listen');
    expect(row.slice(1, 3)).toEqual([CALL, 'wednesday@default']);
    expect(row[3]).toEqual([AGENT_LEG, expect.stringMatching(/^[0-9a-f-]{36}$/)]);
    expect(row[5]).toBe('sara');
    expect(r.json.mock.calls[0][0].session).toMatchObject({ callUuid: CALL, mode: 'listen', extension: '2001' });
  });

  it('refuses a second listen while the first phone leg is still up; allows it after that leg ended', async () => {
    await m.startMonitor(req(), res());
    let r = res();
    await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(409);
    const first = m.__sessions.get('sara').monitorUuid;
    esl({ exists: { [first]: false } });
    r = res();
    await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(202);
    expect(eslBgapi).toHaveBeenCalledTimes(2);
  });

  it('503 when ESL is down', async () => {
    eslBgapi.mockImplementation(() => { throw new Error('ESL not connected'); });
    const r = res();
    await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(503);
    expect(m.__sessions.size).toBe(0);
  });
});

describe('setMonitorMode', () => {
  beforeEach(async () => { await m.startMonitor(req(), res()); query.mockClear(); });
  const mu = () => m.__sessions.get('sara').monitorUuid;

  it('400 for an unknown mode', async () => {
    const r = res();
    await m.setMonitorMode(req({ body: { mode: 'record' } }), r);
    expect(r.status).toHaveBeenCalledWith(400);
  });

  it('404 when this supervisor is not listening to that call', async () => {
    const r = res();
    await m.setMonitorMode(req({ body: { mode: 'whisper' }, user: { id: 8, username: 'omar', role: 'supervisor' } }), r);
    expect(r.status).toHaveBeenCalledWith(404);
  });

  it('409 "Answer your phone first" while the supervisor phone is still ringing', async () => {
    esl({ answerState: 'ringing' });
    const r = res();
    await m.setMonitorMode(req({ body: { mode: 'whisper' } }), r);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(eslApi.mock.calls.some((c) => c[0].startsWith('uuid_recv_dtmf'))).toBe(false);
  });

  it('answered = live Answer-State from uuid_dump (never answer_epoch, which is empty until hang-up)', async () => {
    expect(await m.legAnswered(AGENT_LEG)).toBe(true);
    expect(eslApi).toHaveBeenCalledWith(`uuid_dump ${AGENT_LEG}`);
    expect(eslApi.mock.calls.some((c) => c[0].includes('answer_epoch'))).toBe(false);
    esl({ answerState: 'early' });
    expect(await m.legAnswered(AGENT_LEG)).toBe(false);
    expect(await m.legAnswered('not-a-uuid')).toBe(false);
  });

  it('whisper → key 2, barge → key 3, listen → key 0, each audited', async () => {
    for (const [mode, key] of [['whisper', '2'], ['barge', '3'], ['listen', '0']]) {
      const r = res();
      await m.setMonitorMode(req({ body: { mode } }), r);
      expect(r.json.mock.calls[0][0].session.mode).toBe(mode);
      expect(eslApi).toHaveBeenCalledWith(`uuid_recv_dtmf ${mu()} ${key}`);
    }
    expect(audits().map((a) => [a[0], a[4]])).toEqual([
      ['monitor_whisper', 'ok'], ['monitor_barge', 'ok'], ['monitor_listen', 'ok']]);
  });

  it('502 and an audit row when FreeSWITCH refuses the key', async () => {
    esl({ dtmf: '-ERR no such channel' });
    const r = res();
    await m.setMonitorMode(req({ body: { mode: 'barge' } }), r);
    expect(r.status).toHaveBeenCalledWith(502);
    expect(m.__sessions.get('sara').mode).toBe('listen');
    expect(audits()[0][4]).toMatch(/^failed/);
  });
});

describe('stopMonitor + currentMonitor', () => {
  it('hangs up only the supervisor leg and audits the stop', async () => {
    await m.startMonitor(req(), res());
    const mu = m.__sessions.get('sara').monitorUuid;
    query.mockClear();
    const r = res();
    await m.stopMonitor(req(), r);
    expect(r.json).toHaveBeenCalledWith({ stopped: true });
    const kills = eslApi.mock.calls.map((c) => c[0]).filter((c) => c.startsWith('uuid_kill'));
    expect(kills).toEqual([`uuid_kill ${mu} NORMAL_CLEARING`]);
    expect(audits()[0][0]).toBe('monitor_stop');
    expect(m.__sessions.size).toBe(0);
  });

  it('404 when nothing to stop', async () => {
    const r = res();
    await m.stopMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(404);
  });

  it('current: the live session, or null once the phone leg is gone', async () => {
    await m.startMonitor(req(), res());
    let r = res();
    await m.currentMonitor(req(), r);
    expect(r.json.mock.calls[0][0].session).toMatchObject({ callUuid: CALL, mode: 'listen' });
    esl({ exists: { [m.__sessions.get('sara').monitorUuid]: false } });
    r = res();
    await m.currentMonitor(req(), r);
    expect(r.json).toHaveBeenCalledWith({ session: null });
  });
});

describe('review round 1 — audit, races, restart', () => {
  it('logs refused attempts (who tried which call, and why)', async () => {
    db({ ext: null });
    await m.startMonitor(req(), res());
    db({ call: { call_uuid: CALL, agent_id: 'a', end_time: '2026-12-05T10:00:00Z' } });
    await m.startMonitor(req(), res());
    const rows = audits();
    expect(rows.map((r) => [r[0], r[1], r[4]])).toEqual([
      ['monitor_refused', CALL, expect.stringMatching(/phone for listening/i)],
      ['monitor_refused', CALL, 'Call already ended']]);
    expect(rows.every((r) => r[5] === 'sara')).toBe(true);
  });

  it('refuses when the agent leg now belongs to a different call', async () => {
    const OTHER = '11111111-2222-4333-8444-555555555555';
    eslApi.mockImplementation(async (cmd) => (cmd.startsWith('uuid_getvar') && cmd.endsWith('cc_member_uuid') ? OTHER : 'true'));
    const r = res();
    await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json.mock.calls[0][0].error).toMatch(/different call/);
    expect(eslBgapi).not.toHaveBeenCalled();
  });

  it('allows it when the agent leg reports this call', async () => {
    eslApi.mockImplementation(async (cmd) => (cmd.startsWith('uuid_getvar') && cmd.endsWith('cc_member_uuid') ? CALL : 'true'));
    const r = res();
    await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(202);
  });

  it('writes the start row BEFORE asking FreeSWITCH to ring, and never rings if that write fails', async () => {
    const order = [];
    query.mockImplementation(async (sql) => {
      if (sql.startsWith('SELECT monitor_extension')) return { rows: [{ monitor_extension: '2001' }] };
      if (sql.startsWith('SELECT call_uuid')) return { rows: [{ call_uuid: CALL, agent_id: 'wednesday@default', end_time: null }] };
      if (sql.includes('INSERT INTO supervisor_actions')) { order.push('audit'); throw new Error('db down'); }
      return { rows: [] };
    });
    eslBgapi.mockImplementation(() => order.push('originate'));
    await expect(m.startMonitor(req(), res())).rejects.toThrow('db down');
    expect(order).toEqual(['audit']);
    expect(m.__sessions.size).toBe(0);
    expect(m.__starting.size).toBe(0);
  });

  it('a second start while the first is still running is refused (no double ring)', async () => {
    let release;
    agentList.mockImplementationOnce(() => new Promise((ok) => { release = () => ok([{ name: 'wednesday@default', uuid: AGENT_LEG }]); }));
    const first = m.startMonitor(req(), res());
    await new Promise((ok) => setTimeout(ok, 0));
    const r2 = res();
    await m.startMonitor(req(), r2);
    expect(r2.status).toHaveBeenCalledWith(409);
    release();
    await first;
    expect(eslBgapi).toHaveBeenCalledTimes(1);
  });

  it('phone on another phone system: rings through the gateway, logs it, works without FS_SIP_DOMAIN', async () => {
    db({ ext: '5001', gw: 'avaya_gw' });
    config.fs.sipDomain = '';
    const r = res();
    await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(202);
    expect(eslBgapi.mock.calls[0][0]).toContain(`}sofia/gateway/avaya_gw/5001 &eavesdrop(${AGENT_LEG})`);
    expect(audits()[0][4]).toBe('ringing extension 5001 via gateway avaya_gw');
    expect(r.json.mock.calls[0][0].session).toMatchObject({ extension: '5001', gateway: 'avaya_gw' });
  });

  it('a stored gateway phone that is not valid is refused like a missing one', async () => {
    db({ ext: '5001', gw: 'bad gw' });
    const r = res();
    await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(eslBgapi).not.toHaveBeenCalled();
  });

  it('logs the end when the phone leg is found gone', async () => {
    await m.startMonitor(req(), res());
    const mu = m.__sessions.get('sara').monitorUuid;
    query.mockClear();
    esl({ exists: { [mu]: false } });
    await m.currentMonitor(req(), res());
    expect(audits().map((a) => [a[0], a[4]])).toEqual([['monitor_stop', 'phone leg ended']]);
  });

  it('after a backend restart, rebuilds the session from the audit trail so mode and stop still work', async () => {
    const MU = '99999999-8888-4777-8666-555555555555';
    query.mockImplementation(async (sql) => {
      if (sql.includes("action IN ('monitor_listen'")) {
        return { rows: [{ action: 'monitor_whisper', call_uuid: CALL, agent_id: 'wednesday@default',
          channels: [AGENT_LEG, MU], result: 'ok', performed_at: '2026-12-05T10:00:00Z' }] };
      }
      if (sql.includes("action = 'monitor_listen'")) return { rows: [{ result: 'ringing extension 2001' }] };
      return { rows: [] };
    });
    let r = res();
    await m.currentMonitor(req(), r);
    expect(r.json.mock.calls[0][0].session).toMatchObject({ callUuid: CALL, mode: 'whisper', extension: '2001' });
    m.__sessions.clear();                                   // restart again
    r = res();
    await m.stopMonitor(req(), r);
    expect(r.json).toHaveBeenCalledWith({ stopped: true });
    expect(eslApi).toHaveBeenCalledWith(`uuid_kill ${MU} NORMAL_CLEARING`);
  });

  it('after a restart, a gateway session is rebuilt with its gateway', async () => {
    const MU = '99999999-8888-4777-8666-555555555556';
    query.mockImplementation(async (sql) => {
      if (sql.includes("action IN ('monitor_listen'")) {
        return { rows: [{ action: 'monitor_listen', call_uuid: CALL, agent_id: 'wednesday@default',
          channels: [AGENT_LEG, MU], result: 'ringing extension +4915112345678 via gateway mobile_gw', performed_at: '2026-12-05T10:00:00Z' }] };
      }
      if (sql.includes("action = 'monitor_listen'")) return { rows: [{ result: 'ringing extension +4915112345678 via gateway mobile_gw' }] };
      return { rows: [] };
    });
    const r = res();
    await m.currentMonitor(req(), r);
    expect(r.json.mock.calls[0][0].session).toMatchObject({ extension: '+4915112345678', gateway: 'mobile_gw', mode: 'listen' });
  });

  it('does not rebuild from a stop row or when the phone leg is gone', async () => {
    const MU = '99999999-8888-4777-8666-555555555555';
    query.mockImplementation(async (sql) => (sql.includes("action IN ('monitor_listen'")
      ? { rows: [{ action: 'monitor_stop', call_uuid: CALL, agent_id: 'w', channels: [AGENT_LEG, MU], performed_at: '2026-12-05T10:00:00Z' }] }
      : { rows: [] }));
    const r = res();
    await m.currentMonitor(req(), r);
    expect(r.json).toHaveBeenCalledWith({ session: null });
  });
});

describe('review round 2 — restore ignores refused and failed rows', () => {
  it('the restore query only reads successful start / mode / stop rows of this supervisor', async () => {
    await m.currentMonitor(req(), res());
    const [sql, params] = query.mock.calls.find((c) => c[0].includes('FROM supervisor_actions') && c[0].includes('ORDER BY performed_at DESC'));
    expect(sql).toContain("action IN ('monitor_listen', 'monitor_whisper', 'monitor_barge', 'monitor_stop')");
    expect(sql).toContain("result NOT LIKE 'failed%'");
    expect(sql).not.toContain('monitor_refused');
    expect(params).toEqual(['sara']);
  });
});
