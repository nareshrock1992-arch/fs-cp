import { useCallback, useEffect, useState } from 'react';
import { Plus, Pencil, Trash2, Key, ShieldCheck, User, Search, Settings2, Users } from 'lucide-react';
import KpiCard from '../components/KpiCard.jsx';
import { Users as UsersApi } from '../api/client.js';
import { useAuth } from '../hooks/useAuth.js';
import Panel  from '../components/Panel.jsx';
import Modal  from '../components/Modal.jsx';
import { FormField, inputClass, buttonPrimary, buttonSecondary, buttonDanger } from '../components/form.jsx';

const EMPTY_CREATE = { username: '', password: '', role: 'supervisor' };
const EMPTY_EDIT   = { username: '', role: 'supervisor', monitor_extension: '', monitor_where: 'local', monitor_gateway: '' };
const ALL_PERMISSIONS = [
  {
    key:         'view_reports',
    group:       'Reports',
    label:       'View Reports',
    description: 'Access to all reporting dashboards and data exports',
  },
  {
    key:         'change_agent_state',
    group:       'Agent Control',
    label:       'Change Agent State',
    description: 'Set agents to Available, On Break, or Logged Out',
  },
  {
    key:         'manage_break_codes',
    group:       'Configuration',
    label:       'Manage Break Codes',
    description: 'Create, edit, and enable/disable agent break reasons',
  },
  {
    key:         'manage_dispositions',
    group:       'Configuration',
    label:       'Manage Call Outcomes',
    description: 'Create, edit, and enable/disable wrap-up outcomes and choose them per queue',
  },
  {
    key:         'manage_business_hours',
    group:       'Configuration',
    label:       'Manage Business Hours',
    description: 'Create and edit opening hours, holidays and closures',
  },
  {
    key:         'view_activity_log',
    group:       'Oversight',
    label:       'View Activity Log',
    description: 'See who changed settings or acted on calls, and when',
  },
  {
    key:         'view_caller_id',
    group:       'Operations',
    label:       'View Full Caller ID',
    description: 'See the full caller phone number (not masked) in the IVR & Pre-Queue Monitor',
  },
];

function RoleBadge({ role }) {
  return role === 'admin'
    ? <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[0.6875rem] font-bold
                       bg-brand/10 dark:bg-brand/15 text-brand dark:text-brand-light
                       border border-brand/20 dark:border-brand/25">
        <ShieldCheck size={9} /> Admin
      </span>
    : <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[0.6875rem] font-bold
                       bg-surface-2 dark:bg-panel-raised text-ink-dim
                       border border-border dark:border-panel-border">
        <User size={9} /> Supervisor
      </span>;
}

function Avatar({ username }) {
  return (
    <div className="h-8 w-8 rounded-full bg-brand flex items-center justify-center text-white text-xs font-bold shrink-0">
      {(username || '?').slice(0, 2).toUpperCase()}
    </div>
  );
}

export default function UserManagement() {
  const { user: me } = useAuth();

  const [users,   setUsers]   = useState([]);
  const [loading, setLoading] = useState(true);
  const [error,   setError]   = useState(null);
  const [search,  setSearch]  = useState('');

  // ── Modal states ──────────────────────────────────────────────────────────
  const [createOpen, setCreateOpen] = useState(false);
  const [editOpen,   setEditOpen]   = useState(false);
  const [resetOpen,  setResetOpen]  = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [permsOpen,  setPermsOpen]  = useState(false);
  const [selected,   setSelected]   = useState(null);  // user being acted on
  const [permsForm,  setPermsForm]  = useState([]);

  const [createForm, setCreateForm] = useState(EMPTY_CREATE);
  const [editForm,   setEditForm]   = useState(EMPTY_EDIT);
  const [newPassword, setNewPassword] = useState('');
  const [saving,   setSaving]   = useState(false);
  const [formErr,  setFormErr]  = useState('');

  // ── Data loading ──────────────────────────────────────────────────────────
  const load = useCallback(async () => {
    try {
      setUsers(await UsersApi.list());
      setError(null);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const filtered = users.filter(u =>
    !search.trim() ||
    u.username.toLowerCase().includes(search.trim().toLowerCase()) ||
    u.role.toLowerCase().includes(search.trim().toLowerCase())
  );

  // ── Action helpers ────────────────────────────────────────────────────────
  function openEdit(user) {
    setSelected(user);
    setEditForm({ username: user.username, role: user.role, monitor_extension: user.monitor_extension ?? '',
      monitor_where: user.monitor_gateway ? 'gateway' : 'local', monitor_gateway: user.monitor_gateway ?? '' });
    setFormErr('');
    setEditOpen(true);
  }

  function openReset(user) {
    setSelected(user);
    setNewPassword('');
    setFormErr('');
    setResetOpen(true);
  }

  function openDelete(user) {
    setSelected(user);
    setDeleteOpen(true);
  }

  function openPerms(user) {
    setSelected(user);
    setPermsForm(user.permissions ?? []);
    setFormErr('');
    setPermsOpen(true);
  }

  function togglePerm(key) {
    setPermsForm(prev =>
      prev.includes(key) ? prev.filter(p => p !== key) : [...prev, key]
    );
  }

  async function handlePerms(e) {
    e.preventDefault();
    setFormErr('');
    setSaving(true);
    try {
      const updated = await UsersApi.updatePermissions(selected.id, permsForm);
      setUsers(prev => prev.map(u => u.id === updated.id ? updated : u));
      setPermsOpen(false);
    } catch (err) {
      setFormErr(err.response?.data?.error || err.message);
    } finally {
      setSaving(false);
    }
  }

  async function handleCreate(e) {
    e.preventDefault();
    setFormErr('');
    if (!createForm.username.trim()) return setFormErr('Username is required');
    if (createForm.password.length < 6) return setFormErr('Password must be at least 6 characters');
    setSaving(true);
    try {
      await UsersApi.create(createForm);
      setCreateOpen(false);
      setCreateForm(EMPTY_CREATE);
      load();
    } catch (err) {
      setFormErr(err.response?.data?.error || err.message);
    } finally {
      setSaving(false);
    }
  }

  async function handleEdit(e) {
    e.preventDefault();
    setFormErr('');
    if (!editForm.username.trim()) return setFormErr('Username is required');
    const ext = editForm.monitor_extension.trim();
    const viaGateway = Boolean(ext) && editForm.monitor_where === 'gateway';
    const gw = viaGateway ? editForm.monitor_gateway.trim() : '';
    if (ext && !viaGateway && !/^[0-9]{2,15}$/.test(ext)) return setFormErr('Phone for listening must be an extension of 2–15 digits');
    if (viaGateway && !/^[A-Za-z0-9_.-]{1,64}$/.test(gw)) return setFormErr('Enter the gateway name (letters, digits, dot, dash or underscore)');
    if (viaGateway && !/^\+?[0-9]{2,15}$/.test(ext)) return setFormErr('Number on the other phone system must be 2–15 digits (a leading + is allowed)');
    setSaving(true);
    try {
      // Only send what changed, so the Activity Log shows only real changes.
      if (editForm.username.trim().toLowerCase() !== selected.username || editForm.role !== selected.role) {
        await UsersApi.update(selected.id, { username: editForm.username, role: editForm.role });
      }
      if (ext !== (selected.monitor_extension ?? '') || gw !== (ext ? selected.monitor_gateway ?? '' : '')) {
        await UsersApi.setMonitorExtension(selected.id, ext || null, gw || null);
      }
      setEditOpen(false);
      load();
    } catch (err) {
      setFormErr(err.response?.data?.error || err.message);
    } finally {
      setSaving(false);
    }
  }

  async function handleReset(e) {
    e.preventDefault();
    setFormErr('');
    if (newPassword.length < 6) return setFormErr('Password must be at least 6 characters');
    setSaving(true);
    try {
      await UsersApi.resetPassword(selected.id, newPassword);
      setResetOpen(false);
      setNewPassword('');
    } catch (err) {
      setFormErr(err.response?.data?.error || err.message);
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    setSaving(true);
    try {
      await UsersApi.remove(selected.id);
      setDeleteOpen(false);
      load();
    } catch (err) {
      setError(err.response?.data?.error || err.message);
    } finally {
      setSaving(false);
    }
  }

  const thClass = 'th whitespace-nowrap';

  return (
    <div className="space-y-4">

      {/* Header KPI strip */}
      <div className="kpi-grid [--kpi-min:11rem] max-w-4xl">
        <KpiCard label="Total Users"  value={users.length}                                   icon={Users}       tone="blue" />
        <KpiCard label="Admins"       value={users.filter(u => u.role === 'admin').length}    icon={ShieldCheck} tone="purple" />
        <KpiCard label="Supervisors"  value={users.filter(u => u.role === 'supervisor').length} icon={User}      tone="default" />
      </div>

      {/* Main table panel */}
      <Panel noPad
             action={
               <div className="flex items-center gap-2">
                 <div className="relative">
                   <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint pointer-events-none" />
                   <input
                     type="text"
                     placeholder="Search users…"
                     value={search}
                     onChange={e => setSearch(e.target.value)}
                     className="field-input pl-7 py-1.5 w-44 text-xs"
                   />
                 </div>
                 <button
                   onClick={() => { setCreateForm(EMPTY_CREATE); setFormErr(''); setCreateOpen(true); }}
                   className="btn-primary text-xs px-3 py-1.5"
                 >
                   <Plus size={13} /> Add User
                 </button>
               </div>
             }
             eyebrow="Admin"
             title="Accounts">


        {error && (
          <div className="mx-6 mt-4 px-4 py-3 rounded-lg bg-lamp-alert/10 border border-lamp-alert/25 text-sm text-lamp-alert">
            {error}
          </div>
        )}

        {/* Table */}
        <div className="overflow-x-auto">
          <table className="data-table">
            <thead>
              <tr className="border-b border-border dark:border-panel-border">
                <th className={thClass}>User</th>
                <th className={thClass}>Role</th>
                <th className={thClass}>Created</th>
                <th className={`${thClass} text-right`}>Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border dark:divide-panel-border">
              {loading && (
                <tr>
                  <td colSpan={4} className="py-10 text-center text-sm text-ink-faint">
                    Loading users…
                  </td>
                </tr>
              )}
              {!loading && filtered.length === 0 && (
                <tr>
                  <td colSpan={4} className="py-10 text-center text-sm text-ink-faint">
                    No users found.
                  </td>
                </tr>
              )}
              {filtered.map(u => (
                <tr
                  key={u.id}
                  className="hover:bg-blue-50/40 dark:hover:bg-panel-raised/40 transition-colors"
                >
                  <td className="td">
                    <div className="flex items-center gap-3">
                      <Avatar username={u.username} />
                      <div>
                        <p className="font-semibold text-ink capitalize">
                          {u.username}
                          {u.id === me?.id && (
                            <span className="ml-1.5 text-[0.6875rem] font-bold text-brand dark:text-brand-light">(you)</span>
                          )}
                        </p>
                        <p className="text-[0.6875rem] text-ink-faint font-mono">
                          #{u.id}{u.monitor_extension
                            ? ` · listens on ext ${u.monitor_extension}${u.monitor_gateway ? ` via ${u.monitor_gateway}` : ''}`
                            : ''}
                        </p>
                      </div>
                    </div>
                  </td>
                  <td className="td">
                    <RoleBadge role={u.role} />
                  </td>
                  <td className="td text-xs text-ink-dim whitespace-nowrap">
                    {new Date(u.created_at).toLocaleDateString(undefined, {
                      month: 'short', day: 'numeric', year: 'numeric'
                    })}
                  </td>
                  <td className="td">
                    <div className="flex items-center justify-end gap-1.5">
                      <button
                        onClick={() => openEdit(u)}
                        title="Edit"
                        className="p-1.5 rounded-lg text-ink-faint hover:text-blue-600 hover:bg-blue-50
                          dark:hover:bg-blue-500/10 dark:hover:text-blue-400 transition-colors"
                      >
                        <Pencil size={14} />
                      </button>
                      {u.role === 'supervisor' && (
                        <button
                          onClick={() => openPerms(u)}
                          title="Permissions"
                          className="p-1.5 rounded-lg text-ink-faint hover:text-violet-600 hover:bg-violet-50
                            dark:hover:bg-violet-500/10 dark:hover:text-violet-400 transition-colors"
                        >
                          <Settings2 size={14} />
                        </button>
                      )}
                      <button
                        onClick={() => openReset(u)}
                        title="Reset password"
                        className="p-1.5 rounded-lg text-ink-faint hover:text-amber-600 hover:bg-amber-50
                          dark:hover:bg-amber-500/10 dark:hover:text-amber-400 transition-colors"
                      >
                        <Key size={14} />
                      </button>
                      <button
                        onClick={() => openDelete(u)}
                        title="Delete"
                        disabled={u.id === me?.id}
                        className="p-1.5 rounded-lg text-ink-faint hover:text-red-600 hover:bg-red-50
                          dark:hover:bg-red-500/10 dark:hover:text-red-400 transition-colors
                          disabled:opacity-30 disabled:pointer-events-none"
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      {/* ── Create user modal ─────────────────────────────────────────────── */}
      <Modal
        open={createOpen}
        title="Add New User"
        onClose={() => setCreateOpen(false)}
        footer={
          <>
            <button className={buttonSecondary} onClick={() => setCreateOpen(false)}>Cancel</button>
            <button className={buttonPrimary} onClick={handleCreate} disabled={saving}>
              {saving ? 'Creating…' : 'Create User'}
            </button>
          </>
        }
      >
        {formErr && (
          <div className="mb-4 px-3 py-2 rounded-lg bg-lamp-alert/10 border border-lamp-alert/25 text-sm text-lamp-alert">
            {formErr}
          </div>
        )}
        <FormField label="Username">
          <input
            type="text"
            className={inputClass}
            placeholder="john.smith"
            value={createForm.username}
            onChange={e => setCreateForm(f => ({ ...f, username: e.target.value }))}
          />
        </FormField>
        <FormField label="Password" hint="Minimum 6 characters">
          <input
            type="password"
            className={inputClass}
            placeholder="••••••••"
            value={createForm.password}
            onChange={e => setCreateForm(f => ({ ...f, password: e.target.value }))}
          />
        </FormField>
        <FormField label="Role">
          <select
            className={inputClass}
            value={createForm.role}
            onChange={e => setCreateForm(f => ({ ...f, role: e.target.value }))}
          >
            <option value="supervisor">Supervisor</option>
            <option value="admin">Admin</option>
          </select>
        </FormField>
      </Modal>

      {/* ── Edit user modal ───────────────────────────────────────────────── */}
      <Modal
        open={editOpen}
        title={`Edit — ${selected?.username}`}
        onClose={() => setEditOpen(false)}
        footer={
          <>
            <button className={buttonSecondary} onClick={() => setEditOpen(false)}>Cancel</button>
            <button className={buttonPrimary} onClick={handleEdit} disabled={saving}>
              {saving ? 'Saving…' : 'Save Changes'}
            </button>
          </>
        }
      >
        {formErr && (
          <div className="mb-4 px-3 py-2 rounded-lg bg-lamp-alert/10 border border-lamp-alert/25 text-sm text-lamp-alert">
            {formErr}
          </div>
        )}
        <FormField label="Username">
          <input
            type="text"
            className={inputClass}
            value={editForm.username}
            onChange={e => setEditForm(f => ({ ...f, username: e.target.value }))}
          />
        </FormField>
        <FormField label="Role">
          <select
            className={inputClass}
            value={editForm.role}
            onChange={e => setEditForm(f => ({ ...f, role: e.target.value }))}
          >
            <option value="supervisor">Supervisor</option>
            <option value="admin">Admin</option>
          </select>
        </FormField>
        <FormField label="Phone for listening"
          hint="The phone that rings when this user presses Listen on a live call. Leave empty if they don't monitor calls.">
          <input
            type="text"
            inputMode="tel"
            placeholder={editForm.monitor_where === 'gateway' ? 'e.g. 5001' : 'e.g. 2001'}
            className={inputClass}
            value={editForm.monitor_extension}
            onChange={e => setEditForm(f => ({ ...f, monitor_extension: e.target.value }))}
          />
        </FormField>
        {editForm.monitor_extension.trim() && (
          <FormField label="Where is this phone?">
            <select
              aria-label="Where is this phone?"
              className={inputClass}
              value={editForm.monitor_where}
              onChange={e => setEditForm(f => ({ ...f, monitor_where: e.target.value }))}
            >
              <option value="local">On this system</option>
              <option value="gateway">On another phone system (Avaya, Cisco…) via a gateway</option>
            </select>
          </FormField>
        )}
        {editForm.monitor_extension.trim() && editForm.monitor_where === 'gateway' && (
          <FormField label="Gateway name"
            hint="The SIP gateway (trunk) to that phone system — the same name you use for gateway agents.">
            <input
              type="text"
              placeholder="e.g. avaya_gw"
              className={inputClass}
              value={editForm.monitor_gateway}
              onChange={e => setEditForm(f => ({ ...f, monitor_gateway: e.target.value }))}
            />
          </FormField>
        )}
      </Modal>

      {/* ── Reset password modal ──────────────────────────────────────────── */}
      <Modal
        open={resetOpen}
        title={`Reset Password — ${selected?.username}`}
        onClose={() => setResetOpen(false)}
        footer={
          <>
            <button className={buttonSecondary} onClick={() => setResetOpen(false)}>Cancel</button>
            <button className={buttonPrimary} onClick={handleReset} disabled={saving}>
              {saving ? 'Resetting…' : 'Reset Password'}
            </button>
          </>
        }
      >
        {formErr && (
          <div className="mb-4 px-3 py-2 rounded-lg bg-lamp-alert/10 border border-lamp-alert/25 text-sm text-lamp-alert">
            {formErr}
          </div>
        )}
        <FormField label="New Password" hint="Minimum 6 characters">
          <input
            type="password"
            className={inputClass}
            placeholder="••••••••"
            value={newPassword}
            onChange={e => setNewPassword(e.target.value)}
          />
        </FormField>
      </Modal>

      {/* ── Delete confirmation modal ─────────────────────────────────────── */}
      <Modal
        open={deleteOpen}
        title="Delete User"
        onClose={() => setDeleteOpen(false)}
        footer={
          <>
            <button className={buttonSecondary} onClick={() => setDeleteOpen(false)}>Cancel</button>
            <button className={buttonDanger} onClick={handleDelete} disabled={saving}>
              {saving ? 'Deleting…' : 'Delete User'}
            </button>
          </>
        }
      >
        <p className="text-sm text-ink dark:text-ink-dim">
          Are you sure you want to delete{' '}
          <span className="font-semibold text-ink capitalize">{selected?.username}</span>?
          This action cannot be undone.
        </p>
      </Modal>

      {/* ── Permissions modal (supervisor only) ──────────────────────────── */}
      <Modal
        open={permsOpen}
        title={`Permissions — ${selected?.username}`}
        onClose={() => setPermsOpen(false)}
        footer={
          <>
            <button className={buttonSecondary} onClick={() => setPermsOpen(false)}>Cancel</button>
            <button className={buttonPrimary} onClick={handlePerms} disabled={saving}>
              {saving ? 'Saving…' : 'Save Permissions'}
            </button>
          </>
        }
      >
        {formErr && (
          <div className="mb-4 px-3 py-2 rounded-lg bg-lamp-alert/10 border border-lamp-alert/25 text-sm text-lamp-alert">
            {formErr}
          </div>
        )}
        <p className="text-xs text-ink-dim dark:text-ink-faint mb-4">
          Grant or revoke feature access for this supervisor account.
          Changes take effect on their next login.
        </p>
        <div className="space-y-5">
          {/* Group permissions by their group label */}
          {[...new Set(ALL_PERMISSIONS.map(p => p.group))].map(group => (
            <div key={group}>
              <p className="text-[0.6875rem] font-bold text-ink-faint
                dark:text-ink-faint mb-2">{group}</p>
              <div className="space-y-2">
                {ALL_PERMISSIONS.filter(p => p.group === group).map(({ key, label, description }) => (
                  <label
                    key={key}
                    className="flex items-start gap-3 p-3 rounded-lg border border-border
                      dark:border-panel-border cursor-pointer hover:bg-surface-2
                      dark:hover:bg-panel-raised/50 transition-colors"
                  >
                    <input
                      type="checkbox"
                      className="mt-0.5 h-4 w-4 rounded border-border-strong text-blue-600
                        focus:ring-blue-500/30 focus:ring-2 cursor-pointer"
                      checked={permsForm.includes(key)}
                      onChange={() => togglePerm(key)}
                    />
                    <div>
                      <p className="text-sm font-semibold text-ink">{label}</p>
                      <p className="text-xs text-ink-dim dark:text-ink-faint mt-0.5">{description}</p>
                    </div>
                  </label>
                ))}
              </div>
            </div>
          ))}
        </div>
      </Modal>
    </div>
  );
}
