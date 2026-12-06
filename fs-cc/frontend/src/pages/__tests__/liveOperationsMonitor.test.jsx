/**
 * M3 — Live Operations: the Listen button (supervisor/admin only), the monitoring bar after
 * Listen, restore after a page refresh, and Stop.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const m = vi.hoisted(() => ({
  role: 'supervisor',
  current: vi.fn(), start: vi.fn(), mode: vi.fn(), stop: vi.fn(),
}));
const CALL = 'ab3bffe7-20c2-474c-a3a8-0926e49b5d74';
const AGENTS = [{
  agent_id: 'wednesday@default', full_name: 'Wednesday', operational_state: 'On Call', queues: [],
  current_call: { call_uuid: CALL, ani: '0501234567', queue_name: 'support@default' },
}];
vi.mock('../../api/client.js', () => ({
  Calls: {
    live: vi.fn(async () => []), prequeue: vi.fn(async () => []), forceHangup: vi.fn(),
    monitorCurrent: m.current, monitorStart: m.start, monitorMode: m.mode, monitorStop: m.stop,
  },
  Stats: {
    liveAgents: vi.fn(async () => ({ agents: AGENTS, eslConnected: true })),
    queues: vi.fn(async () => []), callsTrend: vi.fn(async () => []),
  },
  Agents: { setStatus: vi.fn() },
  Schedules: { queueStatus: vi.fn(async () => []) },
}));
vi.mock('../../api/socket.js', () => ({ useSocketEvent: () => {} }));
vi.mock('../../hooks/useAuth.js', () => ({ useAuth: () => ({ user: { id: 7, role: m.role, username: 'sara', permissions: [] } }) }));

const { default: LiveOperations } = await import('../LiveOperations.jsx');

let host; let root;
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
const render = async () => { await act(async () => root.render(createElement(LiveOperations))); await flush(); };
const listenBtn = () => host.querySelector('button[aria-label="Listen to the call of Wednesday"]');
const byText = (text) => [...host.querySelectorAll('button')].find(b => b.textContent.trim() === text);

beforeEach(() => {
  m.role = 'supervisor';
  m.current.mockResolvedValue({ session: null });
  m.start.mockResolvedValue({ session: { callUuid: CALL, agentId: 'wednesday@default', extension: '2001', mode: 'listen' } });
  m.mode.mockResolvedValue({ session: { callUuid: CALL, agentId: 'wednesday@default', extension: '2001', mode: 'whisper' } });
  m.stop.mockResolvedValue({ stopped: true });
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.clearAllMocks(); });

describe('Live Operations — monitoring', () => {
  it('supervisor: Listen starts monitoring that call and shows the bar; Whisper and Stop go to the API', async () => {
    await render();
    expect(listenBtn()).toBeTruthy();
    await act(async () => listenBtn().click()); await flush();
    expect(m.start).toHaveBeenCalledWith(CALL);
    expect(host.textContent).toContain('Monitoring Wednesday');
    expect(host.textContent).toContain('Monitoring…');        // the row shows it instead of Listen
    expect(listenBtn()).toBeFalsy();
    await act(async () => byText('Whisper').click()); await flush();
    expect(m.mode).toHaveBeenCalledWith(CALL, 'whisper');
    await act(async () => byText('Stop').click()); await flush();
    expect(m.stop).toHaveBeenCalledWith(CALL);
    expect(host.textContent).not.toContain('Monitoring Wednesday');
  });

  it('restores the bar after a page refresh while the supervisor is still listening', async () => {
    m.current.mockResolvedValue({ session: { callUuid: CALL, agentId: 'wednesday@default', extension: '2001', mode: 'barge' } });
    await render();
    expect(host.textContent).toContain('Monitoring Wednesday');
    expect(byText('Barge').getAttribute('aria-pressed')).toBe('true');
  });

  it('shows the server reason when Listen is refused', async () => {
    m.start.mockRejectedValue({ response: { data: { error: 'No phone for listening is set for your account.' } } });
    await render();
    await act(async () => listenBtn().click()); await flush();
    expect(host.textContent).toContain('Could not start listening: No phone for listening is set for your account.');
    expect(host.textContent).not.toContain('Monitoring Wednesday');
  });

  it('agents-role or no supervisor role: no Listen button and no monitoring calls', async () => {
    m.role = 'agent';
    await render();
    expect(listenBtn()).toBeFalsy();
    expect(m.current).not.toHaveBeenCalled();
  });
});
