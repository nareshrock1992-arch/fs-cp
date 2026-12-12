/**
 * Queue announcements: typed text → Piper wav files (ttsService) and
 * "you are caller number N" (positionAnnouncer).
 * Run: cd backend && npx vitest run src/__tests__/unit/queueAnnouncements.test.js
 */
import { describe, it, expect, afterEach } from 'vitest';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ttsTextError, ttsFileName, positionTexts, positionText, createTtsSync, synthesize, POSITION_MAX,
} from '../../../services/ttsService.js';
import { waitingOrder, positionFile, createPositionAnnouncer } from '../../../services/positionAnnouncer.js';
import { renderOverflowFile, DEFAULT_OVERFLOW } from '../../../services/overflowFileService.js';

const quiet = { log: () => {}, error: () => {} };
const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(60)]);

describe('typed announcement text', () => {
  it('checks text in plain words; {n} only for the position text', () => {
    expect(ttsTextError('All our agents are busy. Please stay on the line!')).toBeNull();
    expect(ttsTextError('')).toBeNull();
    expect(ttsTextError('<speak>')).toMatch(/letters, digits/);
    expect(ttsTextError('x'.repeat(301))).toMatch(/300/);
    expect(ttsTextError('You are number {n}')).toMatch(/only works/);
    expect(ttsTextError('You are next', { position: true })).toMatch(/Put \{n\}/);
    expect(ttsTextError('Sie sind Anrufer Nummer {n}.', { position: true })).toBeNull();
  });
  it('same text, voice and rate → same file; different → different', () => {
    const a = ttsFileName('Hello  there', { voice: 'v', sampleRate: 8000 });
    expect(a).toMatch(/^tts_[0-9a-f]{20}\.wav$/);
    expect(ttsFileName('Hello there', { voice: 'v', sampleRate: 8000 })).toBe(a);
    expect(ttsFileName('Hello there', { voice: 'w', sampleRate: 8000 })).not.toBe(a);
  });
  it('position template expands for 1..POSITION_MAX', () => {
    const t = positionTexts('You are caller number {n}.');
    expect(t).toHaveLength(POSITION_MAX);
    expect(t[3]).toBe('You are caller number 4.');
    expect(positionTexts(null)).toEqual([]);
  });
  it('overflow file uses the Piper file for typed text, else the recording', () => {
    const txt = renderOverflowFile('q', { ...DEFAULT_OVERFLOW, enabled: true, announce_text: 'Busy', announce_message: 'x.wav',
      final_message: 'bye.wav' }, (t) => `tts_${t}.wav`);
    expect(txt).toContain('announce=tts_Busy.wav\n');
    expect(txt).toContain('final_message=bye.wav\n');
  });
});

describe('Piper call', () => {
  it('posts text, voice and rate; returns the wav', async () => {
    let sent;
    const fetchImpl = async (url, opts) => { sent = { url, body: JSON.parse(opts.body) };
      return { ok: true, arrayBuffer: async () => WAV }; };
    const buf = await synthesize('Hi', { url: 'http://piper:5000', voice: 'v1', sampleRate: 8000, fetchImpl });
    expect(buf.toString('ascii', 0, 4)).toBe('RIFF');
    expect(sent).toEqual({ url: 'http://piper:5000/synthesize', body: { text: 'Hi', voice: 'v1', sample_rate: 8000, channels: 1 } });
  });
  it('errors in plain words', async () => {
    await expect(synthesize('Hi', { url: null })).rejects.toThrow(/PIPER_URL/);
    await expect(synthesize('Hi', { url: 'http://p', fetchImpl: async () => ({ ok: false, status: 503 }) })).rejects.toThrow(/HTTP 503/);
    await expect(synthesize('Hi', { url: 'http://p', fetchImpl: async () => ({ ok: true, arrayBuffer: async () => Buffer.from('nope') }) }))
      .rejects.toThrow(/wav/);
  });
});

describe('TTS sync', () => {
  const tmp = [];
  afterEach(async () => { for (const d of tmp.splice(0)) await fsp.rm(d, { recursive: true, force: true }); });

  it('makes missing files, keeps existing ones, removes unused ones', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cc-tts-')); tmp.push(dir);
    await fsp.mkdir(path.join(dir, 'sounds'));
    const name = (t) => `tts_${Buffer.from(t).toString('hex')}.wav`;
    await fsp.writeFile(path.join(dir, 'sounds', name('Keep')), 'old');
    await fsp.writeFile(path.join(dir, 'sounds', name('Gone')), 'old');
    await fsp.writeFile(path.join(dir, 'sounds', 'my_recording.wav'), 'x');
    const made = [];
    const s = createTtsSync({ getDir: () => dir, getUrl: () => 'http://p', loadTexts: async () => ['Keep', 'New one', 'New one'],
      synth: async (t) => { made.push(t); return WAV; }, fileName: name, log: quiet });
    await s.syncAll();
    expect(made).toEqual(['New one']);
    expect((await fsp.readdir(path.join(dir, 'sounds'))).sort()).toEqual([name('Keep'), name('New one'), 'my_recording.wav'].sort());
    expect(s.getStatus()).toMatchObject({ enabled: true, ok: true, pending: 0, made: 1 });
  });
  it('Piper down → stops early, says so, tries again next time; off without PIPER_URL', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cc-tts-')); tmp.push(dir);
    let calls = 0;
    const s = createTtsSync({ getDir: () => dir, getUrl: () => 'http://p', loadTexts: async () => ['A', 'B', 'C'],
      synth: async () => { calls += 1; throw new Error('fetch failed'); }, fileName: (t) => `tts_${t}.wav`, log: quiet });
    await s.syncAll();
    expect(calls).toBe(1);
    expect(s.getStatus()).toMatchObject({ ok: false });
    expect(s.getStatus().error).toMatch(/could not be made yet/);
    const off = createTtsSync({ getDir: () => dir, getUrl: () => null, loadTexts: async () => { throw new Error('x'); } });
    await off.syncAll();
    expect(off.getStatus().enabled).toBe(false);
  });
});

describe('position announcement', () => {
  const NOW = 1_800_000_000;
  const m = (uuid, joined, extra = {}) => ({ session_uuid: uuid, joined_epoch: String(joined), system_epoch: String(joined),
    base_score: '0', skill_score: '0', state: 'Waiting', ...extra });

  it('orders waiting callers like mod_callcenter (score = base score + time waited)', () => {
    const order = waitingOrder([m('c-3333333', NOW - 10), m('a-1111111', NOW - 100), m('t-0000000', NOW - 500, { state: 'Trying' }),
      m('b-2222222', NOW - 50, { base_score: '200' })], NOW);
    expect(order.map((x) => [x.uuid, x.position])).toEqual([['b-2222222', 1], ['a-1111111', 2], ['c-3333333', 3]]);
  });
  it('file: Piper text file, or the recording position_<n>.wav; none above the maximum', () => {
    const d = { ttsDir: '/fs/cc-hours/sounds', soundsDir: '/fs/sounds', fileName: (t) => `[${t}]` };
    expect(positionFile({ position_announce_text: 'You are number {n}.' }, 3, d)).toBe('/fs/cc-hours/sounds/[You are number 3.]');
    expect(positionFile({}, 3, d)).toBe('/fs/sounds/cc/position_3.wav');
    expect(positionFile({}, POSITION_MAX + 1, d)).toBeNull();
  });

  function setup({ members, files = null, interval = 60, text = null, connected = true }) {
    let t = NOW * 1000;
    const cmds = [];
    const esl = async (c) => {
      cmds.push(c);
      if (c === 'global_getvar cc_hours_dir') return '/fs/cc-hours';
      if (c === 'global_getvar storage_dir') return '/fs/storage';
      if (c === 'global_getvar sounds_dir') return '/fs/sounds';
      if (c.startsWith('file_exists ')) return files === null || files.includes(c.slice(12)) ? 'true' : 'false';
      return '+OK';
    };
    const a = createPositionAnnouncer({ esl, listMembers: async () => members, isConnected: () => connected, now: () => t, log: quiet,
      loadQueues: async () => [{ name: 'support@default', position_announce_interval: interval, position_announce_text: text, time_base_score: 'queue' }] });
    return { a, cmds, advance: (s) => { t += s * 1000; } };
  }

  it('announces each waiting caller their place once the interval has passed, then every interval', async () => {
    const members = [m('aaaa-1111', NOW - 70), m('bbbb-2222', NOW - 30)];
    const { a, cmds, advance } = setup({ members });
    expect((await a.tick()).map((p) => [p.uuid, p.position, p.file])).toEqual([['aaaa-1111', 1, '/fs/sounds/cc/position_1.wav']]);
    expect(cmds).toContain('uuid_displace aaaa-1111 start /fs/sounds/cc/position_1.wav 0');
    advance(5);
    expect(await a.tick()).toEqual([]);
    advance(30);
    expect((await a.tick()).map((p) => p.uuid)).toEqual(['bbbb-2222']);
    advance(30);
    expect((await a.tick()).map((p) => p.uuid)).toEqual(['aaaa-1111']);
  });
  it('typed text → the Piper file in FreeSWITCH\'s hours folder', async () => {
    const { a } = setup({ members: [m('aaaa-1111', NOW - 70)], text: 'You are caller number {n}.' });
    const [p] = await a.tick();
    expect(p.file).toBe(`/fs/cc-hours/sounds/${ttsFileName(positionText('You are caller number {n}.', 1))}`);
  });
  it('skips files FreeSWITCH does not have, and does nothing while ESL is down', async () => {
    const { a, cmds } = setup({ members: [m('aaaa-1111', NOW - 70)], files: [] });
    expect(await a.tick()).toEqual([]);
    expect(cmds.some((c) => c.startsWith('uuid_displace'))).toBe(false);
    const off = setup({ members: [m('aaaa-1111', NOW - 70)], connected: false });
    expect(await off.a.tick()).toEqual([]);
    expect(off.cmds).toEqual([]);
  });
});
