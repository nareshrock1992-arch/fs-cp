import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Download } from 'lucide-react';
import { Reports as ReportsApi, Queues } from '../../api/client.js';
import Panel from '../Panel.jsx';
import {
  categoryValues, matrixAxes, cellCalls, groupMatches,
  labelOf, fmtSec, fmtPct, buildKpiCsv,
} from '../../lib/callReasons.js';

const selectClass = 'field-input';
const labelClass = 'block text-xs font-medium text-ink-dim mb-1';

function Breakdown({ cat }) {
  const values = categoryValues(cat);
  const total = values.reduce((s, v) => s + v.calls, 0);
  return (
    <div className="border border-border dark:border-panel-border rounded-md p-3 flex-1 min-w-[260px]"
      data-testid={`breakdown-${cat.key}`}>
      <p className="text-xs font-bold text-ink mb-2">{cat.name}</p>
      <table className="data-table is-compact">
        <thead>
          <tr>
            <th className="th">Value</th>
            <th className="th text-right">Calls</th>
            <th className="th text-right">Share</th>
            <th className="th w-2/5" aria-hidden="true" />
          </tr>
        </thead>
        <tbody className="divide-y divide-border dark:divide-panel-border">
          {values.map((v) => {
            const pct = total > 0 ? (v.calls / total) * 100 : 0;
            const none = v.value == null;
            return (
              <tr key={none ? '__none' : v.value}>
                <td className={`td ${none ? 'text-ink-faint' : ''}`}>{labelOf(v.value)}</td>
                <td className={`td font-mono tnum text-right ${none ? 'text-ink-faint' : 'text-ink-dim'}`}>{v.calls}</td>
                <td className="td font-mono tnum text-right text-ink-faint">{total > 0 ? `${Math.round(pct)}%` : '—'}</td>
                <td className="td">
                  <div className="h-2 rounded-sm bg-surface-2 dark:bg-panel-raised overflow-hidden">
                    <div className={`h-full ${none ? 'bg-ink-faint' : 'bg-brand'}`} style={{ width: `${pct}%` }} />
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Matrix({ data, names, sel, onSelect }) {
  const { rows, cols } = matrixAxes(data);
  const cells = data.matrix.cells || [];
  const rowTotal = (r) => cols.reduce((s, c) => s + cellCalls(cells, r, c), 0);
  const colTotal = (c) => rows.reduce((s, r) => s + cellCalls(cells, r, c), 0);
  const grand = rows.reduce((s, r) => s + rowTotal(r), 0);
  return (
    <div>
      <p className="text-xs font-bold text-ink mb-0.5">{names.rows} × {names.cols} — calls offered</p>
      <p className="text-[0.6875rem] text-ink-faint mb-2">Click a number to see its figures below.</p>
      <div className="overflow-x-auto">
        <table className="data-table is-compact" data-testid="matrix">
          <thead>
            <tr>
              <th className="th" />
              {cols.map((c) => <th key={String(c)} className="th text-right">{labelOf(c)}</th>)}
              <th className="th text-right">Total</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border dark:divide-panel-border">
            {rows.map((r) => (
              <tr key={String(r)}>
                <td className={`td ${r == null ? 'text-ink-faint' : ''}`}>{labelOf(r)}</td>
                {cols.map((c) => {
                  const on = sel && sel.row === r && sel.col === c;
                  return (
                    <td key={String(c)} className="td p-0">
                      <button type="button" aria-pressed={!!on}
                        onClick={() => onSelect(on ? null : { row: r, col: c })}
                        className={[
                          'w-full px-4 py-2 text-right font-mono tnum transition-colors',
                          on ? 'bg-brand/10 text-brand dark:text-brand-light font-bold ring-1 ring-inset ring-brand'
                             : 'text-ink-dim hover:bg-surface-2 dark:hover:bg-panel-raised',
                        ].join(' ')}
                      >{cellCalls(cells, r, c)}</button>
                    </td>
                  );
                })}
                <td className="td font-mono tnum text-right font-bold">{rowTotal(r)}</td>
              </tr>
            ))}
            <tr>
              <td className="td font-bold">Total</td>
              {cols.map((c) => <td key={String(c)} className="td font-mono tnum text-right font-bold">{colTotal(c)}</td>)}
              <td className="td font-mono tnum text-right font-bold">{grand}</td>
            </tr>
          </tbody>
        </table>
      </div>
      {sel && (
        <p className="text-[0.6875rem] text-ink-faint mt-1.5" data-testid="matrix-selected">
          Selected: {labelOf(sel.row)} · {labelOf(sel.col)} — highlighted below.
        </p>
      )}
    </div>
  );
}

function KpiTable({ kpis, names, sel, canPair, by, onBy }) {
  const showRow = by !== 'cols';
  const showCol = by !== 'rows';
  const num = 'td font-mono tnum text-right';
  const opts = [
    { id: 'rows', label: names.rows },
    ...(canPair ? [{ id: 'cols', label: names.cols }, { id: 'pair', label: `${names.rows} + ${names.cols}` }] : []),
  ];
  const cells = (g, muted) => (
    <>
      <td className={`${num} ${muted ? 'text-ink-faint' : ''}`}>{g.offered ?? '—'}</td>
      <td className={`${num} ${muted ? 'text-ink-faint' : ''}`}>{g.answered ?? '—'}</td>
      <td className={`${num} ${muted ? 'text-ink-faint' : ''}`}>{g.abandoned ?? '—'}</td>
      <td className={`${num} ${muted ? 'text-ink-faint' : ''}`}>{fmtPct(g.abandon_pct)}</td>
      <td className={`${num} ${muted ? 'text-ink-faint' : ''}`}>{fmtSec(g.avg_wait)}</td>
      <td className={`${num} ${muted ? 'text-ink-faint' : ''}`}>{fmtSec(g.avg_talk)}</td>
      <td className={`${num} ${muted ? 'text-ink-faint' : ''}`}>{fmtPct(g.sla_pct)}</td>
    </>
  );
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-2">
        <p className="text-xs font-bold text-ink">KPIs by</p>
        <div className="inline-flex border border-border dark:border-panel-border rounded overflow-hidden" role="group" aria-label="Group KPIs by">
          {opts.map((o) => (
            <button key={o.id} type="button" aria-pressed={by === o.id} onClick={() => onBy(o.id)}
              className={[
                'px-3 py-1 text-xs transition-colors',
                by === o.id ? 'bg-brand/10 text-brand dark:text-brand-light font-bold'
                            : 'text-ink-dim hover:bg-surface-2 dark:hover:bg-panel-raised',
              ].join(' ')}>{o.label}</button>
          ))}
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="data-table is-compact" data-testid="kpi-table">
          <thead>
            <tr>
              {showRow && <th className="th">{names.rows}</th>}
              {showCol && <th className="th">{names.cols}</th>}
              {['Offered', 'Answered', 'Abandoned', 'Abandon %', 'Avg wait', 'Avg talk', 'SLA %'].map((h) => (
                <th key={h} className="th text-right">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-border dark:divide-panel-border">
            {(kpis.groups || []).map((g, i) => {
              const on = groupMatches(by, g, sel);
              const none = (showRow && g.row == null) || (showCol && g.col == null);
              return (
                <tr key={i} data-selected={on ? 'true' : undefined}
                  className={on ? 'bg-brand/10 ring-1 ring-inset ring-brand' : ''}>
                  {showRow && <td className={`td ${on ? 'font-bold' : ''} ${g.row == null ? 'text-ink-faint' : ''}`}>{labelOf(g.row)}</td>}
                  {showCol && <td className={`td ${on ? 'font-bold' : ''} ${g.col == null ? 'text-ink-faint' : ''}`}>{g.col == null && by === 'pair' && g.row == null ? '—' : labelOf(g.col)}</td>}
                  {cells(g, none)}
                </tr>
              );
            })}
            {kpis.total && (
              <tr className="font-bold" data-testid="kpi-total">
                <td className="td" colSpan={(showRow ? 1 : 0) + (showCol ? 1 : 0)}>Total</td>
                {cells(kpis.total, false)}
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <p className="text-[0.6875rem] text-ink-faint mt-1.5">
        Same formulas and SLA threshold as Queue Performance. Total equals Queue Performance “Offered” for the same period and queue.
      </p>
    </div>
  );
}

/**
 * Reports → Call reasons. `children` is the collapsed "Keypresses (technical)" body
 * (the old raw keypress tables), supplied by the Reports page.
 */
export default function CallReasonsTab({ from, to, technical }) {
  const [queues, setQueues] = useState([]);
  const [queue, setQueue] = useState('');
  const [rowsKey, setRowsKey] = useState('');
  const [colsKey, setColsKey] = useState('');
  const [by, setBy] = useState('pair');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [sel, setSel] = useState(null);
  const [techOpen, setTechOpen] = useState(false);
  const lastKey = useRef(null);

  useEffect(() => {
    Queues.list().then((q) => setQueues(Array.isArray(q) ? q : [])).catch(() => {});
  }, []);

  useEffect(() => {
    const build = (r, c) => {
      const p = { from, to };
      if (queue) p.queue = queue;
      if (r) p.rows = r;
      if (c) p.cols = c;
      p.kpi_by = c || !r ? by : 'rows';
      return p;
    };
    const params = build(rowsKey, colsKey);
    const key = JSON.stringify(params);
    if (key === lastKey.current) return;
    lastKey.current = key;
    let cancelled = false;
    setLoading(true);
    ReportsApi.callReasons(params)
      .then((d) => {
        if (cancelled) return;
        setData(d); setError(null); setSel(null);
        // First answer picks the default pair. Skip the second fetch only when it would ask the
        // same thing again; with a single category the KPIs must be fetched again "by rows"
        // (the first "pair" answer has no groups), otherwise only Total would show.
        if (!rowsKey && d?.matrix?.rows) {
          const nr = d.matrix.rows; const nc = d.matrix.cols || '';
          setRowsKey(nr); setColsKey(nc);
          const next = build(nr, nc);
          if (nc && d?.kpis?.by === next.kpi_by) lastKey.current = JSON.stringify(next);
        }
      })
      .catch((e) => { if (!cancelled) setError(e.message || 'Could not load the report.'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [from, to, queue, rowsKey, colsKey, by]);

  const cats = data?.categories || [];
  const nameOf = (k) => cats.find((c) => c.key === k)?.name || k || '';
  const names = { rows: nameOf(data?.matrix?.rows || rowsKey), cols: nameOf(data?.matrix?.cols || colsKey) };
  const hasData = cats.length > 0;
  const canPair = !!(data?.matrix?.cols);
  const activeBy = canPair ? (data?.kpis?.by || by) : 'rows';

  function downloadCsv() {
    const blob = new Blob([buildKpiCsv(data, names)], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `call-reasons-${from}-${to}.csv`; a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-4">
      <Panel eyebrow={`${from} → ${to}`} title="Call reasons"
        action={hasData && (
          <button type="button" onClick={downloadCsv}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded border border-border dark:border-panel-border text-ink-dim hover:bg-surface-2 dark:hover:bg-panel-raised transition-colors">
            <Download size={12} /> Export CSV
          </button>
        )}>
        <div className="flex flex-wrap items-end gap-3 mb-4">
          <div>
            <label htmlFor="cr-queue" className={labelClass}>Queue</label>
            <select id="cr-queue" className={selectClass} value={queue} onChange={(e) => setQueue(e.target.value)}>
              <option value="">All queues</option>
              {queues.map((q) => <option key={q.name} value={q.name}>{q.display_name || q.name}</option>)}
            </select>
          </div>
          {cats.length > 0 && (
            <>
              <div>
                <label htmlFor="cr-rows" className={labelClass}>Rows</label>
                <select id="cr-rows" className={selectClass} value={rowsKey} onChange={(e) => setRowsKey(e.target.value)}>
                  {cats.filter((c) => c.key !== colsKey).map((c) => <option key={c.key} value={c.key}>{c.name}</option>)}
                </select>
              </div>
              {cats.length > 1 && (
                <div>
                  <label htmlFor="cr-cols" className={labelClass}>Columns</label>
                  <select id="cr-cols" className={selectClass} value={colsKey} onChange={(e) => setColsKey(e.target.value)}>
                    {cats.filter((c) => c.key !== rowsKey).map((c) => <option key={c.key} value={c.key}>{c.name}</option>)}
                  </select>
                </div>
              )}
            </>
          )}
        </div>

        {error && <p className="text-sm text-lamp-alert mb-3">{error}</p>}

        {loading && !data ? (
          <p className="text-sm text-ink-dim">Loading…</p>
        ) : !hasData ? (
          <p className="text-sm text-ink-dim" data-testid="call-reasons-empty">
            No call reasons yet — add Reporting labels to a menu in the IVR designer.
          </p>
        ) : (
          <div className="space-y-6">
            <div className="flex flex-wrap gap-4">
              {cats.map((c) => <Breakdown key={c.key} cat={c} />)}
            </div>
            {canPair && <Matrix data={data} names={names} sel={sel} onSelect={setSel} />}
            {data.kpis && (
              <KpiTable kpis={data.kpis} names={names} sel={sel} canPair={canPair} by={activeBy} onBy={setBy} />
            )}
          </div>
        )}
      </Panel>

      <div className="border border-border dark:border-panel-border rounded-md">
        <button type="button" aria-expanded={techOpen} onClick={() => setTechOpen((o) => !o)}
          className="w-full flex items-center gap-1.5 px-4 py-2.5 text-xs font-semibold text-ink-dim hover:text-ink transition-colors">
          {techOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          Keypresses (technical)
        </button>
        {techOpen && <div className="px-4 pb-4">{technical}</div>}
      </div>
    </div>
  );
}
