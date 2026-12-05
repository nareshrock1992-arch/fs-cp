import bcrypt from 'bcryptjs';
import { query } from '../db/pool.js';
import { writeAudit, staffActor } from '../services/auditService.js';

const SAFE_COLS = `id, username, role, permissions, monitor_extension, monitor_gateway, created_at`;

// M3: the extension FreeSWITCH rings when this supervisor/admin presses Listen — on this system
// (digits), or on another phone system through a SIP gateway (digits or +E.164).
const MONITOR_EXT_RE = /^[0-9]{2,15}$/;
const MONITOR_GW_NUMBER_RE = /^\+?[0-9]{2,15}$/;
const GATEWAY_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

const VALID_PERMISSIONS = ['view_reports', 'change_agent_state', 'manage_break_codes', 'manage_dispositions', 'view_caller_id', 'view_activity_log', 'manage_business_hours'];

// Activity log (M2): who changed which account. Never records passwords or hashes.
const auditUser = (req, action, user, oldValue, newValue) =>
  writeAudit({ ...staffActor(req), action, entityType: 'user', entityId: user?.username ?? user?.id, oldValue, newValue });

export async function listUsers(_req, res) {
  const { rows } = await query(`SELECT ${SAFE_COLS} FROM users ORDER BY created_at`);
  res.json(rows);
}

export async function createUser(req, res) {
  const { username, password, role = 'supervisor' } = req.body || {};
  if (!username?.trim() || !password) {
    return res.status(400).json({ error: 'username and password are required' });
  }
  if (!['admin', 'supervisor'].includes(role)) {
    return res.status(400).json({ error: 'role must be admin or supervisor' });
  }
  const hash = await bcrypt.hash(password, 10);
  const { rows } = await query(
    `INSERT INTO users (username, password_hash, role) VALUES ($1,$2,$3)
     RETURNING ${SAFE_COLS}`,
    [username.trim().toLowerCase(), hash, role]
  );
  await auditUser(req, 'USER_CREATED', rows[0], null, { username: rows[0].username, role: rows[0].role });
  res.status(201).json(rows[0]);
}

export async function updateUser(req, res) {
  const id = parseInt(req.params.id);
  const { username, role } = req.body || {};
  if (!username?.trim()) return res.status(400).json({ error: 'username is required' });
  if (!['admin', 'supervisor'].includes(role)) {
    return res.status(400).json({ error: 'role must be admin or supervisor' });
  }
  // One statement: read the previous name/role (for the activity log) and update.
  const { rows } = await query(
    `WITH prev AS (SELECT username, role FROM users WHERE id=$3)
     UPDATE users SET username=$1, role=$2 WHERE id=$3
     RETURNING ${SAFE_COLS}, (SELECT username FROM prev) AS previous_username, (SELECT role FROM prev) AS previous_role`,
    [username.trim().toLowerCase(), role, id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'User not found' });
  const { previous_username, previous_role, ...user } = rows[0];
  await auditUser(req, 'USER_UPDATED', user,
    previous_username ? { username: previous_username, role: previous_role } : null,
    { username: user.username, role: user.role });
  res.json(user);
}

export async function deleteUser(req, res) {
  const id = parseInt(req.params.id);
  // Prevent deleting the last admin
  const { rows: admins } = await query(
    `SELECT id FROM users WHERE role='admin' AND id <> $1`, [id]
  );
  const { rows: target } = await query(`SELECT username, role FROM users WHERE id=$1`, [id]);
  if (target[0]?.role === 'admin' && admins.length === 0) {
    return res.status(400).json({ error: 'Cannot delete the last admin account' });
  }
  await query(`DELETE FROM users WHERE id=$1`, [id]);
  if (target[0]) await auditUser(req, 'USER_DELETED', target[0], { username: target[0].username, role: target[0].role }, null);
  res.status(204).end();
}

export async function updatePermissions(req, res) {
  const id = parseInt(req.params.id);
  const { permissions } = req.body || {};
  if (!Array.isArray(permissions)) {
    return res.status(400).json({ error: 'permissions must be an array' });
  }
  const invalid = permissions.filter(p => !VALID_PERMISSIONS.includes(p));
  if (invalid.length) {
    return res.status(400).json({ error: `Unknown permissions: ${invalid.join(', ')}` });
  }
  // One statement: read the previous rights (for the activity log) and update.
  const { rows } = await query(
    `WITH prev AS (SELECT permissions FROM users WHERE id=$2)
     UPDATE users SET permissions=$1 WHERE id=$2
     RETURNING ${SAFE_COLS}, (SELECT permissions FROM prev) AS previous_permissions`,
    [permissions, id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'User not found' });
  const { previous_permissions: prev, ...user } = rows[0];
  await auditUser(req, 'USER_PERMISSIONS_SET', user, { permissions: prev ?? [] }, { permissions: user.permissions });
  res.json(user);
}

export async function resetPassword(req, res) {
  const id = parseInt(req.params.id);
  const { password } = req.body || {};
  if (!password || password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }
  const hash = await bcrypt.hash(password, 10);
  const { rows } = await query(
    `UPDATE users SET password_hash=$1 WHERE id=$2 RETURNING ${SAFE_COLS}`,
    [hash, id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'User not found' });
  await auditUser(req, 'USER_PASSWORD_RESET', rows[0], null, null);   // the fact only, never the password
  res.json({ ok: true });
}

// M3: set or clear the "phone for listening" (admin only — the router is requireAdmin).
// Body: { extension: "2001" } on this system; { extension: "5001", gateway: "avaya_gw" } on another
// phone system; { extension: null } or "" to clear (also clears the gateway).
const blankToNull = (v) => (v === null || v === undefined || String(v).trim() === '' ? null : String(v).trim());

export async function setMonitorExtension(req, res) {
  const id = parseInt(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid user id' });
  const ext = blankToNull(req.body?.extension);
  const gateway = ext === null ? null : blankToNull(req.body?.gateway);
  if (gateway !== null && !GATEWAY_NAME_RE.test(gateway)) {
    return res.status(400).json({ error: 'Gateway name may use letters, digits, dot, dash and underscore only' });
  }
  if (ext !== null && gateway === null && !MONITOR_EXT_RE.test(ext)) {
    return res.status(400).json({ error: 'Phone for listening must be an extension of 2–15 digits' });
  }
  if (ext !== null && gateway !== null && !MONITOR_GW_NUMBER_RE.test(ext)) {
    return res.status(400).json({ error: 'Number on the other phone system must be 2–15 digits (a leading + is allowed)' });
  }
  const { rows } = await query(
    `WITH prev AS (SELECT monitor_extension, monitor_gateway FROM users WHERE id=$3)
     UPDATE users SET monitor_extension=$1, monitor_gateway=$2 WHERE id=$3
     RETURNING ${SAFE_COLS}, (SELECT monitor_extension FROM prev) AS previous_monitor_extension,
               (SELECT monitor_gateway FROM prev) AS previous_monitor_gateway`,
    [ext, gateway, id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'User not found' });
  const { previous_monitor_extension: prev, previous_monitor_gateway: prevGw, ...user } = rows[0];
  await auditUser(req, 'USER_MONITOR_EXTENSION_SET', user,
    { monitor_extension: prev ?? null, monitor_gateway: prevGw ?? null },
    { monitor_extension: user.monitor_extension ?? null, monitor_gateway: user.monitor_gateway ?? null });
  res.json(user);
}
