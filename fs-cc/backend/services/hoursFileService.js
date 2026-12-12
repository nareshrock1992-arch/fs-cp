import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { query } from '../db/pool.js';
import { config } from '../config/index.js';
import { zonedDateAndMinutes } from '../utils/timezone.js';
import { CLOSED_MESSAGE_RE, evaluate, loadAllSchedules, SEARCH_DAYS } from './scheduleService.js';

// ─────────────────────────────────────────────────────────────────────────────
// M4b — queue calls follow business hours: the hours-file writer.
//
// For every queue that has a schedule (queue_schedule row) the backend writes one
// small text file `<queueFileName>.hrs` into CC_HOURS_DIR. FreeSWITCH's
// freeswitch/scripts/cc_hours.lua reads it before each queue call and only compares
// epoch numbers — all time-zone, summer-time and holiday work happens here, through
// the same evaluate() the admin screen uses.
//
// File format (one key=value per line, '\n', epoch seconds; the Lua parser must match):
//   version=1
//   queue=<queue name>
//   generated=<now>
//   valid_until=<now + 14 days>          (after this the Lua fails open)
//   action=message|queue
//   target=<queue name or empty>
//   message=<sound file name>
//   open=<from>-<to>                     (repeated; half-open [from, to))
//   holiday=<from>-<to>                  (repeated)
//   end=1                                (truncation guard)
//
// M4c — every schedule also gets `schedules/<schedule id>.hrs` (same format,
// queue=schedule:<id>, action=message), whether a queue uses it or not. fs-enrs' IVR
// step "Check opening hours" reads it through cc_hours.lua used as a library. Files of
// deleted schedules are removed; the queue cleanup of the top folder never touches
// the `schedules/` subfolder.
// ─────────────────────────────────────────────────────────────────────────────

export const FILE_VERSION = 1;
export const DEFAULT_MESSAGE = 'cc_closed_default.wav';
export const MESSAGE_RE = CLOSED_MESSAGE_RE;
export const DEBOUNCE_MS = 1000;
export const REFRESH_EVERY_MS = 60 * 60 * 1000;
export const SCHEDULES_SUBDIR = 'schedules';
const DAY_MS = 86_400_000;

// ── Timeline ─────────────────────────────────────────────────────────────────

/** First instant after `t` whose local date (in `tz`) differs from the date at `t`. */
function nextLocalDayStart(t, tz) {
  const d = zonedDateAndMinutes(t, tz).date;
  let lo = t, hi = t + 2 * DAY_MS;              // date at lo === d, date at hi > d
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (zonedDateAndMinutes(mid, tz).date === d) lo = mid; else hi = mid;
  }
  return hi;
}

/**
 * The schedule as a list of open and holiday ranges from `fromMs` for `days` days.
 * Sorted [{ from, to, state: 'open'|'holiday' }] in ms, half-open; closed gaps implied.
 *
 * Built by stepping evaluate() through next_change_at (open ↔ closed), so the file
 * says exactly what "Check a time" says. A closed stretch is split into holiday /
 * closed parts by evaluate()'s reason at each local day start inside it (the holiday
 * reason depends only on the local date); the day starts are found with the shared
 * zonedDateAndMinutes helper — no second time-zone implementation.
 */
export function buildTimeline(schedule, fromMs, days = SEARCH_DAYS) {
  const end = fromMs + days * DAY_MS;
  const out = [];
  const push = (from, to, state) => {
    if (to <= from) return;
    const last = out[out.length - 1];
    if (last && last.state === state && last.to === from) last.to = to;
    else out.push({ from, to, state });
  };

  let t = fromMs;
  while (t < end) {
    const e = evaluate(schedule, t);
    let next = e.next_change_at == null ? end : Math.min(Date.parse(e.next_change_at), end);
    if (!(next > t)) next = end;                 // guard: never loop on a bad answer
    if (e.open) {
      push(t, next, 'open');
    } else {
      // Split the closed stretch at local day starts into holiday / closed parts.
      let s = t;
      let reason = e.reason;
      while (s < next) {
        const dayEnd = Math.min(nextLocalDayStart(s, e.timezone), next);
        if (reason === 'holiday') push(s, dayEnd, 'holiday');
        s = dayEnd;
        if (s < next) reason = evaluate(schedule, s).reason;
      }
    }
    t = next;
  }
  return out;
}

// ── File content ─────────────────────────────────────────────────────────────

/**
 * File name for a queue: every byte outside [A-Za-z0-9_.@-] becomes '_', plus '.hrs'.
 * Byte-wise over UTF-8, exactly like cc_hours.lua's string.gsub (Lua strings are bytes).
 */
export function queueFileName(queue) {
  let s = '';
  for (const b of Buffer.from(String(queue ?? ''), 'utf8')) {
    const c = String.fromCharCode(b);
    s += /[A-Za-z0-9_.@-]/.test(c) ? c : '_';
  }
  return `${s}.hrs`;
}

/** File name of a schedule's own hours file inside SCHEDULES_SUBDIR (M4c). */
export function scheduleFileName(id) {
  return `${Number(id)}.hrs`;
}

const sec = (ms) => Math.floor(ms / 1000);

/** Keeps a header value on one line (queue names come from the database). */
const oneLine = (v) => String(v ?? '').replace(/[\r\n]/g, '_');

/**
 * Text of one hours file.
 * @param {{ queueName: string, schedule: object, hours: { closed_action, closed_target, closed_message }, nowMs: number, log?: object, timeline?: object[] }} p
 *   `timeline` = buildTimeline(schedule, nowMs) when the caller already has it (queues sharing a schedule).
 */
export function renderQueueFile({ queueName, schedule, hours, nowMs, log = console, timeline = null }) {
  const h = hours || {};
  let action = 'message';
  let target = '';
  if (h.closed_action === 'queue' && h.closed_target) {
    action = 'queue';
    target = oneLine(h.closed_target);
  } else if (h.closed_action === 'number') {
    log.warn?.(`[hours] queue ${queueName}: "outside number" is not offered yet — callers hear the message, then the call ends`);
  }
  const msg = typeof h.closed_message === 'string' ? h.closed_message.trim() : '';
  const message = MESSAGE_RE.test(msg) ? msg : DEFAULT_MESSAGE;

  const lines = [
    `version=${FILE_VERSION}`,
    `queue=${oneLine(queueName)}`,
    `generated=${sec(nowMs)}`,
    `valid_until=${sec(nowMs + SEARCH_DAYS * DAY_MS)}`,
    `action=${action}`,
    `target=${target}`,
    `message=${message}`,
  ];
  for (const r of timeline ?? buildTimeline(schedule, nowMs, SEARCH_DAYS)) {
    lines.push(`${r.state}=${sec(r.from)}-${sec(r.to)}`);
  }
  lines.push('end=1');
  return `${lines.join('\n')}\n`;
}

// ── Writer ───────────────────────────────────────────────────────────────────

/** Plain words for the admin status line (never a stack trace). */
function plainError(err, dir) {
  switch (err?.code) {
    case 'ENOENT': return `The hours folder ${dir} does not exist on the server.`;
    case 'EACCES':
    case 'EPERM': return `The server may not write to the hours folder ${dir}.`;
    case 'ENOSPC': return 'The server disk is full.';
    case 'EROFS': return `The hours folder ${dir} is read-only.`;
    default: return `The hours files could not be written (${String(err?.message || err).split('\n')[0].slice(0, 200)}).`;
  }
}

/** Write `text` to `dir/name` atomically: temp file in the same dir, fsync, rename, 0644. */
async function writeAtomic(dir, name, text) {
  const final = path.join(dir, name);
  const tmp = path.join(dir, `.${name}.${process.pid}.${Date.now()}.tmp`);
  let fh;
  try {
    fh = await fsp.open(tmp, 'w', 0o644);
    await fh.writeFile(text, 'utf8');
    await fh.sync();
    await fh.close();
    fh = null;
    await fsp.chmod(tmp, 0o644);
    await fsp.rename(tmp, final);
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await fsp.unlink(tmp).catch(() => {});
    throw err;
  }
}

async function loadScheduledQueues() {
  const { rows } = await query(
    `SELECT q.name AS queue, qs.schedule_id, qs.closed_action, qs.closed_target, qs.closed_message
       FROM queue_schedule qs JOIN queues q ON q.id = qs.queue_id ORDER BY q.name`);
  return rows;
}

/**
 * A writer bound to a folder. The app uses the default one (CC_HOURS_DIR + database);
 * tests build their own with a temp folder and fake loaders.
 */
export function createHoursWriter({
  getDir = () => config.hours.dir,
  loadQueues = loadScheduledQueues,
  loadSchedules = loadAllSchedules,
  now = () => Date.now(),
  log = console,
  debounceMs = DEBOUNCE_MS,
} = {}) {
  const status = { enabled: Boolean(getDir()), ok: false, last_written_at: null, files: 0, error: null };
  let running = null;
  let again = false;
  let timer = null;
  let interval = null;

  async function runOnce() {
    const dir = getDir();
    status.enabled = Boolean(dir);
    if (!dir) return;
    let links, schedules;
    try {
      [links, schedules] = await Promise.all([loadQueues(), loadSchedules()]);
    } catch (err) {
      const msg = 'The business hours could not be read from the database.';
      Object.assign(status, { ok: false, error: msg });
      log.error?.(`[hours] ${msg} (${err?.message})`);
      return;
    }
    try {
      const byId = new Map(schedules.map((s) => [Number(s.id), s]));
      const timelines = new Map();     // one timeline per schedule per run
      const nowMs = now();
      const wanted = new Set();
      let firstErr = null;
      let written = 0;
      for (const r of links) {
        const schedule = byId.get(Number(r.schedule_id));
        if (!schedule) continue;
        const name = queueFileName(r.queue);
        wanted.add(name);
        try {
          if (!timelines.has(schedule.id)) timelines.set(schedule.id, buildTimeline(schedule, nowMs));
          const text = renderQueueFile({ queueName: r.queue, schedule, hours: r, nowMs, log, timeline: timelines.get(schedule.id) });
          await writeAtomic(dir, name, text);
          written += 1;
          await new Promise((resolve) => setImmediate(resolve));   // let requests run between files
        } catch (err) {
          log.error?.(`[hours] could not write the hours file for queue ${r.queue}: ${err.message}`);
          firstErr ??= err;
        }
      }
      // Remove hours files of queues that no longer have a schedule (only *.hrs files).
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isFile() || !ent.name.endsWith('.hrs') || wanted.has(ent.name)) continue;
        try { await fsp.unlink(path.join(dir, ent.name)); } catch (err) {
          log.error?.(`[hours] could not remove ${ent.name}: ${err.message}`);
          firstErr ??= err;
        }
      }
      // M4c: one file per schedule in <dir>/schedules/ (for fs-enrs); stale ones removed.
      try {
        await writeScheduleFiles(dir, schedules, timelines, nowMs);
      } catch (err) {
        log.error?.(`[hours] could not write the schedule hours files: ${err.message}`);
        firstErr ??= err;
      }
      if (firstErr) throw firstErr;
      Object.assign(status, { ok: true, last_written_at: new Date(nowMs).toISOString(), files: written, error: null });
    } catch (err) {
      const msg = plainError(err, dir);
      Object.assign(status, { ok: false, error: msg });
      log.error?.(`[hours] ${msg}`);
    }
  }

  /** Write <dir>/schedules/<id>.hrs for every schedule; remove *.hrs of schedules that are gone. */
  async function writeScheduleFiles(dir, schedules, timelines, nowMs) {
    const sdir = path.join(dir, SCHEDULES_SUBDIR);
    // Not recursive: a missing hours folder stays a plain "does not exist" error.
    try { await fsp.mkdir(sdir, { mode: 0o755 }); } catch (err) { if (err.code !== 'EEXIST') throw err; }
    const wanted = new Set();
    let firstErr = null;
    for (const schedule of schedules) {
      const id = Number(schedule.id);
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      const name = scheduleFileName(id);
      wanted.add(name);
      try {
        if (!timelines.has(schedule.id)) timelines.set(schedule.id, buildTimeline(schedule, nowMs));
        const text = renderQueueFile({ queueName: `schedule:${id}`, schedule, hours: { closed_action: 'message' },
          nowMs, log, timeline: timelines.get(schedule.id) });
        await writeAtomic(sdir, name, text);
        await new Promise((resolve) => setImmediate(resolve));   // let requests run between files
      } catch (err) {
        log.error?.(`[hours] could not write the hours file for schedule ${id}: ${err.message}`);
        firstErr ??= err;
      }
    }
    const entries = await fsp.readdir(sdir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.hrs') || wanted.has(ent.name)) continue;
      try { await fsp.unlink(path.join(sdir, ent.name)); } catch (err) {
        log.error?.(`[hours] could not remove ${SCHEDULES_SUBDIR}/${ent.name}: ${err.message}`);
        firstErr ??= err;
      }
    }
    if (firstErr) throw firstErr;
  }

  /** Write all files now. One run at a time; calls during a run coalesce into one more run. */
  function writeAll() {
    if (running) { again = true; return running; }
    running = (async () => {
      do { again = false; await runOnce(); } while (again);
    })().finally(() => { running = null; });
    return running;
  }

  /** Debounced rewrite after a change. Never throws; a no-op while the writer is off. */
  function requestRefresh() {
    try {
      if (!getDir()) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        writeAll().catch((err) => log.error?.(`[hours] refresh failed: ${err?.message}`));
      }, debounceMs);
      timer.unref?.();
    } catch (err) {
      log.error?.(`[hours] refresh could not be scheduled: ${err?.message}`);
    }
  }

  /** At server start: write once, then every hour. Nothing at all while off. */
  function start() {
    const dir = getDir();
    status.enabled = Boolean(dir);
    if (!dir) {
      log.log?.('[hours] CC_HOURS_DIR not set — queue calls do not follow business hours');
      return;
    }
    log.log?.(`[hours] writing queue hours files to ${dir}`);
    writeAll().catch(() => {});
    if (!interval) {
      interval = setInterval(() => { writeAll().catch(() => {}); }, REFRESH_EVERY_MS);
      interval.unref?.();
    }
  }

  function stop() {
    if (timer) clearTimeout(timer);
    if (interval) clearInterval(interval);
    timer = null; interval = null;
  }

  function getStatus() {
    status.enabled = Boolean(getDir());
    return { ...status };
  }

  return { writeAll, requestRefresh, start, stop, getStatus };
}

// ── Default writer (CC_HOURS_DIR + database) ────────────────────────────────
const writer = createHoursWriter();
export const writeAll = () => writer.writeAll();
export const requestRefresh = () => writer.requestRefresh();
export const startHoursWriter = () => writer.start();
export const stopHoursWriter = () => writer.stop();
export const getHoursStatus = () => writer.getStatus();
