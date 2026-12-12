/**
 * M4a — admin portal: Business hours page (list, one-page editor, holiday dialog, check a time).
 * The API is mocked to the m4a contract.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const m = vi.hoisted(() => ({
  list: vi.fn(), get: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn(),
  addClosure: vi.fn(), updateClosure: vi.fn(), removeClosure: vi.fn(), check: vi.fn(), phoneStatus: vi.fn(),
}));
vi.mock('../../api/client.js', () => ({ Schedules: m }));

const { default: BusinessHours, scheduleError, hoursFromDays, daysFromHours } = await import('../BusinessHours.jsx');

let host; let root;
const flush = () => act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); });
const render = async () => { await act(async () => root.render(createElement(BusinessHours))); await flush(); };
const click = async (el) => { await act(async () => { el.click(); }); await flush(); };
const btn = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
const byLabel = (label) => document.querySelector(`[aria-label="${label}"]`);
const setValue = (el, v) => act(async () => {
  const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
  el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
});

const NOW_OPEN = { open: true, reason: 'open', closure_name: null, next_change_at: new Date(Date.now() + 3600_000).toISOString() };
const LIST = [
  { id: 1, name: 'Main office hours', timezone: 'Asia/Dubai', effective_timezone: 'Asia/Dubai', now: NOW_OPEN, used_by: { queues: ['Billing', 'Support'] } },
  { id: 2, name: 'Saudi branch', timezone: null, effective_timezone: 'Asia/Riyadh',
    now: { open: false, reason: 'holiday', closure_name: 'National Day', next_change_at: new Date(Date.now() + 86_400_000).toISOString() },
    used_by: { queues: [] } },
];
const FULL = {
  id: 1, name: 'Main office hours', timezone: 'Asia/Dubai', effective_timezone: 'Asia/Dubai',
  hours: [{ id: 10, weekday: 1, open: '08:00', close: '18:00' }],
  closures: [{ id: 5, name: 'Staff event', start_date: '2026-12-24', end_date: '2026-12-24', open: '08:00', close: '12:00' }],
  now: NOW_OPEN, used_by: { queues: ['Billing'] },
};

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.values(m).forEach((f) => f.mockReset());
  host = document.createElement('div'); document.body.appendChild(host);
  root = createRoot(host);
  window.confirm = () => true;
  m.list.mockResolvedValue(LIST);
  m.phoneStatus.mockResolvedValue({ enabled: false, ok: true, last_written_at: null, files: 0, error: null });
});
afterEach(() => { act(() => root.unmount()); host.remove(); document.body.innerHTML = ''; });

describe('Business hours — list', () => {
  it('shows each schedule with zone, right-now badge, next change and who uses it', async () => {
    await render();
    const text = host.textContent;
    expect(text).toContain('Main office hours');
    expect(text).toContain('Asia/Dubai');
    expect(text).toContain('Open');
    expect(text).toContain('Closed · National Day');
    expect(text).toContain('Billing, Support');
    expect(text).toMatch(/Closes (today|tomorrow|\w{3} )/);
    expect(text).toContain('Opens');
    expect(text).toContain('Asia/Riyadh'); // effective zone when none is set
  });

  it('says why when the list cannot load', async () => {
    m.list.mockRejectedValueOnce({ response: { data: { error: 'Database is down' } } });
    await render();
    expect(host.textContent).toContain('Database is down');
  });

  it('shows the API reason when a schedule is still in use and cannot be deleted', async () => {
    m.remove.mockRejectedValue({ response: { data: { error: 'This schedule is used by a queue.', used_by: ['Billing'] } } });
    await render();
    await click(byLabel('Delete Main office hours'));
    expect(m.remove).toHaveBeenCalledWith(1);
    expect(host.textContent).toContain('This schedule is used by a queue.');
    expect(host.textContent).toContain('Billing');
  });
});

describe('Business hours — delete refused by an IVR (M4c)', () => {
  it('shows "Used by IVR: <names>" when fs-enrs uses the schedule', async () => {
    m.remove.mockRejectedValue({ response: { status: 409, data: { error: 'SCHEDULE_IN_USE',
      used_by: [{ app: 'enrs', kind: 'ivr', ref_name: 'Main menu' }] } } });
    await render();
    await click(byLabel('Delete Main office hours'));
    expect(host.textContent).toContain('Used by IVR: Main menu.');
    expect(host.textContent).not.toContain('SCHEDULE_IN_USE');
  });
});

describe('Business hours — editor', () => {
  it('creates a schedule with the right payload (Monday copied to weekdays, others closed)', async () => {
    m.create.mockResolvedValue({ ...FULL, id: 9, name: 'Branch', timezone: null, hours: [], closures: [] });
    m.get.mockResolvedValue({ ...FULL, id: 9, name: 'Branch', timezone: null, hours: [], closures: [] });
    await render();
    await click(btn('New schedule'));
    await setValue(byLabel('Schedule name'), 'Branch');
    await click(byLabel('Add hours on Monday'));
    await setValue(byLabel('Monday closes'), '17:30');
    await click(btn('Copy Monday to all weekdays'));
    await click(btn('Save schedule'));
    expect(m.create).toHaveBeenCalledTimes(1);
    expect(m.create.mock.calls[0][0]).toEqual({
      name: 'Branch', timezone: null,
      hours: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, open: '08:00', close: '17:30' })),
    });
  });

  it('loads an existing schedule, saves a change with PUT, keeps timezone', async () => {
    m.get.mockResolvedValue(FULL);
    m.update.mockResolvedValue({ ...FULL, hours: [{ id: 11, weekday: 1, open: '09:00', close: '18:00' }] });
    await render();
    await click(byLabel('Edit Main office hours'));
    expect(m.get).toHaveBeenCalledWith(1);
    expect(byLabel('Monday opens').value).toBe('08:00');
    expect(host.textContent).toContain('Used by 1 queue');
    await setValue(byLabel('Monday opens'), '09:00');
    await click(btn('Save schedule'));
    expect(m.update).toHaveBeenCalledWith(1, { name: 'Main office hours', timezone: 'Asia/Dubai', hours: [{ weekday: 1, open: '09:00', close: '18:00' }] });
    expect(host.textContent).toContain('Saved "Main office hours".');
  });

  it('shows the API error (e.g. overlapping hours) in place and keeps the form', async () => {
    m.get.mockResolvedValue(FULL);
    m.update.mockRejectedValue({ response: { data: { error: 'Monday: 08:00–12:00 overlaps 11:00–18:00.' } } });
    await render();
    await click(byLabel('Edit Main office hours'));
    await click(btn('Save schedule'));
    expect(document.querySelector('[role="alert"]').textContent).toContain('Monday: 08:00–12:00 overlaps 11:00–18:00.');
    expect(byLabel('Schedule name').value).toBe('Main office hours');
  });

  it('refuses bad times before calling the API, in plain words', async () => {
    await render();
    await click(btn('New schedule'));
    await setValue(byLabel('Schedule name'), 'X');
    await click(byLabel('Add hours on Tuesday'));
    await setValue(byLabel('Tuesday opens'), '8am');
    await click(btn('Save schedule'));
    expect(m.create).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]').textContent).toContain('Tuesday: write times like 08:00');
  });

  it('warns that a schedule with no hours is never open', async () => {
    await render();
    await click(btn('New schedule'));
    expect(host.textContent).toContain('This schedule is never open');
  });

  it('adds a holiday from the dialog and reloads the schedule', async () => {
    m.get.mockResolvedValue(FULL);
    m.addClosure.mockResolvedValue({});
    await render();
    await click(byLabel('Edit Main office hours'));
    expect(host.textContent).toContain('Staff event');
    expect(host.textContent).toContain('Open 08:00–12:00 only');
    await click(btn('+ Add holiday or closure'));
    await setValue(byLabel('Holiday name'), 'Eid al-Fitr');
    await setValue(byLabel('From date'), '2027-03-30');
    await setValue(byLabel('To date'), '2027-04-01');
    await click(btn('Add'));
    expect(m.addClosure).toHaveBeenCalledWith(1, {
      name: 'Eid al-Fitr', start_date: '2027-03-30', end_date: '2027-04-01', open: null, close: null,
    });
    expect(m.get).toHaveBeenCalledTimes(2); // reloaded after adding
    expect(host.textContent).toContain('Added "Eid al-Fitr".');
  });

  it('does not call a removed holiday a failure when only the refresh fails', async () => {
    m.get.mockResolvedValueOnce(FULL).mockRejectedValueOnce(new Error('network'));
    m.removeClosure.mockResolvedValue({});
    await render();
    await click(byLabel('Edit Main office hours'));
    await click(byLabel('Remove Staff event'));
    expect(m.removeClosure).toHaveBeenCalledWith(1, 5);
    expect(host.textContent).not.toContain('Could not remove the holiday.');
    expect(host.textContent).toContain('Saved, but the list could not be refreshed.');
  });

  it('shows the API error inside the holiday dialog and keeps it open', async () => {
    m.get.mockResolvedValue(FULL);
    m.addClosure.mockRejectedValue({ response: { data: { error: 'A holiday cannot last more than 366 days.' } } });
    await render();
    await click(byLabel('Edit Main office hours'));
    await click(btn('+ Add holiday or closure'));
    await setValue(byLabel('Holiday name'), 'Long');
    await setValue(byLabel('From date'), '2027-01-01');
    await click(btn('Add'));
    expect(document.body.textContent).toContain('A holiday cannot last more than 366 days.');
    expect(byLabel('Holiday name')).toBeTruthy();
  });

  it('sends shorter hours with an edited holiday', async () => {
    m.get.mockResolvedValue(FULL);
    m.updateClosure.mockResolvedValue({});
    await render();
    await click(byLabel('Edit Main office hours'));
    await click(byLabel('Edit Staff event'));
    expect(byLabel('Holiday name').value).toBe('Staff event');
    await setValue(byLabel('Shorter hours until'), '13:00');
    await click(btn('Save'));
    expect(m.updateClosure).toHaveBeenCalledWith(1, 5, {
      name: 'Staff event', start_date: '2026-12-24', end_date: '2026-12-24', open: '08:00', close: '13:00',
    });
  });

  it('checks a time and shows the answer in words', async () => {
    m.get.mockResolvedValue(FULL);
    m.check.mockResolvedValue({ open: false, reason: 'holiday', closure_name: 'Staff event', next_change_at: '2026-12-25T04:00:00.000Z', timezone: 'Asia/Dubai' });
    await render();
    await click(byLabel('Edit Main office hours'));
    await setValue(byLabel('Date to check'), '2026-12-24');
    await setValue(byLabel('Time to check'), '13:30');
    await click(btn('Check'));
    expect(m.check).toHaveBeenCalledWith(1, '2026-12-24', '13:30');
    const t = byLabel('Check result').textContent;
    expect(t).toContain('Closed · Staff event');
    expect(t).toContain('Holiday or closure.');
    expect(t).toContain('Opens 25 Dec 08:00'); // 04:00Z in Dubai
  });
});

describe('weekly hours helpers', () => {
  it('round-trips hours through the editor model, Monday first', () => {
    const hours = [{ weekday: 0, open: '10:00', close: '14:00' }, { weekday: 1, open: '08:00', close: '12:00' }, { weekday: 1, open: '13:00', close: '18:00' }];
    expect(hoursFromDays(daysFromHours(hours))).toEqual([
      { weekday: 1, open: '08:00', close: '12:00' }, { weekday: 1, open: '13:00', close: '18:00' }, { weekday: 0, open: '10:00', close: '14:00' },
    ]);
  });
  it('allows a night shift and 24:00, rejects equal times and a missing name', () => {
    const d = daysFromHours([{ weekday: 5, open: '22:00', close: '06:00' }, { weekday: 6, open: '00:00', close: '24:00' }]);
    expect(scheduleError('A', d)).toBeNull();
    expect(scheduleError('  ', d)).toMatch(/name/);
    expect(scheduleError('A', daysFromHours([{ weekday: 2, open: '08:00', close: '08:00' }]))).toMatch(/Tuesday.*same/);
  });
});

describe('Business hours — do calls follow these hours (M4b status line)', () => {
  const line = () => byLabel('Do calls follow these hours');

  it('switched on and written: says calls follow the hours, with when the phone system was updated', async () => {
    m.phoneStatus.mockResolvedValue({ enabled: true, ok: true, last_written_at: new Date(Date.now() - 2 * 60_000).toISOString(), files: 2, error: null });
    await render();
    expect(line().dataset.tone).toBe('ok');
    expect(line().textContent).toBe('Calls follow these hours · phone system updated 2 min ago');
  });

  it('switched on but the write failed: amber, callers go to the queue as normal, with the reason for IT', async () => {
    m.phoneStatus.mockResolvedValue({ enabled: true, ok: false, last_written_at: null, files: 0, error: 'The hours folder cannot be written.' });
    await render();
    expect(line().dataset.tone).toBe('warn');
    expect(line().className).toContain('border-lamp-warn');
    expect(line().textContent).toContain('The phone system could not be updated — callers go to the queue as normal.');
    expect(line().textContent).toContain('The hours folder cannot be written.');
  });

  it('not switched on: grey line that calls do not follow the hours yet', async () => {
    await render();
    expect(line().dataset.tone).toBe('off');
    expect(line().textContent).toBe('Calls do not follow these hours yet (phone system step not switched on).');
    expect(host.textContent).not.toContain('Calls follow these hours ·');
  });

  it('status cannot be loaded: says so instead of guessing, the list still shows', async () => {
    m.phoneStatus.mockRejectedValue(new Error('404'));
    await render();
    expect(line().textContent).toBe('Could not check whether calls follow these hours.');
    expect(host.textContent).toContain('Main office hours');
  });
});
