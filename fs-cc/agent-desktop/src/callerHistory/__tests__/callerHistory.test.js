import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const callerHistory = vi.fn();
vi.mock('../../api/client.js', () => ({ api: { callerHistory: (...a) => callerHistory(...a) } }));

const { default: CallerHistoryCard, countLabel, notePreview } = await import('../CallerHistoryCard.jsx');

let host;
let root;
const render = async (el) => { await act(async () => root.render(el)); };
const rows = () => [...host.querySelectorAll('li')];

const DATA = {
  calls_30d: 4,
  calls: [
    { started_at: '2026-12-03T14:12:00Z', queue: 'Sales', agent: 'Priya Shah', talk_seconds: 271, answered: true,
      outcome: 'Billing question', notes: 'Wants a refund\nTicket 4471 raised' },
    { started_at: '2026-11-28T09:40:00Z', queue: 'Sales', agent: null, talk_seconds: null, answered: false, outcome: null, notes: null },
    { started_at: '2026-11-21T16:05:00Z', queue: 'Support', agent: 'Tom Becker', talk_seconds: 130, answered: true, outcome: 'Resolved', notes: null },
  ],
};

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  callerHistory.mockReset();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('helpers', () => {
  it('count label and note preview', () => {
    expect(countLabel(1)).toBe('1 call in the last 30 days');
    expect(countLabel(4)).toBe('4 calls in the last 30 days');
    expect(notePreview('\n  first line \nsecond')).toBe('first line');
    expect(notePreview(null)).toBe('');
  });
});

describe('CallerHistoryCard', () => {
  it('renders nothing without a call', async () => {
    await render(createElement(CallerHistoryCard, { interaction: null }));
    expect(host.textContent).toBe('');
    expect(callerHistory).not.toHaveBeenCalled();
  });

  it('ringing call: number, 30-day count and the last calls with queue, agent, duration, outcome, note preview', async () => {
    callerHistory.mockResolvedValue(DATA);
    await render(createElement(CallerHistoryCard, { interaction: { id: 'i1', number: '0501234567', status: 'ringing' } }));
    expect(callerHistory).toHaveBeenCalledWith('0501234567');
    expect(host.textContent).toContain('0501234567');
    expect(host.textContent).toContain('4 calls in the last 30 days');
    expect(rows()).toHaveLength(3);
    expect(rows()[0].textContent).toContain('Sales · Priya Shah');
    expect(rows()[0].textContent).toContain('04:31');
    expect(rows()[0].textContent).toContain('Billing question');
    expect(rows()[0].textContent).toContain('Wants a refund');
    expect(rows()[0].textContent).not.toContain('Ticket 4471');
    expect(rows()[1].textContent).toContain('Not answered');
    expect(rows()[1].textContent).toContain('Sales · —');
    expect(rows()[2].textContent).toContain('Resolved');
  });

  it('click a row with a note shows the full note; click again hides it; rows without a note are not buttons', async () => {
    callerHistory.mockResolvedValue(DATA);
    await render(createElement(CallerHistoryCard, { interaction: { id: 'i1', number: '0501234567', status: 'connected' } }));
    const buttons = host.querySelectorAll('li button');
    expect(buttons).toHaveLength(1);
    const b = buttons[0];
    expect(b.getAttribute('aria-expanded')).toBe('false');
    await act(async () => b.click());
    expect(b.getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelector('[aria-label="Full note"]').textContent).toBe('Wants a refund\nTicket 4471 raised');
    await act(async () => b.click());
    expect(host.querySelector('[aria-label="Full note"]')).toBeNull();
    // keyboard: a real <button>, so Enter/Space work natively; it is focusable
    expect(b.tagName).toBe('BUTTON');
    expect(b.getAttribute('type')).toBe('button');
    b.focus();
    expect(document.activeElement).toBe(b);
  });

  it('shows at most what the API returns (API caps at 5) and the count from calls_30d', async () => {
    const five = Array.from({ length: 5 }, (_, i) => ({ started_at: '2026-12-0' + (i + 1) + 'T10:00:00Z', queue: 'Q', agent: 'A', talk_seconds: 10, answered: true, outcome: null, notes: null }));
    callerHistory.mockResolvedValue({ calls_30d: 12, calls: five });
    await render(createElement(CallerHistoryCard, { interaction: { id: 'i9', number: '0501234567', status: 'ringing' } }));
    expect(rows()).toHaveLength(5);
    expect(host.textContent).toContain('12 calls in the last 30 days');
  });

  it('note from another team: says so, shows no text and is not expandable', async () => {
    callerHistory.mockResolvedValue({ calls_30d: 1, calls: [
      { started_at: '2026-11-20T09:00:00Z', queue: 'Billing', agent: 'Carol', talk_seconds: 30, answered: true,
        outcome: 'Resolved', notes: null, note_hidden: true },
    ] });
    await render(createElement(CallerHistoryCard, { interaction: { id: 'h1', number: '0501234567', status: 'ringing' } }));
    expect(rows()[0].textContent).toContain('Note kept by another team');
    expect(host.querySelectorAll('li button')).toHaveLength(0);
  });

  it('empty state: "First call from this number"', async () => {
    callerHistory.mockResolvedValue({ calls_30d: 0, calls: [] });
    await render(createElement(CallerHistoryCard, { interaction: { id: 'i2', number: '+971 50 999 0000', status: 'ringing' } }));
    expect(host.textContent).toContain('First call from this number');
    expect(host.textContent).not.toContain('in the last 30 days');
  });

  it('no usable number: plain message, no request', async () => {
    await render(createElement(CallerHistoryCard, { interaction: { id: 'i3', number: undefined, status: 'ringing' } }));
    expect(host.textContent).toContain('No caller number on this call.');
    expect(callerHistory).not.toHaveBeenCalled();
  });

  it('error: plain words, no system jargon', async () => {
    callerHistory.mockRejectedValue(new Error('HTTP 500 ECONNREFUSED'));
    await render(createElement(CallerHistoryCard, { interaction: { id: 'i4', number: '0501234567', status: 'ringing' } }));
    expect(host.textContent).toContain('Caller history is not available right now.');
    expect(host.textContent).not.toContain('ECONNREFUSED');
  });

  it('a new call from the same number fetches again (the previous call now counts)', async () => {
    callerHistory.mockResolvedValue({ calls_30d: 0, calls: [] });
    await render(createElement(CallerHistoryCard, { interaction: { id: 'a', number: '0501234567', status: 'ringing' } }));
    await render(createElement(CallerHistoryCard, { interaction: { id: 'a', number: '0501234567', status: 'connected' } }));
    expect(callerHistory).toHaveBeenCalledTimes(1);
    await render(createElement(CallerHistoryCard, { interaction: { id: 'b', number: '0501234567', status: 'ringing' } }));
    expect(callerHistory).toHaveBeenCalledTimes(2);
  });
});
