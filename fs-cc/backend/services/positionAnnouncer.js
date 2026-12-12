import path from 'node:path';
import { POSITION_MAX, SOUNDS_SUBDIR, positionText, ttsFileName } from './ttsService.js';

// ─────────────────────────────────────────────────────────────────────────────
// "You are caller number 4 in the queue."
//
// mod_callcenter has no position announcement, so the portal plays it. Every
// TICK_MS it reads the waiting callers of each queue that has the announcement on
// (`callcenter_config queue list members <queue>`), works out each caller's place
// the way mod_callcenter orders them (highest score first: base score + time
// waited) and, once a caller has waited `position_announce_interval` seconds since
// joining or since their last announcement, plays their number over the hold music:
//
//   uuid_displace <caller uuid> start <file> 0        (as mod_callcenter plays announce-sound)
//
// The file for place n is the Piper file of the queue's text (<hours folder>/sounds/
// tts_<hash>.wav) or, without a text, a recording <sounds_dir>/cc/position_<n>.wav.
// Folders are FreeSWITCH's own (asked over ESL), because FreeSWITCH opens the file.
// Places above POSITION_MAX and files FreeSWITCH does not have are skipped.
// Only callers in state Waiting are announced (not while an agent's phone rings).
// ─────────────────────────────────────────────────────────────────────────────

export const TICK_MS = 5000;
const DIRS_TTL_MS = 60_000;
const EXISTS_TTL_MS = 60_000;

/** Pure: waiting callers in queue order → [{ uuid, joined, position }]. */
export function waitingOrder(members, nowSec, timeBase = 'queue') {
  const num = (v) => Number(v) || 0;
  return members
    .filter((m) => m.state === 'Waiting' && m.session_uuid)
    .map((m) => {
      const since = timeBase === 'system' ? num(m.system_epoch) || num(m.joined_epoch) : num(m.joined_epoch);
      return { uuid: m.session_uuid, joined: num(m.joined_epoch), score: num(m.base_score) + num(m.skill_score) + (nowSec - since) };
    })
    .sort((a, b) => b.score - a.score || a.joined - b.joined)
    .map((m, i) => ({ uuid: m.uuid, joined: m.joined, position: i + 1 }));
}

/** Pure: the file FreeSWITCH should play for place n, or null. */
export function positionFile(queue, n, { ttsDir, soundsDir, fileName = ttsFileName }) {
  if (n < 1 || n > POSITION_MAX) return null;
  if (queue.position_announce_text) {
    return ttsDir ? `${ttsDir}/${fileName(positionText(queue.position_announce_text, n))}` : null;
  }
  return soundsDir ? `${soundsDir}/cc/position_${n}.wav` : null;
}

const SAFE_UUID = /^[A-Za-z0-9-]{8,64}$/;
const SAFE_PATH = /^\/[^\s'"]+$/;

export function createPositionAnnouncer({
  esl,                         // (cmd) => Promise<string>
  listMembers,                 // (queueName) => Promise<rows>
  loadQueues,                  // () => Promise<queue rows with position_announce_enabled = true>
  isConnected = () => true,
  hoursDir = () => null,       // the portal's CC_HOURS_DIR (used when FreeSWITCH has no cc_hours_dir)
  now = () => Date.now(),
  log = console,
} = {}) {
  const last = new Map();      // caller uuid → epoch seconds of the last announcement
  const exists = new Map();    // path → { ok, at }
  let dirs = null;
  let timer = null;
  let busy = false;

  async function fsDirs() {
    if (dirs && now() - dirs.at < DIRS_TTL_MS) return dirs;
    const get = async (v) => {
      try { const r = String(await esl(`global_getvar ${v}`)).trim(); return r.startsWith('/') && !/\s/.test(r) ? r : null; } catch { return null; }
    };
    const [hd, storage, sounds] = await Promise.all([get('cc_hours_dir'), get('storage_dir'), get('sounds_dir')]);
    const base = hd || (storage ? `${storage}/cc-hours` : hoursDir());
    dirs = { at: now(), ttsDir: base ? path.posix.join(base, SOUNDS_SUBDIR) : null, soundsDir: sounds };
    return dirs;
  }

  async function fileThere(p) {
    const c = exists.get(p);
    if (c && now() - c.at < EXISTS_TTL_MS) return c.ok;
    let ok = false;
    try { ok = String(await esl(`file_exists ${p}`)).trim() === 'true'; } catch { ok = false; }
    exists.set(p, { ok, at: now() });
    return ok;
  }

  /** One pass over all queues. Returns what was played: [{ queue, uuid, position, file }]. */
  async function tick() {
    if (busy || !isConnected()) return [];
    busy = true;
    const played = [];
    try {
      const queues = await loadQueues();
      if (!queues.length) { last.clear(); return played; }
      const d = await fsDirs();
      const nowSec = Math.floor(now() / 1000);
      const seen = new Set();
      for (const q of queues) {
        let members;
        try { members = await listMembers(q.name); } catch { continue; }
        const interval = Number(q.position_announce_interval) || 60;
        for (const m of waitingOrder(members || [], nowSec, q.time_base_score)) {
          seen.add(m.uuid);
          const since = last.get(m.uuid) ?? m.joined;
          if (nowSec - since < interval) continue;
          last.set(m.uuid, nowSec);   // also when skipped below: try again after the next interval
          const file = positionFile(q, m.position, d);
          if (!file || !SAFE_PATH.test(file) || !SAFE_UUID.test(m.uuid)) continue;
          if (!(await fileThere(file))) continue;
          try {
            const r = String(await esl(`uuid_displace ${m.uuid} start ${file} 0`));
            if (!r.startsWith('-ERR')) played.push({ queue: q.name, uuid: m.uuid, position: m.position, file });
          } catch { /* caller left meanwhile */ }
        }
      }
      for (const k of last.keys()) if (!seen.has(k)) last.delete(k);
    } catch (err) {
      log.error?.(`[position] ${err.message}`);
    } finally { busy = false; }
    return played;
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => { tick().catch(() => {}); }, TICK_MS);
    timer.unref?.();
  }
  function stop() { if (timer) clearInterval(timer); timer = null; }

  return { tick, start, stop };
}

let defaultAnnouncer = null;
/** The app's announcer (ESL + database). Cheap when no queue has the announcement on. */
export async function startPositionAnnouncer() {
  if (defaultAnnouncer) return defaultAnnouncer;
  const [{ eslApi, cc, isConnected }, { query }, { config }] = await Promise.all([
    import('./eslService.js'), import('../db/pool.js'), import('../config/index.js')]);
  defaultAnnouncer = createPositionAnnouncer({
    esl: eslApi,
    listMembers: (name) => cc.queueListMembers(name),
    isConnected,
    hoursDir: () => config.hours?.dir || null,
    loadQueues: async () => (await query(
      `SELECT name, time_base_score, position_announce_interval, position_announce_text
         FROM queues WHERE active = true AND position_announce_enabled = true ORDER BY name`)).rows,
  });
  defaultAnnouncer.start();
  return defaultAnnouncer;
}
