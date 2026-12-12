import { useCallback, useEffect, useState } from 'react';
import { Download, ChevronLeft, ChevronRight, RefreshCw, Search } from 'lucide-react';
import { Reports as ReportsApi } from '../../api/client.js';
import { buildCdrCsv, fetchForExport, exportNotice } from '../../lib/cdrCsv.js';

const PAGE_SIZE = 50;

// ── Formatters ────────────────────────────────────────────────────────────────

function fmtTs(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString(undefined, {
    month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  });
}

function fmtSec(s) {
  if (s == null || s === '') return '—';
  const n = Number(s);
  if (Number.isNaN(n)) return '—';
  const m = Math.floor(n / 60);
  const r = String(n % 60).padStart(2, '0');
  return `${m}:${r}`;
}

function shortUuid(uuid) {
  if (!uuid) return '—';
  return uuid.slice(0, 8) + '…';
}

// ── Disposition badge ─────────────────────────────────────────────────────────

const DISP = {
  answered:        { label: 'ANSWERED',       cls: 'bg-emerald-100 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 ring-1 ring-emerald-200 dark:ring-emerald-500/25' },
  abandoned_agent: { label: 'MISSED (AGENT)', cls: 'bg-orange-100 dark:bg-orange-500/15 text-orange-700 dark:text-orange-400 ring-1 ring-orange-200 dark:ring-orange-500/25' },
  abandoned_queue: { label: 'ABANDONED',      cls: 'bg-red-100 dark:bg-red-500/15 text-red-700 dark:text-red-400 ring-1 ring-red-200 dark:ring-red-500/25' },
  waiting:         { label: 'WAITING',        cls: 'bg-surface-2 dark:bg-panel-raised text-ink-dim ring-1 ring-border' },
};

function DispositionBadge({ value }) {
  const d = DISP[value] ?? { label: (value ?? 'UNKNOWN').toUpperCase(), cls: 'bg-surface-2 text-ink-dim ring-1 ring-border' };
  return (
    <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[0.6875rem] font-bold ${d.cls}`}>
      {d.label}
    </span>
  );
}

function AgentCell({ agent, missedBy, disposition }) {
  if (!agent && !missedBy) return <span className="text-ink-faint">—</span>;
  const name  = agent || missedBy;
  const isMiss = disposition === 'abandoned_agent';
  return (
    <span
      title={isMiss ? `Offered to ${name} — not answered` : undefined}
      className={isMiss
        ? 'font-medium text-orange-600 dark:text-orange-400 cursor-help'
        : 'font-medium text-ink'}
    >
      {name}
    </span>
  );
}

// Wrap-up outcome (M1): answered calls show the saved outcome or "Not set".
function OutcomeCell({ row }) {
  if (row.outcome_name) {
    return (
      <span className="text-ink dark:text-ink-dim" title={row.outcome_notes || undefined}>
        {row.outcome_name}
        {row.outcome_source === 'system' && <span className="ml-1 text-[0.6875rem] text-ink-faint">(system)</span>}
        {row.outcome_notes && <span className="ml-1 text-[0.6875rem] text-ink-faint">· note</span>}
      </span>
    );
  }
  if (row.disposition === 'answered') return <span className="text-ink-faint">Not set</span>;
  return <span className="text-ink-faint">—</span>;
}

// ── Client-side CSV export (M2 Part D: says so when the limit cuts the period) ──

async function downloadCSV(from, to, cats = [], tagParams = {}) {
  const { rows, truncated } = await fetchForExport((p) => ReportsApi.cdr({ ...p, ...tagParams }), { from, to });
  const blob = new Blob([buildCdrCsv(rows, cats)], { type: 'text/csv' });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href = url;
  a.download = `cdr-${from}-${to}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  return { count: rows.length, truncated };
}

// ── Main component ────────────────────────────────────────────────────────────

export default function CDRTable({ from, to }) {
  const [rows,       setRows]       = useState([]);
  const [page,       setPage]       = useState(0);
  const [hasMore,    setHasMore]    = useState(false);
  const [loading,    setLoading]    = useState(true);
  const [error,      setError]      = useState(null);
  const [exporting,  setExporting]  = useState(false);
  const [exportNote, setExportNote] = useState(null);   // { text, truncated }
  const [dispFilter, setDispFilter] = useState('');
  // Call reasons (IVR labels): one column + one filter per category used in the IVRs.
  const [cats,       setCats]       = useState([]);     // [{ key, name, values:[{value}] }]
  const [tagFilters, setTagFilters] = useState({});     // { [key]: value }
  const [hiddenTags, setHiddenTags] = useState(null);   // null = default (first two visible)

  const load = useCallback(async (pg = 0, disp = dispFilter, tags = tagFilters) => {
    setLoading(true);
    setError(null);
    try {
      const params = { from, to, limit: PAGE_SIZE + 1, offset: pg * PAGE_SIZE };
      if (disp) params.disposition = disp;
      Object.entries(tags).forEach(([k, v]) => { if (v) params[`tag_${k}`] = v; });
      const data = await ReportsApi.cdr(params);
      setHasMore(data.length > PAGE_SIZE);
      setRows(data.slice(0, PAGE_SIZE));
      setPage(pg);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [from, to, dispFilter, tagFilters]);

  useEffect(() => { load(0); }, [from, to]);

  useEffect(() => {
    let off = false;
    ReportsApi.callReasons({ from, to })
      .then((d) => { if (!off) setCats(Array.isArray(d?.categories) ? d.categories : []); })
      .catch(() => { if (!off) setCats([]); });
    return () => { off = true; };
  }, [from, to]);

  // Categories seen on the loaded rows but unknown to the report (fallback: show the key).
  const allCats = [...cats];
  rows.forEach((r) => Object.keys(r.tags || {}).forEach((k) => {
    if (!allCats.some((c) => c.key === k)) allCats.push({ key: k, name: k, values: [] });
  }));
  const visibleCats = allCats.filter((c, i) => (hiddenTags ? !hiddenTags.includes(c.key) : i < 2));
  function toggleTagCol(key) {
    const current = hiddenTags ?? allCats.filter((c, i) => i >= 2).map((c) => c.key);
    setHiddenTags(current.includes(key) ? current.filter((k) => k !== key) : [...current, key]);
  }
  function handleTagFilter(key, value) {
    const next = { ...tagFilters, [key]: value };
    setTagFilters(next);
    load(0, dispFilter, next);
  }

  function handleDispChange(e) {
    setDispFilter(e.target.value);
    load(0, e.target.value);
  }

  async function handleExport() {
    setExporting(true);
    setExportNote(null);
    try {
      const result = await downloadCSV(from, to, allCats, Object.fromEntries(Object.entries(tagFilters).filter(([, v]) => v).map(([k, v]) => [`tag_${k}`, v])));
      setExportNote({ text: exportNotice(result), truncated: result.truncated });
    }
    catch (err) { setError('CSV export failed: ' + err.message); }
    finally { setExporting(false); }
  }

  // ── Header columns ──────────────────────────────────────────────────────────

  const TH = ({ children, className = '' }) => (
    <th className={`th ${className}`}>
      {children}
    </th>
  );

  return (
    <div className="bg-white dark:bg-panel-surface rounded-xl shadow-md border border-border dark:border-panel-border overflow-hidden">

      {/* ── Toolbar ── */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 border-b border-border dark:border-panel-border">
        <div>
          <h3 className="text-base font-bold text-ink">Call Detail Records</h3>
          <p className="text-xs text-ink-faint mt-0.5">
            {from} → {to}
            {page > 0 || rows.length > 0 ? ` · Page ${page + 1}` : ''}
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {/* Disposition filter */}
          <div className="relative">
            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint pointer-events-none" />
            <select
              value={dispFilter}
              onChange={handleDispChange}
              className="pl-7 pr-3 py-1.5 rounded-lg border border-border-strong dark:border-panel-border
                bg-white dark:bg-panel-raised text-sm text-ink dark:text-ink-dim
                focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
            >
              <option value="">All Dispositions</option>
              <option value="answered">Answered</option>
              <option value="abandoned_agent">Missed by Agent</option>
              <option value="abandoned_queue">Abandoned in Queue</option>
              <option value="waiting">Waiting</option>
            </select>
          </div>

          {/* Call reasons filters (one per category) */}
          {allCats.filter((c) => (c.values || []).length > 0).map((c) => (
            <select
              key={c.key}
              aria-label={`${c.name} filter`}
              value={tagFilters[c.key] || ''}
              onChange={(e) => handleTagFilter(c.key, e.target.value)}
              className="px-3 py-1.5 rounded-lg border border-border-strong dark:border-panel-border
                bg-white dark:bg-panel-raised text-sm text-ink dark:text-ink-dim
                focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
            >
              <option value="">{`All ${c.name}`}</option>
              {c.values.map((v) => <option key={v.value} value={v.value}>{v.value}</option>)}
            </select>
          ))}

          {/* Column picker for call reasons beyond the first two */}
          {allCats.length > 2 && (
            <details className="relative">
              <summary className="list-none cursor-pointer px-3 py-1.5 rounded-lg border border-border dark:border-panel-border text-xs font-medium text-ink-dim">
                Columns
              </summary>
              <div className="absolute right-0 z-10 mt-1 min-w-[10rem] p-2 rounded-md border border-border dark:border-panel-border bg-white dark:bg-panel-raised space-y-1">
                {allCats.map((c) => (
                  <label key={c.key} className="flex items-center gap-2 text-xs text-ink-dim">
                    <input type="checkbox" checked={visibleCats.some((v) => v.key === c.key)} onChange={() => toggleTagCol(c.key)} />
                    {c.name}
                  </label>
                ))}
              </div>
            </details>
          )}

          {/* Refresh */}
          <button
            onClick={() => load(page)}
            disabled={loading}
            title="Refresh"
            className="p-2 rounded-lg border border-border dark:border-panel-border bg-white dark:bg-panel-raised
              text-ink-dim dark:text-ink-faint hover:text-ink dark:hover:text-ink
              hover:bg-surface-2 dark:hover:bg-panel-border transition-colors disabled:opacity-40"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
          </button>

          {/* CSV export */}
          <button
            onClick={handleExport}
            disabled={exporting || loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold
              bg-blue-600 text-white shadow-sm shadow-blue-600/20
              hover:bg-blue-700 active:bg-blue-800 transition-colors
              disabled:opacity-50 disabled:pointer-events-none"
          >
            <Download size={13} />
            {exporting ? 'Exporting…' : 'Export CSV'}
          </button>
        </div>
      </div>

      {/* ── Export result (M2 Part D) ── */}
      {exportNote && (
        <div role="status" data-testid="cdr-export-note"
          className={`mx-6 mt-4 px-4 py-2 rounded-lg text-sm border ${exportNote.truncated
            ? 'bg-lamp-warn/10 border-lamp-warn/30 text-lamp-warn'
            : 'bg-surface-2 dark:bg-panel-raised border-border dark:border-panel-border text-ink-dim'}`}>
          {exportNote.text}
        </div>
      )}

      {/* ── Error ── */}
      {error && (
        <div className="mx-6 mt-4 px-4 py-3 rounded-lg bg-lamp-alert/10 border border-lamp-alert/25 text-sm text-lamp-alert">
          {error}
        </div>
      )}

      {/* ── Table ── */}
      <div className="overflow-x-auto">
        <table className="data-table min-w-[960px]">
          <thead>
            <tr className="border-b border-border dark:border-panel-border">
              <TH>UUID</TH>
              <TH>Caller (ANI)</TH>
              <TH>DNIS</TH>
              <TH>Queue</TH>
              {visibleCats.map((c) => <TH key={c.key}>{c.name}</TH>)}
              <TH>Agent</TH>
              <TH>Wait / Ring</TH>
              <TH>Talk</TH>
              <TH>Abandoned</TH>
              <TH>Disposition</TH>
              <TH>Outcome</TH>
              <TH>Start Time</TH>
              <TH>End Time</TH>
            </tr>
          </thead>
          <tbody className="divide-y divide-border dark:divide-panel-border">
            {loading && rows.length === 0 && (
              <tr>
                <td colSpan={12 + visibleCats.length} className="py-12 text-center text-sm text-ink-faint">
                  <RefreshCw size={18} className="animate-spin mx-auto mb-2 text-blue-400" />
                  Loading records…
                </td>
              </tr>
            )}
            {!loading && rows.length === 0 && (
              <tr>
                <td colSpan={12 + visibleCats.length} className="py-12 text-center text-sm text-ink-faint">
                  No records found for the selected date range and filter.
                </td>
              </tr>
            )}
            {rows.map(r => (
              <tr
                key={r.call_uuid}
                className="hover:bg-blue-50/50 dark:hover:bg-panel-raised/40 transition-colors"
              >
                <td className="td font-mono text-[0.6875rem] text-ink-faint">
                  <span title={r.call_uuid} className="cursor-default">{shortUuid(r.call_uuid)}</span>
                </td>
                <td className="td font-semibold text-ink font-mono">
                  {r.caller_name ? `${r.caller_name} (${r.ani || '—'})` : (r.ani || '—')}
                </td>
                <td className="td text-ink-dim font-mono">
                  {r.dnis || '—'}
                </td>
                <td className="td">
                  <span className="font-medium text-ink dark:text-ink-dim">
                    {r.queue_display_name || r.queue_name || '—'}
                  </span>
                </td>
                {visibleCats.map((c) => (
                  <td key={c.key} className="td" data-testid={`cdr-tag-${c.key}`}>
                    {r.tags?.[c.key]
                      ? <span className="text-ink dark:text-ink-dim">{r.tags[c.key]}</span>
                      : <span className="text-ink-faint">—</span>}
                  </td>
                ))}
                <td className="td">
                  <AgentCell
                    agent={r.agent}
                    missedBy={r.missed_by_agent}
                    disposition={r.disposition}
                  />
                </td>
                <td className="td font-mono text-ink-dim tnum">
                  {/* Answered → canonical queue_wait_seconds (queue wait); missed → ring_seconds (agent ring). */}
                  {fmtSec(r.queue_wait_seconds ?? r.ring_seconds)}
                </td>
                <td className="td font-mono text-ink-dim tnum">
                  {fmtSec(r.talk_seconds)}
                </td>
                <td className="td font-mono text-amber-600 dark:text-amber-400 tnum">
                  {fmtSec(r.abandoned_seconds)}
                </td>
                <td className="td">
                  <DispositionBadge value={r.disposition} />
                </td>
                <td className="td">
                  <OutcomeCell row={r} />
                </td>
                <td className="td text-ink-dim whitespace-nowrap">
                  {fmtTs(r.start_time)}
                </td>
                <td className="td text-ink-dim whitespace-nowrap">
                  {fmtTs(r.end_time)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* ── Pagination ── */}
      <div className="flex items-center justify-between px-6 py-3 border-t border-border dark:border-panel-border bg-surface-2 dark:bg-panel-raised/30">
        <button
          onClick={() => load(page - 1)}
          disabled={page === 0 || loading}
          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-border-strong dark:border-panel-border
            text-xs font-medium text-ink-dim bg-white dark:bg-panel-raised
            hover:bg-surface-2 dark:hover:bg-panel-border transition-colors
            disabled:opacity-40 disabled:pointer-events-none"
        >
          <ChevronLeft size={13} /> Prev
        </button>
        <span className="text-xs text-ink-faint font-mono">
          Page {page + 1} · {rows.length} records
        </span>
        <button
          onClick={() => load(page + 1)}
          disabled={!hasMore || loading}
          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-border-strong dark:border-panel-border
            text-xs font-medium text-ink-dim bg-white dark:bg-panel-raised
            hover:bg-surface-2 dark:hover:bg-panel-border transition-colors
            disabled:opacity-40 disabled:pointer-events-none"
        >
          Next <ChevronRight size={13} />
        </button>
      </div>
    </div>
  );
}
