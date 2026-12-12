import { query } from '../db/pool.js';
import { writeAudit, staffActor } from '../services/auditService.js';
import {
  DEFAULT_QUEUE_HOURS, evaluate, evaluateAtLocal, isValidDate, loadAllSchedules, loadSchedule, parseTime,
  scheduleOut, validateClosure, validateQueueHours, validateSchedule, withTransaction,
} from '../services/scheduleService.js';
import { getHoursStatus, requestRefresh } from '../services/hoursFileService.js';

// ─────────────────────────────────────────────────────────────────────────────
// Business hours and holidays (M4a) — staff API. Since 4b every successful write
// asks the hours-file writer to rewrite the phone system files (requestRefresh).
//   GET    /api/schedules                       staff (admin | supervisor)
//   GET    /api/schedules/phone-status          staff — is the phone system following the hours (4b)
//   GET    /api/schedules/queue-status          staff — Live Operations badge
//   GET    /api/schedules/:id                   staff
//   GET    /api/schedules/:id/check             staff — "Check a time"
//   POST   /api/schedules                       manage_business_hours (admins implicitly)
//   PUT    /api/schedules/:id                   manage_business_hours
//   DELETE /api/schedules/:id                   manage_business_hours (409 when a queue uses it;
//                                               M4c: 409 SCHEDULE_IN_USE when an fs-enrs IVR/campaign does)
//   POST|PUT|DELETE /api/schedules/:id/closures[/:cid]   manage_business_hours
//   GET    /api/queues/:queueName/hours         any staff user
//   PUT    /api/queues/:queueName/hours         admin (like callback-settings)
// Every write is recorded in the audit log.
// ─────────────────────────────────────────────────────────────────────────────

function parseId(v) {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

const bad = (res, errors) => res.status(400).json({ error: errors[0], errors });
const notFound = (res) => res.status(404).json({ error: 'Schedule not found' });
const DUPLICATE = 'A schedule with this name already exists';
const auditSchedule = (s) => s && ({ name: s.name, timezone: s.timezone, hours: s.hours.map(({ weekday, open, close }) => ({ weekday, open, close })) });
const auditClosure = (c) => c && ({ name: c.name, start_date: c.start_date, end_date: c.end_date, open: c.open, close: c.close });

/** GET /api/schedules */
export async function listSchedules(_req, res) {
  const now = Date.now();
  const list = await loadAllSchedules();
  res.set?.('Cache-Control', 'no-store');
  res.json(list.map((s) => {
    const { id, name, timezone, effective_timezone, now: state, used_by } = scheduleOut(s, now);
    return { id, name, timezone, effective_timezone, now: state, used_by };
  }));
}

/** GET /api/schedules/queue-status — only queues that follow a schedule. */
export async function queueStatus(_req, res) {
  const now = Date.now();
  const [list, links] = await Promise.all([
    loadAllSchedules(),
    query(`SELECT q.name AS queue, qs.schedule_id FROM queue_schedule qs JOIN queues q ON q.id = qs.queue_id ORDER BY q.name`),
  ]);
  const byId = new Map(list.map((s) => [s.id, s]));
  const memo = new Map();
  const out = [];
  for (const r of links.rows) {
    const s = byId.get(Number(r.schedule_id));
    if (!s) continue;
    if (!memo.has(s.id)) memo.set(s.id, evaluate(s, now));
    const e = memo.get(s.id);
    out.push({ queue: r.queue, schedule_id: s.id, schedule_name: s.name,
      open: e.open, reason: e.reason, closure_name: e.closure_name, next_change_at: e.next_change_at });
  }
  res.set?.('Cache-Control', 'no-store');
  res.json(out);
}

/** GET /api/schedules/:id */
export async function getSchedule(req, res) {
  const id = parseId(req.params.id);
  const s = id && await loadSchedule(id);
  if (!s) return notFound(res);
  res.json(scheduleOut(s));
}

/** GET /api/schedules/:id/check?date=YYYY-MM-DD&time=HH:MM */
export async function checkSchedule(req, res) {
  const id = parseId(req.params.id);
  const date = String(req.query?.date ?? '');
  const time = String(req.query?.time ?? '');
  if (!isValidDate(date)) return bad(res, ['Pick a date like 2026-12-25']);
  if (parseTime(time) == null) return bad(res, ['Pick a time like 09:30']);
  const s = id && await loadSchedule(id);
  if (!s) return notFound(res);
  const { open, reason, closure_name, next_change_at, timezone } = evaluateAtLocal(s, date, time);
  res.json({ open, reason, closure_name, next_change_at, timezone });
}

async function insertHours(client, scheduleId, hours) {
  for (const h of hours) {
    await client.query(`INSERT INTO schedule_hours (schedule_id, weekday, open_time, close_time) VALUES ($1,$2,$3,$4)`,
      [scheduleId, h.weekday, h.open, h.close]);
  }
}

/** POST /api/schedules */
export async function createSchedule(req, res) {
  const { value, errors } = validateSchedule(req.body);
  if (errors.length) return bad(res, errors);
  const actor = staffActor(req);
  let id;
  try {
    id = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `INSERT INTO schedules (name, timezone, created_by, updated_by) VALUES ($1,$2,$3,$3) RETURNING id`,
        [value.name, value.timezone, actor.actor]);
      await insertHours(client, rows[0].id, value.hours);
      return Number(rows[0].id);
    });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: DUPLICATE });
    throw err;
  }
  const s = await loadSchedule(id);
  await writeAudit({ ...actor, action: 'SCHEDULE_CREATED', entityType: 'schedule', entityId: id,
    oldValue: null, newValue: auditSchedule(s) });
  requestRefresh();
  res.status(201).json(scheduleOut(s));
}

/** PUT /api/schedules/:id — replaces name, time zone and all weekly hours in one transaction. */
export async function updateSchedule(req, res) {
  const id = parseId(req.params.id);
  if (!id) return notFound(res);
  const { value, errors } = validateSchedule(req.body);
  if (errors.length) return bad(res, errors);
  const actor = staffActor(req);
  let before;
  try {
    before = await withTransaction(async (client) => {
      const lock = await client.query(`SELECT id FROM schedules WHERE id = $1 FOR UPDATE`, [id]);
      if (!lock.rows[0]) return null;
      const old = await loadSchedule(id, (sql, p) => client.query(sql, p));
      await client.query(`UPDATE schedules SET name = $2, timezone = $3, updated_by = $4 WHERE id = $1`,
        [id, value.name, value.timezone, actor.actor]);
      await client.query(`DELETE FROM schedule_hours WHERE schedule_id = $1`, [id]);
      await insertHours(client, id, value.hours);
      return old;
    });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: DUPLICATE });
    throw err;
  }
  if (!before) return notFound(res);
  const s = await loadSchedule(id);
  await writeAudit({ ...actor, action: 'SCHEDULE_UPDATED', entityType: 'schedule', entityId: id,
    oldValue: auditSchedule(before), newValue: auditSchedule(s) });
  requestRefresh();
  res.json(scheduleOut(s));
}

/** DELETE /api/schedules/:id — refused (409) while any queue uses it. */
export async function deleteSchedule(req, res) {
  const id = parseId(req.params.id);
  const s = id && await loadSchedule(id);
  if (!s) return notFound(res);
  const inUse = (used_by) => res.status(409).json({
    error: `This schedule is used by ${used_by.queues.length === 1 ? 'a queue' : 'queues'} (${used_by.queues.join(', ')}). Choose another schedule for ${used_by.queues.length === 1 ? 'it' : 'them'} first.`,
    used_by,
  });
  if (s.used_by.queues.length) return inUse(s.used_by);
  // M4c: IVRs / ENS campaigns in fs-enrs that use it (reported by fs-enrs, schedule_usage).
  const usage = await query(
    `SELECT app, kind, ref_name FROM schedule_usage WHERE schedule_id = $1 ORDER BY app, kind, lower(ref_name), ref_name`, [id]);
  if (usage.rows.length) {
    return res.status(409).json({ error: 'SCHEDULE_IN_USE',
      used_by: usage.rows.map((r) => ({ app: r.app, kind: r.kind, ref_name: r.ref_name })) });
  }
  try {
    await query(`DELETE FROM schedules WHERE id = $1`, [id]);
  } catch (err) {
    // A queue picked it in the meantime: ON DELETE RESTRICT raises 23001 (23503 for NO ACTION).
    if (err.code === '23001' || err.code === '23503') {
      const again = await loadSchedule(id);
      return inUse(again?.used_by ?? { queues: [] });
    }
    throw err;
  }
  await writeAudit({ ...staffActor(req), action: 'SCHEDULE_DELETED', entityType: 'schedule', entityId: id,
    oldValue: { ...auditSchedule(s), closures: s.closures.map(auditClosure) }, newValue: null });
  requestRefresh();
  res.status(204).end();
}

// ── Holidays and closures ────────────────────────────────────────────────────

/** The schedule's name, or null when it does not exist (the name goes into the Activity Log). */
async function scheduleNameOf(id) {
  const { rows } = await query(`SELECT id, name FROM schedules WHERE id = $1`, [id]);
  return rows[0] ? rows[0].name : null;
}

const CLOSURE_COLS = `id, name, to_char(start_date, 'YYYY-MM-DD') AS start_date, to_char(end_date, 'YYYY-MM-DD') AS end_date,
                      open_time::text AS open_time, close_time::text AS close_time`;
const closureRow = (r) => ({ id: Number(r.id), name: r.name, start_date: r.start_date, end_date: r.end_date,
  open: r.open_time ? r.open_time.slice(0, 5) : null, close: r.close_time ? r.close_time.slice(0, 5) : null });

/** POST /api/schedules/:id/closures */
export async function createClosure(req, res) {
  const id = parseId(req.params.id);
  const scheduleName = id ? await scheduleNameOf(id) : null;
  if (!scheduleName) return notFound(res);
  const { value, errors } = validateClosure(req.body);
  if (errors.length) return bad(res, errors);
  const actor = staffActor(req);
  const { rows } = await query(
    `INSERT INTO schedule_closures (schedule_id, name, start_date, end_date, open_time, close_time, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$7) RETURNING ${CLOSURE_COLS}`,
    [id, value.name, value.start_date, value.end_date, value.open, value.close, actor.actor]);
  const c = closureRow(rows[0]);
  await writeAudit({ ...actor, action: 'SCHEDULE_CLOSURE_CREATED', entityType: 'schedule_closure', entityId: c.id,
    oldValue: null, newValue: { schedule_id: id, schedule_name: scheduleName, ...auditClosure(c) } });
  requestRefresh();
  res.status(201).json(c);
}

/** PUT /api/schedules/:id/closures/:cid */
export async function updateClosure(req, res) {
  const id = parseId(req.params.id);
  const cid = parseId(req.params.cid);
  if (!id || !cid) return res.status(404).json({ error: 'Holiday or closure not found' });
  const { value, errors } = validateClosure(req.body);
  if (errors.length) return bad(res, errors);
  const actor = staffActor(req);
  const old = await query(`SELECT ${CLOSURE_COLS} FROM schedule_closures WHERE id = $1 AND schedule_id = $2`, [cid, id]);
  if (!old.rows[0]) return res.status(404).json({ error: 'Holiday or closure not found' });
  const { rows } = await query(
    `UPDATE schedule_closures SET name = $3, start_date = $4, end_date = $5, open_time = $6, close_time = $7, updated_by = $8
      WHERE id = $1 AND schedule_id = $2 RETURNING ${CLOSURE_COLS}`,
    [cid, id, value.name, value.start_date, value.end_date, value.open, value.close, actor.actor]);
  if (!rows[0]) return res.status(404).json({ error: 'Holiday or closure not found' });
  const c = closureRow(rows[0]);
  const scheduleName = await scheduleNameOf(id);
  await writeAudit({ ...actor, action: 'SCHEDULE_CLOSURE_UPDATED', entityType: 'schedule_closure', entityId: cid,
    oldValue: { schedule_id: id, schedule_name: scheduleName, ...auditClosure(closureRow(old.rows[0])) },
    newValue: { schedule_id: id, schedule_name: scheduleName, ...auditClosure(c) } });
  requestRefresh();
  res.json(c);
}

/** DELETE /api/schedules/:id/closures/:cid */
export async function deleteClosure(req, res) {
  const id = parseId(req.params.id);
  const cid = parseId(req.params.cid);
  if (!id || !cid) return res.status(404).json({ error: 'Holiday or closure not found' });
  const { rows } = await query(
    `DELETE FROM schedule_closures WHERE id = $1 AND schedule_id = $2 RETURNING ${CLOSURE_COLS}`, [cid, id]);
  if (!rows[0]) return res.status(404).json({ error: 'Holiday or closure not found' });
  const scheduleName = await scheduleNameOf(id);
  await writeAudit({ ...staffActor(req), action: 'SCHEDULE_CLOSURE_DELETED', entityType: 'schedule_closure', entityId: cid,
    oldValue: { schedule_id: id, schedule_name: scheduleName, ...auditClosure(closureRow(rows[0])) }, newValue: null });
  requestRefresh();
  res.status(204).end();
}

// ── Queue opening hours ──────────────────────────────────────────────────────

async function findQueue(name) {
  const { rows } = await query(`SELECT id, name FROM queues WHERE name = $1`, [name]);
  return rows[0] || null;
}

async function queueHours(queueId) {
  const { rows } = await query(
    `SELECT qs.schedule_id, s.name AS schedule_name, qs.closed_action, qs.closed_target, qs.closed_message
       FROM queue_schedule qs JOIN schedules s ON s.id = qs.schedule_id WHERE qs.queue_id = $1`, [queueId]);
  const r = rows[0];
  if (!r) return { ...DEFAULT_QUEUE_HOURS };
  return { schedule_id: Number(r.schedule_id), schedule_name: r.schedule_name, closed_action: r.closed_action,
    closed_target: r.closed_target ?? null, closed_message: r.closed_message ?? null };
}

/** GET /api/queues/:queueName/hours */
export async function getQueueHours(req, res) {
  const q = await findQueue(req.params.queueName);
  if (!q) return res.status(404).json({ error: 'Queue not found' });
  res.json(await queueHours(q.id));
}

/** PUT /api/queues/:queueName/hours (admin). schedule_id null = always open (row removed). */
export async function putQueueHours(req, res) {
  const q = await findQueue(req.params.queueName);
  if (!q) return res.status(404).json({ error: 'Queue not found' });
  const { value, errors } = validateQueueHours(req.body, q.name);
  if (errors.length) return bad(res, errors);
  const actor = staffActor(req);
  const before = await queueHours(q.id);

  if (value.schedule_id == null) {
    await query(`DELETE FROM queue_schedule WHERE queue_id = $1`, [q.id]);
    if (before.schedule_id != null) {
      await writeAudit({ ...actor, action: 'QUEUE_HOURS_REMOVED', entityType: 'queue_hours', entityId: q.name,
        oldValue: before, newValue: { schedule_id: null } });
    }
    requestRefresh();
    return res.json({ ...DEFAULT_QUEUE_HOURS });
  }

  const s = await query(`SELECT id, name FROM schedules WHERE id = $1`, [value.schedule_id]);
  if (!s.rows[0]) return bad(res, ['Pick a schedule that exists']);
  if (value.closed_action === 'queue' && !(await findQueue(value.closed_target))) {
    return bad(res, ['Pick a queue that exists for callers when closed']);
  }
  try {
    await query(
      `INSERT INTO queue_schedule (queue_id, schedule_id, closed_action, closed_target, closed_message, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (queue_id) DO UPDATE SET schedule_id = EXCLUDED.schedule_id, closed_action = EXCLUDED.closed_action,
         closed_target = EXCLUDED.closed_target, closed_message = EXCLUDED.closed_message, updated_by = EXCLUDED.updated_by`,
      [q.id, value.schedule_id, value.closed_action, value.closed_target, value.closed_message, actor.actor]);
  } catch (err) {
    if (err.code === '23503') return bad(res, ['Pick a schedule that exists']);   // deleted meanwhile
    throw err;
  }
  const after = { ...value, schedule_name: s.rows[0].name };
  const oldV = {}, newV = {};
  for (const k of ['schedule_id', 'schedule_name', 'closed_action', 'closed_target', 'closed_message']) {
    if (before[k] !== after[k]) { oldV[k] = before[k]; newV[k] = after[k]; }
  }
  if (Object.keys(newV).length) {
    await writeAudit({ ...actor, action: 'QUEUE_HOURS_UPDATED', entityType: 'queue_hours', entityId: q.name,
      oldValue: oldV, newValue: newV });
  }
  requestRefresh();
  res.json({ schedule_id: after.schedule_id, schedule_name: after.schedule_name, closed_action: after.closed_action,
    closed_target: after.closed_target, closed_message: after.closed_message });
}

// ── Phone system status (M4b) ────────────────────────────────────────────────

/** GET /api/schedules/phone-status → { enabled, ok, last_written_at, files, error } */
export async function phoneStatus(_req, res) {
  res.set?.('Cache-Control', 'no-store');
  res.json(getHoursStatus());
}
