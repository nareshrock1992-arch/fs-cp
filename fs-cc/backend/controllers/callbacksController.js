import { query } from '../db/pool.js';
import { writeAudit, staffActor } from '../services/auditService.js';
import {
  STATUSES, expireOverdue, settingsFromRow, settingsTimeZone, validateSettings,
} from '../services/callbackService.js';

// ─────────────────────────────────────────────────────────────────────────────
// Callbacks for staff (M8 part 3a)
//   GET  /api/callbacks                         supervisor list (admin | supervisor)
//   POST /api/callbacks/:id/cancel              supervisor: cancel an open callback
//   POST /api/callbacks/:id/release             supervisor: personal → anyone in the queue
//   GET  /api/queues/:queueName/callback-settings   any staff user
//   PUT  /api/queues/:queueName/callback-settings   admin
// Every change is written to the audit log.
// ─────────────────────────────────────────────────────────────────────────────

const LIST_MAX = 200;
export const SETTINGS_AUDIT_FIELDS = ['agent_callbacks_enabled', 'max_attempts', 'retry_minutes', 'expire_hours',
  'calling_hours_enabled', 'calling_start', 'calling_end', 'calling_timezone', 'default_owner'];

function parseId(v) {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** GET /api/callbacks?status=open|completed|failed|expired|cancelled&queue=<name> */
export async function listCallbacks(req, res) {
  const status = typeof req.query?.status === 'string' ? req.query.status : 'open';
  const dbStatus = status === 'open' ? 'pending' : status;
  if (!STATUSES.includes(dbStatus)) return res.status(400).json({ error: 'Unknown status filter' });
  const queue = typeof req.query?.queue === 'string' && req.query.queue ? req.query.queue.slice(0, 64) : null;

  await expireOverdue();
  const params = [dbStatus];
  let where = `c.status = $1`;
  if (queue) { params.push(queue); where += ` AND c.queue_name = $2`; }

  const [list, counts] = await Promise.all([
    query(`
      SELECT c.id, c.number, c.contact_name, c.queue_name, c.owner_agent_id, c.asap, c.due_at,
             c.next_attempt_at, c.expires_at, c.attempts, c.last_result, c.status, c.note,
             c.created_by, c.created_at, c.closed_at, c.closed_by, c.claimed_by,
             (c.claim_until > now()) AS claim_active,
             q.display_name AS queue_display, oa.full_name AS owner_name, ca.full_name AS claimer_name,
             cr.full_name AS creator_name, COALESCE(s.max_attempts, 3) AS max_attempts
        FROM callbacks c
        LEFT JOIN queues q  ON q.id = c.queue_id
        LEFT JOIN queue_callback_settings s ON s.queue_id = c.queue_id
        LEFT JOIN agents oa ON oa.agent_id = c.owner_agent_id
        LEFT JOIN agents ca ON ca.agent_id = c.claimed_by
        LEFT JOIN agents cr ON cr.agent_id = c.created_by
       WHERE ${where}
       ORDER BY ${dbStatus === 'pending' ? 'c.next_attempt_at ASC' : 'COALESCE(c.closed_at, c.created_at) DESC'}, c.id DESC
       LIMIT ${LIST_MAX}`, params),
    query(`SELECT count(*)::int AS open, count(*) FILTER (WHERE next_attempt_at <= now())::int AS due
             FROM callbacks WHERE status = 'pending'`),
  ]);

  res.set('Cache-Control', 'no-store');
  res.json({
    open: counts.rows[0]?.open ?? 0,
    due: counts.rows[0]?.due ?? 0,
    callbacks: list.rows.map((r) => ({
      id: Number(r.id),
      number: r.number,
      name: r.contact_name || null,
      queue: r.queue_display || r.queue_name,
      queue_name: r.queue_name,
      owner: r.owner_agent_id ? (r.owner_name || r.owner_agent_id) : null,
      asap: Boolean(r.asap),
      due_at: r.due_at,
      next_attempt_at: r.next_attempt_at,
      expires_at: r.expires_at,
      attempts: Number(r.attempts) || 0,
      max_attempts: Number(r.max_attempts) || null,
      last_result: r.last_result || null,
      status: r.status,
      note: r.note || null,
      created_by: r.creator_name || r.created_by,
      created_at: r.created_at,
      closed_at: r.closed_at,
      calling_by: r.status === 'pending' && r.claimed_by && r.claim_active ? (r.claimer_name || r.claimed_by) : null,
    })),
  });
}

/** POST /api/callbacks/:id/cancel */
export async function cancelCallback(req, res) {
  const id = parseId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Callback not found' });
  const actor = staffActor(req);
  const { rows } = await query(
    `UPDATE callbacks SET status = 'cancelled', closed_at = now(), closed_by = $2,
            claimed_by = NULL, claim_until = NULL
      WHERE id = $1 AND status = 'pending'
      RETURNING id, queue_name, owner_agent_id`, [id, actor.actor]);
  if (!rows[0]) return res.status(409).json({ error: 'Only open callbacks can be cancelled' });
  await writeAudit({ ...actor, action: 'CALLBACK_CANCELLED', entityType: 'callback', entityId: id,
    oldValue: { status: 'pending' }, newValue: { status: 'cancelled', queue: rows[0].queue_name } });
  res.json({ id, status: 'cancelled' });
}

/** POST /api/callbacks/:id/release — remove the personal owner so anyone in the queue can call. */
export async function releaseCallback(req, res) {
  const id = parseId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Callback not found' });
  const actor = staffActor(req);
  const { rows } = await query(
    `WITH old AS (SELECT owner_agent_id FROM callbacks WHERE id = $1)
     UPDATE callbacks c SET owner_agent_id = NULL
      WHERE c.id = $1 AND c.status = 'pending' AND c.owner_agent_id IS NOT NULL
      RETURNING c.id, (SELECT owner_agent_id FROM old) AS previous_owner, c.queue_name`, [id]);
  if (!rows[0]) return res.status(409).json({ error: 'Only open personal callbacks can be given to the queue' });
  await writeAudit({ ...actor, action: 'CALLBACK_GIVEN_TO_QUEUE', entityType: 'callback', entityId: id,
    oldValue: { owner: rows[0].previous_owner }, newValue: { owner: null, queue: rows[0].queue_name } });
  res.json({ id, owner: null });
}

async function findQueue(name) {
  const { rows } = await query(`SELECT id, name FROM queues WHERE name = $1`, [name]);
  return rows[0] || null;
}

function settingsOut(s) {
  return { ...s, effective_timezone: settingsTimeZone(s) };
}

/** GET /api/queues/:queueName/callback-settings */
export async function getCallbackSettings(req, res) {
  const q = await findQueue(req.params.queueName);
  if (!q) return res.status(404).json({ error: 'Queue not found' });
  const { rows } = await query(`SELECT * FROM queue_callback_settings WHERE queue_id = $1`, [q.id]);
  res.json(settingsOut(settingsFromRow(rows[0])));
}

/** PUT /api/queues/:queueName/callback-settings (admin) */
export async function putCallbackSettings(req, res) {
  const q = await findQueue(req.params.queueName);
  if (!q) return res.status(404).json({ error: 'Queue not found' });
  const { rows } = await query(`SELECT * FROM queue_callback_settings WHERE queue_id = $1`, [q.id]);
  const before = settingsFromRow(rows[0]);
  const { value, errors } = validateSettings(req.body, before);
  if (errors.length) return res.status(400).json({ error: errors[0], errors });

  const actor = staffActor(req);
  await query(
    `INSERT INTO queue_callback_settings
       (queue_id, agent_callbacks_enabled, max_attempts, retry_minutes, expire_hours, calling_hours_enabled,
        calling_start, calling_end, calling_timezone, default_owner, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (queue_id) DO UPDATE SET
       agent_callbacks_enabled = EXCLUDED.agent_callbacks_enabled, max_attempts = EXCLUDED.max_attempts,
       retry_minutes = EXCLUDED.retry_minutes, expire_hours = EXCLUDED.expire_hours,
       calling_hours_enabled = EXCLUDED.calling_hours_enabled, calling_start = EXCLUDED.calling_start,
       calling_end = EXCLUDED.calling_end, calling_timezone = EXCLUDED.calling_timezone,
       default_owner = EXCLUDED.default_owner, updated_by = EXCLUDED.updated_by`,
    [q.id, value.agent_callbacks_enabled, value.max_attempts, value.retry_minutes, value.expire_hours,
      value.calling_hours_enabled, value.calling_start, value.calling_end, value.calling_timezone,
      value.default_owner, actor.actor]);

  const oldV = {}, newV = {};
  for (const k of SETTINGS_AUDIT_FIELDS) {
    if (before[k] !== value[k]) { oldV[k] = before[k]; newV[k] = value[k]; }
  }
  if (Object.keys(newV).length) {
    await writeAudit({ ...actor, action: 'QUEUE_CALLBACK_SETTINGS_UPDATED', entityType: 'queue', entityId: q.name,
      oldValue: oldV, newValue: newV });
  }
  res.json(settingsOut(value));
}
