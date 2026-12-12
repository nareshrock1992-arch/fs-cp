/**
 * M8 part 3a — admin portal: Callbacks page (supervisor list, cancel, give to queue)
 * and the Callbacks section of the queue form (load, validate, save after the queue).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const m = vi.hoisted(() => ({
  list: vi.fn(), cancel: vi.fn(), release: vi.fn(),
  queues: vi.fn(), drift: vi.fn(), update: vi.fn(), create: vi.fn(),
  cbGet: vi.fn(), cbSave: vi.fn(), agents: vi.fn(),
  hoursGet: vi.fn(), hoursSave: vi.fn(), schedules: vi.fn(),
}));
vi.mock('../../api/client.js', () => ({
  Callbacks: { list: m.list, cancel: m.cancel, release: m.release },
  Queues: {
    list: m.queues, drift: m.drift, update: m.update, create: m.create, get: vi.fn(), remove: vi.fn(),
    addTier: vi.fn(), setTier: vi.fn(), removeTier: vi.fn(), callbackSettings: m.cbGet, saveCallbackSettings: m.cbSave,
    hours: m.hoursGet, saveHours: m.hoursSave,
    overflow: vi.fn(async () => ({})), saveOverflow: vi.fn(async () => ({})),
  },
  Schedules: { list: m.schedules },
  Agents: { list: m.agents },
}));
vi.mock('../../hooks/useAuth.js', () => ({ useAuth: () => ({ user: { role: 'admin', username: 'admin' } }) }));

const { default: Callbacks, statusOf } = await import('../Callbacks.jsx');
const { default: Queues } = await import('../Queues.jsx');
const { callbackSettingsError, CALLBACK_DEFAULTS } = await import('../../components/queues/CallbackSettingsFields.jsx');

let host; let root;
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
const render = async (el) => { await act(async () => root.render(el)); await flush(); };
const button = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
const setInput = (el, v) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.values(m).forEach((f) => f.mockReset());
  m.hoursGet.mockResolvedValue({ schedule_id: null, closed_action: 'message', closed_target: null, closed_message: null });
  m.hoursSave.mockResolvedValue({}); m.schedules.mockResolvedValue([]);
  host = document.createElement('div'); document.body.appendChild(host);
  root = createRoot(host);
  window.confirm = () => true;
});
afterEach(() => { act(() => root.unmount()); host.remove(); document.body.innerHTML = ''; });

const past = new Date(Date.now() - 60_000).toISOString();
const ROWS = [
  { id: 3, number: '0501234567', name: 'Maria Gomez', queue: 'Billing', owner: 'Priya Shah', next_attempt_at: past, attempts: 1, max_attempts: 3, last_result: 'no_answer', status: 'pending' },
  { id: 4, number: '0412998877', name: null, queue: 'Support', owner: null, asap: true, next_attempt_at: past, attempts: 0, max_attempts: 3, status: 'pending', calling_by: 'Tom' },
];

describe('Callbacks page', () => {
  it('lists open callbacks with owner, attempts, last result and status', async () => {
    m.queues.mockResolvedValue([{ name: 'billing', display_name: 'Billing' }]);
    m.list.mockResolvedValue({ open: 12, due: 4, callbacks: ROWS });
    await render(createElement(Callbacks));
    expect(m.list).toHaveBeenCalledWith({ status: 'open', queue: undefined });
    const text = host.textContent;
    expect(text).toContain('12 open · 4 due now');
    expect(text).toContain('Maria Gomez');
    expect(text).toContain('1 of 3');
    expect(text).toContain('No answer');
    expect(text).toContain('Anyone in queue');
    expect(text).toContain('As soon as possible');
    expect(text).toContain('Being called by Tom');
    // "Give to queue" only for personal callbacks
    expect([...host.querySelectorAll('button')].filter((b) => b.textContent === 'Give to queue')).toHaveLength(1);
  });

  it('cancel and give to queue call the API and reload; server refusal shown', async () => {
    m.queues.mockResolvedValue([]);
    m.list.mockResolvedValue({ open: 2, due: 2, callbacks: ROWS });
    m.release.mockResolvedValue({});
    m.cancel.mockRejectedValue({ response: { data: { error: 'Only open callbacks can be cancelled' } } });
    await render(createElement(Callbacks));
    await act(async () => { button('Give to queue').click(); });
    await flush();
    expect(m.release).toHaveBeenCalledWith(3);
    await act(async () => { button('Cancel').click(); });
    await flush();
    expect(m.cancel).toHaveBeenCalledWith(3);
    expect(host.querySelector('[role="alert"]').textContent).toBe('Only open callbacks can be cancelled');
  });

  it('status words', () => {
    const now = Date.now();
    expect(statusOf({ status: 'pending', next_attempt_at: new Date(now + 60_000).toISOString() }, now).label).toBe('Waiting');
    expect(statusOf({ status: 'pending', next_attempt_at: new Date(now - 1).toISOString() }, now).label).toBe('Due');
    expect(statusOf({ status: 'failed' }, now).label).toBe('Failed');
  });
});

describe('queue form — Callbacks section', () => {
  const Q = { name: 'billing', display_name: 'Billing', strategy: 'longest-idle-agent', max_wait_time: 300, max_queue_size: 50, sla_seconds: 20, active: true };

  it('loads the queue rules, saves them after the queue, sends only the known fields', async () => {
    m.queues.mockResolvedValue([Q]); m.agents.mockResolvedValue([]); m.drift.mockResolvedValue(null);
    m.cbGet.mockResolvedValue({ ...CALLBACK_DEFAULTS, max_attempts: 4, effective_timezone: 'Asia/Dubai' });
    m.update.mockResolvedValue({}); m.cbSave.mockResolvedValue({});
    await render(createElement(Queues));
    await act(async () => { document.querySelector('[aria-label="Edit queue Billing"]').click(); });
    await flush();
    const section = document.querySelector('fieldset[aria-label="Callbacks"]');
    expect(section).toBeTruthy();
    expect(section.textContent).toContain('Asia/Dubai (business time zone)');
    const attempts = section.querySelector('input[type="number"]');
    expect(attempts.value).toBe('4');
    await setInput(attempts, '5');
    await act(async () => { button('Save Queue').click(); });
    await flush();
    expect(m.update).toHaveBeenCalled();
    expect(m.cbSave).toHaveBeenCalledWith('billing', { ...CALLBACK_DEFAULTS, max_attempts: 5 });
  });

  it('a late answer for the previously opened queue never fills the current form', async () => {
    const S = { name: 'support', display_name: 'Support', strategy: 'longest-idle-agent', max_wait_time: 300, max_queue_size: 50, sla_seconds: 20 };
    m.queues.mockResolvedValue([Q, S]); m.agents.mockResolvedValue([]); m.drift.mockResolvedValue(null);
    let answerBilling;
    m.cbGet.mockImplementation((name) => (name === 'billing'
      ? new Promise((r) => { answerBilling = r; })
      : Promise.resolve({ ...CALLBACK_DEFAULTS, max_attempts: 4 })));
    await render(createElement(Queues));
    await act(async () => { document.querySelector('[aria-label="Edit queue Billing"]').click(); });
    await act(async () => { button('Cancel').click(); });
    await act(async () => { document.querySelector('[aria-label="Edit queue Support"]').click(); });
    await flush();
    await act(async () => { answerBilling({ ...CALLBACK_DEFAULTS, max_attempts: 9 }); });
    await flush();
    expect(document.querySelector('fieldset[aria-label="Callbacks"] input[type="number"]').value).toBe('4');
  });

  it('settings that could not be loaded are not overwritten', async () => {
    m.queues.mockResolvedValue([Q]); m.agents.mockResolvedValue([]); m.drift.mockResolvedValue(null);
    m.cbGet.mockRejectedValue(new Error('down'));
    m.update.mockResolvedValue({});
    await render(createElement(Queues));
    await act(async () => { document.querySelector('[aria-label="Edit queue Billing"]').click(); });
    await flush();
    expect(document.body.textContent).toContain('Callback settings could not be loaded; they are left unchanged.');
    await act(async () => { button('Save Queue').click(); });
    await flush();
    expect(m.update).toHaveBeenCalled();
    expect(m.cbSave).not.toHaveBeenCalled();
  });

  it('plain-words validation', () => {
    expect(callbackSettingsError(CALLBACK_DEFAULTS)).toBeNull();
    expect(callbackSettingsError({ ...CALLBACK_DEFAULTS, max_attempts: 11 })).toMatch(/1 to 10/);
    expect(callbackSettingsError({ ...CALLBACK_DEFAULTS, calling_start: '18:00', calling_end: '09:00' })).toMatch(/end after they start/);
    expect(callbackSettingsError({ ...CALLBACK_DEFAULTS, calling_hours_enabled: false, calling_start: '18:00', calling_end: '09:00' })).toBeNull();
  });
});
