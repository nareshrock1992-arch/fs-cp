/**
 * Keyboard shortcuts (M8 part 1) — pure key → action mapping, no React.
 *
 * Alt+letter combos work everywhere (they never type a character in a note field);
 * Ctrl/Meta combos are ignored so AltGr (= Ctrl+Alt on Windows) still types ä, @, €.
 * "?" opens the help only when the agent is not typing.
 * `event.code` is used so the Option key on a Mac (which changes event.key) still works.
 */

export const SHORTCUTS = [
  { code: 'KeyA', keys: ['Alt', 'A'], action: 'answer', label: 'Answer' },
  { code: 'KeyX', keys: ['Alt', 'X'], action: 'hangup', label: 'End call / Reject' },
  { code: 'KeyM', keys: ['Alt', 'M'], action: 'mute', label: 'Mute / Unmute' },
  { code: 'KeyO', keys: ['Alt', 'O'], action: 'hold', label: 'Hold / Resume' },
  { code: 'KeyR', keys: ['Alt', 'R'], action: 'ready', label: 'Ready (Available)' },
  { code: 'KeyN', keys: ['Alt', 'N'], action: 'notReady', label: 'Not ready (choose a break)' },
];

const BY_CODE = Object.fromEntries(SHORTCUTS.map((s) => [s.code, s.action]));

export function isTypingTarget(el) {
  if (!el) return false;
  const tag = (el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (el.type || 'text').toLowerCase();
    return !['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file', 'image'].includes(type);
  }
  return Boolean(el.isContentEditable);
}

/** @returns {string|null} action name for a keydown event, or null */
export function shortcutFor(e) {
  if (!e || e.repeat || e.ctrlKey || e.metaKey) return null;
  if (e.altKey) return e.shiftKey ? null : (BY_CODE[e.code] || null);
  if (e.key === '?' && !isTypingTarget(e.target)) return 'help';
  return null;
}

/**
 * Which actions can run now — each one only when its on-screen button would be enabled.
 * @param {{ ringingHere: boolean, inCall: boolean, progressing: boolean, consulting: boolean,
 *           agentStatus: string, readyBlocked: string|null }} ctx
 */
export function allowedActions(ctx) {
  const { ringingHere, inCall, progressing, consulting, agentStatus, readyBlocked } = ctx;
  return {
    answer: ringingHere,
    hangup: ringingHere || progressing || (inCall && !consulting),
    mute: inCall && !consulting,
    hold: inCall && !consulting,
    ready: agentStatus !== 'Available' && !readyBlocked,
    notReady: true,
    help: true,
  };
}
