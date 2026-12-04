/**
 * M8 part 1 — colleagues directory: pure helpers + panel (search, live update,
 * click-to-transfer through the existing phone actions, copy extension).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const handlers = vi.hoisted(() => ({}));
vi.mock('../../api/socket.js', () => ({
  socket: { on: (e, f) => { handlers[e] = f; }, off: (e) => { delete handlers[e]; } },
}));
const apiMock = vi.hoisted(() => ({ colleagues: vi.fn() }));
vi.mock('../../api/client.js', () => ({ api: apiMock }));

const { filterColleagues, applyAgentEvent, transferBlockedReason, countAvailable, presenceView } = await import('../colleagues.js');
const { default: ColleaguesPanel } = await import('../ColleaguesPanel.jsx');

const LIST = [
  { agent_id: 'zed', full_name: 'Zed Off', extension: '1009', presence: 'offline' },
  { agent_id: 'bob', full_name: 'Bob Busy', extension: '1003', presence: 'on-call' },
  { agent_id: 'amy', full_name: 'Amy Free', extension: '1002', presence: 'available' },
  { agent_id: 'gw', full_name: 'Gina Gateway', extension: null, presence: 'available' },
  { agent_id: 'wes', full_name: 'Wes Wrap', extension: '1004', presence: 'wrap-up' },
  { agent_id: 'bea', full_name: 'Bea Break', extension: '1005', presence: 'break' },
];

describe('colleagues helpers', () => {
  it('labels all five presences in the admin words', () => {
    expect(['available', 'on-call', 'wrap-up', 'break', 'offline'].map((p) => presenceView(p).label))
      .toEqual(['Available', 'On call', 'Wrap-up', 'Break', 'Offline']);
    expect(presenceView('???').label).toBe('Offline');
  });
  it('sorts Available first and searches name, id and extension', () => {
    expect(filterColleagues(LIST).map((c) => c.agent_id)).toEqual(['amy', 'gw', 'wes', 'bob', 'bea', 'zed']);
    expect(filterColleagues(LIST, 'bus').map((c) => c.agent_id)).toEqual(['bob']);
    expect(filterColleagues(LIST, '1005').map((c) => c.agent_id)).toEqual(['bea']);
    expect(filterColleagues(LIST, 'ZED').map((c) => c.agent_id)).toEqual(['zed']);
    expect(countAvailable(LIST)).toBe(2);
  });
  it('applies socket status/state events', () => {
    let l = applyAgentEvent(LIST, { agentId: 'amy', state: 'In a queue call' });
    expect(l.find((c) => c.agent_id === 'amy').presence).toBe('on-call');
    l = applyAgentEvent(l, { agentId: 'amy', state: 'Waiting' });
    expect(l.find((c) => c.agent_id === 'amy').presence).toBe('available');
    l = applyAgentEvent(l, { agentId: 'amy', status: 'On Break' });
    expect(l.find((c) => c.agent_id === 'amy').presence).toBe('break');
    // a state event alone does not bring an agent back from break
    expect(applyAgentEvent(l, { agentId: 'amy', state: 'Idle' })).toBe(l);
    l = applyAgentEvent(l, { agentId: 'amy', status: 'Logged Out' });
    expect(l.find((c) => c.agent_id === 'amy').presence).toBe('offline');
    expect(applyAgentEvent(LIST, { agentId: 'nobody', status: 'Available' })).toBe(LIST);
  });
  it('transfer only during an answered call, to a colleague with an extension', () => {
    const c = LIST[2];
    expect(transferBlockedReason({ colleague: c, inCall: true })).toBeNull();
    expect(transferBlockedReason({ colleague: LIST[3], inCall: true })).toBe('No extension');
    expect(transferBlockedReason({ colleague: c, inCall: false })).toMatch(/answered call/);
    expect(transferBlockedReason({ colleague: c, inCall: true, consulting: true })).toMatch(/consult/);
    expect(transferBlockedReason({ colleague: c, inCall: true, transferBusy: true })).toMatch(/in progress/);
  });
});

describe('ColleaguesPanel', () => {
  let host; let root;
  const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const btn = (label) => host.querySelector(`button[aria-label="${label}"]`);
  const byText = (t) => [...host.querySelectorAll('button')].find((b) => b.textContent.trim() === t);
  const phone = () => ({ transfer: vi.fn(async () => {}), startConsult: vi.fn(async () => {}), clearError: vi.fn(), state: { call: {}, consult: null } });
  const talking = { id: 'i1', status: 'connected', controllable: true };

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    apiMock.colleagues.mockResolvedValue({ colleagues: LIST });
    host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.clearAllMocks(); });

  it('lists colleagues with status, count and search', async () => {
    await act(async () => root.render(createElement(ColleaguesPanel, {})));
    await flush();
    expect(host.textContent).toContain('2 available');
    expect(host.textContent).toContain('Amy Free');
    expect(host.textContent).toContain('Ext 1004 · Wrap-up');
    expect(host.textContent).toContain('No extension · Available');
    const input = host.querySelector('input[aria-label="Search colleagues"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    await act(async () => { setter.call(input, 'bea'); input.dispatchEvent(new Event('input', { bubbles: true })); });
    expect(host.querySelectorAll('li')).toHaveLength(1);
    expect(host.textContent).toContain('Bea Break');
  });

  it('updates live from agent:state events', async () => {
    await act(async () => root.render(createElement(ColleaguesPanel, {})));
    await flush();
    await act(async () => handlers['agent:state']({ agentId: 'amy', state: 'In a queue call' }));
    expect(host.textContent).toContain('Ext 1002 · On call');
  });

  it('no call: copy extension, no transfer buttons', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await act(async () => root.render(createElement(ColleaguesPanel, { phone: phone(), interaction: null })));
    await flush();
    expect(btn('Transfer to Amy Free')).toBeNull();
    await act(async () => btn('Copy extension of Amy Free').click());
    expect(writeText).toHaveBeenCalledWith('1002');
    expect(host.textContent).toContain('Copied');
  });

  it('in a call: Transfer asks to confirm, then blind transfer or consult first', async () => {
    const p = phone();
    await act(async () => root.render(createElement(ColleaguesPanel, { phone: p, interaction: talking })));
    await flush();
    expect(btn('Transfer to Gina Gateway')).toBeNull(); // no extension
    await act(async () => btn('Transfer to Amy Free').click());
    expect(p.transfer).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Transfer the caller to Amy Free (1002)?');
    await act(async () => byText('Transfer now').click());
    expect(p.transfer).toHaveBeenCalledWith('1002');

    await act(async () => btn('Transfer to Bob Busy').click());
    await act(async () => byText('Consult first').click());
    expect(p.startConsult).toHaveBeenCalledWith('1003');
  });

  it('transfer disabled while a transfer is in progress or consulting', async () => {
    const p = phone();
    p.state.call.transfer = { status: 'requesting', target: '1002' };
    await act(async () => root.render(createElement(ColleaguesPanel, { phone: p, interaction: talking })));
    await flush();
    expect(btn('Transfer to Amy Free').disabled).toBe(true);
  });

  it('shows a failed transfer in the panel, caller still connected', async () => {
    const p = phone();
    p.state.call.transfer = { status: 'failed', target: '1002', reason: 'Busy' };
    await act(async () => root.render(createElement(ColleaguesPanel, { phone: p, interaction: talking })));
    await flush();
    const st = host.querySelector('[aria-label="Colleague transfer status"]');
    expect(st.textContent).toBe('Transfer to 1002 failed: Busy. The caller is still with you.');
    expect(btn('Transfer to Amy Free').disabled).toBe(false); // can try someone else
  });

  it('shows a plain error when the list cannot load', async () => {
    apiMock.colleagues.mockRejectedValue(new Error('HTTP 500'));
    await act(async () => root.render(createElement(ColleaguesPanel, {})));
    await flush();
    expect(host.querySelector('[role=alert]').textContent).toContain('Colleagues could not be loaded');
  });
});
