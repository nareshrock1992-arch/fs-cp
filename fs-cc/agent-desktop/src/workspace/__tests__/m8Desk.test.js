/**
 * M8 part 1 — Desk wiring: keyboard shortcuts drive the same phone actions as the
 * buttons (only when allowed), "?" help overlay, colleagues panel present.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { LayoutDashboard } from 'lucide-react';

vi.mock('../../api/socket.js', () => ({ socket: { on: () => {}, off: () => {} } }));
const apiMock = vi.hoisted(() => ({
  callHistory: async () => ({ data: [] }), breakHistory: async () => ({ data: [] }),
  wrapups: async () => ({ calls: [] }), saveWrapup: () => {}, readyNow: () => {},
  colleagues: async () => ({ colleagues: [] }),
  callerHistory: async () => ({ calls_30d: 0, calls: [] }),
  setStatus: null,
}));
vi.mock('../../api/client.js', () => ({ api: apiMock }));

const { default: Desk } = await import('../Desk.jsx');

let host; let root;
const NAV = [{ key: 'dashboard', label: 'Workspace', Icon: LayoutDashboard }];
function makePhone(call) {
  const p = {};
  for (const m of ['answer', 'reject', 'hangup', 'toggleMute', 'toggleHold', 'sendDtmf', 'refreshDevices', 'clearError', 'login', 'dial', 'logout']) p[m] = vi.fn();
  return {
    ...p, configError: null,
    eligibility: { eligible: true, extension: '1000' }, indicator: { level: 'ok', label: 'Phone ready' },
    state: { account: { extension: '1000' }, connection: 'connected', registration: 'registered', call,
      devices: { inputs: [], outputs: [], selectedInput: '', selectedOutput: '', sinkSupported: false } },
  };
}
const ringing = { id: 's1', direction: 'inbound', remoteIdentity: '0501234567 <0501234567>', status: 'ringing-in', muted: false, held: false };
const talking = { ...ringing, status: 'active', answeredAt: new Date().toISOString() };
function desk(phone, { status = 'Available', onStatusChange = vi.fn() } = {}) {
  return createElement(Desk, {
    phone, theme: { isDark: false, toggle: () => {} }, nav: NAV,
    data: {
      agent: { agent_id: 'alice', full_name: 'Alice', status }, agentStatus: status, view: 'dashboard',
      queues: [], perf: null, perfLoading: false, callState: null, apiOk: true, socketUp: true, eslConn: true,
      breakCodes: [{ code: 'LUNCH', name: 'Lunch' }], currentBreakCfg: null, toast: null, recentCalls: [], recentLoading: false,
      dialRequest: null, webrtcAllowed: true, serverPhone: 'online',
    },
    actions: { setView: vi.fn(), setToast: vi.fn(), setDialRequest: vi.fn(), onLogout: vi.fn(), onStatusChange, onReturnFromBreak: vi.fn() },
  });
}
const key = (o) => act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...o })); });

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.setItem('agent_ring_alert_asked', '1');
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('M8 Desk shortcuts', () => {
  it('ringing: Alt+A answers, Alt+X rejects; Alt+M does nothing', async () => {
    const phone = makePhone(ringing);
    await act(async () => root.render(desk(phone)));
    await key({ altKey: true, code: 'KeyA', key: 'a' });
    expect(phone.answer).toHaveBeenCalledTimes(1);
    await key({ altKey: true, code: 'KeyM', key: 'm' });
    expect(phone.toggleMute).not.toHaveBeenCalled();
    await key({ altKey: true, code: 'KeyX', key: 'x' });
    expect(phone.reject).toHaveBeenCalledTimes(1);
    expect(phone.hangup).not.toHaveBeenCalled();
  });

  it('talking: Alt+M mute, Alt+O hold, Alt+X hang up; Alt+A ignored', async () => {
    const phone = makePhone(talking);
    await act(async () => root.render(desk(phone)));
    await key({ altKey: true, code: 'KeyA' });
    await key({ altKey: true, code: 'KeyM' });
    await key({ altKey: true, code: 'KeyO' });
    await key({ altKey: true, code: 'KeyX' });
    expect(phone.answer).not.toHaveBeenCalled();
    expect(phone.toggleMute).toHaveBeenCalledTimes(1);
    expect(phone.toggleHold).toHaveBeenCalledTimes(1);
    expect(phone.hangup).toHaveBeenCalledTimes(1);
  });

  it('Alt+R sets Available from a break; Alt+N opens the break menu', async () => {
    apiMock.setStatus = vi.fn(async () => ({ status: 'Available' }));
    const onStatusChange = vi.fn();
    await act(async () => root.render(desk(makePhone(null), { status: 'On Break', onStatusChange })));
    await key({ altKey: true, code: 'KeyR' });
    expect(apiMock.setStatus).toHaveBeenCalledWith('Available');
    expect(onStatusChange).toHaveBeenCalledWith('Available');
    expect(host.querySelector('[role=menu]')).toBeNull();
    await key({ altKey: true, code: 'KeyN' });
    expect(host.querySelector('[role=menu]').textContent).toContain('Lunch');
  });

  it('"?" toggles the help overlay, not while typing; Escape closes it', async () => {
    await act(async () => root.render(desk(makePhone(null))));
    await key({ key: '?', shiftKey: true });
    expect(host.querySelector('[role=dialog]').textContent).toContain('Keyboard shortcuts');
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(host.querySelector('[role=dialog]')).toBeNull();
    const ta = document.createElement('textarea'); host.appendChild(ta);
    await act(async () => { ta.dispatchEvent(new KeyboardEvent('keydown', { key: '?', shiftKey: true, bubbles: true })); });
    expect(host.querySelector('[role=dialog]')).toBeNull();
  });

  it('shows the colleagues panel', async () => {
    await act(async () => root.render(desk(makePhone(null))));
    expect(host.querySelector('section[aria-label=Colleagues]')).not.toBeNull();
  });
});
