/**
 * M3 — supervisor monitoring: the monitoring bar, the Activity Log sentences and the
 * "Phone for listening" field in User Management.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const m = vi.hoisted(() => ({ list: vi.fn(), update: vi.fn(), setExt: vi.fn() }));
vi.mock('../../api/client.js', () => ({
  Users: {
    list: m.list, update: m.update, setMonitorExtension: m.setExt,
    create: vi.fn(), remove: vi.fn(), resetPassword: vi.fn(), updatePermissions: vi.fn(),
  },
}));
vi.mock('../../hooks/useAuth.js', () => ({ useAuth: () => ({ user: { id: 1, role: 'admin', username: 'admin' } }) }));

const { default: MonitorBar } = await import('../liveops/MonitorBar.jsx');
const { describeActivity } = await import('../../lib/activityText.js');
const { default: UserManagement } = await import('../UserManagement.jsx');

let host; let root;
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
const render = async (el) => { await act(async () => root.render(el)); await flush(); };
const byText = (sel, text) => [...host.querySelectorAll(sel)].find(e => e.textContent.trim() === text);
const typeInto = async (input, value) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  await act(async () => { setter.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
};

beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.clearAllMocks(); });

const SESSION = { callUuid: 'ab3bffe7-20c2-474c-a3a8-0926e49b5d74', agentId: 'wednesday@default', extension: '2001', mode: 'listen' };

describe('MonitorBar', () => {
  it('renders nothing without a session', async () => {
    await render(createElement(MonitorBar, { session: null, onMode: vi.fn(), onStop: vi.fn() }));
    expect(host.textContent).toBe('');
  });

  it('shows who, the ringing phone and the current mode; mode buttons and Stop call back', async () => {
    const onMode = vi.fn(); const onStop = vi.fn();
    await render(createElement(MonitorBar, { session: SESSION, agentName: 'Wednesday', onMode, onStop }));
    expect(host.textContent).toContain('Monitoring Wednesday');
    expect(host.textContent).toContain('Your phone (ext 2001) rings — answer it to hear the call.');
    expect(byText('button', 'Listen').getAttribute('aria-pressed')).toBe('true');
    await act(async () => byText('button', 'Listen').click());
    expect(onMode).not.toHaveBeenCalled();                       // already listening
    await act(async () => byText('button', 'Whisper').click());
    expect(onMode).toHaveBeenCalledWith('whisper');
    await act(async () => byText('button', 'Barge').click());
    expect(onMode).toHaveBeenLastCalledWith('barge');
    await act(async () => byText('button', 'Stop').click());
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('disables everything while a request is running', async () => {
    await render(createElement(MonitorBar, { session: { ...SESSION, mode: 'whisper' }, busy: true, onMode: vi.fn(), onStop: vi.fn() }));
    expect([...host.querySelectorAll('button')].every(b => b.disabled)).toBe(true);
    expect(host.textContent).toContain('Only the agent hears you');
  });
});

describe('Activity Log sentences', () => {
  const row = (action, result) => ({ action, entity_type: 'call', new_value: { agent_id: 'sunday@default' }, result });
  it('monitoring actions read as plain words', () => {
    expect(describeActivity(row('monitor_listen', 'ringing extension 2001'))).toBe('Started listening to a call of agent sunday@default');
    expect(describeActivity(row('monitor_listen', 'ok'))).toBe('Back to listening on a call of agent sunday@default');
    expect(describeActivity(row('monitor_whisper', 'ok'))).toBe('Whispered to the agent on a call of agent sunday@default');
    expect(describeActivity(row('monitor_barge', 'failed: -ERR no such channel')))
      .toBe('Joined (barged into) a call of agent sunday@default — failed: -ERR no such channel');
    expect(describeActivity(row('monitor_stop', '+OK'))).toBe('Stopped listening — call of agent sunday@default');
  });
  it('phone for listening set / removed', () => {
    expect(describeActivity({ action: 'USER_MONITOR_EXTENSION_SET', entity_id: 'sara',
      old_value: { monitor_extension: null }, new_value: { monitor_extension: '2001' } }))
      .toBe('User sara: phone for listening set to 2001');
    expect(describeActivity({ action: 'USER_MONITOR_EXTENSION_SET', entity_id: 'sara',
      old_value: { monitor_extension: '2001' }, new_value: { monitor_extension: null } }))
      .toBe('User sara: phone for listening removed');
  });
  it('phone on another phone system names the gateway', () => {
    expect(describeActivity({ action: 'USER_MONITOR_EXTENSION_SET', entity_id: 'sara',
      old_value: { monitor_extension: '2001', monitor_gateway: null }, new_value: { monitor_extension: '5001', monitor_gateway: 'avaya_gw' } }))
      .toBe('User sara: phone for listening set to 5001 via avaya_gw (was 2001)');
  });
});

describe('MonitorBar — phone on another phone system', () => {
  it('shows the gateway with the extension', async () => {
    await render(createElement(MonitorBar, { session: { ...SESSION, extension: '5001', gateway: 'avaya_gw' }, onMode: vi.fn(), onStop: vi.fn() }));
    expect(host.textContent).toContain('Your phone (ext 5001 via avaya_gw) rings');
  });
});

describe('User Management — phone for listening', () => {
  const SARA = { id: 2, username: 'sara', role: 'supervisor', permissions: [], monitor_extension: null, created_at: '2026-12-01T00:00:00Z' };
  beforeEach(() => {
    m.list.mockResolvedValue([SARA]); m.update.mockResolvedValue({}); m.setExt.mockResolvedValue({});
  });
  const openEdit = async () => {
    await render(createElement(UserManagement));
    await act(async () => host.querySelector('button[title="Edit"]').click());
    await flush();
    return [...document.querySelectorAll('input')].find(i => i.placeholder === 'e.g. 2001');
  };
  const save = async () => { await act(async () => byText('button', 'Save Changes').click()); await flush(); };

  it('saves only the extension when only the extension changed (no extra "user changed" log row)', async () => {
    const input = await openEdit();
    expect(input).toBeTruthy();
    await typeInto(input, ' 2001 ');
    await save();
    expect(m.update).not.toHaveBeenCalled();
    expect(m.setExt).toHaveBeenCalledWith(2, '2001', null);
  });

  it('sends name + role to the update when the role changed, and nothing else', async () => {
    await openEdit();
    const sel = [...document.querySelectorAll('select')].find(s => [...s.options].some(o => o.value === 'admin'));
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, 'admin');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await save();
    expect(m.update).toHaveBeenCalledWith(2, { username: 'sara', role: 'admin' });
    expect(m.setExt).not.toHaveBeenCalled();
  });

  const pick = async (label, value) => {
    const sel = [...document.querySelectorAll('select')].find(s => s.getAttribute('aria-label') === label);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, value);
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
  };
  const inputBy = (ph) => [...document.querySelectorAll('input')].find(i => i.placeholder === ph);

  it('phone on another phone system: asks for the gateway and saves number + gateway', async () => {
    const input = await openEdit();
    expect(document.body.textContent).not.toContain('Where is this phone?');   // only after a number is typed
    await typeInto(input, '5001');
    await pick('Where is this phone?', 'gateway');
    await save();
    expect(document.body.textContent).toContain('Enter the gateway name');
    expect(m.setExt).not.toHaveBeenCalled();
    await typeInto(inputBy('e.g. avaya_gw'), 'avaya_gw');
    await save();
    expect(m.setExt).toHaveBeenCalledWith(2, '5001', 'avaya_gw');
    expect(m.update).not.toHaveBeenCalled();
  });

  it('switching a gateway phone back to this system saves without the gateway', async () => {
    m.list.mockResolvedValue([{ ...SARA, monitor_extension: '5001', monitor_gateway: 'avaya_gw' }]);
    await openEdit();
    expect(inputBy('e.g. avaya_gw').value).toBe('avaya_gw');
    await pick('Where is this phone?', 'local');
    await save();
    expect(m.setExt).toHaveBeenCalledWith(2, '5001', null);
  });

  it('calls nothing when nothing changed', async () => {
    await openEdit();
    await save();
    expect(m.update).not.toHaveBeenCalled();
    expect(m.setExt).not.toHaveBeenCalled();
  });

  it('refuses a bad extension before saving anything', async () => {
    const input = await openEdit();
    await typeInto(input, '20a1');
    await save();
    expect(document.body.textContent).toContain('Phone for listening must be an extension of 2–15 digits');
    expect(m.update).not.toHaveBeenCalled();
  });
});

describe('Activity Log sentences — review round 1', () => {
  it('refused attempts and a phone leg that ended', () => {
    expect(describeActivity({ action: 'monitor_refused', new_value: { agent_id: null }, result: 'Call already ended' }))
      .toBe('Listening refused: Call already ended');
    expect(describeActivity({ action: 'monitor_stop', new_value: { agent_id: 'sunday@default' }, result: 'phone leg ended' }))
      .toBe('Listening ended (phone hung up or call over) — call of agent sunday@default');
  });
});
