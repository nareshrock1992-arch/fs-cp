import { query } from '../db/pool.js';

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/agent-desk/caller-history?number=<raw>   (M8 part 2 — caller history)
//
// Read-only "has this caller called before?" card for the Agent Desktop: how many
// inbound calls came from the number in the last 30 days and the last 5 of them,
// with queue, answering agent, talk time, M1 outcome and note. Agent JWT only
// (router.use(requireAgentAuth)); single-tenant install (no tenant column), so the
// scope is the whole install for the call list. The free-text NOTE (may hold personal
// details) follows least access: it is returned only when the call was in one of the
// signed-in agent's own queues (agent_tiers) or the agent handled it; otherwise
// notes = null and note_hidden = true. Outcome (a coded category) is always shown.
//
// Number matching reuses the desk's existing rule (agent-desktop/src/interactions/
// correlate.js digits() + numbersCompatible()): strip "sip:" and "@domain", keep
// digits, drop leading zeros; numbers match when equal, or when one is a suffix of
// the other and the shorter has at least 6 digits. No new matching policy.
// ─────────────────────────────────────────────────────────────────────────────

export const WINDOW_DAYS = 30;
export const MAX_ROWS = 5;
export const MIN_DIGITS = 3;
const SUFFIX_MIN = 6;
const RAW_MAX = 64;

/** Same normalisation as the desk's digits() (correlate.js). */
export function callerDigits(value) {
  return String(value ?? '').replace(/^sips?:/i, '').split('@')[0].replace(/\D/g, '').replace(/^0+/, '');
}

// Same rule in SQL, applied to calls.ani. Dropping "sip:" separately is not needed here:
// it has no digits, so the digit filter removes it (same result as callerDigits()).
const ANI_DIGITS = `ltrim(regexp_replace(split_part(COALESCE(c.ani, ''), '@', 1), '[^0-9]', '', 'g'), '0')`;

// $1 = caller digits, $2 = signed-in agent_id (note visibility only). "recent" is MATERIALIZED so the digit expression runs once per row
// (inlined, the planner repeats it in every OR branch). The window count is evaluated
// before LIMIT, so calls_30d is the full count. Uses idx_calls_start_time; no new index.
const CALLER_HISTORY_SQL = `
  WITH recent AS MATERIALIZED (
    SELECT c.call_uuid, c.queue_name, c.agent_id, c.start_time, c.agent_answer_time, c.talk_seconds,
           ${ANI_DIGITS} AS d
      FROM calls c
     WHERE c.start_time >= now() - interval '${WINDOW_DAYS} days'
       AND c.end_time IS NOT NULL
       AND COALESCE(c.direction, 'inbound') = 'inbound'
  ),
  matched AS (
    SELECT m.call_uuid, m.queue_name, m.agent_id, m.start_time, m.agent_answer_time, m.talk_seconds,
           count(*) OVER () AS total
      FROM recent m
     WHERE m.d <> ''
       AND (m.d = $1
            OR (length($1) >= ${SUFFIX_MIN} AND length(m.d) >= ${SUFFIX_MIN}
                AND (right(m.d, length($1)) = $1 OR right($1, length(m.d)) = m.d)))
     ORDER BY m.start_time DESC
     LIMIT ${MAX_ROWS}
  )
  SELECT x.total, x.start_time, x.agent_answer_time, x.talk_seconds,
         COALESCE(q.display_name, x.queue_name) AS queue,
         COALESCE(a.full_name, x.agent_id)      AS agent,
         w.disposition_name AS outcome, w.notes,
         (x.agent_id = $2 OR EXISTS (
            SELECT 1 FROM agent_tiers t
              JOIN agents me ON me.id = t.agent_id
              JOIN queues mq ON mq.id = t.queue_id
             WHERE me.agent_id = $2 AND mq.name = x.queue_name)) AS note_shared
    FROM matched x
    LEFT JOIN queues q        ON q.name = x.queue_name
    LEFT JOIN agents a        ON a.agent_id = x.agent_id
    LEFT JOIN call_wrapups w  ON w.call_uuid = x.call_uuid
   ORDER BY x.start_time DESC`;

export async function agentCallerHistory(req, res) {
  const raw = typeof req.query?.number === 'string' ? req.query.number.trim() : '';
  const key = callerDigits(raw);
  if (!raw || raw.length > RAW_MAX || key.length < MIN_DIGITS) {
    return res.status(400).json({ error: 'A caller number with at least 3 digits is required' });
  }

  const { rows } = await query(CALLER_HISTORY_SQL, [key, req.agentId]);
  res.set('Cache-Control', 'no-store');
  res.json({
    calls_30d: rows.length ? Number(rows[0].total) : 0,
    calls: rows.map((r) => {
      const answered = Boolean(r.agent_answer_time);
      return {
        started_at: r.start_time,
        queue: r.queue || null,
        agent: answered ? (r.agent || null) : null,
        talk_seconds: answered ? (Number(r.talk_seconds) || 0) : null,
        answered,
        outcome: r.outcome || null,
        notes: r.note_shared && r.notes ? r.notes : null,
        note_hidden: Boolean(r.notes) && !r.note_shared,
      };
    }),
  });
}
