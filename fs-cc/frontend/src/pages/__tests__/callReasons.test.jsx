/**
 * IVR business reporting — admin UI: Reports → Call reasons, and CDR category columns/filters.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const m = vi.hoisted(() => ({ callReasons: vi.fn(), cdr: vi.fn(), queues: vi.fn() }));
vi.mock('../../api/client.js', () => ({
  Reports: { callReasons: m.callReasons, cdr: m.cdr },
  Queues: { list: m.queues },
}));

const { default: CallReasonsTab } = await import('../../components/reports/CallReasonsTab.jsx');
const { default: CDRTable } = await import('../../components/reports/CDRTable.jsx');
const { buildCdrCsv } = await import('../../lib/cdrCsv.js');
const { buildKpiCsv, groupMatches } = await import('../../lib/callReasons.js');

const G = (row, col, offered, extra = {}) => ({
  row, col, offered, answered: offered - 1, abandoned: 1, abandon_pct: 10, avg_wait: 41, avg_talk: 348, sla_pct: 83, ...extra,
});
const SAMPLE = {
  categories: [
    { key: 'language', name: 'Language', values: [{ value: 'Arabic', calls: 120 }, { value: 'English', calls: 85 }], unclassified: 9 },
    { key: 'service', name: 'Service', values: [{ value: 'Network', calls: 95 }, { value: 'Computer', calls: 80 }], unclassified: 9 },
  ],
  matrix: {
    rows: 'language', cols: 'service',
    cells: [
      { row: 'Arabic', col: 'Network', calls: 60 }, { row: 'Arabic', col: 'Computer', calls: 40 },
      { row: 'English', col: 'Network', calls: 35 }, { row: 'English', col: 'Computer', calls: 40 },
    ],
  },
  kpis: {
    by: 'pair',
    groups: [G('English', 'Network', 35), G('Arabic', 'Network', 60), G(null, null, 9, { sla_pct: null })],
    total: G(null, null, 104, { abandon_pct: 11.2 }),
  },
};

let host; let root;
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
const render = async (el) => { await act(async () => root.render(el)); await flush(); };
const text = () => host.textContent;

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.values(m).forEach((f) => f.mockReset());
  m.queues.mockResolvedValue([{ name: 'net', display_name: 'Network support' }]);
  host = document.createElement('div'); document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); document.body.innerHTML = ''; });

describe('Call reasons tab', () => {
  it('renders breakdowns with Not classified, the matrix and the KPI table with totals', async () => {
    m.callReasons.mockResolvedValue(SAMPLE);
    await render(createElement(CallReasonsTab, { from: '2026-12-01', to: '2026-12-07', technical: 'RAW' }));
    expect(host.querySelector('[data-testid="breakdown-language"]').textContent).toContain('Arabic');
    expect(host.querySelector('[data-testid="breakdown-service"]').textContent).toContain('Not classified');
    expect(host.querySelector('[data-testid="matrix"]').textContent).toContain('Total');
    expect(host.querySelector('[data-testid="kpi-total"]').textContent).toContain('104');
    expect(host.querySelector('[data-testid="kpi-total"]').textContent).toContain('11.2%');
    expect(text()).toContain('0:41');          // avg wait formatted m:ss
    expect(text()).toContain('5:48');          // avg talk
    expect(m.callReasons).toHaveBeenCalledTimes(1);
    expect(m.callReasons.mock.calls[0][0]).toMatchObject({ from: '2026-12-01', to: '2026-12-07' });
  });

  it('shows "—" (not 0) for missing SLA', async () => {
    m.callReasons.mockResolvedValue(SAMPLE);
    await render(createElement(CallReasonsTab, { from: 'a', to: 'b' }));
    const rows = [...host.querySelectorAll('[data-testid="kpi-table"] tbody tr')];
    expect(rows[2].textContent).toContain('Not classified');
    expect(rows[2].textContent.endsWith('—')).toBe(true);
  });

  it('clicking a matrix cell highlights its KPI row', async () => {
    m.callReasons.mockResolvedValue(SAMPLE);
    await render(createElement(CallReasonsTab, { from: 'a', to: 'b' }));
    expect(host.querySelector('[data-selected="true"]')).toBeNull();
    const btn = [...host.querySelectorAll('[data-testid="matrix"] button')].find((b) => b.textContent === '60');
    await act(async () => { btn.click(); });
    const hit = host.querySelectorAll('[data-selected="true"]');
    expect(hit).toHaveLength(1);
    expect(hit[0].textContent).toContain('Arabic');
    expect(hit[0].textContent).toContain('Network');
    expect(host.querySelector('[data-testid="matrix-selected"]').textContent).toContain('Arabic · Network');
  });

  it('switches KPI grouping and asks the API for it', async () => {
    m.callReasons.mockResolvedValue(SAMPLE);
    await render(createElement(CallReasonsTab, { from: 'a', to: 'b' }));
    m.callReasons.mockResolvedValue({ ...SAMPLE, kpis: { by: 'rows', groups: [G('Arabic', null, 120)], total: G(null, null, 120) } });
    const lang = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Language' && b.getAttribute('aria-pressed') != null);
    await act(async () => { lang.click(); }); await flush();
    expect(m.callReasons).toHaveBeenCalledTimes(2);
    expect(m.callReasons.mock.calls[1][0]).toMatchObject({ kpi_by: 'rows', rows: 'language', cols: 'service' });
    expect(host.querySelector('[data-testid="kpi-table"] thead').textContent).not.toContain('Service');
  });

  it('with one category, fetches KPIs again by that category so its rows show (lab 2026-12-09)', async () => {
    const ONE = {
      categories: [{ key: 'service', name: 'Service', values: [{ value: 'Network', calls: 1 }, { value: 'Other', calls: 1 }], unclassified: 42 }],
      matrix: { rows: 'service', cols: null, cells: [] },
    };
    m.callReasons
      .mockResolvedValueOnce({ ...ONE, kpis: { by: 'pair', groups: [], total: G(null, null, 44) } })
      .mockResolvedValueOnce({ ...ONE, kpis: { by: 'rows', groups: [G(null, null, 42), G('Network', null, 1), G('Other', null, 1)], total: G(null, null, 44) } });
    await render(createElement(CallReasonsTab, { from: 'a', to: 'b' })); await flush();
    expect(m.callReasons).toHaveBeenCalledTimes(2);
    expect(m.callReasons.mock.calls[1][0]).toMatchObject({ rows: 'service', kpi_by: 'rows' });
    const t = host.querySelector('[data-testid="kpi-table"] tbody').textContent;
    expect(t).toContain('Network');
    expect(t).toContain('Other');
    expect(t).toContain('Not classified');
  });

  it('shows the empty state when no labels exist yet', async () => {
    m.callReasons.mockResolvedValue({ categories: [], matrix: null, kpis: null });
    await render(createElement(CallReasonsTab, { from: 'a', to: 'b' }));
    expect(host.querySelector('[data-testid="call-reasons-empty"]').textContent)
      .toBe('No call reasons yet — add Reporting labels to a menu in the IVR designer.');
  });

  it('keeps the raw keypress view collapsed until opened', async () => {
    m.callReasons.mockResolvedValue(SAMPLE);
    await render(createElement(CallReasonsTab, { from: 'a', to: 'b', technical: 'RAW-KEYPRESSES' }));
    expect(text()).not.toContain('RAW-KEYPRESSES');
    const t = [...host.querySelectorAll('button')].find((b) => b.textContent.includes('Keypresses (technical)'));
    await act(async () => { t.click(); });
    expect(text()).toContain('RAW-KEYPRESSES');
  });

  it('exports the KPI table as CSV text', () => {
    const csv = buildKpiCsv(SAMPLE, { rows: 'Language', cols: 'Service' }).split('\n');
    expect(csv[0]).toBe('Language,Service,Offered,Answered,Abandoned,Abandon %,Avg wait (s),Avg talk (s),SLA %');
    expect(csv[2].startsWith('Arabic,Network,60')).toBe(true);
    expect(csv[csv.length - 1].startsWith('Total,')).toBe(true);
    expect(groupMatches('rows', { row: 'Arabic', col: 'X' }, { row: 'Arabic', col: 'Y' })).toBe(true);
  });
});

describe('CDR call-reason columns', () => {
  const ROWS = [
    { call_uuid: 'u1', ani: '050', dnis: '2222', queue_name: 'net', disposition: 'answered', tags: { language: 'Arabic', service: 'Network', region: 'North' } },
    { call_uuid: 'u2', ani: '055', dnis: '7352', queue_name: 'sap', disposition: 'answered', tags: {} },
  ];
  const CATS = [...SAMPLE.categories, { key: 'region', name: 'Region', values: [{ value: 'North', calls: 3 }], unclassified: 0 }];

  it('shows the first two categories by default, "—" for unclassified calls', async () => {
    m.cdr.mockResolvedValue(ROWS);
    m.callReasons.mockResolvedValue({ ...SAMPLE, categories: CATS });
    await render(createElement(CDRTable, { from: 'a', to: 'b' }));
    const heads = [...host.querySelectorAll('thead th')].map((t) => t.textContent);
    expect(heads).toContain('Language'); expect(heads).toContain('Service'); expect(heads).not.toContain('Region');
    expect(host.querySelectorAll('[data-testid="cdr-tag-language"]')[0].textContent).toBe('Arabic');
    expect(host.querySelectorAll('[data-testid="cdr-tag-service"]')[1].textContent).toBe('—');
  });

  it('filters by a category with tag_<key> and has no category columns without labels', async () => {
    m.cdr.mockResolvedValue(ROWS);
    m.callReasons.mockResolvedValue(SAMPLE);
    await render(createElement(CDRTable, { from: 'a', to: 'b' }));
    const sel = host.querySelector('select[aria-label="Language filter"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, 'Arabic');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    expect(m.cdr.mock.calls.at(-1)[0]).toMatchObject({ tag_language: 'Arabic' });

    m.cdr.mockResolvedValue([{ call_uuid: 'u3', disposition: 'answered' }]);
    m.callReasons.mockResolvedValue({ categories: [], matrix: null, kpis: null });
    await act(async () => root.render(createElement(CDRTable, { from: 'c', to: 'd' }))); await flush();
    expect([...host.querySelectorAll('thead th')].map((t) => t.textContent)).not.toContain('Language');
  });

  it('CSV gets one extra column per category', () => {
    const csv = buildCdrCsv(ROWS, CATS).split('\n');
    expect(csv[0].endsWith(',Language,Service,Region')).toBe(true);
    expect(csv[1].endsWith(',Arabic,Network,North')).toBe(true);
    expect(csv[2].endsWith(',,,')).toBe(true);
    expect(buildCdrCsv(ROWS).split('\n')[0].endsWith('end_time')).toBe(true);
  });
});
