import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { query } from '../db/pool.js';
import { config } from '../config/index.js';
import { cleanText, ttsFileName, ttsTextError } from './ttsService.js';

// ─────────────────────────────────────────────────────────────────────────────
// Queue overflow: what happens when the queue lets a caller go.
//
// mod_callcenter ends the `callcenter` application with cc_cancel_reason =
//   NO_AGENT_TIMEOUT  no agent was logged in for max-wait-time-with-no-agent seconds
//   TIMEOUT           the caller waited max-wait-time seconds (nobody answered)
// and the dialplan then carries on with the next action. Each queue's overflow
// rule is written as a small text file <CC_HOURS_DIR>/overflow/<queue>.ovf, and
// freeswitch/scripts/cc_overflow.lua, placed right after the callcenter line,
// reads it:
//
//   <action application="callcenter" data="support@default"/>
//   <action application="lua"        data="cc_overflow.lua support@default"/>
//
// File format (key=value per line, the Lua parser must match):
//   version=1
//   queue=<queue name>
//   retries=<0..10>                  back into the same queue this many times
//   skip_retries_no_agent=1|0        no retries when nobody is logged in
//   announce=<sound file or empty>   played before each retry (tts_*.wav = typed text, see ttsService.js)
//   final_action=hangup|voicemail|transfer|queue|callback
//   final_target=<box / extension or number / queue name / empty>
//   final_context=<dialplan context for transfer, empty = default>
//   final_message=<sound file or empty>   played before the final step
//   end=1                            truncation guard
//
// No file (queue without a rule, or the rule is off) → the script does nothing
// and the dialplan continues exactly as before.
// ─────────────────────────────────────────────────────────────────────────────

export const FILE_VERSION = 1;
export const OVERFLOW_SUBDIR = 'overflow';
export const FINAL_ACTIONS = ['hangup', 'voicemail', 'transfer', 'queue', 'callback'];
export const MAX_RETRIES = 10;
export const DEBOUNCE_MS = 1000;
export const SOUND_FILE_RE = /^[A-Za-z0-9_-]+\.(wav|mp3)$/;
const TRANSFER_RE = /^[A-Za-z0-9_.@+*#-]{1,64}$/;
const VOICEMAIL_RE = /^[A-Za-z0-9_.@+-]{1,64}$/;
const CONTEXT_RE = /^[A-Za-z0-9_.-]{1,64}$/;

export const DEFAULT_OVERFLOW = Object.freeze({
  enabled: false,
  announce_message: null,
  announce_text: null,
  retries: 0,
  skip_retries_no_agent: true,
  final_action: 'hangup',
  final_target: null,
  final_context: null,
  final_message: null,
  final_text: null,
});

/** A row (or nothing) → the API shape. */
export function overflowFromRow(row) {
  if (!row) return { ...DEFAULT_OVERFLOW };
  return {
    enabled: Boolean(row.enabled),
    announce_message: row.announce_message || null,
    announce_text: row.announce_text || null,
    retries: Number(row.retries ?? 0),
    skip_retries_no_agent: row.skip_retries_no_agent !== false,
    final_action: FINAL_ACTIONS.includes(row.final_action) ? row.final_action : 'hangup',
    final_target: row.final_target || null,
    final_context: row.final_context || null,
    final_message: row.final_message || null,
    final_text: row.final_text || null,
  };
}

const text = (v) => (v === undefined || v === null ? '' : String(v).trim());

/**
 * Validate an admin update (missing keys keep `current`). The queue target is
 * checked against the database by the controller.
 * @returns {{ value?: object, errors: string[] }}
 */
export function validateOverflow(body, current = DEFAULT_OVERFLOW, selfName = null) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const v = { ...current };
  const errors = [];

  if (b.enabled !== undefined) {
    if (typeof b.enabled !== 'boolean') errors.push('enabled must be true or false');
    else v.enabled = b.enabled;
  }
  if (b.skip_retries_no_agent !== undefined) {
    if (typeof b.skip_retries_no_agent !== 'boolean') errors.push('skip_retries_no_agent must be true or false');
    else v.skip_retries_no_agent = b.skip_retries_no_agent;
  }
  if (b.retries !== undefined) {
    const n = Number(b.retries);
    if (b.retries === null || b.retries === '' || !Number.isInteger(n) || n < 0 || n > MAX_RETRIES) {
      errors.push(`Retries must be a whole number from 0 to ${MAX_RETRIES}`);
    } else v.retries = n;
  }
  for (const k of ['announce_message', 'final_message']) {
    if (b[k] === undefined) continue;
    const s = text(b[k]);
    if (s && !SOUND_FILE_RE.test(s)) errors.push('Use a sound file name such as all_agents_busy.wav (letters, digits, - and _), or leave it empty');
    else v[k] = s || null;
  }
  for (const k of ['announce_text', 'final_text']) {
    if (b[k] === undefined) continue;
    const err = ttsTextError(b[k]);
    if (err) errors.push(err);
    else v[k] = cleanText(b[k]);
  }
  if (b.final_action !== undefined) {
    if (!FINAL_ACTIONS.includes(b.final_action)) errors.push(`final_action must be one of: ${FINAL_ACTIONS.join(', ')}`);
    else v.final_action = b.final_action;
  }
  if (b.final_target !== undefined) v.final_target = text(b.final_target) || null;
  if (b.final_context !== undefined) v.final_context = text(b.final_context) || null;

  // Details that do not apply to the chosen step are dropped.
  const t = v.final_target;
  switch (v.final_action) {
    case 'voicemail':
      if (!t) errors.push('Enter the voicemail box callers leave a message in');
      else if (!VOICEMAIL_RE.test(t)) errors.push('The voicemail box can have letters, digits and . _ - + @ only');
      v.final_context = null;
      break;
    case 'transfer':
      if (!t) errors.push('Enter the extension, IVR or number callers are sent to');
      else if (!TRANSFER_RE.test(t)) errors.push('The transfer destination can have letters, digits and . _ - + * # @ only');
      if (v.final_context && !CONTEXT_RE.test(v.final_context)) errors.push('The dialplan context can have letters, digits and . _ - only');
      break;
    case 'queue':
      if (!t) errors.push('Choose the queue callers go to');
      else if (selfName && t === selfName) errors.push('Choose a different queue than this one');
      v.final_context = null;
      break;
    default:
      v.final_target = null; v.final_context = null;
  }
  return errors.length ? { errors } : { value: v, errors };
}

/** File name for a queue's overflow file (same character rule as the hours files and the Lua). */
export function overflowFileName(queue) {
  // Byte-wise over UTF-8, like cc_overflow.lua's string.gsub (and queueFileName for .hrs).
  let s = '';
  for (const b of Buffer.from(String(queue ?? ''), 'utf8')) {
    const c = String.fromCharCode(b);
    s += /[A-Za-z0-9_.@-]/.test(c) ? c : '_';
  }
  return `${s}.ovf`;
}

const oneLine = (v) => String(v ?? '').replace(/[\r\n]/g, '_');

/** Typed text (made into a wav by Piper) wins over a recorded file name. */
const soundOf = (text, file, nameOf) => (text ? nameOf(text) : file || '');

/** Text of one overflow file. `ttsName` maps typed text to its wav file name. */
export function renderOverflowFile(queueName, o, ttsName = ttsFileName) {
  return `${[
    `version=${FILE_VERSION}`,
    `queue=${oneLine(queueName)}`,
    `retries=${Number(o.retries) || 0}`,
    `skip_retries_no_agent=${o.skip_retries_no_agent === false ? 0 : 1}`,
    `announce=${oneLine(soundOf(o.announce_text, o.announce_message, ttsName))}`,
    `final_action=${oneLine(o.final_action || 'hangup')}`,
    `final_target=${oneLine(o.final_target || '')}`,
    `final_context=${oneLine(o.final_context || '')}`,
    `final_message=${oneLine(soundOf(o.final_text, o.final_message, ttsName))}`,
    'end=1',
  ].join('\n')}\n`;
}

// ── Writer ───────────────────────────────────────────────────────────────────

async function writeAtomic(dir, name, body) {
  const final = path.join(dir, name);
  const tmp = path.join(dir, `.${name}.${process.pid}.${Date.now()}.tmp`);
  try {
    await fsp.writeFile(tmp, body, { encoding: 'utf8', mode: 0o644 });
    await fsp.chmod(tmp, 0o644);
    await fsp.rename(tmp, final);
  } catch (err) {
    await fsp.unlink(tmp).catch(() => {});
    throw err;
  }
}

async function loadEnabledRules() {
  const { rows } = await query(
    `SELECT q.name AS queue, o.* FROM queue_overflow o JOIN queues q ON q.id = o.queue_id
      WHERE o.enabled = true AND q.active = true ORDER BY q.name`);
  return rows;
}

/** A writer bound to a folder (tests pass their own). Folder = CC_HOURS_DIR/overflow. */
export function createOverflowWriter({
  getDir = () => config.hours?.dir,
  loadRules = loadEnabledRules,
  log = console,
  debounceMs = DEBOUNCE_MS,
} = {}) {
  const status = { enabled: Boolean(getDir()), ok: false, last_written_at: null, files: 0, error: null };
  let running = null; let again = false; let timer = null;

  async function runOnce() {
    const base = getDir();
    status.enabled = Boolean(base);
    if (!base) return;
    try {
      const rules = await loadRules();
      const dir = path.join(base, OVERFLOW_SUBDIR);
      try { await fsp.mkdir(dir, { mode: 0o755 }); } catch (err) { if (err.code !== 'EEXIST') throw err; }
      const wanted = new Set();
      for (const r of rules) {
        const name = overflowFileName(r.queue);
        wanted.add(name);
        await writeAtomic(dir, name, renderOverflowFile(r.queue, overflowFromRow(r)));
      }
      for (const ent of await fsp.readdir(dir, { withFileTypes: true })) {
        if (ent.isFile() && ent.name.endsWith('.ovf') && !wanted.has(ent.name)) await fsp.unlink(path.join(dir, ent.name));
      }
      Object.assign(status, { ok: true, last_written_at: new Date().toISOString(), files: wanted.size, error: null });
    } catch (err) {
      const msg = `The queue overflow files could not be written (${String(err?.message || err).split('\n')[0].slice(0, 200)}).`;
      Object.assign(status, { ok: false, error: msg });
      log.error?.(`[overflow] ${msg}`);
    }
  }

  function writeAll() {
    if (running) { again = true; return running; }
    running = (async () => { do { again = false; await runOnce(); } while (again); })()
      .finally(() => { running = null; });
    return running;
  }

  function requestRefresh() {
    try {
      if (!getDir()) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; writeAll().catch(() => {}); }, debounceMs);
      timer.unref?.();
    } catch (err) { log.error?.(`[overflow] refresh could not be scheduled: ${err?.message}`); }
  }

  function getStatus() { status.enabled = Boolean(getDir()); return { ...status }; }

  return { writeAll, requestRefresh, getStatus };
}

const writer = createOverflowWriter();
export const writeOverflowFiles = () => writer.writeAll();
export const requestOverflowRefresh = () => writer.requestRefresh();
export const getOverflowStatus = () => writer.getStatus();

// ── Callback requests from cc_overflow.lua ───────────────────────────────────

export const OVERFLOW_EVENT_SUBCLASS = 'fscc::overflow';
export const CALLER_CALLBACK_NOTE = 'Asked for a callback: no agent answered in the queue.';

/**
 * The caller chose (or the queue's rule gave them) a callback: add it to the
 * portal's callback list for that queue, due at the next calling-hours time.
 * One open callback per number and queue: a second request is not added twice.
 * @returns {Promise<{ created: boolean, reason?: string, id?: number }>}
 */
export async function createCallerCallback({ queueName, number, name, callUuid }, { now = Date.now(), db = query } = {}) {
  // Loaded here: the ESL service imports this file, and its tests mock the config the callback rules need.
  const { loadSettings, nextCallableTime, normalizeNumber } = await import('./callbackService.js');
  const num = normalizeNumber(number);
  if (!num) return { created: false, reason: 'no_number' };
  const { rows: qrows } = await db(`SELECT id, name FROM queues WHERE name = $1`, [String(queueName ?? '')]);
  const queue = qrows[0];
  if (!queue) return { created: false, reason: 'unknown_queue' };
  const { rows: open } = await db(
    `SELECT id FROM callbacks WHERE queue_id = $1 AND number = $2 AND status = 'pending' LIMIT 1`, [queue.id, num]);
  if (open[0]) return { created: false, reason: 'already_open', id: Number(open[0].id) };

  const s = await loadSettings(queue.id);
  const due = nextCallableTime(now, s);
  const expires = due + s.expire_hours * 3_600_000;
  const contact = String(name ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 128) || null;
  const uuid = String(callUuid ?? '').slice(0, 64) || null;
  const { rows } = await db(
    `INSERT INTO callbacks (queue_id, queue_name, number, contact_name, note, owner_agent_id, asap,
                            due_at, next_attempt_at, expires_at, source, origin_call_uuid, created_by)
     VALUES ($1,$2,$3,$4,$5,NULL,true,$6,$6,$7,'caller',$8,'caller')
     RETURNING id`,
    [queue.id, queue.name, num, contact, CALLER_CALLBACK_NOTE, new Date(due), new Date(expires), uuid]);
  return { created: true, id: Number(rows[0].id) };
}

/** ESL CUSTOM fscc::overflow handler (FSCC-Action: callback). Never throws. Caller numbers are not logged. */
export async function handleOverflowEvent(evt, deps = {}) {
  try {
    if (evt.getHeader('Event-Subclass') !== OVERFLOW_EVENT_SUBCLASS) return null;
    if (evt.getHeader('FSCC-Action') !== 'callback') return null;
    const queueName = evt.getHeader('FSCC-Queue');
    const r = await createCallerCallback({
      queueName,
      number: evt.getHeader('FSCC-Caller-Number'),
      name: evt.getHeader('FSCC-Caller-Name'),
      callUuid: evt.getHeader('FSCC-Call-UUID') || evt.getHeader('Unique-ID'),
    }, deps);
    console.log(`[overflow] callback request for queue ${queueName}: ${r.created ? `added #${r.id}` : `not added (${r.reason})`}`);
    return r;
  } catch (err) {
    console.error('[overflow] callback request failed:', err.message);
    return null;
  }
}
