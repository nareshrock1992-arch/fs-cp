import { query } from '../db/pool.js';
import {
  CLAIM_MINUTES, NAME_MAX, NOTE_MAX, RESULTS, applyResult, callingHoursText, expireOverdue,
  loadSettings, normalizeNumber, resolveSchedule, settingsFromRow, settingsTimeZone,
} from '../services/callbackService.js';

// ─────────────────────────────────────────────────────────────────────────────
// Agent Desktop callbacks (M8 part 3a) — /api/agent-desk/callbacks
//
// Agent JWT only (router.use(requireAgentAuth)). An agent sees and acts on:
//   • personal callbacks they own (owner_agent_id = me), and
//   • queue callbacks (no owner) of the queues they are in (agent_tiers).
// Nothing else is ever sent to the browser. Calling a callback = claiming it for
// CLAIM_MINUTES so two agents never call the same customer at once; the desk then loads
// the number into the browser phone and the agent presses Call (existing outbound path).
// ─────────────────────────────────────────────────────────────────────────────

const LIST_MAX = 50;

// $1 = signed-in agent_id. Shared visibility rule for every agent query.
const MY_QUEUE_IDS = `SELECT t.queue_id FROM agent_tiers t JOIN agents a ON a.id = t.agent_id WHERE a.agent_id = $1`;
const VISIBLE = `(c.owner_agent_id = $1 OR (c.owner_agent_id IS NULL AND c.queue_id IN (${MY_QUEUE_IDS})))`;

function rowOut(r, me) {
  const claimActive = Boolean(r.claimed_by) && r.claim_active;
  return {
    id: Number(r.id),
    number: r.number,
    name: r.contact_name || null,
    queue: r.queue_display || r.queue_name,
    queue_name: r.queue_name,
    mine: r.owner_agent_id === me,
    asap: Boolean(r.asap),
    due_at: r.due_at,
    next_attempt_at: r.next_attempt_at,
    expires_at: r.expires_at,
    attempts: Number(r.attempts) || 0,
    max_attempts: Number(r.max_attempts) || null,
    last_result: r.last_result || null,
    note: r.note || null,
    calling_by_me: claimActive && r.claimed_by === me,
    calling_by: claimActive && r.claimed_by !== me ? (r.claimer_name || 'Another agent') : null,
  };
}

const LIST_SQL = `
  SELECT c.id, c.number, c.contact_name, c.queue_name, c.owner_agent_id, c.asap, c.due_at,
         c.next_attempt_at, c.expires_at, c.attempts, c.last_result, c.note, c.claimed_by,
         (c.claim_until > now()) AS claim_active,
         q.display_name AS queue_display, ca.full_name AS claimer_name,
         COALESCE(s.max_attempts, 3) AS max_attempts
    FROM callbacks c
    LEFT JOIN queues q ON q.id = c.queue_id
    LEFT JOIN queue_callback_settings s ON s.queue_id = c.queue_id
    LEFT JOIN agents ca ON ca.agent_id = c.claimed_by
   WHERE c.status = 'pending' AND ${VISIBLE}
   ORDER BY c.next_attempt_at ASC, c.id ASC
   LIMIT ${LIST_MAX}`;

const MY_QUEUES_SQL = `
  SELECT q.id, q.name, q.display_name, s.*
    FROM agent_tiers t
    JOIN agents a ON a.id = t.agent_id
    JOIN queues q ON q.id = t.queue_id
    LEFT JOIN queue_callback_settings s ON s.queue_id = q.id
   WHERE a.agent_id = $1
   ORDER BY q.display_name ASC`;

function queueOption(r) {
  const s = settingsFromRow(r.queue_id ? r : null);
  return {
    name: r.name,
    display_name: r.display_name || r.name,
    enabled: s.agent_callbacks_enabled,
    default_owner: s.default_owner,
    calling_hours: callingHoursText(s),
    time_zone: settingsTimeZone(s),
  };
}

/** GET /agent-desk/callbacks — due and upcoming callbacks + the queues the agent may schedule in. */
export async function agentCallbacks(req, res) {
  const me = req.agentId;
  await expireOverdue();
  const [list, queues] = await Promise.all([query(LIST_SQL, [me]), query(MY_QUEUES_SQL, [me])]);
  res.set('Cache-Control', 'no-store');
  res.json({
    callbacks: list.rows.map((r) => rowOut(r, me)),
    queues: queues.rows.map(queueOption),
    claim_minutes: CLAIM_MINUTES,
    now: new Date().toISOString(),
  });
}

const str = (v) => (typeof v === 'string' ? v.trim() : '');

/** POST /agent-desk/callbacks — schedule a callback in one of the agent's own queues. */
export async function agentCreateCallback(req, res) {
  const me = req.agentId;
  const b = req.body && typeof req.body === 'object' ? req.body : {};

  const number = normalizeNumber(b.number);
  if (!number) return res.status(400).json({ error: 'Enter a phone number with 3 to 20 digits' });
  const name = str(b.name);
  if (name.length > NAME_MAX) return res.status(400).json({ error: `Name can be at most ${NAME_MAX} characters` });
  const note = str(b.note);
  if (note.length > NOTE_MAX) return res.status(400).json({ error: `Note can be at most ${NOTE_MAX} characters` });
  if (b.owner !== undefined && !['me', 'queue'].includes(b.owner)) {
    return res.status(400).json({ error: 'Choose who calls back: me or the queue' });
  }
  const origin = str(b.origin_call_uuid);
  if (origin.length > 64) return res.status(400).json({ error: 'Invalid call reference' });

  const queueName = str(b.queue);
  const { rows: qrows } = await query(
    `SELECT q.id, q.name FROM queues q
      WHERE q.name = $2 AND q.id IN (${MY_QUEUE_IDS})`, [me, queueName]);
  const queue = qrows[0];
  if (!queue) return res.status(400).json({ error: 'Choose one of your queues for this callback' });

  const settings = await loadSettings(queue.id);
  if (!settings.agent_callbacks_enabled) {
    return res.status(409).json({ error: 'Callbacks are turned off for this queue' });
  }
  const sched = resolveSchedule({ when: b.when, at: b.at }, settings);
  if (sched.error) return res.status(400).json({ error: sched.error });

  const owner = (b.owner ?? (settings.default_owner === 'agent' ? 'me' : 'queue')) === 'me' ? me : null;
  const { rows } = await query(
    `INSERT INTO callbacks (queue_id, queue_name, number, contact_name, note, owner_agent_id, asap,
                            due_at, next_attempt_at, expires_at, source, origin_call_uuid, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,'agent',$10,$11)
     RETURNING id`,
    [queue.id, queue.name, number, name || null, note || null, owner, b.when === 'asap',
      new Date(sched.due), new Date(sched.expires), origin || null, me]);
  res.status(201).json({ id: Number(rows[0].id), due_at: new Date(sched.due).toISOString(), owner: owner ? 'me' : 'queue' });
}

function parseId(v) {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** POST /agent-desk/callbacks/:id/claim — "Call": reserve it for this agent and return the number. */
export async function agentClaimCallback(req, res) {
  const me = req.agentId;
  const id = parseId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Callback not found' });

  const { rows } = await query(
    `UPDATE callbacks c
        SET claimed_by = $1, claim_until = now() + interval '${CLAIM_MINUTES} minutes'
      WHERE c.id = $2 AND c.status = 'pending' AND c.expires_at > now() AND ${VISIBLE}
        AND (c.claimed_by IS NULL OR c.claim_until <= now() OR c.claimed_by = $1)
      RETURNING c.id, c.number, c.contact_name, c.claim_until`, [me, id]);
  if (rows[0]) {
    return res.json({ id, number: rows[0].number, name: rows[0].contact_name || null, claim_until: rows[0].claim_until });
  }

  const { rows: why } = await query(
    `SELECT c.status, c.expires_at <= now() AS overdue, (c.claim_until > now()) AS claim_active,
            a.full_name AS claimer_name
       FROM callbacks c LEFT JOIN agents a ON a.agent_id = c.claimed_by
      WHERE c.id = $2 AND ${VISIBLE}`, [me, id]);
  const r = why[0];
  if (!r) return res.status(404).json({ error: 'Callback not found' });
  if (r.status !== 'pending' || r.overdue) return res.status(409).json({ error: 'This callback is already closed' });
  return res.status(409).json({ error: `${r.claimer_name || 'Another agent'} is calling this customer` });
}

/** POST /agent-desk/callbacks/:id/attempt — record how the call went (after "Call"). */
export async function agentRecordAttempt(req, res) {
  const me = req.agentId;
  const id = parseId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Callback not found' });
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  if (!RESULTS.includes(b.result)) return res.status(400).json({ error: 'Choose how the call went' });
  const note = str(b.note);
  if (note.length > NOTE_MAX) return res.status(400).json({ error: `Note can be at most ${NOTE_MAX} characters` });

  const { rows } = await query(
    `SELECT c.id, c.queue_id, c.attempts FROM callbacks c
      WHERE c.id = $2 AND c.status = 'pending' AND c.claimed_by = $1 AND ${VISIBLE}`, [me, id]);
  const cb = rows[0];
  if (!cb) return res.status(409).json({ error: 'Press Call on this callback first, or it is already closed' });

  const settings = await loadSettings(cb.queue_id);
  const next = applyResult(cb, b.result, settings);
  const closed = next.status !== 'pending';
  // One statement: the callback update and its history row succeed or fail together.
  const { rows: upd } = await query(
    `WITH upd AS (
       UPDATE callbacks
          SET status = $3, attempts = $4, last_result = $5, last_attempt_at = now(),
              next_attempt_at = COALESCE($6, next_attempt_at),
              claimed_by = NULL, claim_until = NULL,
              closed_at = CASE WHEN $7 THEN now() ELSE NULL END,
              closed_by = CASE WHEN $7 THEN $1 ELSE NULL END
        WHERE id = $2 AND status = 'pending' AND claimed_by = $1 AND attempts = $8
        RETURNING id)
     INSERT INTO callback_attempts (callback_id, agent_id, result, note)
     SELECT id, $1, $5, $9 FROM upd
     RETURNING callback_id`,
    [me, id, next.status, next.attempts, b.result,
      next.next_attempt_at ? new Date(next.next_attempt_at) : null, closed, Number(cb.attempts) || 0, note || null]);
  if (!upd[0]) return res.status(409).json({ error: 'This callback changed meanwhile. Refresh and try again.' });

  res.json({
    id, status: next.status, attempts: next.attempts, max_attempts: settings.max_attempts,
    next_attempt_at: next.next_attempt_at ? new Date(next.next_attempt_at).toISOString() : null,
  });
}

/** POST /agent-desk/callbacks/:id/cancel — the agent's own personal callback, or one they scheduled. */
export async function agentCancelCallback(req, res) {
  const me = req.agentId;
  const id = parseId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Callback not found' });
  const { rows } = await query(
    `UPDATE callbacks c
        SET status = 'cancelled', closed_at = now(), closed_by = $1, claimed_by = NULL, claim_until = NULL
      WHERE c.id = $2 AND c.status = 'pending' AND ${VISIBLE}
        AND (c.owner_agent_id = $1 OR (c.source = 'agent' AND c.created_by = $1))
        AND NOT (c.claimed_by IS NOT NULL AND c.claimed_by <> $1 AND c.claim_until > now())
      RETURNING c.id`, [me, id]);
  if (!rows[0]) {
    return res.status(409).json({ error: 'You can only cancel your own open callbacks that no colleague is calling right now' });
  }
  res.json({ id, status: 'cancelled' });
}
