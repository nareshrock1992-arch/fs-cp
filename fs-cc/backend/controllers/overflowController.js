import { query } from '../db/pool.js';
import { writeAudit, staffActor } from '../services/auditService.js';
import {
  DEFAULT_OVERFLOW, overflowFromRow, validateOverflow, requestOverflowRefresh, getOverflowStatus,
} from '../services/overflowFileService.js';
import { getTtsStatus, requestTtsSync } from '../services/ttsService.js';

// Queue overflow rule per queue (read: any staff user; change: admin).
//   GET /api/queues/:queueName/overflow → rule + phone_system status of the overflow files
//   PUT /api/queues/:queueName/overflow → saved rule; the file for cc_overflow.lua follows within a second

const AUDIT_FIELDS = Object.keys(DEFAULT_OVERFLOW);

async function findQueue(name) {
  const { rows } = await query(`SELECT id, name FROM queues WHERE name = $1`, [String(name ?? '')]);
  return rows[0] || null;
}

async function loadRule(queueId) {
  const { rows } = await query(`SELECT * FROM queue_overflow WHERE queue_id = $1`, [queueId]);
  return overflowFromRow(rows[0]);
}

const out = (rule) => ({ ...rule, phone_system: getOverflowStatus(), tts: getTtsStatus() });

export async function getQueueOverflow(req, res) {
  const q = await findQueue(req.params.queueName);
  if (!q) return res.status(404).json({ error: 'Queue not found' });
  res.json(out(await loadRule(q.id)));
}

export async function putQueueOverflow(req, res) {
  const q = await findQueue(req.params.queueName);
  if (!q) return res.status(404).json({ error: 'Queue not found' });
  const before = await loadRule(q.id);
  const { value, errors } = validateOverflow(req.body, before, q.name);
  if (errors.length) return res.status(400).json({ error: errors[0], errors });
  if (value.final_action === 'queue' && !(await findQueue(value.final_target))) {
    return res.status(400).json({ error: 'Choose a queue that exists' });
  }

  const actor = staffActor(req);
  await query(
    `INSERT INTO queue_overflow (queue_id, enabled, announce_message, retries, skip_retries_no_agent,
                                 final_action, final_target, final_context, final_message, updated_by,
                                 announce_text, final_text)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (queue_id) DO UPDATE SET
       enabled = EXCLUDED.enabled, announce_message = EXCLUDED.announce_message, retries = EXCLUDED.retries,
       skip_retries_no_agent = EXCLUDED.skip_retries_no_agent, final_action = EXCLUDED.final_action,
       final_target = EXCLUDED.final_target, final_context = EXCLUDED.final_context,
       final_message = EXCLUDED.final_message, updated_by = EXCLUDED.updated_by,
       announce_text = EXCLUDED.announce_text, final_text = EXCLUDED.final_text`,
    [q.id, value.enabled, value.announce_message, value.retries, value.skip_retries_no_agent,
      value.final_action, value.final_target, value.final_context, value.final_message, actor.actor,
      value.announce_text, value.final_text]);

  const oldV = {}, newV = {};
  for (const k of AUDIT_FIELDS) if (before[k] !== value[k]) { oldV[k] = before[k]; newV[k] = value[k]; }
  if (Object.keys(newV).length) {
    await writeAudit({ ...actor, action: 'QUEUE_OVERFLOW_UPDATED', entityType: 'queue', entityId: q.name,
      oldValue: oldV, newValue: newV });
  }
  requestOverflowRefresh();
  requestTtsSync();
  res.json(out(value));
}
