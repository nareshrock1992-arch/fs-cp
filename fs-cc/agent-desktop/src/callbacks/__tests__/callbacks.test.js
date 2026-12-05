import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const api = {
  callbacks: vi.fn(), createCallback: vi.fn(), claimCallback: vi.fn(), callbackAttempt: vi.fn(),
};
vi.mock('../../api/client.js', () => ({ api: new Proxy({}, { get: (_t, k) => (...a) => api[k](...a) }) }));

const { default: CallbacksCard } = await import('../CallbacksCard.jsx');
const helpers = await import('../callbacks.js');

let host;
let root;
const render = async (el) => { await act(async () => root.render(el)); };
const flush = () => act(async () => { await Promise.resolve(); });
const byText = (sel, text) => [...host.querySelectorAll(sel)].find((e) => e.textContent.trim() === text);
const click = (el) => act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const setValue = (el, v) => act(async () => {
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});

const past = new Date(Date.now() - 60_000).toISOString();
const future = new Date(Date.now() + 3 * 3_600_000).toISOString();
const QUEUES = [{ name: 'billing@default', display_name: 'Billing', enabled: true, default_owner: 'queue', calling_hours: '09:00–18:00', time_zone: 'Asia/Dubai' }];
const DATA = {
  queues: QUEUES,
  callbacks: [
    { id: 7, number: '0501234567', name: 'Maria Gomez', queue: 'Billing', mine: true, next_attempt_at: past, attempts: 1, max_attempts: 3, note: 'Refund', calling_by: null },
    { id: 8, number: '+97142223333', name: null, queue: 'Support', mine: false, next_attempt_at: past, attempts: 0, max_attempts: 3, calling_by: 'Tom' },
    { id: 9, number: '0559876543', name: 'J. Okafor', queue: 'Sales', mine: true, next_attempt_at: future, attempts: 0, max_attempts: 3 },
  ],
};

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.values(api).forEach((f) => f.mockReset());
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('helpers', () => {
  it('callback outcome detection', () => {
    expect(helpers.isCallbackOutcome('Callback needed')).toBe(true);
    expect(helpers.isCallbackOutcome('CALL_BACK')).toBe(true);
    expect(helpers.isCallbackOutcome('call-back')).toBe(true);
    expect(helpers.isCallbackOutcome('Resolved')).toBe(false);
  });
  it('groups by next try and labels attempts', () => {
    const { due, later } = helpers.groupCallbacks(DATA.callbacks);
    expect(due.map((c) => c.id)).toEqual([7, 8]);
    expect(later.map((c) => c.id)).toEqual([9]);
    expect(helpers.attemptLabel({ attempts: 1, max_attempts: 3 })).toBe('Attempt 2 of 3');
    expect(helpers.attemptLabel({ attempts: 3, max_attempts: 3 })).toBe('Attempt 3 of 3');
    expect(helpers.dueLabel({ asap: true, attempts: 0 })).toBe('as soon as possible');
  });
  it('schedule payload: asap, today at, date; plain errors', () => {
    const base = { queue: 'q', number: ' 0501 ', owner: 'me' };
    expect(helpers.schedulePayload({ ...base, when: 'asap' }).body).toMatchObject({ queue: 'q', number: '0501', when: 'asap', owner: 'me' });
    const now = new Date(2026, 11, 4, 10, 0);
    const today = helpers.schedulePayload({ ...base, when: 'today', time: '14:30' }, now).body;
    expect(new Date(today.at).getHours()).toBe(14);
    expect(new Date(today.at).getDate()).toBe(4);
    expect(helpers.schedulePayload({ ...base, when: 'today', time: '' }).error).toMatch(/time/);
    expect(helpers.schedulePayload({ ...base, when: 'date', date: '2026-12-06T09:15' }).body.when).toBe('at');
    expect(helpers.schedulePayload({ ...base, queue: '' , when: 'asap' }).error).toMatch(/queue/);
    expect(helpers.schedulePayload({ ...base, number: '', when: 'asap' }).error).toMatch(/number/);
  });
});

describe('CallbacksCard', () => {
  it('shows due and later callbacks, mine badge, attempts and who is calling', async () => {
    api.callbacks.mockResolvedValue(DATA);
    await render(createElement(CallbacksCard, { interaction: null, onDial: vi.fn() }));
    await flush();
    const due = host.querySelector('ul[aria-label="Due now"]');
    expect(due.querySelectorAll('li')).toHaveLength(2);
    expect(due.textContent).toContain('Maria Gomez');
    expect(due.textContent).toContain('Attempt 2 of 3');
    expect(due.textContent).toContain('Mine');
    expect(due.textContent).toContain('Being called by Tom');
    expect(host.querySelector('ul[aria-label="Later"]').textContent).toContain('J. Okafor');
    expect(host.textContent).toContain('2 due now');
  });

  it('Call claims, loads the number into the phone (no dialling) and records the result', async () => {
    api.callbacks.mockResolvedValue(DATA);
    api.claimCallback.mockResolvedValue({ id: 7, number: '0501234567', name: 'Maria Gomez' });
    api.callbackAttempt.mockResolvedValue({ status: 'pending', attempts: 2, next_attempt_at: future });
    const onDial = vi.fn();
    await render(createElement(CallbacksCard, { interaction: null, onDial }));
    await flush();
    await click(byText('button', 'Call'));
    await flush();
    expect(api.claimCallback).toHaveBeenCalledWith(7);
    expect(onDial).toHaveBeenCalledWith('0501234567');
    expect(host.textContent).toContain('The number is in the phone — press Call');
    await click(byText('button', 'Save'));
    expect(host.textContent).toContain('Choose how the call went.');
    await click(byText('button', 'No answer'));
    await click(byText('button', 'Save'));
    await flush();
    expect(api.callbackAttempt).toHaveBeenCalledWith(7, 'no_answer', '');
    expect(host.textContent).toContain('We will try again');
  });

  it('after a page reload the outcome form returns; after Save it does not flash back while reloading', async () => {
    const calling = { ...DATA, callbacks: [{ ...DATA.callbacks[0], calling_by_me: true }] };
    api.callbacks.mockResolvedValueOnce(calling).mockReturnValue(new Promise(() => {})); // reload never answers
    api.callbackAttempt.mockResolvedValue({ status: 'completed', attempts: 2 });
    await render(createElement(CallbacksCard, { interaction: null, onDial: vi.fn() }));
    await flush();
    expect(host.querySelector('form[aria-label="How did it go"]')).toBeTruthy();
    await click(byText('button', 'Reached'));
    await click(byText('button', 'Save'));
    await flush();
    expect(api.callbackAttempt).toHaveBeenCalledWith(7, 'reached', '');
    expect(host.querySelector('form[aria-label="How did it go"]')).toBeNull();
    expect(host.textContent).toContain('Callback completed.');
  });

  it('a colleague already calling → plain message from the server', async () => {
    api.callbacks.mockResolvedValue(DATA);
    api.claimCallback.mockRejectedValue(new Error('Tom Becker is calling this customer'));
    await render(createElement(CallbacksCard, { interaction: null, onDial: vi.fn() }));
    await flush();
    await click(byText('button', 'Call'));
    await flush();
    expect(host.querySelector('[role="alert"]').textContent).toBe('Tom Becker is calling this customer');
  });

  it('schedule from a wrap-up request: pre-filled, defaults to queue owner, sends the call reference', async () => {
    api.callbacks.mockResolvedValue({ queues: QUEUES, callbacks: [] });
    api.createCallback.mockResolvedValue({ id: 12 });
    await render(createElement(CallbacksCard, { interaction: null, onDial: vi.fn() }));
    await flush();
    expect(host.textContent).toContain('No callbacks waiting.');
    await render(createElement(CallbacksCard, {
      interaction: null, onDial: vi.fn(),
      scheduleRequest: { number: '0501234567', name: 'Maria', queue: 'billing@default', origin_call_uuid: 'c-1', at: 1 },
    }));
    await flush();
    const form = host.querySelector('form[aria-label="Schedule a callback"]');
    expect(form).toBeTruthy();
    expect(form.textContent).toContain('Calling hours for Billing: 09:00–18:00 (Asia/Dubai)');
    await setValue(form.querySelector('textarea'), 'Confirm refund');
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await flush();
    expect(api.createCallback).toHaveBeenCalledWith(expect.objectContaining({
      queue: 'billing@default', number: '0501234567', name: 'Maria', note: 'Confirm refund',
      when: 'asap', owner: 'queue', origin_call_uuid: 'c-1',
    }));
    expect(host.textContent).toContain('Callback scheduled.');
  });

  it('no queue allows callbacks → says so instead of a form', async () => {
    api.callbacks.mockResolvedValue({ queues: [{ ...QUEUES[0], enabled: false }], callbacks: [] });
    await render(createElement(CallbacksCard, { interaction: { number: '0501' }, onDial: vi.fn() }));
    await flush();
    await click(byText('button', 'Schedule'));
    expect(host.textContent).toContain('Callbacks are not turned on for any of your queues');
  });

  it('API down → plain error', async () => {
    api.callbacks.mockRejectedValue(new Error('x'));
    await render(createElement(CallbacksCard, { interaction: null, onDial: vi.fn() }));
    await flush();
    expect(host.textContent).toContain('Callbacks are not available right now.');
  });
});
