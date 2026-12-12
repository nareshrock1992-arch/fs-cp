import axios from 'axios';
import { getToken, clearToken } from '../hooks/useAuth.js';

// VITE_API_URL is baked in at build time:
//   Dev  (npm run dev):  /api      — Vite proxy forwards /api/* → cc-backend:4000
//   Prod (Docker/nginx): /cc/api   — nginx routes /cc/api/* → cc-backend /api/*
// Never hardcode an IP or absolute URL here — the proxy/nginx handles routing.
const API_URL = import.meta.env.VITE_API_URL || '/api';

export const api = axios.create({
  baseURL: API_URL,
  timeout: 10_000,
});

// Attach JWT on every request
api.interceptors.request.use(cfg => {
  const token = getToken();
  if (token) cfg.headers.Authorization = `Bearer ${token}`;
  return cfg;
});

// Clear token + redirect to /login on 401
api.interceptors.response.use(
  r => r,
  err => {
    if (err.response?.status === 401) {
      clearToken();
      // Redirect to login within the same sub-path prefix (BASE_URL = /cc/ in prod, / in dev)
      window.location.href = (import.meta.env.BASE_URL || '/') + 'login';
    }
    return Promise.reject(err);
  }
);

// Auth API (no JWT — uses same relative base so proxy handles routing)
export const Auth = {
  login: (username, password) =>
    axios.post(`${API_URL}/auth/login`, { username, password }).then(r => r.data),
};

// ---- Users (admin only) ----
export const Users = {
  list:              ()                   => api.get('/users').then(r => r.data),
  create:            (payload)            => api.post('/users', payload).then(r => r.data),
  update:            (id, payload)        => api.put(`/users/${id}`, payload).then(r => r.data),
  remove:            (id)                 => api.delete(`/users/${id}`),
  resetPassword:     (id, password)       => api.post(`/users/${id}/reset-password`, { password }).then(r => r.data),
  updatePermissions: (id, permissions)    => api.patch(`/users/${id}/permissions`, { permissions }).then(r => r.data),
  // M3: the phone FreeSWITCH rings when this user presses Listen (null clears it).
  // gateway: null = on this system; a gateway name = on another phone system (Avaya, Cisco, …).
  setMonitorExtension: (id, extension, gateway = null) =>
    api.put(`/users/${id}/monitor-extension`, { extension, gateway }).then(r => r.data),
};

// ---- Agents ----
// Customer telephony mode (CP3) — read-only.
export const Telephony = {
  config: () => api.get('/telephony/config').then(r => r.data),
};

export const Agents = {
  list:      ()              => api.get('/agents').then(r => r.data),
  get:       (id)            => api.get(`/agents/${id}`).then(r => r.data),
  history:   (id)            => api.get(`/agents/${id}/history`).then(r => r.data),
  create:    (payload)       => api.post('/agents', payload).then(r => r.data),
  update:    (id, payload)   => api.put(`/agents/${id}`, payload).then(r => r.data),
  remove:    (id)            => api.delete(`/agents/${id}`),
  setStatus: (id, status)    => api.post(`/agents/${id}/status`, { status }).then(r => r.data),
  setState:  (id, state)     => api.post(`/agents/${id}/state`,  { state  }).then(r => r.data),
  setPin:    (id, pin)       => api.post(`/agents/${id}/set-pin`, { pin   }).then(r => r.data),
};

// ---- Queues ----
export const Queues = {
  list:       ()              => api.get('/queues').then(r => r.data),
  drift:      ()              => api.get('/queues/drift').then(r => r.data),
  get:       (name)          => api.get(`/queues/${encodeURIComponent(name)}`).then(r => r.data),
  create:     (payload)       => api.post('/queues', payload).then(r => r.data),
  update:     (name, payload) => api.put(`/queues/${encodeURIComponent(name)}`, payload).then(r => r.data),
  remove:     (name)          => api.delete(`/queues/${encodeURIComponent(name)}`),
  addTier:    (name, payload) => api.post(`/queues/${encodeURIComponent(name)}/tiers`, payload).then(r => r.data),
  setTier:    (name, agentId, payload) => api.put(`/queues/${encodeURIComponent(name)}/tiers/${agentId}`, payload).then(r => r.data),
  removeTier: (name, agentId) => api.delete(`/queues/${encodeURIComponent(name)}/tiers/${agentId}`),
  // Callback rules per queue (M8 part 3a)
  callbackSettings:     (name)           => api.get(`/queues/${encodeURIComponent(name)}/callback-settings`).then(r => r.data),
  saveCallbackSettings: (name, payload)  => api.put(`/queues/${encodeURIComponent(name)}/callback-settings`, payload).then(r => r.data),
  // Opening hours per queue (M4a): which schedule, and what callers get when closed
  hours:     (name)           => api.get(`/queues/${encodeURIComponent(name)}/hours`).then(r => r.data),
  saveHours: (name, payload)  => api.put(`/queues/${encodeURIComponent(name)}/hours`, payload).then(r => r.data),
  // When the queue lets a caller go (no agent / nobody answered): retries, then a final step
  overflow:     (name)          => api.get(`/queues/${encodeURIComponent(name)}/overflow`).then(r => r.data),
  saveOverflow: (name, payload) => api.put(`/queues/${encodeURIComponent(name)}/overflow`, payload).then(r => r.data),
  // Apply to FreeSWITCH: preview of callcenter.conf.xml, then write + reload
  previewXml: ()                => api.get('/queues/preview-xml', { responseType: 'text' }).then(r => r.data),
  applyXml:   ()                => api.post('/queues/export-xml').then(r => r.data),
};

// ---- Business hours (M4a; read = staff, write = manage_business_hours) ----
export const Schedules = {
  list:        ()              => api.get('/schedules').then(r => r.data),
  queueStatus: ()              => api.get('/schedules/queue-status').then(r => r.data),
  phoneStatus: ()              => api.get('/schedules/phone-status').then(r => r.data),
  get:         (id)            => api.get(`/schedules/${id}`).then(r => r.data),
  create:      (payload)       => api.post('/schedules', payload).then(r => r.data),
  update:      (id, payload)   => api.put(`/schedules/${id}`, payload).then(r => r.data),
  remove:      (id)            => api.delete(`/schedules/${id}`),
  addClosure:    (id, payload)      => api.post(`/schedules/${id}/closures`, payload).then(r => r.data),
  updateClosure: (id, cid, payload) => api.put(`/schedules/${id}/closures/${cid}`, payload).then(r => r.data),
  removeClosure: (id, cid)          => api.delete(`/schedules/${id}/closures/${cid}`),
  check:       (id, date, time) => api.get(`/schedules/${id}/check`, { params: { date, time } }).then(r => r.data),
};

// ---- Live calls ----
export const Calls = {
  live:     () => api.get('/calls/live').then(r => r.data),
  prequeue: () => api.get('/calls/prequeue').then(r => r.data),
  // Supervisor: end a call stuck in FreeSWITCH (audited server-side).
  forceHangup: (callUuid) => api.post(`/calls/${encodeURIComponent(callUuid)}/force-hangup`).then(r => r.data),
  // M3: supervisor monitoring (listen / whisper / barge), audited server-side.
  monitorCurrent: ()               => api.get('/calls/monitor/current').then(r => r.data),
  monitorStart:   (callUuid)       => api.post(`/calls/${encodeURIComponent(callUuid)}/monitor`).then(r => r.data),
  monitorMode:    (callUuid, mode) => api.put(`/calls/${encodeURIComponent(callUuid)}/monitor`, { mode }).then(r => r.data),
  monitorStop:    (callUuid)       => api.delete(`/calls/${encodeURIComponent(callUuid)}/monitor`).then(r => r.data),
};

// ---- Stats / Reports ----
export const Stats = {
  dashboard:    () => api.get('/stats/dashboard').then(r => r.data),
  queues:       () => api.get('/stats/queues').then(r => r.data),
  businessDate: () => api.get('/stats/business-date').then(r => r.data),
  liveAgents:   () => api.get('/stats/live-agents').then(r => r.data),
  callsTrend:   () => api.get('/stats/calls-trend').then(r => r.data),
  utilization:  () => api.get('/stats/utilization-today').then(r => r.data),
};

export const Reports = {
  queuePerformance: (params) => api.get('/reports/queue-performance', { params }).then(r => r.data),
  agentPerformance: (params) => api.get('/reports/agent-performance', { params }).then(r => r.data),
  agentDaily:       (params) => api.get('/reports/agent-daily',        { params }).then(r => r.data),
  ivrPaths:         (params) => api.get('/reports/ivr-paths',         { params }).then(r => r.data),
  callReasons:      (params) => api.get('/reports/call-reasons',      { params }).then(r => r.data),
  callVolume:       (params) => api.get('/reports/call-volume',        { params }).then(r => r.data),
  cdr:              (params) => api.get('/reports/cdr',                { params }).then(r => r.data),
  exportUrl: (type, format, from, to) => {
    const params = new URLSearchParams({ type, format, from, to });
    return `${API_URL}/reports/export?${params}`;
  },

  // ── Phase 2: agent session + activity endpoints ────────────────────────────
  agentSessions:       (params)          => api.get('/reports/agent-sessions',                  { params }).then(r => r.data),
  agentSessionsList:   (agentId, params) => api.get(`/reports/agent-sessions/${agentId}`,       { params }).then(r => r.data),
  agentActivity:       (params)          => api.get('/reports/agent-activity',                   { params }).then(r => r.data),
  agentActivityDetail: (agentId, params) => api.get(`/reports/agent-activity/${agentId}`,       { params }).then(r => r.data),
  agentStateEvents:    (agentId, params) => api.get(`/reports/agent-state-events/${agentId}`,   { params }).then(r => r.data),

  // ── Phase 4/5: supervisor break + call history (paginated) ─────────────────
  breakHistory:        (params)          => api.get('/reports/break-history', { params }).then(r => r.data),
  callHistory:         (params)          => api.get('/reports/call-history',  { params }).then(r => r.data),
};

// ---- Break-code administration (requires manage_break_codes; admin implicit) ----
export const BreakCodes = {
  list:      (params)      => api.get('/break-codes', { params }).then(r => r.data),
  create:    (payload)     => api.post('/break-codes', payload).then(r => r.data),
  update:    (id, payload) => api.put(`/break-codes/${id}`, payload).then(r => r.data),
  setStatus: (id, active)  => api.patch(`/break-codes/${id}/status`, { active }).then(r => r.data),
};

// ---- Call outcomes / dispositions (requires manage_dispositions; admin implicit) ----
export const Activity = {
  list: (params) => api.get('/activity', { params }).then(r => r.data),
};

export const DispositionCodes = {
  list:      ()                 => api.get('/disposition-codes').then(r => r.data),
  create:    (payload)          => api.post('/disposition-codes', payload).then(r => r.data),
  update:    (id, payload)      => api.put(`/disposition-codes/${id}`, payload).then(r => r.data),
  setStatus: (id, active)       => api.patch(`/disposition-codes/${id}/status`, { active }).then(r => r.data),
  setQueue:  (queueId, codeIds) => api.put(`/disposition-codes/queues/${queueId}`, { code_ids: codeIds }).then(r => r.data),
};

// ---- Callbacks (M8 part 3a; supervisors and admins) ----
export const Callbacks = {
  list:    (params = {}) => api.get('/callbacks', { params }).then(r => r.data),
  cancel:  (id)          => api.post(`/callbacks/${encodeURIComponent(id)}/cancel`).then(r => r.data),
  release: (id)          => api.post(`/callbacks/${encodeURIComponent(id)}/release`).then(r => r.data),
};
