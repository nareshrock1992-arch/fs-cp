import { query } from '../db/pool.js';
import { effectiveTimeZone, evaluate, loadSchedule, withTransaction } from '../services/scheduleService.js';

// ─────────────────────────────────────────────────────────────────────────────
// M4c — internal API for fs-enrs (business hours in IVRs and ENS campaigns).
// Mounted at /internal/v1 behind middleware/internalKey.js (X-Internal-Key), NOT
// under the /api staff login.
//   GET /internal/v1/schedules                → { schedules: [{ id, name, time_zone }] } (by name)
//   GET /internal/v1/schedules/:id/status     → { id, state: open|closed|holiday, next_change }
//   PUT /internal/v1/schedule-usage/:app      → replaces all usage rows of that app (app = 'enrs')
//       body { items: [{ schedule_id, kind: 'ivr'|'ens', ref_id, ref_name }] } → { ok, count, ignored }
// Read-only for schedules; the only write is the app's own usage list.
// ─────────────────────────────────────────────────────────────────────────────

export const USAGE_APPS = ['enrs'];
export const USAGE_KINDS = ['ivr', 'ens'];
export const MAX_USAGE_ITEMS = 10_000;
const REF_ID_MAX = 64;
const REF_NAME_MAX = 128;

function parseId(v) {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 && String(v).trim() !== '' ? n : null;
}

/** GET /internal/v1/schedules */
export async function listSchedules(_req, res) {
  const { rows } = await query(`SELECT id, name, timezone FROM schedules ORDER BY lower(name), id`);
  res.set?.('Cache-Control', 'no-store');
  res.json({ schedules: rows.map((r) => ({ id: Number(r.id), name: r.name, time_zone: effectiveTimeZone(r.timezone) })) });
}

/** open | closed | holiday from evaluate() (special-hours days count as open while open). */
export function stateOf(e) {
  if (e.open) return 'open';
  return e.reason === 'holiday' ? 'holiday' : 'closed';
}

/** GET /internal/v1/schedules/:id/status */
export async function scheduleStatus(req, res) {
  const id = parseId(req.params.id);
  const s = id && await loadSchedule(id);
  if (!s) return res.status(404).json({ error: 'SCHEDULE_NOT_FOUND' });
  const e = evaluate(s, Date.now());
  res.set?.('Cache-Control', 'no-store');
  res.json({ id: s.id, state: stateOf(e), next_change: e.next_change_at ?? null });
}

/**
 * Validates the usage body (schema: { items: [{ schedule_id: int>0, kind: 'ivr'|'ens',
 * ref_id: string 1–64 | int ≥ 0, ref_name: string 1–128 }] }, max MAX_USAGE_ITEMS).
 * → { value: items (deduplicated), errors }.
 */
export function validateUsage(body) {
  const errors = [];
  const items = body && typeof body === 'object' && !Array.isArray(body) ? body.items : undefined;
  if (!Array.isArray(items)) return { errors: ['items must be a list'] };
  if (items.length > MAX_USAGE_ITEMS) return { errors: [`items can have at most ${MAX_USAGE_ITEMS} entries`] };
  const out = new Map();
  items.forEach((it, i) => {
    if (errors.length >= 10) return;
    if (!it || typeof it !== 'object' || Array.isArray(it)) { errors.push(`items[${i}] must be an object`); return; }
    const sid = typeof it.schedule_id === 'number' ? it.schedule_id : NaN;
    if (!Number.isSafeInteger(sid) || sid <= 0) errors.push(`items[${i}].schedule_id must be a positive integer`);
    if (!USAGE_KINDS.includes(it.kind)) errors.push(`items[${i}].kind must be one of ${USAGE_KINDS.join(', ')}`);
    let refId = null;
    if (typeof it.ref_id === 'number' && Number.isSafeInteger(it.ref_id) && it.ref_id >= 0) refId = String(it.ref_id);
    else if (typeof it.ref_id === 'string' && it.ref_id.trim() && it.ref_id.trim().length <= REF_ID_MAX) refId = it.ref_id.trim();
    if (refId == null) errors.push(`items[${i}].ref_id must be a non-empty string (max ${REF_ID_MAX}) or an integer`);
    const refName = typeof it.ref_name === 'string' ? it.ref_name.replace(/[\r\n\t]+/g, ' ').trim() : '';
    if (!refName || refName.length > REF_NAME_MAX) errors.push(`items[${i}].ref_name must be a non-empty string (max ${REF_NAME_MAX})`);
    if (errors.length) return;
    out.set(`${it.kind}\u0000${refId}\u0000${sid}`, { schedule_id: sid, kind: it.kind, ref_id: refId, ref_name: refName });
  });
  return errors.length ? { errors } : { value: [...out.values()], errors };
}

/** PUT /internal/v1/schedule-usage/:app — the app's full list replaces its old rows in one transaction. */
export async function replaceUsage(req, res) {
  const app = String(req.params.app ?? '');
  if (!USAGE_APPS.includes(app)) return res.status(400).json({ error: 'UNKNOWN_APP' });
  const { value, errors } = validateUsage(req.body);
  if (errors.length) return res.status(400).json({ error: 'INVALID_BODY', details: errors });

  const count = await withTransaction(async (client) => {
    // One replace per app at a time (two overlapping PUTs would otherwise collide on the key).
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`schedule_usage:${app}`]);
    await client.query(`DELETE FROM schedule_usage WHERE app = $1`, [app]);
    if (!value.length) return 0;
    // Items naming a schedule that no longer exists are skipped (that IVR takes "Can't check").
    const r = await client.query(
      `INSERT INTO schedule_usage (app, kind, ref_id, ref_name, schedule_id)
       SELECT $1, u.kind, u.ref_id, u.ref_name, u.schedule_id
         FROM unnest($2::text[], $3::text[], $4::text[], $5::int[]) AS u(kind, ref_id, ref_name, schedule_id)
         JOIN schedules s ON s.id = u.schedule_id
       ON CONFLICT (app, kind, ref_id, schedule_id) DO UPDATE SET ref_name = EXCLUDED.ref_name, updated_at = now()
       RETURNING schedule_id`,
      [app, value.map((v) => v.kind), value.map((v) => v.ref_id), value.map((v) => v.ref_name), value.map((v) => v.schedule_id)]);
    return r.rowCount ?? r.rows?.length ?? 0;
  });
  const ignored = value.length - count;
  console.log(`[internal] schedule usage of ${app} replaced: ${count} item(s)${ignored ? `, ${ignored} for unknown schedules ignored` : ''}`);
  res.json({ ok: true, count, ignored });
}
