/**
 * Queue form: all mod_callcenter options, the position announcement, "When nobody answers",
 * and the Apply to FreeSWITCH button.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const m = vi.hoisted(() => ({
  queues: vi.fn(), drift: vi.fn(), update: vi.fn(), create: vi.fn(), agents: vi.fn(),
  cbGet: vi.fn(), cbSave: vi.fn(), hoursGet: vi.fn(), hoursSave: vi.fn(), schedules: vi.fn(),
  ovGet: vi.fn(), ovSave: vi.fn(), preview: vi.fn(), apply: vi.fn(),
}));
vi.mock('../../api/client.js', () => ({
  Queues: {
    list: m.queues, drift: m.drift, update: m.update, create: m.create, get: vi.fn(), remove: vi.fn(),
    addTier: vi.fn(), setTier: vi.fn(), removeTier: vi.fn(), callbackSettings: m.cbGet, saveCallbackSettings: m.cbSave,
    hours: m.hoursGet, saveHours: m.hoursSave, overflow: m.ovGet, saveOverflow: m.ovSave,
    previewXml: m.preview, applyXml: m.apply,
  },
  Schedules: { list: m.schedules },
  Agents: { list: m.agents },
}));
vi.mock('../../hooks/useAuth.js', () => ({ useAuth: () => ({ user: { role: 'admin', username: 'admin' } }) }));

const { default: Queues } = await import('../Queues.jsx');
const { HOURS_DEFAULTS } = await import('../../components/queues/QueueHoursFields.jsx');
const { CALLBACK_DEFAULTS } = await import('../../components/queues/CallbackSettingsFields.jsx');
const { OVERFLOW_DEFAULTS, overflowError, overflowPayload } = await import('../../components/queues/QueueOverflowFields.jsx');
const { STRATEGIES, optionsError, OPTION_DEFAULTS, optionsFromQueue } = await import('../../components/queues/QueueOptionsFields.jsx');
const { resultLines } = await import('../../components/queues/ApplyToFreeswitch.jsx');

let host; let root;
const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
const click = async (el) => { await act(async () => { el.click(); }); await flush(); };
const byLabel = (l) => document.querySelector(`[aria-label="${l}"]`);
const button = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent.includes(text));
const setValue = (el, v) => act(async () => {
  const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
  el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
});
const QUEUES = [
  { name: 'billing@default', display_name: 'Billing', strategy: 'ring-all', max_wait_time: 300, max_queue_size: 50, sla_seconds: 20,
    announce_sound: 'ivr/hold.wav', announce_frequency: 30, tier_rules_apply: true },
  { name: 'sales@default', display_name: 'Sales', strategy: 'round-robin', max_wait_time: 300, max_queue_size: 50, sla_seconds: 20 },
];

beforeEach(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.values(m).forEach((f) => f.mockReset());
  host = document.createElement('div'); document.body.appendChild(host);
  root = createRoot(host);
  m.queues.mockResolvedValue(QUEUES); m.agents.mockResolvedValue([]); m.drift.mockResolvedValue({ drift: [] });
  m.cbGet.mockResolvedValue(CALLBACK_DEFAULTS); m.cbSave.mockResolvedValue({}); m.update.mockResolvedValue({});
  m.schedules.mockResolvedValue([]); m.hoursGet.mockResolvedValue({ ...HOURS_DEFAULTS }); m.hoursSave.mockResolvedValue({});
  m.ovGet.mockResolvedValue({ ...OVERFLOW_DEFAULTS, tts: { enabled: true }, phone_system: { enabled: true } });
  m.ovSave.mockResolvedValue({});
  await act(async () => root.render(createElement(Queues)));
  await flush();
});
afterEach(() => { act(() => root.unmount()); host.remove(); document.body.innerHTML = ''; });

describe('queue form — FreeSWITCH options', () => {
  it('offers every mod_callcenter strategy with a hint', async () => {
    expect(STRATEGIES.map((s) => s.value)).toEqual(['longest-idle-agent', 'round-robin', 'top-down', 'agent-with-least-talk-time',
      'agent-with-fewest-calls', 'sequentially-by-agent-order', 'ring-all', 'ring-progressively', 'random']);
    await click(byLabel('Edit queue Billing'));
    expect(document.body.textContent).toContain('All free agents ring at once');
  });
  it('loads the saved options and sends them with the queue', async () => {
    await click(byLabel('Edit queue Billing'));
    expect(byLabel('Repeating announcement').value).toBe('ivr/hold.wav');
    await setValue(byLabel('Max wait with no agent logged in (sec)'), '20');
    await click(button('Save Queue'));
    const [name, body] = m.update.mock.calls[0];
    expect(name).toBe('billing@default');
    expect(body).toMatchObject({ announceSound: 'ivr/hold.wav', announceFrequency: 30, tierRulesApply: true,
      maxWaitTimeNoAgent: 20, mohSound: 'local_stream://moh', positionAnnounceEnabled: false });
  });
  it('option defaults and checks', () => {
    expect(optionsFromQueue({})).toEqual(OPTION_DEFAULTS);
    expect(optionsError({ ...OPTION_DEFAULTS, announceSound: 'a b.wav' })).toMatch(/Announcement sound/);
    expect(optionsError({ ...OPTION_DEFAULTS, positionAnnounceEnabled: true, positionAnnounceText: 'You are next' })).toMatch(/\{n\}/);
    expect(optionsError({ ...OPTION_DEFAULTS, positionAnnounceEnabled: true, positionAnnounceInterval: 5 })).toMatch(/15 to 3600/);
    expect(optionsError({ ...OPTION_DEFAULTS, positionAnnounceEnabled: true, positionAnnounceText: 'You are number {n}.' })).toBeNull();
  });
});

describe('queue form — When nobody answers', () => {
  it('saves the steps after the queue', async () => {
    await click(byLabel('Edit queue Billing'));
    const section = byLabel('When nobody answers');
    expect(section.textContent).toContain('cc_overflow.lua billing@default');
    await click([...section.querySelectorAll('input[type=checkbox]')][0]);
    await setValue(byLabel('Retries'), '2');
    const voicemail = [...section.querySelectorAll('input[type=radio]')].find((r) => r.parentElement.textContent.includes('voicemail'));
    await click(voicemail);
    await setValue(byLabel('Voicemail box'), '1000');
    await click(button('Save Queue'));
    expect(m.update).toHaveBeenCalled();
    expect(m.ovSave).toHaveBeenCalledWith('billing@default', expect.objectContaining({
      enabled: true, retries: 2, final_action: 'voicemail', final_target: '1000' }));
  });
  it('checks in plain words before saving', () => {
    expect(overflowError({ ...OVERFLOW_DEFAULTS })).toBeNull();
    expect(overflowError({ ...OVERFLOW_DEFAULTS, enabled: true, final_action: 'transfer' })).toMatch(/transferred/);
    expect(overflowError({ ...OVERFLOW_DEFAULTS, enabled: true, retries: 11 })).toMatch(/0 to 10/);
    expect(overflowError({ ...OVERFLOW_DEFAULTS, enabled: true, final_message: 'bad name.wav' })).toMatch(/sound file/);
    expect(overflowPayload({ ...OVERFLOW_DEFAULTS, announce_text: '  ' }).announce_text).toBeNull();
  });
});

describe('Apply to FreeSWITCH', () => {
  it('shows the preview, applies, and lists the result', async () => {
    m.preview.mockResolvedValue('<configuration name="callcenter.conf"/>');
    m.apply.mockResolvedValue({ written: true, file: 'callcenter.conf.xml', backupFile: 'callcenter.conf.xml.bak-1', reloaded: true,
      kept: { queues: ['hand@default'], agents: [] },
      live: [{ name: 'billing@default', action: 'reload', ok: true }, { name: 'sales@default', action: 'reload-skipped', ok: false, message: '2 caller(s) in the queue; export again when it is empty.' }] });
    await click(button('Apply to FreeSWITCH'));
    expect(byLabel('Configuration preview').textContent).toContain('callcenter.conf');
    await click(button('Apply now'));
    const text = byLabel('Apply result').textContent;
    expect(text).toContain('Saved callcenter.conf.xml');
    expect(text).toContain('hand@default');
    expect(text).toContain('billing@default: updated');
    expect(text).toContain('sales@default: not updated yet');
    expect(m.queues).toHaveBeenCalledTimes(2);   // page reloaded (drift warning refreshed)
  });
  it('not written → the reason', () => {
    expect(resultLines({ written: false, reason: 'FreeSWITCH config folder unknown' })).toEqual([{ ok: false, text: 'FreeSWITCH config folder unknown' }]);
  });
});
