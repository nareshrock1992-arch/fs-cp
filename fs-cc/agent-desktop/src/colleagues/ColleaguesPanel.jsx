import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Users, Search, ArrowRightLeft, Copy, Check } from 'lucide-react';
import { api } from '../api/client.js';
import { socket } from '../api/socket.js';
import { Button, StatusDot } from '../ui/primitives.jsx';
import {
  filterColleagues, countAvailable, presenceView, applyAgentEvent, transferBlockedReason,
} from './colleagues.js';

const REFRESH_MS = 20_000;
const EVENT_REFETCH_MS = 1_500;

/**
 * ColleaguesPanel (M8 part 1) — other agents with live status, search, and
 * click-to-transfer during an answered call using the EXISTING softphone actions
 * (phone.transfer = blind REFER, phone.startConsult = consult first). One confirm
 * step so a stray click never moves a customer. Outside a call: copy extension.
 */
export default function ColleaguesPanel({ phone = null, interaction = null }) {
  const [list, setList] = useState(null);
  const [error, setError] = useState(null);
  const [query, setQuery] = useState('');
  const [confirmId, setConfirmId] = useState(null);
  const [copiedId, setCopiedId] = useState(null);
  const refetchTimer = useRef(null);

  const load = useCallback(async () => {
    try {
      const r = await api.colleagues();
      setList(r?.colleagues || []);
      setError(null);
    } catch (e) {
      setError(e.message || 'Could not load colleagues');
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, REFRESH_MS);
    const onAgentEvent = (evt) => {
      setList((l) => applyAgentEvent(l, evt));
      clearTimeout(refetchTimer.current);
      refetchTimer.current = setTimeout(load, EVENT_REFETCH_MS);
    };
    socket.on('agent:status', onAgentEvent);
    socket.on('agent:state', onAgentEvent);
    socket.on('connect', load);
    return () => {
      clearInterval(t);
      clearTimeout(refetchTimer.current);
      socket.off('agent:status', onAgentEvent);
      socket.off('agent:state', onAgentEvent);
      socket.off('connect', load);
    };
  }, [load]);

  const status = interaction?.status;
  const inCall = Boolean(phone && interaction?.controllable && (status === 'connected' || status === 'held'));
  const consult = phone?.state?.consult;
  const consulting = Boolean(consult && consult.status !== 'ended');
  const xfer = phone?.state?.call?.transfer;
  const transferBusy = xfer?.status === 'requesting' || xfer?.status === 'accepted' || xfer?.status === 'done';

  useEffect(() => { if (!inCall) setConfirmId(null); }, [inCall]);

  const rows = useMemo(() => filterColleagues(list || [], query), [list, query]);

  async function copy(c) {
    try {
      await navigator.clipboard.writeText(c.extension);
      setCopiedId(c.agent_id);
      setTimeout(() => setCopiedId((id) => (id === c.agent_id ? null : id)), 1500);
    } catch { /* clipboard blocked: the extension is visible on the row */ }
  }
  async function transfer(c, consultFirst) {
    setConfirmId(null);
    phone.clearError?.();
    if (consultFirst) await phone.startConsult(c.extension);
    else await phone.transfer(c.extension);
  }

  return (
    <section aria-label="Colleagues" className="p-4 space-y-3 border-b border-panel-border">
      <h2 className="flex items-center gap-2 text-[0.8125rem] font-semibold text-ink">
        <Users size={15} className="text-ink-dim" /> Colleagues
        {list && <span className="ml-auto text-[0.6875rem] font-normal text-ink-dim">{countAvailable(list)} available</span>}
      </h2>

      <label className="flex items-center gap-2 h-8 px-2 rounded-md border border-panel-border bg-panel-surface focus-within:border-primary">
        <Search size={14} className="text-ink-faint shrink-0" aria-hidden="true" />
        <input
          type="search" value={query} onChange={(e) => setQuery(e.target.value)}
          placeholder="Search name or extension" aria-label="Search colleagues"
          className="flex-1 min-w-0 bg-transparent text-xs text-ink placeholder:text-ink-faint focus:outline-none"
        />
      </label>

      {/* Outcome of a transfer started here (the engine also shows errors in the phone console). */}
      {inCall && xfer?.status && (
        <p role="status" aria-label="Colleague transfer status"
          className={`text-xs ${xfer.status === 'failed' ? 'text-status-error' : xfer.status === 'done' ? 'text-status-ok' : 'text-ink-dim'}`}>
          {xfer.status === 'requesting' && <>Transferring to {xfer.target}…</>}
          {xfer.status === 'accepted' && <>Connecting the caller to {xfer.target}…</>}
          {xfer.status === 'done' && <>Transferred to {xfer.target}</>}
          {xfer.status === 'failed' && <>Transfer to {xfer.target} failed: {xfer.reason}. The caller is still with you.</>}
        </p>
      )}
      {error && <p role="alert" className="text-xs text-status-error">Colleagues could not be loaded. {error}</p>}
      {!list && !error && <p className="text-xs text-ink-dim">Loading…</p>}
      {list && rows.length === 0 && (
        <p className="text-xs text-ink-dim">{query ? 'No colleague matches your search.' : 'No other agents are set up.'}</p>
      )}

      {rows.length > 0 && (
        <ul className="-mx-4 max-h-[22rem] overflow-y-auto" aria-label="Colleague list">
          {rows.map((c) => {
            const view = presenceView(c.presence);
            const blocked = transferBlockedReason({ colleague: c, inCall, consulting, transferBusy });
            const confirming = confirmId === c.agent_id && !blocked;
            return (
              <li key={c.agent_id} className="border-t border-panel-border first:border-t-0">
                <div className="flex items-center gap-2 px-4 py-1.5">
                  <StatusDot level={view.level} />
                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-medium text-ink truncate">{c.full_name}</p>
                    <p className="text-[0.6875rem] text-ink-dim">
                      {c.extension ? <>Ext <span className="font-mono">{c.extension}</span></> : 'No extension'} · {view.label}
                    </p>
                  </div>
                  {inCall && c.extension && (
                    <Button size="sm" className="h-7" disabled={!!blocked} title={blocked || undefined}
                      aria-label={`Transfer to ${c.full_name}`}
                      onClick={() => setConfirmId((id) => (id === c.agent_id ? null : c.agent_id))}>
                      <ArrowRightLeft size={13} /> Transfer
                    </Button>
                  )}
                  {!inCall && c.extension && (
                    <Button size="sm" variant="ghost" className="h-7" aria-label={`Copy extension of ${c.full_name}`}
                      onClick={() => copy(c)}>
                      {copiedId === c.agent_id ? <><Check size={13} /> Copied</> : <><Copy size={13} /> Copy ext</>}
                    </Button>
                  )}
                </div>
                {confirming && (
                  <div role="group" aria-label={`Transfer to ${c.full_name}`}
                    className="px-4 py-2 border-t border-primary/30 bg-primary/5 space-y-2">
                    <p className="text-xs text-ink">
                      Transfer the caller to <span className="font-medium">{c.full_name}</span> ({c.extension})?
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      <Button size="sm" variant="primary" className="h-7" onClick={() => transfer(c, false)}>Transfer now</Button>
                      <Button size="sm" className="h-7" onClick={() => transfer(c, true)}>Consult first</Button>
                      <Button size="sm" variant="ghost" className="h-7" onClick={() => setConfirmId(null)}>Cancel</Button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
