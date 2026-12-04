/**
 * Ring alert while the tab is hidden (M8 part 1): flashing tab title + one browser
 * notification. Pure-ish controller (no React) so it can be unit-tested with fakes.
 * Permission is asked only from an explicit click ("Turn on"), and only once:
 * the answer (or "Not now") is remembered in localStorage.
 */

export const ASKED_KEY = 'agent_ring_alert_asked';
const FLASH_MS = 1000;

export function notificationSupport(win = globalThis) {
  const N = win?.Notification;
  if (!N) return 'unsupported';
  return N.permission; // 'default' | 'granted' | 'denied'
}

export function shouldOfferPermission(win = globalThis, storage = globalThis.localStorage) {
  if (notificationSupport(win) !== 'default') return false;
  try { return storage?.getItem(ASKED_KEY) !== '1'; } catch { return false; }
}

export function rememberAsked(storage = globalThis.localStorage) {
  try { storage?.setItem(ASKED_KEY, '1'); } catch { /* private mode */ }
}

export async function askPermission(win = globalThis, storage = globalThis.localStorage) {
  rememberAsked(storage);
  try { return await win.Notification.requestPermission(); } catch { return 'denied'; }
}

/**
 * Start alerting for one ringing call. Returns stop(). Does nothing while the tab is
 * visible; starts if it becomes hidden while still ringing; stops when shown again.
 * @param {{ caller?: string, queue?: string }} info
 */
export function startRingAlert(info = {}, { doc = globalThis.document, win = globalThis } = {}) {
  if (!doc) return () => {};
  const original = doc.title;
  const flashText = `Incoming call${info.caller ? ` — ${info.caller}` : ''}`;
  let timer = null;
  let note = null;
  let on = false;

  const startFlash = () => {
    if (timer) return;
    timer = win.setInterval(() => { on = !on; doc.title = on ? flashText : original; }, FLASH_MS);
    on = true; doc.title = flashText;
    if (notificationSupport(win) === 'granted' && !note) {
      try {
        note = new win.Notification('Incoming call', {
          body: [info.caller, info.queue].filter(Boolean).join(' · ') || 'A call is ringing on your desk.',
          tag: 'agent-desk-ring', requireInteraction: true,
        });
        note.onclick = () => { try { win.focus(); } catch { /* ignore */ } note?.close(); };
      } catch { note = null; }
    }
  };
  const end = () => {
    if (timer) { win.clearInterval(timer); timer = null; }
    doc.title = original;
    if (note) { try { note.close(); } catch { /* ignore */ } note = null; }
  };
  const onVisibility = () => { if (doc.hidden) startFlash(); else end(); };

  doc.addEventListener('visibilitychange', onVisibility);
  if (doc.hidden) startFlash();
  return () => {
    doc.removeEventListener('visibilitychange', onVisibility);
    end();
  };
}
