import crypto from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { config } from '../config/index.js';

// ─────────────────────────────────────────────────────────────────────────────
// Typed queue announcements → wav files, made by the Piper TTS service that
// fs-enrs already runs (POST <PIPER_URL>/synthesize, JSON { text, voice, sample_rate }
// → audio/wav).
//
// Files are made ahead of time, never during a call: after a queue or overflow
// change the portal works out every text it needs (busy announcement, final
// message, "you are caller number N" for N = 1..POSITION_MAX), makes the missing
// files one after another in the background and removes files no rule uses any more.
//
//   <CC_HOURS_DIR>/sounds/tts_<hash>.wav      hash = sha1(voice, sample rate, text)
//
// cc_overflow.lua and the position announcer look there first, then in
// <sounds_dir>/cc/ for recorded files. A text whose file is not made yet (Piper
// down or slow) is simply not played; calls go on as normal.
// ─────────────────────────────────────────────────────────────────────────────

export const SOUNDS_SUBDIR = 'sounds';
export const POSITION_MAX = 20;
export const TEXT_MAX = 300;
export const DEBOUNCE_MS = 1500;
// Letters (any language), digits, spaces and everyday punctuation; {n} for the position.
const TEXT_RE = /^[\p{L}\p{N}\s.,!?'’:;()\-{}&%+/]+$/u;

/** Plain-words check of a typed announcement; null when fine. */
export function ttsTextError(text, { position = false } = {}) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  if (t.length > TEXT_MAX) return `Announcement text can be at most ${TEXT_MAX} characters`;
  if (!TEXT_RE.test(t)) return 'Announcement text can have letters, digits, spaces and . , ! ? \' : ; ( ) - only';
  if (position && !t.includes('{n}')) return 'Put {n} where the caller\'s number goes, e.g. "You are caller number {n} in the queue."';
  if (!position && t.includes('{n}')) return '{n} only works in the position announcement';
  return null;
}

/** Whitespace tidied; empty → null. */
export const cleanText = (text) => (String(text ?? '').replace(/\s+/g, ' ').trim() || null);

/** File name for a text (same voice + rate + text → same file). */
export function ttsFileName(text, { voice = config.piper?.voice, sampleRate = config.piper?.sampleRate } = {}) {
  const h = crypto.createHash('sha1').update(`${voice}\n${sampleRate}\n${cleanText(text)}`).digest('hex').slice(0, 20);
  return `tts_${h}.wav`;
}

/** "You are caller number {n}" → the text for position n. */
export const positionText = (template, n) => cleanText(String(template).replace(/\{n\}/g, String(n)));

/** All texts the position template needs (1..POSITION_MAX). */
export const positionTexts = (template) => (cleanText(template)
  ? Array.from({ length: POSITION_MAX }, (_, i) => positionText(template, i + 1)) : []);

/** One synthesis call. Returns a Buffer (audio/wav). fetchImpl injectable for tests. */
export async function synthesize(text, {
  url = config.piper?.url, voice = config.piper?.voice, sampleRate = config.piper?.sampleRate,
  timeoutMs = config.piper?.timeoutMs ?? 30000, fetchImpl = globalThis.fetch,
} = {}) {
  if (!url) throw new Error('PIPER_URL is not set');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${url}/synthesize`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voice, sample_rate: sampleRate, channels: 1 }), signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`Piper answered HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') throw new Error('Piper did not return a wav file');
    return buf;
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`Piper took longer than ${Math.round(timeoutMs / 1000)} s`);
    throw err;
  } finally { clearTimeout(timer); }
}

/**
 * Keeps <dir>/sounds in step with the texts the queues use.
 * loadTexts() → string[] of every text in use (already expanded for positions).
 */
export function createTtsSync({
  getDir = () => config.hours?.dir,
  getUrl = () => config.piper?.url,
  loadTexts,
  synth = (text) => synthesize(text),
  fileName = (text) => ttsFileName(text),
  log = console,
  debounceMs = DEBOUNCE_MS,
} = {}) {
  const status = { enabled: false, ok: true, pending: 0, made: 0, error: null, last_run_at: null };
  let running = null; let again = false; let timer = null;

  async function runOnce() {
    const base = getDir();
    status.enabled = Boolean(base && getUrl());
    if (!status.enabled) return;
    const dir = path.join(base, SOUNDS_SUBDIR);
    try {
      try { await fsp.mkdir(dir, { mode: 0o755 }); } catch (err) { if (err.code !== 'EEXIST') throw err; }
      const texts = [...new Set((await loadTexts()).map(cleanText).filter(Boolean))];
      const wanted = new Map(texts.map((t) => [fileName(t), t]));
      const have = new Set((await fsp.readdir(dir)).filter((f) => /^tts_[0-9a-f]+\.wav$/.test(f)));
      const missing = [...wanted.keys()].filter((f) => !have.has(f));
      status.pending = missing.length; status.error = null;
      let firstErr = null;
      for (const f of missing) {
        try {
          const wav = await synth(wanted.get(f));
          const tmp = path.join(dir, `.${f}.${process.pid}.tmp`);
          await fsp.writeFile(tmp, wav, { mode: 0o644 });
          await fsp.rename(tmp, path.join(dir, f));
          status.made += 1;
        } catch (err) {
          firstErr ??= err;
          log.error?.(`[tts] could not make an announcement: ${err.message}`);
          if (/PIPER_URL|ECONNREFUSED|fetch failed|longer than/.test(err.message)) break;   // Piper is down: try again later
        }
        status.pending -= 1;
      }
      for (const f of have) if (!wanted.has(f)) await fsp.unlink(path.join(dir, f)).catch(() => {});
      Object.assign(status, { ok: !firstErr, error: firstErr ? `Some announcements could not be made yet (${firstErr.message}).` : null,
        last_run_at: new Date().toISOString() });
    } catch (err) {
      Object.assign(status, { ok: false, error: `Announcements could not be made (${err.message}).` });
      log.error?.(`[tts] ${status.error}`);
    }
  }

  function syncAll() {
    if (running) { again = true; return running; }
    running = (async () => { do { again = false; await runOnce(); } while (again); })()
      .finally(() => { running = null; });
    return running;
  }

  function requestSync() {
    if (!getDir() || !getUrl()) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; syncAll().catch(() => {}); }, debounceMs);
    timer.unref?.();
  }

  function getStatus() { status.enabled = Boolean(getDir() && getUrl()); return { ...status }; }

  return { syncAll, requestSync, getStatus };
}

/** Every announcement text in use, from the database. */
async function loadAllTexts() {
  const { query } = await import('../db/pool.js');
  const [o, q] = await Promise.all([
    query(`SELECT o.announce_text, o.final_text FROM queue_overflow o JOIN queues q ON q.id = o.queue_id
            WHERE o.enabled = true AND q.active = true`),
    query(`SELECT position_announce_text FROM queues
            WHERE active = true AND position_announce_enabled = true AND position_announce_text IS NOT NULL`),
  ]);
  return [
    ...o.rows.flatMap((r) => [r.announce_text, r.final_text]),
    ...q.rows.flatMap((r) => positionTexts(r.position_announce_text)),
  ].filter(Boolean);
}

const tts = createTtsSync({ loadTexts: loadAllTexts });
export const requestTtsSync = () => tts.requestSync();
export const syncTts = () => tts.syncAll();
export const getTtsStatus = () => tts.getStatus();
