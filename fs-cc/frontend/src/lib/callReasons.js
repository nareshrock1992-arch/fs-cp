// Call reasons report helpers (IVR business reporting). Pure functions, no I/O.

export const NOT_CLASSIFIED = 'Not classified';

export function fmtSec(s) {
  if (s == null || s === '') return '—';
  const n = Math.round(Number(s));
  if (Number.isNaN(n)) return '—';
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
}

export function fmtPct(p) {
  if (p == null || p === '') return '—';
  const n = Number(p);
  return Number.isNaN(n) ? '—' : `${Math.round(n * 10) / 10}%`;
}

export const labelOf = (v) => (v == null || v === '' ? NOT_CLASSIFIED : String(v));

/** Values of one category in display order, plus "Not classified" (null) when it has calls. */
export function categoryValues(cat) {
  if (!cat) return [];
  const list = (cat.values || []).map((v) => ({ value: v.value, calls: Number(v.calls) || 0 }));
  if (Number(cat.unclassified) > 0) list.push({ value: null, calls: Number(cat.unclassified) });
  return list;
}

/** Row/column value lists for the matrix: configured values first, then anything only seen in cells. */
export function matrixAxes(data) {
  const cats = data?.categories || [];
  const m = data?.matrix;
  if (!m) return { rows: [], cols: [] };
  const axis = (key, field) => {
    const base = categoryValues(cats.find((c) => c.key === key)).map((v) => v.value);
    (m.cells || []).forEach((c) => { if (!base.includes(c[field])) base.push(c[field]); });
    return base;
  };
  return { rows: axis(m.rows, 'row'), cols: m.cols ? axis(m.cols, 'col') : [] };
}

export function cellCalls(cells, row, col) {
  const c = (cells || []).find((x) => (x.row ?? null) === row && (x.col ?? null) === col);
  return c ? Number(c.calls) || 0 : 0;
}

/** Does a KPI group belong to the clicked matrix cell (according to the current grouping)? */
export function groupMatches(by, g, sel) {
  if (!sel) return false;
  const row = (g.row ?? null) === sel.row;
  const col = (g.col ?? null) === sel.col;
  if (by === 'rows') return row;
  if (by === 'cols') return col;
  return row && col;
}

function csvCell(v) {
  if (v == null) return '';
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const KPI_COLS = ['offered', 'answered', 'abandoned', 'abandon_pct', 'avg_wait', 'avg_talk', 'sla_pct'];

/** CSV of the KPI table as shown (used for the in-page "Export CSV"). */
export function buildKpiCsv(data, names) {
  const kpis = data?.kpis;
  if (!kpis) return '';
  const by = kpis.by;
  const head = [];
  if (by !== 'cols') head.push(names.rows);
  if (by !== 'rows') head.push(names.cols);
  head.push('Offered', 'Answered', 'Abandoned', 'Abandon %', 'Avg wait (s)', 'Avg talk (s)', 'SLA %');
  const line = (label, g) => {
    const cells = [];
    if (by !== 'cols') cells.push(labelOf(g.row));
    if (by !== 'rows') cells.push(labelOf(g.col));
    return [...cells, ...KPI_COLS.map((k) => g[k])].map(csvCell).join(',');
  };
  const lines = (kpis.groups || []).map((g) => line('', g));
  if (kpis.total) {
    const t = { ...kpis.total, row: 'Total', col: by === 'pair' ? '' : null };
    lines.push(line('', t));
  }
  return [head.map(csvCell).join(','), ...lines].join('\n');
}
