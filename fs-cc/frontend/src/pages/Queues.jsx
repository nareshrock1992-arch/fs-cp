import { useCallback, useEffect, useRef, useState } from 'react';
import { Plus, Pencil, Trash2, Users2, X, Layers } from 'lucide-react';
import { useAuth } from '../hooks/useAuth.js';
import { Queues as QueuesApi, Agents as AgentsApi, Schedules } from '../api/client.js';
import Panel from '../components/Panel.jsx';
import Modal from '../components/Modal.jsx';
import StatusLamp from '../components/StatusLamp.jsx';
import EmptyState from '../components/EmptyState.jsx';
import { FormField, inputClass, buttonPrimary, buttonSecondary } from '../components/form.jsx';
import CallbackSettingsFields, {
  CALLBACK_DEFAULTS, callbackPayload, callbackSettingsError,
} from '../components/queues/CallbackSettingsFields.jsx';
import QueueHoursFields, { HOURS_DEFAULTS, hoursPayload, hoursError } from '../components/queues/QueueHoursFields.jsx';
import QueueOptionsFields, {
  STRATEGIES, OPTION_DEFAULTS, optionsFromQueue, optionsError,
} from '../components/queues/QueueOptionsFields.jsx';
import QueueOverflowFields, {
  OVERFLOW_DEFAULTS, overflowPayload, overflowError,
} from '../components/queues/QueueOverflowFields.jsx';
import ApplyToFreeswitch from '../components/queues/ApplyToFreeswitch.jsx';

const EMPTY_FORM = { name: '', displayName: '', strategy: 'longest-idle-agent', maxWaitTime: 300, maxQueueSize: 50,
  agentNoAnswerStatus: 'On Break', slaSeconds: 20, ...OPTION_DEFAULTS };

// Queue auto-action after max-no-answer → mod_callcenter agent-no-answer-status.
const NO_ANSWER_STATUSES = ['Available', 'On Break', 'Logged Out'];
// Admin-settable mod_callcenter tier states (UNVERIFIED vs installed FS version).
const TIER_STATES = ['Ready', 'Standby', 'No Answer'];

export default function Queues() {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';

  const [queues, setQueues]       = useState([]);
  const [drift, setDrift]         = useState(null);
  const [allAgents, setAllAgents] = useState([]);
  const [loading, setLoading]     = useState(true);
  const [error, setError]         = useState(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingName, setEditingName] = useState(null);
  const [form, setForm]           = useState(EMPTY_FORM);
  const [saving, setSaving]       = useState(false);
  const [formError, setFormError] = useState(null);
  // M8 part 3a: callback rules for the queue in the form (null while loading).
  const [cbSettings, setCbSettings] = useState(CALLBACK_DEFAULTS);
  const [cbZone, setCbZone]         = useState(null);
  const [cbLoadError, setCbLoadError] = useState(false);
  const cbFor = useRef(null);
  // M4a: opening hours for the queue in the form (null while loading / could not be loaded).
  const [hours, setHours]           = useState(HOURS_DEFAULTS);
  const [schedules, setSchedules]   = useState([]);
  const [hoursLoadError, setHoursLoadError] = useState(false);
  // What happens when nobody answers (null while loading / could not be loaded).
  const [overflow, setOverflow]     = useState(OVERFLOW_DEFAULTS);
  const [overflowLoadError, setOverflowLoadError] = useState(false);
  const [overflowStatus, setOverflowStatus] = useState(null);
  const [ttsAvailable, setTtsAvailable] = useState(false);

  const [tierQueue, setTierQueue]         = useState(null);
  const [tierAgentToAdd, setTierAgentToAdd] = useState('');
  const [tierError, setTierError]         = useState(null);

  const load = useCallback(async () => {
    try {
      const [q, a] = await Promise.all([QueuesApi.list(), AgentsApi.list()]);
      setQueues(q);
      setAllAgents(a);
      setError(null);
      // UI-1: non-fatal — the page still works if the drift check fails.
      QueuesApi.drift().then(setDrift).catch(() => setDrift(null));
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  function openCreate() {
    setEditingName(null);
    setForm(EMPTY_FORM);
    setFormError(null);
    cbFor.current = null;
    setCbSettings(CALLBACK_DEFAULTS); setCbZone(null); setCbLoadError(false);
    setHours(HOURS_DEFAULTS); setHoursLoadError(false);
    setOverflow(OVERFLOW_DEFAULTS); setOverflowLoadError(false);
    Schedules.list().then(setSchedules).catch(() => setSchedules([]));
    // Any queue's answer tells whether typed text (Piper) and the overflow files are on.
    if (queues[0]) QueuesApi.overflow(queues[0].name).then((o) => { setTtsAvailable(Boolean(o?.tts?.enabled)); setOverflowStatus(o?.phone_system || null); }).catch(() => {});
    setModalOpen(true);
  }

  function openEdit(q) {
    setEditingName(q.name);
    setForm({ name: q.name, displayName: q.display_name, strategy: q.strategy,
              maxWaitTime: q.max_wait_time, maxQueueSize: q.max_queue_size,
              agentNoAnswerStatus: q.agent_no_answer_status || 'On Break', slaSeconds: q.sla_seconds ?? 20,
              ...optionsFromQueue(q) });
    setFormError(null);
    setCbSettings(null); setCbZone(null); setCbLoadError(false);
    setModalOpen(true);
    // Ignore a late answer for a queue that is no longer the one being edited.
    cbFor.current = q.name;
    QueuesApi.callbackSettings(q.name)
      .then((s) => { if (cbFor.current !== q.name) return; setCbSettings(callbackPayload(s)); setCbZone(s?.effective_timezone || null); })
      .catch(() => { if (cbFor.current !== q.name) return; setCbSettings(null); setCbLoadError(true); });
    setHours(null); setHoursLoadError(false);
    Schedules.list().then((l) => { if (cbFor.current === q.name) setSchedules(l); }).catch(() => {});
    QueuesApi.hours(q.name)
      .then((h) => { if (cbFor.current === q.name) setHours({ ...HOURS_DEFAULTS, ...h }); })
      .catch(() => { if (cbFor.current === q.name) { setHours(null); setHoursLoadError(true); } });
    setOverflow(null); setOverflowLoadError(false);
    QueuesApi.overflow(q.name)
      .then((o) => {
        if (cbFor.current !== q.name) return;
        setOverflow({ ...OVERFLOW_DEFAULTS, ...overflowPayload(o) });
        setTtsAvailable(Boolean(o?.tts?.enabled)); setOverflowStatus(o?.phone_system || null);
      })
      .catch(() => { if (cbFor.current === q.name) { setOverflow(null); setOverflowLoadError(true); } });
  }

  async function handleSave(e) {
    e.preventDefault();
    const cbError = cbSettings ? callbackSettingsError(cbSettings) : null;
    if (cbError) { setFormError(cbError); return; }
    const hError = hours ? hoursError(hours) : null;
    if (hError) { setFormError(hError); return; }
    const oError = optionsError(form) || (overflow ? overflowError(overflow) : null);
    if (oError) { setFormError(oError); return; }
    setSaving(true);
    setFormError(null);
    let queueSaved = false;
    let step = 'callback settings';
    try {
      let created = null;
      if (editingName) {
        await QueuesApi.update(editingName, form);
      } else {
        created = await QueuesApi.create(form);
      }
      // The server adds "@default" to a new name without a domain.
      const savedName = () => editingName || created?.name || form.name;
      queueSaved = true;
      // Callback rules are saved after the queue (they need the queue to exist).
      // Not sent when they could not be loaded, so nothing is overwritten by accident.
      if (cbSettings) await QueuesApi.saveCallbackSettings(savedName(), callbackPayload(cbSettings));
      // Opening hours: a new queue with no schedule has nothing to save; a failed load is never sent.
      step = 'opening hours';
      if (hours && (editingName || hours.schedule_id)) await QueuesApi.saveHours(savedName(), hoursPayload(hours));
      // When nobody answers: a new queue with the steps off has nothing to save; a failed load is never sent.
      step = 'steps for when nobody answers';
      if (overflow && (editingName || overflow.enabled)) await QueuesApi.saveOverflow(savedName(), overflowPayload(overflow));
      setModalOpen(false);
      await load();
    } catch (err) {
      const msg = err.response?.data?.error || err.message;
      setFormError(queueSaved ? `The queue was saved, but the ${step} were not: ${msg}` : msg);
      if (queueSaved && !editingName) setEditingName(form.name);
      if (queueSaved) load();
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(name) {
    if (!window.confirm(`Delete queue "${name}"? Agents will be unassigned.`)) return;
    await QueuesApi.remove(name);
    await load();
  }

  async function openTiers(queueName) {
    const detail = await QueuesApi.get(queueName);
    setTierQueue(detail);
    setTierAgentToAdd('');
  }

  async function handleAddTier() {
    if (!tierAgentToAdd) return;
    await QueuesApi.addTier(tierQueue.name, { agentId: tierAgentToAdd, level: 1, position: 1 });
    const refreshed = await QueuesApi.get(tierQueue.name);
    setTierQueue(refreshed);
    setTierAgentToAdd('');
    load();
  }

  async function handleRemoveTier(agentId) {
    await QueuesApi.removeTier(tierQueue.name, agentId);
    const refreshed = await QueuesApi.get(tierQueue.name);
    setTierQueue(refreshed);
    load();
  }

  // Change tier level / position / state for one agent. state is runtime-only
  // (applied to FreeSWITCH, not persisted). Surfaces FreeSWITCH sync failures.
  async function handleSetTier(agentId, payload) {
    try {
      const r = await QueuesApi.setTier(tierQueue.name, agentId, payload);
      if (r && r.fs_synced === false) {
        setTierError(`Saved in DB, but SIPCommunication did not sync: ${r.fs_error || 'unknown error'}`);
      } else {
        setTierError(null);
      }
    } catch (err) {
      setTierError(err.response?.data?.error || err.message);
    }
    const refreshed = await QueuesApi.get(tierQueue.name);
    setTierQueue(refreshed);
    load();
  }

  const availableToAdd = tierQueue
    ? allAgents.filter((a) => !tierQueue.agents.some((t) => t.agent_id === a.agent_id))
    : [];

  const thClass = 'th whitespace-nowrap';

  return (
    <div className="space-y-4">
      {isAdmin && (
        <div className="flex justify-end gap-2">
          <ApplyToFreeswitch onApplied={() => load()} />
          <button onClick={openCreate} className={buttonPrimary}>
            <Plus size={15} /> Add Queue
          </button>
        </div>
      )}

      {drift?.drift?.length > 0 && (
        <div role="alert" aria-label="Queue settings not applied"
             className="rounded-md border border-amber-400/60 bg-amber-50 dark:bg-amber-500/10 p-3 text-sm">
          <p className="font-semibold text-amber-800 dark:text-amber-300">
            Some saved queue settings are not active in FreeSWITCH yet
          </p>
          <p className="mt-1 text-amber-800/90 dark:text-amber-200/80">
            Calls follow the FreeSWITCH value until {isAdmin ? <>you press <b>Apply to FreeSWITCH</b></> : 'an admin applies the queue settings to FreeSWITCH'}.
          </p>
          <ul className="mt-2 space-y-0.5 text-amber-900 dark:text-amber-100">
            {drift.drift.map((d) => (
              <li key={`${d.queue}-${d.field}`}>
                <span className="font-mono">{d.queue}</span>: {d.field.replace(/_/g, ' ')} — saved <b>{d.db}</b>, running <b>{d.fs}</b>
              </li>
            ))}
          </ul>
        </div>
      )}
      {drift && drift.eslConnected === false && (
        <p className="text-xs text-amber-700 dark:text-amber-300">FreeSWITCH is not connected, so queue settings could not be checked.</p>
      )}

      <Panel>
        {loading && <p className="text-sm text-ink-dim">Loading queues…</p>}
        {error   && <p className="text-sm text-lamp-alert">{error}</p>}
        {!loading && !error && queues.length === 0 && (
          <EmptyState icon={Layers} title="No queues configured yet" body="Add a queue to start routing calls." />
        )}
        {!loading && !error && queues.length > 0 && (
          <table className="data-table">
            <thead>
              <tr className={`text-left border-b dark:border-panel-border border-border`}>
                <th className={thClass}>Queue</th>
                <th className={thClass}>Strategy</th>
                <th className={thClass}>Service Level</th>
                <th className={thClass}>Max Wait</th>
                <th className={thClass}>Max Size</th>
                {isAdmin && <th className={`${thClass} text-right`}>Actions</th>}
              </tr>
            </thead>
            <tbody>
              {queues.map((q) => (
                <tr key={q.name} className="border-b dark:border-panel-border/60 border-border last:border-0">
                  <td className="td">
                    <p className="font-medium text-ink">{q.display_name}</p>
                    <p className="text-[0.6875rem] text-ink-faint font-mono">{q.name}</p>
                  </td>
                  <td className="td text-ink-dim">
                    {STRATEGIES.find((s) => s.value === q.strategy)?.label || q.strategy}
                  </td>
                  <td className="td font-mono tnum text-ink-dim">{q.sla_seconds != null ? `answer within ${q.sla_seconds}s` : '—'}</td>
                  <td className="td font-mono tnum text-ink-dim">{Number(q.max_wait_time) === 0 ? 'no limit' : `${q.max_wait_time}s`}</td>
                  <td className="td font-mono tnum text-ink-dim">{q.max_queue_size}</td>
                  {isAdmin && (
                    <td className="td">
                      <div className="flex justify-end gap-1.5">
                        <button onClick={() => openTiers(q.name)}
                          className="p-1.5 rounded-lg dark:text-ink-dim text-ink-faint hover:text-ink dark:hover:text-ink hover:bg-surface-2 dark:hover:bg-panel-raised transition-colors"
                          title="Manage agents">
                          <Users2 size={14} />
                        </button>
                        <button onClick={() => openEdit(q)}
                          className="p-1.5 rounded-lg dark:text-ink-dim text-ink-faint hover:text-ink dark:hover:text-ink hover:bg-surface-2 dark:hover:bg-panel-raised transition-colors"
                          title="Edit queue" aria-label={`Edit queue ${q.display_name || q.name}`}>
                          <Pencil size={14} />
                        </button>
                        <button onClick={() => handleDelete(q.name)}
                          className="p-1.5 rounded-lg dark:text-ink-dim text-ink-faint hover:text-lamp-alert hover:bg-lamp-alert/10 transition-colors"
                          title="Delete queue" aria-label={`Delete queue ${q.display_name || q.name}`}>
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>

      {/* Create / edit queue modal (admin only) */}
      {isAdmin && <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editingName ? `Edit ${editingName}` : 'Add Queue'}
        footer={
          <>
            <button className={buttonSecondary} onClick={() => setModalOpen(false)}>Cancel</button>
            <button className={buttonPrimary} form="queue-form" type="submit" disabled={saving}>
              {saving ? 'Saving…' : 'Save Queue'}
            </button>
          </>
        }
      >
        <form id="queue-form" onSubmit={handleSave}>
          {formError && <p className="text-sm text-lamp-alert mb-4">{formError}</p>}
          <FormField label="Queue Name" hint="SIPCommunication queue identifier, e.g. support@default">
            <input required disabled={Boolean(editingName)} value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              className={inputClass} placeholder="support@default" />
          </FormField>
          <FormField label="Display Name">
            <input required value={form.displayName}
              onChange={(e) => setForm({ ...form, displayName: e.target.value })}
              className={inputClass} placeholder="Support" />
          </FormField>
          <FormField label="Routing Strategy">
            <select value={form.strategy}
              onChange={(e) => setForm({ ...form, strategy: e.target.value })}
              className={inputClass}>
              {STRATEGIES.map((s) => (
                <option key={s.value} value={s.value} className="dark:bg-panel-surface bg-white">{s.label}</option>
              ))}
              {!STRATEGIES.some((s) => s.value === form.strategy) && (
                <option value={form.strategy} className="dark:bg-panel-surface bg-white">{form.strategy}</option>
              )}
            </select>
            <span className="block text-xs text-ink-dim mt-1 leading-snug">
              {STRATEGIES.find((s) => s.value === form.strategy)?.hint}
            </span>
          </FormField>
          <FormField label="Service level target (sec)" hint="Calls answered within this time count as meeting the service level (common: 20).">
            <input type="number" min="1" max="3600" step="1" required value={form.slaSeconds}
              onChange={(e) => setForm({ ...form, slaSeconds: Number(e.target.value) })}
              className={inputClass} aria-label="Service level target in seconds" />
          </FormField>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4">
            <FormField label="Max Wait Time (sec, 0 = no limit)">
              <input type="number" min="0" value={form.maxWaitTime}
                onChange={(e) => setForm({ ...form, maxWaitTime: Number(e.target.value) })}
                className={inputClass} />
            </FormField>
            <FormField label="Max Queue Size">
              <input type="number" min="0" value={form.maxQueueSize}
                onChange={(e) => setForm({ ...form, maxQueueSize: Number(e.target.value) })}
                className={inputClass} />
            </FormField>
          </div>
          <FormField label="Action after Max No Answer" hint="Agent status set by SIPCommunication when they miss max-no-answer calls (queue-level setting).">
            <select value={form.agentNoAnswerStatus}
              onChange={(e) => setForm({ ...form, agentNoAnswerStatus: e.target.value })}
              className={inputClass}>
              {NO_ANSWER_STATUSES.map((s) => (
                <option key={s} value={s} className="dark:bg-panel-surface bg-white">{s}</option>
              ))}
            </select>
          </FormField>
          <QueueOptionsFields value={form} onChange={(patch) => setForm((f) => ({ ...f, ...patch }))} ttsAvailable={ttsAvailable} />
          {overflow
            ? <QueueOverflowFields value={overflow} onChange={setOverflow} queues={queues} selfName={editingName}
                ttsAvailable={ttsAvailable} status={overflowStatus} />
            : <p className="text-xs text-ink-dim border-t border-border pt-4">
                {overflowLoadError ? 'The steps for when nobody answers could not be loaded; they are left unchanged.' : 'Loading the steps for when nobody answers…'}
              </p>}
          {cbSettings
            ? <CallbackSettingsFields value={cbSettings} onChange={setCbSettings} businessZone={cbZone} />
            : <p className="text-xs text-ink-dim border-t border-border pt-4">
                {cbLoadError ? 'Callback settings could not be loaded; they are left unchanged.' : 'Loading callback settings…'}
              </p>}
          {hours
            ? <QueueHoursFields value={hours} onChange={setHours} schedules={schedules} queues={queues} selfName={editingName} />
            : <p className="text-xs text-ink-dim border-t border-border pt-4">
                {hoursLoadError ? 'Opening hours could not be loaded; they are left unchanged.' : 'Loading opening hours…'}
              </p>}
        </form>
      </Modal>}

      {/* Tier (agent assignment) modal — admin only */}
      {isAdmin && (
        <Modal
          open={Boolean(tierQueue)}
          onClose={() => setTierQueue(null)}
          title={tierQueue ? `Agents in ${tierQueue.display_name}` : ''}
        >
          {tierQueue && (
            <div className="space-y-4">
              {tierError && (
                <p className="text-xs text-lamp-alert border border-lamp-alert/25 bg-lamp-alert/10 rounded-lg px-3 py-2">{tierError}</p>
              )}
              <div className="flex gap-2">
                <select value={tierAgentToAdd}
                  onChange={(e) => setTierAgentToAdd(e.target.value)}
                  className={inputClass}>
                  <option value="">Select an agent to add…</option>
                  {availableToAdd.map((a) => (
                    <option key={a.agent_id} value={a.agent_id} className="dark:bg-panel-surface bg-white">
                      {a.full_name} ({a.agent_id})
                    </option>
                  ))}
                </select>
                <button className={buttonPrimary} onClick={handleAddTier} disabled={!tierAgentToAdd}>
                  Add
                </button>
              </div>

              <div className="space-y-2">
                {tierQueue.agents.length === 0 && (
                  <p className="text-sm text-ink-dim">No agents assigned to this queue yet.</p>
                )}
                {tierQueue.agents.map((a) => (
                  <div key={a.agent_id}
                    className="flex items-center justify-between rounded-lg border dark:border-panel-border border-border px-3 py-2">
                    <div className="flex items-center gap-3">
                      <StatusLamp status={a.status} showLabel={false} />
                      <div>
                        <p className="text-sm font-medium text-ink">{a.full_name}</p>
                        <p className="text-[0.6875rem] text-ink-faint font-mono">{a.agent_id}</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <label className="text-[0.6875rem] text-ink-faint">Lvl</label>
                      <input type="number" min="1" max="10" defaultValue={a.level}
                        onBlur={(e) => { const v = Number(e.target.value); if (v !== a.level) handleSetTier(a.agent_id, { level: v }); }}
                        className={`${inputClass} w-14 py-1`} title="Tier level (lower tried first)" />
                      <label className="text-[0.6875rem] text-ink-faint">Pos</label>
                      <input type="number" min="1" max="100" defaultValue={a.position}
                        onBlur={(e) => { const v = Number(e.target.value); if (v !== a.position) handleSetTier(a.agent_id, { position: v }); }}
                        className={`${inputClass} w-14 py-1`} title="Tie-break position within a level" />
                      <select defaultValue=""
                        onChange={(e) => { if (e.target.value) { handleSetTier(a.agent_id, { state: e.target.value }); e.target.value = ''; } }}
                        className={`${inputClass} w-28 py-1`} title="Set tier state (SIPCommunication runtime)">
                        <option value="">Set state…</option>
                        {TIER_STATES.map((s) => (
                          <option key={s} value={s} className="dark:bg-panel-surface bg-white">{s}</option>
                        ))}
                      </select>
                      <button onClick={() => handleRemoveTier(a.agent_id)}
                        className="p-1 rounded-lg text-ink-faint hover:text-lamp-alert hover:bg-lamp-alert/10 transition-colors"
                        title="Remove from queue">
                        <X size={14} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}
