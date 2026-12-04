/** M8 part 1 — hidden-tab ring alert (title flash + one notification, permission asked once). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startRingAlert, shouldOfferPermission, askPermission, ASKED_KEY } from '../ringAlert.js';

function fakeDoc(hidden) {
  const listeners = {};
  return {
    title: 'Agent Desktop', hidden,
    addEventListener: (e, f) => { listeners[e] = f; },
    removeEventListener: (e) => { delete listeners[e]; },
    show() { this.hidden = false; listeners.visibilitychange?.(); },
    hide() { this.hidden = true; listeners.visibilitychange?.(); },
    listeners,
  };
}
function fakeWin(permission = 'granted') {
  const made = [];
  function Notification(title, opts) { this.title = title; this.opts = opts; this.close = vi.fn(); made.push(this); }
  Notification.permission = permission;
  Notification.requestPermission = vi.fn(async () => 'granted');
  return { Notification, made, focus: vi.fn(), setInterval: (f, ms) => setInterval(f, ms), clearInterval: (t) => clearInterval(t) };
}
const store = () => { const m = {}; return { getItem: (k) => m[k] ?? null, setItem: (k, v) => { m[k] = v; } }; };

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('startRingAlert', () => {
  it('visible tab: nothing happens', () => {
    const doc = fakeDoc(false); const win = fakeWin();
    const stop = startRingAlert({ caller: '0412' }, { doc, win });
    vi.advanceTimersByTime(3000);
    expect(doc.title).toBe('Agent Desktop');
    expect(win.made).toHaveLength(0);
    stop();
  });

  it('hidden tab: title flashes and one notification; both stop when the call stops', () => {
    const doc = fakeDoc(true); const win = fakeWin();
    const stop = startRingAlert({ caller: '0412', queue: 'Sales' }, { doc, win });
    expect(doc.title).toBe('Incoming call — 0412');
    vi.advanceTimersByTime(1000);
    expect(doc.title).toBe('Agent Desktop');
    vi.advanceTimersByTime(1000);
    expect(doc.title).toBe('Incoming call — 0412');
    expect(win.made).toHaveLength(1);
    expect(win.made[0].opts.body).toBe('0412 · Sales');
    win.made[0].onclick();
    expect(win.focus).toHaveBeenCalled();
    stop();
    expect(doc.title).toBe('Agent Desktop');
    expect(win.made[0].close).toHaveBeenCalled();
    expect(doc.listeners.visibilitychange).toBeUndefined();
  });

  it('starts when the tab is hidden during ringing and stops when shown again', () => {
    const doc = fakeDoc(false); const win = fakeWin();
    const stop = startRingAlert({}, { doc, win });
    doc.hide();
    expect(doc.title).toBe('Incoming call');
    expect(win.made).toHaveLength(1);
    doc.show();
    expect(doc.title).toBe('Agent Desktop');
    vi.advanceTimersByTime(3000);
    expect(doc.title).toBe('Agent Desktop');
    stop();
  });

  it('no permission: title flash only', () => {
    const doc = fakeDoc(true); const win = fakeWin('denied');
    const stop = startRingAlert({}, { doc, win });
    expect(win.made).toHaveLength(0);
    expect(doc.title).toBe('Incoming call');
    stop();
  });
});

describe('permission is offered once', () => {
  it('offered only while undecided and not asked before', async () => {
    const s = store(); const win = fakeWin('default');
    expect(shouldOfferPermission(win, s)).toBe(true);
    await askPermission(win, s);
    expect(win.Notification.requestPermission).toHaveBeenCalledTimes(1);
    expect(s.getItem(ASKED_KEY)).toBe('1');
    expect(shouldOfferPermission(win, s)).toBe(false);
    expect(shouldOfferPermission(fakeWin('granted'), store())).toBe(false);
    expect(shouldOfferPermission({}, store())).toBe(false); // no Notification API
  });
});
