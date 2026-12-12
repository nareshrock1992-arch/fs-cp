/**
 * callTags.js — "call reasons": read cx_tag_* channel variables from an ESL event
 * and store them in call_tags. Pure parsing is separate from the DB write so both
 * are unit-tested. Nothing here ever throws into the ESL handler.
 *
 * Headers (FreeSWITCH prefixes channel variables with "variable_"):
 *   variable_cx_tag_<K>      label      (required, 1-64 chars)
 *   variable_cx_digit_<K>    raw digit  (optional, 4 chars max)
 *   variable_cx_tagname_<K>  category   (optional, 40 chars max)
 *   variable_cx_tagmenu_<K>  menu name  (optional, 128 chars max)
 * K must match ^[a-z0-9_]{1,32}$.
 */
import { query } from '../db/pool.js';

export const TAG_KEY_RE = /^[a-z0-9_]{1,32}$/;
const PREFIX = 'variable_cx_tag_';
const CTRL   = /[\u0000-\u001f\u007f]/g;

const clean = (v, max) => {
  if (v === undefined || v === null) return null;
  const s = String(v).replace(CTRL, ' ').trim();
  return s ? s.slice(0, max) : null;
};

/** Event headers as a plain object (supports modesl events and plain objects). */
function headerMap(evt) {
  if (!evt) return {};
  if (Array.isArray(evt.headers)) {
    const m = {};
    for (const h of evt.headers) if (h && typeof h.name === 'string') m[h.name] = h.value;
    return m;
  }
  if (evt.headers && typeof evt.headers === 'object') return evt.headers;
  if (typeof evt === 'object' && !evt.getHeader) return evt;
  return {};
}

/**
 * @returns {Array<{key,category,value,digit,menuName}>} one entry per valid key.
 */
export function parseCallTags(evt) {
  try {
    const h = headerMap(evt);
    const out = [];
    for (const name of Object.keys(h)) {
      if (!name.startsWith(PREFIX)) continue;
      const key = name.slice(PREFIX.length);
      if (!TAG_KEY_RE.test(key)) continue;
      const value = clean(h[name], 64);
      if (!value) continue;
      out.push({
        key,
        value,
        digit:    clean(h[`variable_cx_digit_${key}`], 4),
        category: clean(h[`variable_cx_tagname_${key}`], 40),
        menuName: clean(h[`variable_cx_tagmenu_${key}`], 128),
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Upsert the tags for one call. Last choice wins. Returns number of rows written. */
export async function saveCallTags(callUuid, tags) {
  if (!callUuid || !tags || tags.length === 0) return 0;
  let n = 0;
  for (const t of tags) {
    try {
      await query(
        `INSERT INTO call_tags (call_uuid, category_key, category, value, digit, menu_name)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (call_uuid, category_key) DO UPDATE SET
           category  = EXCLUDED.category,
           value     = EXCLUDED.value,
           digit     = EXCLUDED.digit,
           menu_name = EXCLUDED.menu_name`,
        [callUuid, t.key, t.category, t.value, t.digit, t.menuName]
      );
      n++;
    } catch (err) {
      console.error('[esl] call_tags upsert:', err.message);
    }
  }
  return n;
}

/**
 * Capture the tags of a caller channel onto its calls row. The row is found the same
 * way the hangup handler does: calls.vdn = channel Unique-ID (fallback call_uuid).
 * `callUuid` may be passed when already known (member-queue-start).
 */
export async function captureCallTags(evt, chanUuid, callUuid = null) {
  try {
    const tags = parseCallTags(evt);
    if (tags.length === 0) return 0;
    let target = callUuid;
    if (!target && chanUuid) {
      const { rows } = await query(
        `SELECT call_uuid FROM calls WHERE vdn = $1 OR call_uuid = $1
         ORDER BY (vdn = $1) DESC, start_time DESC LIMIT 1`,
        [chanUuid]
      );
      target = rows[0]?.call_uuid;
    }
    return await saveCallTags(target, tags);
  } catch (err) {
    console.error('[esl] captureCallTags:', err.message);
    return 0;
  }
}
