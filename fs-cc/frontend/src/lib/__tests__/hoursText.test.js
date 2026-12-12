import { describe, expect, it } from 'vitest';
import { hoursState, describeNextChange, formatRange, closureHours, usedByText, describeCheck, scheduleInUseText } from '../hoursText.js';

describe('hoursText', () => {
  it('names the state in the admin\'s words', () => {
    expect(hoursState({ open: true, reason: 'open' })).toEqual({ label: 'Open', tone: 'open' });
    expect(hoursState({ open: false, reason: 'closed' })).toEqual({ label: 'Closed', tone: 'closed' });
    expect(hoursState({ open: false, reason: 'holiday', closure_name: 'National Day' })).toEqual({ label: 'Closed · National Day', tone: 'holiday' });
    expect(hoursState({ open: true, reason: 'special_hours', closure_name: 'Staff event' }).label).toBe('Open · Staff event hours');
    expect(hoursState(null).label).toBe('—');
  });

  it('describes the next change in the schedule\'s own time zone', () => {
    const now = Date.parse('2026-12-05T08:00:00Z'); // 12:00 in Dubai
    expect(describeNextChange({ open: true, next_change_at: '2026-12-05T14:00:00Z' }, 'Asia/Dubai', now)).toBe('Closes today 18:00');
    expect(describeNextChange({ open: false, next_change_at: '2026-12-06T04:00:00Z' }, 'Asia/Dubai', now)).toBe('Opens tomorrow 08:00');
    expect(describeNextChange({ open: false, next_change_at: '2026-12-09T04:00:00Z' }, 'Asia/Dubai', now)).toMatch(/^Opens Wed, 9 Dec 08:00$|^Opens Wed 9 Dec 08:00$/);
  });

  it('explains an empty next change instead of leaving a blank', () => {
    expect(describeNextChange({ open: true, next_change_at: null }, 'Asia/Dubai')).toMatch(/Always open/);
    expect(describeNextChange({ open: false, next_change_at: null }, 'Asia/Dubai')).toMatch(/does not open/i);
  });

  it('formats holiday ranges without time-zone shifts', () => {
    expect(formatRange('2026-12-24', '2026-12-24')).toBe('24 Dec 2026');
    expect(formatRange('2027-03-30', '2027-04-01')).toBe('30 Mar – 1 Apr 2027');
    expect(formatRange('2026-12-30', '2027-01-02')).toBe('30 Dec 2026 – 2 Jan 2027');
    expect(closureHours({ open: null, close: null })).toBe('Closed all day');
    expect(closureHours({ open: '08:00', close: '12:00' })).toBe('Open 08:00–12:00 only');
    expect(usedByText({ queues: [] })).toBe('—');
    expect(usedByText({ queues: ['A', 'B'] })).toBe('A, B');
  });

  it('writes the check result as one sentence', () => {
    const t = describeCheck({ open: false, reason: 'holiday', closure_name: 'Staff event', next_change_at: '2026-12-25T04:00:00Z', timezone: 'Asia/Dubai' }, 'Asia/Dubai');
    expect(t).toContain('Closed · Staff event.');
    expect(t).toContain('Opens 25 Dec 08:00.');
    expect(t.split('Staff event').length - 1).toBe(1); // the holiday name is said once
  });
});

describe('updatedAgo / phoneStatusLine (M4b)', () => {
  const NOW = Date.parse('2026-12-05T10:00:00Z');
  it('says how long ago in plain words, "—" when unknown', async () => {
    const { updatedAgo } = await import('../hoursText.js');
    expect(updatedAgo('2026-12-05T09:59:40Z', NOW)).toBe('just now');
    expect(updatedAgo('2026-12-05T09:55:00Z', NOW)).toBe('5 min ago');
    expect(updatedAgo('2026-12-05T07:00:00Z', NOW)).toBe('3 h ago');
    expect(updatedAgo('2026-12-02T10:00:00Z', NOW)).toBe('3 days ago');
    expect(updatedAgo(null, NOW)).toBe('—');
  });
  it('one line per state', async () => {
    const { phoneStatusLine } = await import('../hoursText.js');
    expect(phoneStatusLine({ enabled: true, ok: true, last_written_at: null }, NOW).text).toBe('Calls follow these hours · phone system not updated yet');
    expect(phoneStatusLine({ enabled: true, ok: false, error: 'x' }, NOW)).toMatchObject({ tone: 'warn', detail: 'x' });
    expect(phoneStatusLine({ enabled: false }, NOW).tone).toBe('off');
    expect(phoneStatusLine(null, NOW).tone).toBe('off');
  });
});

describe('scheduleInUseText (M4c)', () => {
  it('names the IVRs and campaigns that use the schedule in plain words', () => {
    expect(scheduleInUseText({ error: 'SCHEDULE_IN_USE', used_by: [
      { app: 'enrs', kind: 'ivr', ref_name: 'Main menu' }, { app: 'enrs', kind: 'ivr', ref_name: 'Night line' },
      { app: 'enrs', kind: 'ivr', ref_name: 'Main menu' }, { app: 'enrs', kind: 'ens', ref_name: 'Water outage' }] }))
      .toBe("This schedule can't be deleted. Used by IVR: Main menu, Night line. Used by notification campaign: Water outage.");
    expect(scheduleInUseText({ error: 'SCHEDULE_IN_USE', used_by: [] })).toBe("This schedule can't be deleted. It is still in use.");
  });
  it('null for any other answer (queue message, other errors)', () => {
    expect(scheduleInUseText({ error: 'This schedule is used by a queue (sales).', used_by: { queues: ['sales'] } })).toBeNull();
    expect(scheduleInUseText(undefined)).toBeNull();
  });
});
