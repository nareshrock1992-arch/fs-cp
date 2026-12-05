// M3 — Supervisor monitoring: listen / whisper / barge (owner decisions 2026-12-05).
//
//   GET    /api/calls/monitor/current      → this supervisor's live monitor session (or null)
//   POST   /api/calls/:callUuid/monitor    → ring the supervisor's "phone for listening" and,
//                                            on answer, eavesdrop on the AGENT's call leg
//   PUT    /api/calls/:callUuid/monitor    → { mode: 'listen' | 'whisper' | 'barge' }
//   DELETE /api/calls/:callUuid/monitor    → hang up the supervisor's leg only
//
// Supervisor/admin only (router: requireSupervisor). Every start, refusal, mode change, stop and
// end of the supervisor's phone leg is a row in supervisor_actions, so it appears in the Activity
// Log. The start row is written BEFORE FreeSWITCH is asked to ring the phone.
//
// FreeSWITCH: uses only ESL commands — `originate … &eavesdrop(<agent leg>)` (sent with bgapi so
// the shared ESL connection is never blocked while the supervisor's phone rings), `uuid_recv_dtmf`
// for the eavesdrop mode keys, `uuid_exists`, `uuid_getvar`, `uuid_kill`. No dialplan or
// mod_callcenter change; the customer's and the agent's legs are never modified.
//
// Eavesdrop keys (injected into the supervisor's leg):
//   2 = talk to the eavesdropped leg (the agent) → whisper
//   3 = three-way (agent and customer hear the supervisor) → barge
//   0 = back to listen only
// We eavesdrop on the AGENT leg so that "2" can never reach the customer.
//
// Sessions live in this process's memory (one fs-cc backend: PM2 on the lab, one container in
// fs-cp). After a backend restart a session is rebuilt from the audit trail as long as the
// supervisor's phone leg still exists, so the supervisor can still switch mode or stop.
import { randomUUID } from 'crypto';
import { query } from '../db/pool.js';
import { config } from '../config/index.js';
import { eslApi, eslBgapi, cc } from '../services/eslService.js';
import { isUuid } from './callControlController.js';

export const MODE_DIGIT = Object.freeze({ listen: '0', whisper: '2', barge: '3' });
const MODE_OF_ACTION = Object.freeze({ monitor_listen: 'listen', monitor_whisper: 'whisper', monitor_barge: 'barge' });

// supervisor username → { monitorUuid, callUuid, agentId, agentLeg, extension, gateway, mode, startedAt }
const sessions = new Map();
const starting = new Set();            // usernames with a start in progress (no double ring)
export const __sessions = sessions;    // tests only
export const __starting = starting;    // tests only

const actorOf = (req) => String(req.user?.username || req.user?.id || 'unknown');

/** Text that is safe inside an originate {var=value} list (no quotes, commas, braces, spaces). */
export function safeLabel(s) {
  return String(s ?? '').replace(/[^A-Za-z0-9_.@-]/g, '').slice(0, 40) || 'agent';
}

/** The agent's extension from a mod_callcenter contact like "{…}user/1003@pbx", or null. */
export function agentExtOf(contact) {
  const m = /(?:^|[}\s])user\/([0-9]{2,15})@/.exec(String(contact ?? ''));
  return m ? m[1] : null;
}

export const GATEWAY_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const LOCAL_EXT_RE = /^[0-9]{2,15}$/;
const GATEWAY_NUMBER_RE = /^\+?[0-9]{2,15}$/;

/** Is this "phone for listening" usable? On this system: digits; through a gateway: digits or +E.164. */
export function validMonitorPhone(extension, gateway) {
  if (gateway) return GATEWAY_NAME_RE.test(gateway) && GATEWAY_NUMBER_RE.test(String(extension ?? ''));
  return LOCAL_EXT_RE.test(String(extension ?? ''));
}

/** The originate command for a monitor leg. All inputs are validated by the caller.
 *  On this system: rings user/<ext>@<domain>; caller ID name "Listen <agent>", number
 *  "Listen-<agent ext>" (readable on number-only phones; a call back goes nowhere, so it can
 *  never ring the agent mid-call).
 *  Through a gateway (Avaya, Cisco, … extension): rings sofia/gateway/<gw>/<number>; caller ID
 *  name "Listen <agent>" only — the number is left to the gateway's normal rules, because many
 *  PBX trunks refuse a caller number with letters. */
export function buildOriginate({ monitorUuid, extension, sipDomain, gateway, agentLeg, agentId, agentExt }) {
  const viaGateway = Boolean(gateway);
  const vars = [
    `origination_uuid=${monitorUuid}`,
    `origination_caller_id_name='Listen ${safeLabel(agentId)}'`,
  ];
  if (!viaGateway) {
    const cidNumber = LOCAL_EXT_RE.test(String(agentExt ?? '')) ? `Listen-${agentExt}` : 'Listen';
    vars.push(`origination_caller_id_number=${cidNumber}`);
  }
  vars.push('originate_timeout=30', 'eavesdrop_enable_dtmf=true', 'ignore_early_media=true');
  const dial = viaGateway ? `sofia/gateway/${gateway}/${extension}` : `user/${extension}@${sipDomain}`;
  return `originate {${vars.join(',')}}${dial} &eavesdrop(${agentLeg})`;
}

/** Text of the start row: "ringing extension 2001" or "ringing extension 5001 via gateway avaya_gw". */
const ringingText = (extension, gateway) => `ringing extension ${extension}${gateway ? ` via gateway ${gateway}` : ''}`;
const RINGING_RE = /^ringing extension (\+?[0-9]{2,15})(?: via gateway ([A-Za-z0-9_.-]{1,64}))?$/;

async function legAlive(uuid) {
  if (!isUuid(uuid)) return false;
  try { return (await eslApi(`uuid_exists ${uuid}`)).trim() === 'true'; } catch { return false; }
}

/** Has the supervisor answered? Uses the LIVE channel state (Answer-State in uuid_dump).
 *  Not answer_epoch: FreeSWITCH fills the *_epoch timestamps only when the call ends, so on a
 *  live leg it is empty (lab 2026-12-05: Whisper/Barge always said "Answer your phone first"). */
export async function legAnswered(uuid) {
  if (!isUuid(uuid)) return false;
  try { return /^Answer-State:\s*answered\s*$/mi.test(await eslApi(`uuid_dump ${uuid}`)); } catch { return false; }
}

/** The member (call) UUID mod_callcenter put on the agent leg, or null when not reported. */
async function memberOfAgentLeg(agentLeg) {
  try {
    const v = (await eslApi(`uuid_getvar ${agentLeg} cc_member_uuid`)).trim();
    return isUuid(v) ? v : null;
  } catch { return null; }
}

async function audit(action, s, result, req) {
  await query(
    `INSERT INTO supervisor_actions (action, call_uuid, agent_id, channels, result, performed_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [action, s.callUuid ?? null, s.agentId ?? null, [s.agentLeg, s.monitorUuid].filter(isUuid),
      String(result).slice(0, 300), actorOf(req)]);
}

/** Refuse a start: log the attempt (who tried which call, and why), then answer. */
async function refuse(req, res, status, error, s = {}) {
  try { await audit('monitor_refused', { callUuid: req.params.callUuid, ...s }, error, req); }
  catch (err) { console.error(`[supervisor] could not log a refused listen: ${err.message}`); }
  return res.status(status).json({ error });
}

const publicView = (s) => s && ({
  callUuid: s.callUuid, agentId: s.agentId, extension: s.extension, gateway: s.gateway ?? null,
  mode: s.mode, startedAt: s.startedAt,
});

/**
 * After a backend restart the Map is empty. Rebuild this supervisor's session from their
 * latest monitor_* audit row when it is a start / mode row whose phone leg still exists.
 */
async function restoreFromAudit(req) {
  let rows;
  try {
    ({ rows } = await query(
      `SELECT action, call_uuid, agent_id, channels, result, performed_at
         FROM supervisor_actions
        WHERE performed_by = $1
          AND action IN ('monitor_listen', 'monitor_whisper', 'monitor_barge', 'monitor_stop')
          AND result NOT LIKE 'failed%'          -- refused / failed rows never change the live state
          AND performed_at > now() - interval '12 hours'
        ORDER BY performed_at DESC, id DESC
        LIMIT 1`, [actorOf(req)]));
  } catch { return null; }
  const last = rows[0];
  const mode = last && MODE_OF_ACTION[last.action];
  const [agentLeg, monitorUuid] = last?.channels ?? [];
  if (!mode || !isUuid(monitorUuid) || !(await legAlive(monitorUuid))) return null;
  // Extension: from the start row's text ("ringing extension 2001"); otherwise from the user.
  const { rows: srows } = await query(
    `SELECT result FROM supervisor_actions
      WHERE performed_by = $1 AND action = 'monitor_listen' AND $2 = ANY(channels) AND result LIKE 'ringing extension %'
      ORDER BY performed_at ASC LIMIT 1`, [actorOf(req), monitorUuid]).catch(() => ({ rows: [] }));
  const rung = RINGING_RE.exec(srows[0]?.result ?? '');
  const extension = rung?.[1] ?? '';
  const gateway = rung?.[2] ?? null;
  const s = { monitorUuid, callUuid: last.call_uuid, agentId: last.agent_id, agentLeg, extension, gateway, mode,
    startedAt: new Date(last.performed_at).toISOString() };
  sessions.set(actorOf(req), s);
  return s;
}

/** The session of this supervisor if their phone leg still exists; logs and drops a stale one. */
async function liveSessionOf(req) {
  const who = actorOf(req);
  const s = sessions.get(who) ?? (await restoreFromAudit(req));
  if (!s) return null;
  if (await legAlive(s.monitorUuid)) return s;
  sessions.delete(who);
  try { await audit('monitor_stop', s, 'phone leg ended', req); } catch { /* best effort */ }
  return null;
}

export async function currentMonitor(req, res) {
  const s = await liveSessionOf(req);
  res.json({ session: publicView(s) ?? null });
}

export async function startMonitor(req, res) {
  const { callUuid } = req.params;
  if (!isUuid(callUuid)) return res.status(400).json({ error: 'Invalid call id' });
  const who = actorOf(req);
  if (starting.has(who)) return res.status(409).json({ error: 'Already starting — wait a moment' });
  starting.add(who);
  try {
    const userId = Number(req.user?.id);
    const { rows: urows } = Number.isInteger(userId)
      ? await query('SELECT monitor_extension, monitor_gateway FROM users WHERE id = $1', [userId])
      : { rows: [] };
    const extension = urows[0]?.monitor_extension;
    const gateway = urows[0]?.monitor_gateway || null;
    if (!extension || !validMonitorPhone(extension, gateway)) {
      return await refuse(req, res, 409, 'No phone for listening is set for your account. Ask an admin to set it in User Management.');
    }
    const sipDomain = config.fs.sipDomain;
    if (!gateway && (!sipDomain || !/^[A-Za-z0-9.-]+$/.test(sipDomain))) {
      return res.status(500).json({ error: 'FS_SIP_DOMAIN is not configured — cannot ring the listening phone' });
    }

    const existing = await liveSessionOf(req);
    if (existing) {
      return res.status(409).json({ error: 'You are already listening to a call. Stop it first.', session: publicView(existing) });
    }

    const { rows } = await query('SELECT call_uuid, agent_id, end_time FROM calls WHERE call_uuid = $1', [callUuid]);
    const call = rows[0];
    if (!call) return await refuse(req, res, 404, 'Call not found');
    if (call.end_time) return await refuse(req, res, 409, 'Call already ended', { agentId: call.agent_id });
    if (!call.agent_id) return await refuse(req, res, 409, 'This call is not with an agent yet');

    let agentRow = null;
    try { agentRow = (await cc.agentList()).find((a) => a.name === call.agent_id) || null; }
    catch { return res.status(503).json({ error: 'FreeSWITCH is not reachable' }); }
    const agentLeg = agentRow?.uuid;
    if (!isUuid(agentLeg) || !(await legAlive(agentLeg))) {
      return await refuse(req, res, 409, 'Call already ended', { agentId: call.agent_id });
    }
    // The agent may already be on a different call: never listen to a call other than the one asked for.
    const member = await memberOfAgentLeg(agentLeg);
    if (member && member !== callUuid) {
      return await refuse(req, res, 409, 'The agent is now on a different call', { agentId: call.agent_id });
    }

    const s = {
      monitorUuid: randomUUID(), callUuid, agentId: call.agent_id, agentLeg, extension, gateway,
      agentExt: agentExtOf(agentRow?.contact), mode: 'listen', startedAt: new Date().toISOString(),
    };
    await audit('monitor_listen', s, ringingText(extension, gateway), req);   // logged before the phone rings
    try { eslBgapi(buildOriginate({ ...s, sipDomain })); }
    catch (err) {
      await audit('monitor_stop', s, `failed: ${err.message}`, req).catch(() => {});
      return res.status(503).json({ error: 'FreeSWITCH is not reachable' });
    }
    sessions.set(who, s);
    console.warn(`[supervisor] ${who} started listening to ${callUuid} (agent ${s.agentId}) on ext ${extension}${gateway ? ` via gateway ${gateway}` : ''}`);
    return res.status(202).json({ session: publicView(s) });
  } finally {
    starting.delete(who);
  }
}

export async function setMonitorMode(req, res) {
  const { callUuid } = req.params;
  const mode = req.body?.mode;
  if (!isUuid(callUuid)) return res.status(400).json({ error: 'Invalid call id' });
  if (!Object.hasOwn(MODE_DIGIT, mode)) return res.status(400).json({ error: 'mode must be listen, whisper or barge' });

  const s = await liveSessionOf(req);
  if (!s || s.callUuid !== callUuid) return res.status(404).json({ error: 'You are not listening to this call' });
  if (!(await legAnswered(s.monitorUuid))) return res.status(409).json({ error: 'Answer your phone first' });
  if (s.mode === mode) return res.json({ session: publicView(s) });

  let result;
  try { result = (await eslApi(`uuid_recv_dtmf ${s.monitorUuid} ${MODE_DIGIT[mode]}`)).trim(); }
  catch { return res.status(503).json({ error: 'FreeSWITCH is not reachable' }); }
  if (!result.startsWith('+OK')) {
    await audit(`monitor_${mode}`, s, `failed: ${result.slice(0, 200)}`, req);
    return res.status(502).json({ error: 'FreeSWITCH did not accept the change' });
  }
  await audit(`monitor_${mode}`, s, 'ok', req);
  s.mode = mode;
  res.json({ session: publicView(s) });
}

export async function stopMonitor(req, res) {
  const { callUuid } = req.params;
  if (!isUuid(callUuid)) return res.status(400).json({ error: 'Invalid call id' });
  const who = actorOf(req);
  const s = sessions.get(who) ?? (await restoreFromAudit(req));
  if (!s || s.callUuid !== callUuid) return res.status(404).json({ error: 'You are not listening to this call' });
  let result = 'already ended';
  if (await legAlive(s.monitorUuid)) {
    try { result = (await eslApi(`uuid_kill ${s.monitorUuid} NORMAL_CLEARING`)).trim() || 'ok'; }
    catch (err) { result = err.message; }
  }
  await audit('monitor_stop', s, result, req);
  sessions.delete(who);
  res.json({ stopped: true });
}
