import { query } from '../db/pool.js';
import { parseInternalContact } from '../utils/telephony.js';

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/agent-desk/colleagues   (M8 part 1 — colleagues panel)
//
// Read-only directory for the Agent Desktop: every OTHER active agent with a
// derived presence and the internal extension a call can be transferred to.
// Returns only { agent_id, full_name, extension, presence } — never the contact
// string, break reason, caller numbers or call details. Agent JWT only
// (router.use(requireAgentAuth)); single-tenant install, so the scope is the
// same set of agents whose agent:status / agent:state events every signed-in
// desk already receives.
// ─────────────────────────────────────────────────────────────────────────────

export const PRESENCE = Object.freeze({
  AVAILABLE: 'available',
  ON_CALL: 'on-call',
  WRAP_UP: 'wrap-up',
  BREAK: 'break',
  OFFLINE: 'offline',
});

const IN_CALL_STATES = new Set(['Receiving', 'In a queue call']);

/**
 * Presence from the FreeSWITCH-maintained agents.status/state (same source as the
 * supervisor Live Agents view). Wrap-up is not a FreeSWITCH state: it is shown when
 * an Available agent's last answered call ended less than wrap_up_time seconds ago.
 * @param {{ status?: string, state?: string, wrap_up_time?: number|null, last_call_end?: string|Date|null }} row
 * @param {number} nowMs
 */
export function colleaguePresence(row, nowMs = Date.now()) {
  const { status, state } = row || {};
  if (status === 'On Break') return PRESENCE.BREAK;
  if (status !== 'Available') return PRESENCE.OFFLINE;
  if (IN_CALL_STATES.has(state)) return PRESENCE.ON_CALL;
  const wrap = Number(row.wrap_up_time) || 0;
  if (wrap > 0 && row.last_call_end) {
    const ended = new Date(row.last_call_end).getTime();
    if (Number.isFinite(ended) && nowMs - ended >= 0 && nowMs - ended < wrap * 1000) return PRESENCE.WRAP_UP;
  }
  return PRESENCE.AVAILABLE;
}

/** Only internal agents have an extension a browser/desk phone can transfer to. */
export function colleagueExtension(row) {
  if (row?.agent_type && row.agent_type !== 'internal') return null;
  return parseInternalContact(row?.contact)?.extension ?? null;
}

const COLLEAGUES_SQL = `
  SELECT a.agent_id, a.full_name, a.agent_type, a.contact, a.status, a.state, a.wrap_up_time,
         lc.end_time AS last_call_end
    FROM agents a
    LEFT JOIN LATERAL (
      SELECT c.end_time FROM calls c
       WHERE c.agent_id = a.agent_id AND c.agent_answer_time IS NOT NULL AND c.end_time IS NOT NULL
       ORDER BY c.end_time DESC
       LIMIT 1
    ) lc ON a.status = 'Available'
   WHERE a.active = true AND a.agent_id <> $1
   ORDER BY a.full_name NULLS LAST, a.agent_id
   LIMIT 500`;

export async function agentColleagues(req, res) {
  const { rows } = await query(COLLEAGUES_SQL, [req.agentId]);
  const now = Date.now();
  res.set('Cache-Control', 'no-store');
  res.json({
    colleagues: rows.map((r) => ({
      agent_id: r.agent_id,
      full_name: r.full_name || r.agent_id,
      extension: colleagueExtension(r),
      presence: colleaguePresence(r, now),
    })),
  });
}
