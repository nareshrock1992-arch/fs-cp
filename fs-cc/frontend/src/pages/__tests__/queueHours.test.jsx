/**
 * M4a — the "Opening hours" section of the queue form: load, validate, save after the queue.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const m = vi.hoisted(() => ({
  queues: vi.fn(), drift: vi.fn(), update: vi.fn(), create: vi.fn(), agents: vi.fn(),
  cbGet: vi.fn(), cbSave: vi.fn(), hoursGet: vi.fn(), hoursSave: vi.fn(), schedules: vi.fn(),
}));
vi.mock('../../api/client.js', () => ({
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

const { default: Queues } = await import('../Queues.jsx');
const { hoursPayload, hoursError, HOURS_DEFAULTS } = await import('../../components/queues/QueueHoursFields.jsx');
const { CALLBACK_DEFAULTS } = await import('../../components/queues/CallbackSettingsFields.jsx');

let host; let root;
const flush = () => act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); });
const click = async (el) => { await act(async () => { el.click(); }); await flush(); };
const byLabel = (l) => document.querySelector(`[aria-label="${l}"]`);
const setValue = (el, v) => act(async () => {
  const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
  el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
});
const QUEUES = [
  { name: 'billing@default', display_name: 'Billing', strategy: 'ring-all', max_wait_time: 300, max_queue_size: 50, sla_seconds: 20 },
  { name: 'overnight@default', display_name: 'Overnight', strategy: 'ring-all', max_wait_time: 300, max_queue_size: 50, sla_seconds: 20 },
];
const SCHEDULES = [{ id: 7, name: 'Main office hours', timezone: 'Asia/Dubai', effective_timezone: 'Asia/Dubai',
  now: { open: false, reason: 'closed', closure_name: null, next_change_at: new Date(Date.now() + 3600_000).toISOString() } }];

beforeEach(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.values(m).forEach((f) => f.mockReset());
  host = document.createElement('div'); document.body.appendChild(host);
  root = createRoot(host);
  m.queues.mockResolvedValue(QUEUES); m.agents.mockResolvedValue([]); m.drift.mockResolvedValue({ drift: [] });
  m.cbGet.mockResolvedValue(CALLBACK_DEFAULTS); m.cbSave.mockResolvedValue({}); m.update.mockResolvedValue({});
  m.schedules.mockResolvedValue(SCHEDULES); m.hoursSave.mockResolvedValue({});
  m.hoursGet.mockResolvedValue({ ...HOURS_DEFAULTS });
  await act(async () => root.render(createElement(Queues)));
  await flush();
});
afterEach(() => { act(() => root.unmount()); host.remove(); document.body.innerHTML = ''; });

describe('queue form — Opening hours section', () => {
  it('shows the live state, the 4b choices, the later options disabled, and no "saved only" notice', async () => {
    await click(byLabel('Edit queue Billing'));
    const section = byLabel('Opening hours');
    expect(section.textContent).not.toContain('phase 4b');
    expect(section.textContent).not.toContain('saved only');
    expect(section.textContent).toContain('When you are closed, new callers');
    expect(section.textContent).toContain('Hear the closed message, then the call ends');
    expect(section.textContent).toContain('Hear the closed message, then go to another queue');
    expect(section.textContent).toContain('Callers already waiting at closing time stay and are answered.');
    expect(section.textContent).toContain('If the hours cannot be read, callers go to the queue as normal.');
    expect(byLabel('Closed message').placeholder).toBe('Standard message');
    expect(section.textContent).toContain('Leave empty for the standard message, or a sound file name such as closed_main_office.wav.');
    expect(byLabel('Number to go to when closed')).toBeNull();
    expect(byLabel('Opening hours schedule').value).toBe('');
    expect(section.textContent).toContain('Always open (no schedule)');
    const disabled = [...section.querySelectorAll('input[type=radio]')].filter((r) => r.disabled && r.parentElement.textContent.includes('Comes later'));
    expect(disabled.map((r) => r.parentElement.textContent)).toEqual([
      expect.stringContaining('Go to an outside number'), expect.stringContaining('Leave a message or ask for a callback'),
    ]);
    await setValue(byLabel('Opening hours schedule'), '7');
    expect(section.textContent).toContain('Right now:');
    expect(section.textContent).toContain('Closed');
  });

  it('saves schedule + closed action + message after the queue', async () => {
    m.hoursGet.mockResolvedValue({ schedule_id: null, closed_action: 'message', closed_target: null, closed_message: null });
    await click(byLabel('Edit queue Billing'));
    await setValue(byLabel('Opening hours schedule'), '7');
    await click([...document.querySelectorAll('input[type=radio]')].find((r) => r.parentElement.textContent.includes('then go to another queue')));
    // the queue itself is not offered as its own overflow
    const opts = [...byLabel('Queue to go to when closed').options].map((o) => o.value);
    expect(opts).toEqual(['', 'overnight@default']);
    await setValue(byLabel('Queue to go to when closed'), 'overnight@default');
    await setValue(byLabel('Closed message'), 'closed_main.wav');
    await click(document.querySelector('button[form="queue-form"]'));
    expect(m.update).toHaveBeenCalled();
    expect(m.hoursSave).toHaveBeenCalledWith('billing@default', {
      schedule_id: 7, closed_action: 'queue', closed_target: 'overnight@default', closed_message: 'closed_main.wav',
    });
    expect(m.update.mock.invocationCallOrder[0]).toBeLessThan(m.hoursSave.mock.invocationCallOrder[0]);
  });

  it('choosing "Always open" on an existing queue sends schedule_id null (removes the row)', async () => {
    m.hoursGet.mockResolvedValue({ schedule_id: 7, schedule_name: 'Main office hours', closed_action: 'number', closed_target: '+97150', closed_message: 'x' });
    await click(byLabel('Edit queue Billing'));
    expect(byLabel('Opening hours schedule').value).toBe('7');
    await setValue(byLabel('Opening hours schedule'), '');
    await click(document.querySelector('button[form="queue-form"]'));
    expect(m.hoursSave).toHaveBeenCalledWith('billing@default', { schedule_id: null, closed_action: 'message', closed_target: null, closed_message: null });
  });

  it('an old "outside number" choice is explained and saved as the closed message (the API refuses numbers in 4b)', async () => {
    m.hoursGet.mockResolvedValue({ schedule_id: 7, closed_action: 'number', closed_target: '+97150', closed_message: null });
    await click(byLabel('Edit queue Billing'));
    const section = byLabel('Opening hours');
    expect(section.textContent).toContain('This queue was set to send callers to an outside number');
    const first = [...section.querySelectorAll('input[type=radio]')].find((r) => r.parentElement.textContent.includes('then the call ends'));
    expect(first.checked).toBe(true);
    await click(document.querySelector('button[form="queue-form"]'));
    expect(m.hoursSave).toHaveBeenCalledWith('billing@default', { schedule_id: 7, closed_action: 'message', closed_target: null, closed_message: null });
  });

  it('a closed message that is not a sound file name is stopped in plain words, nothing is saved', async () => {
    m.hoursGet.mockResolvedValue({ schedule_id: 7, closed_action: 'message', closed_target: null, closed_message: null });
    await click(byLabel('Edit queue Billing'));
    await setValue(byLabel('Closed message'), 'We are closed, call tomorrow');
    await click(document.querySelector('button[form="queue-form"]'));
    expect(m.update).not.toHaveBeenCalled();
    expect(m.hoursSave).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('use a sound file name such as closed_main_office.wav');
  });

  it('does not overwrite opening hours that could not be loaded', async () => {
    m.hoursGet.mockRejectedValue(new Error('down'));
    await click(byLabel('Edit queue Billing'));
    expect(document.body.textContent).toContain('Opening hours could not be loaded');
    await click(document.querySelector('button[form="queue-form"]'));
    expect(m.hoursSave).not.toHaveBeenCalled();
  });

  it('says the queue was saved but the hours were not, with the API reason', async () => {
    m.hoursSave.mockRejectedValue({ response: { data: { error: 'That queue does not exist.' } } });
    await click(byLabel('Edit queue Billing'));
    await setValue(byLabel('Opening hours schedule'), '7');
    await click(document.querySelector('button[form="queue-form"]'));
    expect(document.body.textContent).toContain('The queue was saved, but the opening hours were not: That queue does not exist.');
  });
});

describe('hours payload helpers', () => {
  it('drops the target for the plain closed message and trims text', () => {
    expect(hoursPayload({ schedule_id: '3', closed_action: 'message', closed_target: 'zzz', closed_message: '  hi ' }))
      .toEqual({ schedule_id: 3, closed_action: 'message', closed_target: null, closed_message: 'hi' });
    expect(hoursPayload(null)).toEqual({ schedule_id: null, closed_action: 'message', closed_target: null, closed_message: null });
    expect(hoursPayload({ schedule_id: 3, closed_action: 'number', closed_target: '+9715', closed_message: '' }))
      .toEqual({ schedule_id: 3, closed_action: 'message', closed_target: null, closed_message: null });
  });
  it('only checks the target when a schedule is chosen', () => {
    expect(hoursError({ schedule_id: null, closed_action: 'queue', closed_target: '' })).toBeNull();
    expect(hoursError({ schedule_id: 1, closed_action: 'queue', closed_target: '' })).toMatch(/choose which queue/);
    expect(hoursError({ schedule_id: 1, closed_action: 'message', closed_message: 'closed_main-office.wav' })).toBeNull();
    expect(hoursError({ schedule_id: 1, closed_action: 'message', closed_message: 'hours.mp3' })).toBeNull();
    expect(hoursError({ schedule_id: 1, closed_action: 'message', closed_message: '' })).toBeNull();
    expect(hoursError({ schedule_id: 1, closed_action: 'message', closed_message: '../x.wav' })).toMatch(/sound file name/);
    expect(hoursError({ schedule_id: 1, closed_action: 'message', closed_message: 'closed.ogg' })).toMatch(/sound file name/);
  });
});
