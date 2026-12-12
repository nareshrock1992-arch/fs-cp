/**
 * Call reasons report / export / CDR tags — response shape and SQL shape.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockQuery = vi.fn();
vi.mock('../../../db/pool.js', () => ({ query: (...a) => mockQuery(...a) }));

const { callReasons, exportReport, getCDRReport, buildCallReasons } =
  await import('../../../controllers/reportsController.js');

const mockRes = () => {
  const res = { headers: {} };
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  res.send = vi.fn().mockReturnValue(res);
  res.setHeader = vi.fn((k, v) => { res.headers[k] = v; });
  return res;
};

const kpi = (o) => ({ offered: 0, answered: 0, abandoned: 0, abandon_pct: '0.0', avg_wait: 0, avg_talk: 0, sla_pct: null, ...o });

// Query order in buildCallReasons: categories, offered total, matrix, groups, total.
function setup({ cat, total = 10, cells = [], groups = [], tot = kpi({ offered: 10 }) }) {
  mockQuery
    .mockResolvedValueOnce({ rows: cat })
    .mockResolvedValueOnce({ rows: [{ n: total }] })
    .mockResolvedValueOnce({ rows: cells })
    .mockResolvedValueOnce({ rows: groups })
    .mockResolvedValueOnce({ rows: [tot] });
}

beforeEach(() => mockQuery.mockReset());

describe('GET /call-reasons', () => {
  it('returns categories (with Not classified), matrix and KPIs', async () => {
    setup({
      cat: [
        { key: 'language', name: 'Language', value: 'Arabic', calls: 5 },
        { key: 'language', name: 'Language', value: 'English', calls: 3 },
        { key: 'service', name: 'Service', value: 'Network', calls: 4 },
      ],
      cells: [{ row: 'Arabic', col: 'Network', calls: 4 }, { row: 'English', col: null, calls: 3 }],
      groups: [{ row: 'Arabic', col: null, ...kpi({ offered: 5, answered: 4, abandoned: 1, abandon_pct: '20.0', sla_pct: '75.0' }) }],
      tot: kpi({ offered: 10, answered: 6, abandoned: 2, abandon_pct: '20.0', avg_wait: 12, avg_talk: 90, sla_pct: '70.5' }),
    });
    const res = mockRes();
    await callReasons({ query: { from: '2026-01-01', to: '2026-01-31', queue: 'q@x' } }, res);
    const body = res.json.mock.calls[0][0];
    expect(body.categories).toEqual([
      { key: 'language', name: 'Language', values: [{ value: 'Arabic', calls: 5 }, { value: 'English', calls: 3 }], unclassified: 2 },
      { key: 'service', name: 'Service', values: [{ value: 'Network', calls: 4 }], unclassified: 6 },
    ]);
    expect(body.matrix).toEqual({ rows: 'language', cols: 'service', cells: [
      { row: 'Arabic', col: 'Network', calls: 4 }, { row: 'English', col: null, calls: 3 }] });
    expect(body.kpis.by).toBe('rows');
    expect(body.kpis.groups[0]).toEqual({ row: 'Arabic', col: null, offered: 5, answered: 4, abandoned: 1,
      abandon_pct: 20, avg_wait: 0, avg_talk: 0, sla_pct: 75 });
    expect(body.kpis.total).toMatchObject({ offered: 10, sla_pct: 70.5, avg_wait: 12, avg_talk: 90 });
  });

  it('uses the Queue Performance population and SLA expression, with bound queue + keys', async () => {
    setup({ cat: [{ key: 'language', name: 'Language', value: 'Arabic', calls: 1 }, { key: 'service', name: 'S', value: 'N', calls: 1 }] });
    await buildCallReasons({ query: { queue: 'q@x', rows: 'service', cols: 'language', kpi_by: 'pair' } });
    const sqls = mockQuery.mock.calls.map((c) => c[0]);
    for (const s of sqls) {
      expect(s).toMatch(/c\.queue_name IS NOT NULL/);
      expect(s).toMatch(/\$3::text IS NULL OR c\.queue_name = \$3/);
    }
    const kpiSql = sqls[3];
    expect(kpiSql).toMatch(/c\.disposition = 'answered'/);
    expect(kpiSql).toMatch(/SELECT sla_seconds FROM queues WHERE name = c\.queue_name/);
    expect(kpiSql).toMatch(/LEFT JOIN call_tags tr .*category_key = \$4/s);
    expect(kpiSql).toMatch(/LEFT JOIN call_tags tc .*category_key = \$5/s);
    expect(mockQuery.mock.calls[3][1].slice(2)).toEqual(['q@x', 'service', 'language']);
  });

  it('kpi_by=cols groups by the column category only', async () => {
    setup({ cat: [{ key: 'language', name: 'L', value: 'A', calls: 1 }, { key: 'service', name: 'S', value: 'N', calls: 1 }] });
    const rep = await buildCallReasons({ query: { kpi_by: 'cols' } });
    expect(rep.kpis.by).toBe('cols');
    const [sql, params] = mockQuery.mock.calls[3];
    expect(sql).toMatch(/tc\.value AS col/);
    expect(sql).not.toMatch(/tr\.value AS row/);
    expect(params[3]).toBe('service');
  });

  it('with no tags: empty categories/matrix, total still returned', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ n: 7 }] })
      .mockResolvedValueOnce({ rows: [kpi({ offered: 7 })] });
    const rep = await buildCallReasons({ query: {} });
    expect(rep.categories).toEqual([]);
    expect(rep.matrix).toEqual({ rows: null, cols: null, cells: [] });
    expect(rep.kpis.groups).toEqual([]);
    expect(rep.kpis.total.offered).toBe(7);
  });

  it('rejects an invalid category key with 400 and runs no query', async () => {
    const res = mockRes();
    await callReasons({ query: { rows: "x'; drop table calls;--" } }, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('export type call-reasons', () => {
  it('writes a CSV with a Not classified row and a Total row', async () => {
    setup({
      cat: [{ key: 'language', name: 'Language', value: 'Arabic', calls: 5 }, { key: 'service', name: 'Service', value: 'Network', calls: 4 }],
      groups: [{ row: 'Arabic', col: 'Network', ...kpi({ offered: 4 }) }, { row: null, col: null, ...kpi({ offered: 6 }) }],
      tot: kpi({ offered: 10 }),
    });
    const res = mockRes();
    await exportReport({ query: { type: 'call-reasons', format: 'csv' } }, res);
    const csv = res.send.mock.calls[0][0].split('\n');
    expect(csv[0]).toBe('rows_category,row,cols_category,col,offered,answered,abandoned,abandon_pct,avg_wait_seconds,avg_talk_seconds,sla_pct');
    expect(csv[1]).toMatch(/^language,Arabic,service,Network,4,/);
    expect(csv[2]).toMatch(/^language,Not classified,service,Not classified,6,/);
    expect(csv[3]).toMatch(/^language,Total,service,,10,/);
    expect(res.headers['Content-Disposition']).toMatch(/call-reasons-.*\.csv/);
  });
});

describe('CDR tags', () => {
  it('selects tags per call and filters by tag_<key>=<value> with bound values', async () => {
    mockQuery.mockResolvedValue({ rows: [{ call_uuid: 'u', tags: { language: 'Arabic' } }] });
    const res = mockRes();
    await getCDRReport({ query: { from: '2026-01-01', to: '2026-01-02', tag_language: 'Arabic', tag_service: 'Network',
      'tag_Bad-Key': 'x', tag_empty: '' } }, res);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/jsonb_object_agg\(ct\.category_key, ct\.value\)[\s\S]*AS tags/);
    expect((sql.match(/EXISTS \(SELECT 1 FROM call_tags ct/g) || []).length).toBe(2);
    expect(params).toEqual(expect.arrayContaining(['language', 'Arabic', 'service', 'Network']));
    expect(params).not.toContain('x');
    expect(res.json.mock.calls[0][0][0].tags).toEqual({ language: 'Arabic' });
  });
  it('without tag filters the SQL has no call_tags EXISTS filter', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    await getCDRReport({ query: {} }, mockRes());
    expect(mockQuery.mock.calls[0][0]).not.toMatch(/EXISTS \(SELECT 1 FROM call_tags/);
  });
});
