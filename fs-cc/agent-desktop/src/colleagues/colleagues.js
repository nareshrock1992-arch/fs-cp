/**
 * Colleagues directory (M8 part 1) — pure helpers, no React.
 * Rows come from GET /agent-desk/colleagues: { agent_id, full_name, extension, presence }.
 */

export const PRESENCE_VIEW = {
  available: { label: 'Available', level: 'ok', order: 0 },
  'wrap-up': { label: 'Wrap-up', level: 'warn', order: 1 },
  'on-call': { label: 'On call', level: 'busy', order: 2 },
  break:     { label: 'Break', level: 'break', order: 3 },
  offline:   { label: 'Offline', level: 'off', order: 4 },
};

export function presenceView(presence) {
  return PRESENCE_VIEW[presence] || PRESENCE_VIEW.offline;
}

/** Search by name, agent id or extension (case-insensitive); Available first, then by name. */
export function filterColleagues(list, query = '') {
  const q = String(query).trim().toLowerCase();
  const rows = (list || []).filter((c) => !q
    || (c.full_name || '').toLowerCase().includes(q)
    || (c.agent_id || '').toLowerCase().includes(q)
    || (c.extension || '').includes(q));
  return rows.sort((a, b) => presenceView(a.presence).order - presenceView(b.presence).order
    || (a.full_name || a.agent_id || '').localeCompare(b.full_name || b.agent_id || ''));
}

export function countAvailable(list) {
  return (list || []).filter((c) => c.presence === 'available').length;
}

/**
 * Apply an agent:status / agent:state socket event to the list without waiting for
 * the next fetch (wrap-up is corrected by the refetch that follows).
 * Mirrors the backend mapping in agentColleaguesController.colleaguePresence.
 */
export function applyAgentEvent(list, evt) {
  if (!evt?.agentId || !Array.isArray(list)) return list;
  const idx = list.findIndex((c) => c.agent_id === evt.agentId);
  if (idx < 0) return list;
  const { status, state } = evt;
  const was = list[idx].presence;
  let presence = was;
  if (status === 'On Break') presence = 'break';
  else if (status === 'Logged Out') presence = 'offline';
  else if (state === 'Receiving' || state === 'In a queue call') presence = 'on-call';
  else if (status === 'Available' || (state != null && was === 'on-call')) presence = was === 'wrap-up' ? 'wrap-up' : 'available';
  if (presence === was) return list;
  const next = list.slice();
  next[idx] = { ...list[idx], presence };
  return next;
}

/** Click-to-transfer is offered only for a colleague with an extension, during an answered call. */
export function transferBlockedReason({ colleague, inCall, consulting, transferBusy }) {
  if (!colleague?.extension) return 'No extension';
  if (!inCall) return 'Only during an answered call';
  if (consulting) return 'Finish the consult call first';
  if (transferBusy) return 'Transfer in progress';
  return null;
}
