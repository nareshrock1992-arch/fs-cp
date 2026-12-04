/** M8 part 1 — keyboard shortcut mapping and gating. */
import { describe, expect, it } from 'vitest';
import { shortcutFor, allowedActions, isTypingTarget, SHORTCUTS } from '../shortcuts.js';

const ev = (o) => ({ key: '', code: '', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, repeat: false, target: document.body, ...o });
const textarea = document.createElement('textarea');
const input = document.createElement('input');
const checkbox = Object.assign(document.createElement('input'), { type: 'checkbox' });

describe('shortcutFor', () => {
  it('maps Alt+letter by key code (Mac Option changes event.key)', () => {
    expect(shortcutFor(ev({ altKey: true, code: 'KeyA', key: 'å' }))).toBe('answer');
    expect(shortcutFor(ev({ altKey: true, code: 'KeyX' }))).toBe('hangup');
    expect(shortcutFor(ev({ altKey: true, code: 'KeyM' }))).toBe('mute');
    expect(shortcutFor(ev({ altKey: true, code: 'KeyO' }))).toBe('hold');
    expect(shortcutFor(ev({ altKey: true, code: 'KeyR' }))).toBe('ready');
    expect(shortcutFor(ev({ altKey: true, code: 'KeyN' }))).toBe('notReady');
    expect(shortcutFor(ev({ altKey: true, code: 'KeyZ' }))).toBeNull();
  });
  it('Alt combos work while typing a note; AltGr (Ctrl+Alt), Meta, Shift and key repeat do nothing', () => {
    expect(shortcutFor(ev({ altKey: true, code: 'KeyM', target: textarea }))).toBe('mute');
    expect(shortcutFor(ev({ altKey: true, ctrlKey: true, code: 'KeyA' }))).toBeNull();
    expect(shortcutFor(ev({ altKey: true, metaKey: true, code: 'KeyA' }))).toBeNull();
    expect(shortcutFor(ev({ altKey: true, shiftKey: true, code: 'KeyA' }))).toBeNull();
    expect(shortcutFor(ev({ altKey: true, code: 'KeyA', repeat: true }))).toBeNull();
  });
  it('plain letters never fire; "?" opens help only when not typing', () => {
    expect(shortcutFor(ev({ key: 'a', code: 'KeyA' }))).toBeNull();
    expect(shortcutFor(ev({ key: '?', shiftKey: true }))).toBe('help');
    expect(shortcutFor(ev({ key: '?', shiftKey: true, target: textarea }))).toBeNull();
    expect(shortcutFor(ev({ key: '?', shiftKey: true, target: input }))).toBeNull();
    expect(shortcutFor(ev({ key: '?', shiftKey: true, target: checkbox }))).toBe('help');
  });
  it('isTypingTarget covers contenteditable', () => {
    expect(isTypingTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    expect(isTypingTarget(null)).toBe(false);
  });
  it('every shortcut has a unique code', () => {
    expect(new Set(SHORTCUTS.map((s) => s.code)).size).toBe(SHORTCUTS.length);
  });
});

describe('allowedActions — same rule as the buttons', () => {
  const base = { ringingHere: false, inCall: false, progressing: false, consulting: false, agentStatus: 'On Break', readyBlocked: null };
  it('idle: no call controls; ready allowed unless blocked or already Available', () => {
    const a = allowedActions(base);
    expect([a.answer, a.hangup, a.mute, a.hold]).toEqual([false, false, false, false]);
    expect(a.ready).toBe(true);
    expect(allowedActions({ ...base, readyBlocked: 'Sign in first' }).ready).toBe(false);
    expect(allowedActions({ ...base, agentStatus: 'Available' }).ready).toBe(false);
  });
  it('ringing: answer + reject; in call: hang up, mute, hold; consulting: none of them', () => {
    expect(allowedActions({ ...base, ringingHere: true })).toMatchObject({ answer: true, hangup: true, mute: false });
    expect(allowedActions({ ...base, inCall: true })).toMatchObject({ answer: false, hangup: true, mute: true, hold: true });
    expect(allowedActions({ ...base, inCall: true, consulting: true })).toMatchObject({ hangup: false, mute: false, hold: false });
    expect(allowedActions({ ...base, progressing: true })).toMatchObject({ hangup: true, mute: false });
  });
});
