/**
 * Call reasons — ESL header parsing, call_tags upsert and the never-throw guarantee.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockQuery = vi.fn();
vi.mock('../../../db/pool.js', () => ({ query: (...a) => mockQuery(...a) }));

const { parseCallTags, saveCallTags, captureCallTags } = await import('../../../services/callTags.js');

// A modesl-like event: headers array + getHeader
const evt = (h) => ({
  headers: Object.entries(h).map(([name, value]) => ({ name, value })),
  getHeader: (n) => h[n],
});

beforeEach(() => mockQuery.mockReset());

describe('parseCallTags', () => {
  it('reads tag, digit, category name and menu per key', () => {
    const tags = parseCallTags(evt({
      variable_cx_tag_language: 'Arabic', variable_cx_digit_language: '2',
      variable_cx_tagname_language: 'Language', variable_cx_tagmenu_language: 'Main IVR',
      variable_cx_tag_service: 'Network', variable_cx_digit_service: '2',
      'Unique-ID': 'abc',
    }));
    expect(tags).toEqual([
      { key: 'language', value: 'Arabic', digit: '2', category: 'Language', menuName: 'Main IVR' },
      { key: 'service', value: 'Network', digit: '2', category: null, menuName: null },
    ]);
  });
  it('works with hand-made dialplan variables (tag only)', () => {
    expect(parseCallTags(evt({ variable_cx_tag_region: 'North' }))).toEqual([
      { key: 'region', value: 'North', digit: null, category: null, menuName: null }]);
  });
  it('ignores invalid keys, empty values and unrelated headers', () => {
    const tags = parseCallTags(evt({
      'variable_cx_tag_Bad-Key': 'x', variable_cx_tag_: 'x', variable_cx_tag_ok: '   ',
      ['variable_cx_tag_' + 'a'.repeat(33)]: 'x', variable_cx_digit_language: '1', variable_other: 'y',
    }));
    expect(tags).toEqual([]);
  });
  it('cuts long values to the column sizes and strips control characters', () => {
    const [t] = parseCallTags(evt({
      variable_cx_tag_service: 'N'.repeat(100) + '\n', variable_cx_digit_service: '12345678',
      variable_cx_tagname_service: 'C'.repeat(80), variable_cx_tagmenu_service: 'M'.repeat(300),
    }));
    expect(t.value).toHaveLength(64);
    expect(t.digit).toHaveLength(4);
    expect(t.category).toHaveLength(40);
    expect(t.menuName).toHaveLength(128);
    expect(parseCallTags(evt({ variable_cx_tag_x: 'a\u0000b\nc' }))[0].value).toBe('a b c');
  });
  it('never throws on junk input', () => {
    for (const bad of [null, undefined, 5, {}, { headers: 'x' }, { headers: [null, {}] }]) {
      expect(() => parseCallTags(bad)).not.toThrow();
    }
  });
});

describe('saveCallTags', () => {
  it('upserts one row per key (last choice wins via ON CONFLICT DO UPDATE)', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const n = await saveCallTags('u1', [
      { key: 'language', value: 'Arabic', digit: '2', category: 'Language', menuName: 'IVR' },
      { key: 'service', value: 'Network', digit: '2', category: 'Service', menuName: 'IVR' },
    ]);
    expect(n).toBe(2);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO call_tags/);
    expect(sql).toMatch(/ON CONFLICT \(call_uuid, category_key\) DO UPDATE/);
    expect(params).toEqual(['u1', 'language', 'Language', 'Arabic', '2', 'IVR']);
  });
  it('a failing insert is swallowed and the others still run', async () => {
    mockQuery.mockRejectedValueOnce(new Error('boom')).mockResolvedValue({ rows: [] });
    const n = await saveCallTags('u1', [
      { key: 'a', value: 'x' }, { key: 'b', value: 'y' }]);
    expect(n).toBe(1);
  });
  it('does nothing without a call or tags', async () => {
    expect(await saveCallTags(null, [{ key: 'a', value: 'x' }])).toBe(0);
    expect(await saveCallTags('u', [])).toBe(0);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('captureCallTags', () => {
  it('finds the calls row by channel uuid (calls.vdn) and stores the tags', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ call_uuid: 'call-9' }] }).mockResolvedValue({ rows: [] });
    const n = await captureCallTags(evt({ variable_cx_tag_language: 'Arabic' }), 'chan-1');
    expect(n).toBe(1);
    expect(mockQuery.mock.calls[0][0]).toMatch(/vdn = \$1/);
    expect(mockQuery.mock.calls[0][1]).toEqual(['chan-1']);
    expect(mockQuery.mock.calls[1][1][0]).toBe('call-9');
  });
  it('uses a given call uuid without a lookup', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    await captureCallTags(evt({ variable_cx_tag_language: 'Arabic' }), 'chan-1', 'call-2');
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockQuery.mock.calls[0][1][0]).toBe('call-2');
  });
  it('no tags → no queries; no matching call → nothing stored', async () => {
    expect(await captureCallTags(evt({ 'Unique-ID': 'x' }), 'x')).toBe(0);
    expect(mockQuery).not.toHaveBeenCalled();
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await captureCallTags(evt({ variable_cx_tag_a: 'b' }), 'x')).toBe(0);
  });
  it('never throws when the database fails', async () => {
    mockQuery.mockRejectedValueOnce(new Error('db down'));
    await expect(captureCallTags(evt({ variable_cx_tag_a: 'b' }), 'x')).resolves.toBe(0);
  });
});
