import { query } from '../db/pool.js';
import { config } from '../config/index.js';
import { businessToday, businessDayRange, shiftDate, toBusinessDateStr } from '../utils/timezone.js';
import { answered, abandoned, agentMissedExists, slaPct } from '../services/metricsSql.js';

// Threshold for per-queue SLA in reports: the queue's service level target (20 s if the queue row is gone).
const SLA_THRESHOLD_BY_QUEUE = 'COALESCE((SELECT sla_seconds FROM queues WHERE name = c.queue_name LIMIT 1), 20)';

// Half-open UTC range for a report request. `from`/`to` are business CALENDAR
// dates (YYYY-MM-DD) interpreted in BUSINESS_TIMEZONE, not UTC and not the
// container/session tz. Default = last 7 business days ending today. The upper
// bound is the START of the day AFTER `to`, so queries use [from, to) — no
// inclusive-end 23:59:59 truncation.
function dateRange(req) {
  const toStr   = toBusinessDateStr(req.query.to)   || businessToday();
  const fromStr = toBusinessDateStr(req.query.from) || shiftDate(toStr, -6);
  return {
    from: businessDayRange(fromStr).fromUTC,
    to:   businessDayRange(toStr).toUTC,
  };
}

export async function queuePerformance(req, res) {
  const { from, to } = dateRange(req);
  const { rows } = await query(
    `SELECT
       c.queue_name,
       COUNT(*)::INT                                                              AS offered,
       COUNT(*) FILTER (WHERE ${answered('c')})::INT                   AS answered,
       -- abandoned_queue: abandoned AND NOT agent-missed (complement of
       -- abandoned_agent over abandoned, so queue+agent === direct abandoned).
       -- Keyed on missed=true (NOT bare EXISTS agent_history) so a stale
       -- offering row (missed=false) is counted here, never dropped from both.
       COUNT(*) FILTER (
         WHERE ${abandoned('c')}
           AND NOT ${agentMissedExists('c', 'ah')}
       )::INT                                                                     AS abandoned_queue,
       -- abandoned_agent: at least one agent was offered but did not answer
       COUNT(*) FILTER (
         WHERE ${abandoned('c')}
           AND ${agentMissedExists('c', 'ah')}
       )::INT                                                                     AS abandoned_agent,
       -- total abandoned (for abandon_rate_pct)
       COUNT(*) FILTER (WHERE ${abandoned('c')})::INT                           AS abandoned,
       COALESCE(AVG(c.wait_seconds) FILTER (WHERE ${answered('c')}), 0)::INT
                                                                                  AS asa_seconds,
       COALESCE(AVG(c.talk_seconds) FILTER (WHERE ${answered('c')}), 0)::INT
                                                                                  AS aht_seconds,
       COALESCE(
         100.0 * COUNT(*) FILTER (WHERE ${abandoned('c')}) / NULLIF(COUNT(*), 0),
         0
       )::NUMERIC(5,1)                                                            AS abandon_rate_pct,
       -- SLA: answered-within-threshold / (answered + abandoned)
       ${slaPct({ thr: SLA_THRESHOLD_BY_QUEUE })}                                 AS sla_pct
     FROM calls c
     WHERE c.start_time >= $1 AND c.start_time < $2 AND c.queue_name IS NOT NULL
     GROUP BY c.queue_name
     ORDER BY offered DESC`,
    [from, to]
  );
  // Phase 3B-A additive: canonical avg-talk field in seconds. Equals the existing
  // (misleadingly named) aht_seconds EXACTLY — aht_seconds is retained and NOT
  // redefined as true AHT.
  res.json(rows.map(r => ({
    ...r,
    avg_talk_seconds: r.aht_seconds == null ? null : Number(r.aht_seconds),
  })));
}

export async function agentPerformance(req, res) {
  const { from, to } = dateRange(req);

  // Use agent_history as the source of truth:
  //   - calls_offered  = every row (agent was offered the call)
  //   - calls_answered = rows where missed=false AND talk_start IS NOT NULL
  //   - calls_missed   = rows where missed=true
  //   - avg_talk_min   = avg(talk_seconds) for answered rows / 60 → minutes (NOT AHT; hold/wrap-up not observable)
  //   - total_talk     = sum(talk_seconds) for answered rows / 60 → minutes
  //
  // ring_start is used for date filtering (when the offer happened).
  const { rows } = await query(
    `SELECT
       ah.agent_id,
       a.full_name,
       COUNT(*)::INT                                                         AS calls_offered,
       COUNT(*) FILTER (WHERE ah.missed = false AND ah.talk_start IS NOT NULL)::INT
                                                                             AS calls_answered,
       COUNT(*) FILTER (WHERE ah.missed = true)::INT                        AS calls_missed,
       ROUND(
         COALESCE(
           SUM(ah.talk_seconds) FILTER (WHERE ah.missed = false)::NUMERIC
           / NULLIF(COUNT(*) FILTER (WHERE ah.missed = false AND ah.talk_start IS NOT NULL), 0)
           / 60.0,
           0
         ), 2
       )                                                                     AS avg_talk_min,
       ROUND(
         COALESCE(SUM(ah.talk_seconds) FILTER (WHERE ah.missed = false)::NUMERIC / 60.0, 0),
         2
       )                                                                     AS total_talk_min,
       -- Duration-bug fix: emit integer SECONDS directly from talk_seconds,
       -- aligned with agentPerformanceDaily below. Previously avg_talk_seconds/
       -- total_talk_seconds were reconstructed in JS as (avg_talk_min * 60),
       -- which produced fractional/float values (e.g. 0.24 min * 60 = 14.4).
       -- Same population/filters/date basis as avg_talk_min/total_talk_min.
       COALESCE(ROUND(AVG(ah.talk_seconds) FILTER (WHERE ah.missed = false AND ah.talk_start IS NOT NULL)), 0)::INT
                                                                             AS avg_talk_seconds,
       COALESCE(SUM(ah.talk_seconds) FILTER (WHERE ah.missed = false), 0)::INT
                                                                             AS total_talk_seconds,
       -- ── AGENT-PERF-1 additive per-agent metrics (same population/date basis) ──
       -- answer_rate = canonical calls_answered / calls_offered * 100 (offered legs).
       COALESCE(
         100.0 * COUNT(*) FILTER (WHERE ah.missed = false AND ah.talk_start IS NOT NULL)
         / NULLIF(COUNT(*), 0),
         0
       )::NUMERIC(5,1)                                                        AS answer_rate,
       -- Avg Ring = AVG(ring_seconds) across ALL offered legs; NULL ring excluded by AVG.
       COALESCE(ROUND(AVG(ah.ring_seconds)), 0)::INT                          AS avg_ring_seconds,
       -- Total Ring = SUM(ring_seconds) over the same population (NULLs ignored by SUM).
       COALESCE(SUM(ah.ring_seconds), 0)::INT                                 AS total_ring_seconds
     FROM agent_history ah
     LEFT JOIN agents a ON a.agent_id = ah.agent_id
     WHERE ah.ring_start >= $1 AND ah.ring_start < $2
     GROUP BY ah.agent_id, a.full_name
     ORDER BY calls_answered DESC, calls_offered DESC`,
    [from, to]
  );
  // avg_talk_seconds / total_talk_seconds now come from the query as integer
  // seconds (see SQL above); avg_talk_min / total_talk_min are retained unchanged.
  res.json(rows);
}

// ─────────────────────────────────────────────────────────────────────────────
// AGENT-PERF-2 — per-agent DAILY aggregation for the Individual Agent Performance
// Dashboard. Uses the EXACT canonical predicates + date basis as agentPerformance
// (ring_start; business-tz half-open [from,to)), so daily COUNTS reconcile with the
// range-level /reports/agent-performance totals:
//   SUM(daily calls_offered/answered/missed) === range calls_offered/answered/missed.
// Averages (answer_rate, avg_talk_seconds, avg_ring_seconds) are PER-DAY and must
// NOT be summed across days — recompute them from the daily totals when aggregating.
// Business-day buckets use the same `date_trunc('day', <ts> AT TIME ZONE tz)` pattern
// as callVolumeByDay. Unresolved offerings (missed=false AND talk_start NULL) are
// preserved exactly (they count in calls_offered, not in answered/missed).
//   query: from, to (business dates); agent (optional agent_id filter)
// ─────────────────────────────────────────────────────────────────────────────
export async function agentPerformanceDaily(req, res) {
  const { from, to } = dateRange(req);
  const params = [from, to, config.businessTimezone];
  let agentFilter = '';
  if (req.query.agent) {
    params.push(String(req.query.agent).trim());
    agentFilter = `AND ah.agent_id = $${params.length}`;
  }

  const { rows } = await query(
    `SELECT
       -- Business-local day as a plain 'YYYY-MM-DD' STRING. Previously this was
       -- ::date, which node-pg parses to a JS Date and Express serializes to a
       -- full ISO timestamp (e.g. 2026-09-27T21:00:00.000Z), producing broken
       -- chart x-axis labels. to_char keeps it a clean, tz-stable date string.
       to_char(date_trunc('day', ah.ring_start AT TIME ZONE $3), 'YYYY-MM-DD') AS day,
       ah.agent_id,
       a.full_name,
       COUNT(*)::INT                                                     AS calls_offered,
       COUNT(*) FILTER (WHERE ah.missed = false AND ah.talk_start IS NOT NULL)::INT
                                                                         AS calls_answered,
       COUNT(*) FILTER (WHERE ah.missed = true)::INT                     AS calls_missed,
       COALESCE(
         100.0 * COUNT(*) FILTER (WHERE ah.missed = false AND ah.talk_start IS NOT NULL)
         / NULLIF(COUNT(*), 0), 0
       )::NUMERIC(5,1)                                                    AS answer_rate,
       -- Avg Talk = AVG(talk) over answered legs (seconds); Total Talk = SUM over non-missed.
       COALESCE(ROUND(AVG(ah.talk_seconds) FILTER (WHERE ah.missed = false AND ah.talk_start IS NOT NULL)), 0)::INT
                                                                         AS avg_talk_seconds,
       COALESCE(SUM(ah.talk_seconds) FILTER (WHERE ah.missed = false), 0)::INT
                                                                         AS total_talk_seconds,
       -- Avg Ring = AVG(ring_seconds) over ALL offered legs (NULL excluded by AVG); Total Ring = SUM.
       COALESCE(ROUND(AVG(ah.ring_seconds)), 0)::INT                     AS avg_ring_seconds,
       COALESCE(SUM(ah.ring_seconds), 0)::INT                            AS total_ring_seconds
     FROM agent_history ah
     LEFT JOIN agents a ON a.agent_id = ah.agent_id
     WHERE ah.ring_start >= $1 AND ah.ring_start < $2
       ${agentFilter}
     GROUP BY day, ah.agent_id, a.full_name
     ORDER BY day ASC, ah.agent_id ASC`,
    params
  );
  res.json(rows);
}

// ─────────────────────────────────────────────────────────────────────────────
// IVR path distribution — returns three semantically distinct arrays:
//
//   dtmf   — DTMF digits pressed at any point during the call
//             Source: calls.ivr_path, elements where digit IS NOT NULL
//             Counted as unique calls per digit (deduplicated by call_uuid + digit)
//
//   queues — Calls that actually entered a FreeSWITCH queue
//             Source: calls.queue_name IS NOT NULL  ← authoritative queue membership
//             NOT derived from ivr_path app=callcenter (which only records
//             the callcenter application attempt, not confirmed queue membership)
//
//   other  — Other FreeSWITCH application/system events from ivr_path
//             (playback, gather_digits, menu, ivr, speak, variable_ivr_step, etc.)
//             Counted as unique calls per step value
//
// All three share the same date filter and report population.
// ─────────────────────────────────────────────────────────────────────────────
export async function ivrPathDistribution(req, res) {
  const { from, to } = dateRange(req);

  // ── DTMF: unique calls per digit pressed ─────────────────────────────────
  // Deduplicate at (call_uuid, digit) level: a call where "1" is pressed
  // three times counts as one call for digit "1", not three events.
  const dtmfRows = await query(
    `SELECT
       digit_val                        AS digit,
       COUNT(DISTINCT call_uuid)::INT   AS calls
     FROM (
       SELECT
         c.call_uuid,
         step_obj->>'digit' AS digit_val
       FROM calls c,
            jsonb_array_elements(c.ivr_path) AS step_obj
       WHERE c.start_time >= $1 AND c.start_time < $2
         AND jsonb_array_length(c.ivr_path) > 0
         AND (step_obj->>'digit') IS NOT NULL
         AND (step_obj->>'digit') <> ''
     ) sub
     GROUP BY digit_val
     ORDER BY calls DESC`,
    [from, to]
  );

  // ── Queue destinations: calls that actually became queue members ──────────
  // calls.queue_name is set only by the member-queue-start callcenter::info
  // event — confirmed queue membership, not merely a callcenter app attempt.
  // split_part strips the @context suffix (e.g. "Support@default" → "Support")
  // to match how queue names are displayed in Queue Performance and CDR.
  const queueRows = await query(
    `SELECT
       split_part(queue_name, '@', 1) AS queue,
       COUNT(*)::INT                  AS calls
     FROM calls
     WHERE start_time >= $1 AND start_time < $2
       AND queue_name IS NOT NULL
     GROUP BY split_part(queue_name, '@', 1)
     ORDER BY calls DESC`,
    [from, to]
  );

  // ── Other system events: non-DTMF, non-callcenter ivr_path steps ─────────
  // Includes: playback, gather_digits, menu, ivr, speak, phrase,
  // variable_ivr_step values, and any other application events.
  // Unknown/malformed elements (no digit AND no app or unknown app) also
  // fall here — nothing is silently discarded.
  const otherRows = await query(
    `SELECT
       step_val                         AS step,
       COUNT(DISTINCT call_uuid)::INT   AS calls
     FROM (
       SELECT
         c.call_uuid,
         COALESCE(step_obj->>'step', '(unknown)') AS step_val
       FROM calls c,
            jsonb_array_elements(c.ivr_path) AS step_obj
       WHERE c.start_time >= $1 AND c.start_time < $2
         AND jsonb_array_length(c.ivr_path) > 0
         AND (step_obj->>'digit') IS NULL
         AND COALESCE(step_obj->>'app', '') <> 'callcenter'
     ) sub
     GROUP BY step_val
     ORDER BY calls DESC`,
    [from, to]
  );

  // ── Compute share % within each section independently ────────────────────
  function withShare(rows, key) {
    const total = rows.reduce((s, r) => s + Number(r.calls), 0);
    return rows.map(r => ({
      ...r,
      calls: Number(r.calls),
      share: total > 0 ? Math.round((Number(r.calls) / total) * 100) : 0,
    }));
  }

  res.json({
    dtmf:   withShare(dtmfRows.rows,  'digit'),
    queues: withShare(queueRows.rows, 'queue'),
    other:  withShare(otherRows.rows, 'step'),
  });
}

export async function callVolumeByDay(req, res) {
  const { from, to } = dateRange(req);
  const { rows } = await query(
    `SELECT
       date_trunc('day', start_time AT TIME ZONE $3)::date AS day,
       COUNT(*)::INT AS offered,
       COUNT(*) FILTER (WHERE disposition = 'answered')::INT AS answered,
       COUNT(*) FILTER (WHERE abandoned = true)::INT AS abandoned
     FROM calls
     WHERE start_time >= $1 AND start_time < $2
     GROUP BY day ORDER BY day ASC`,
    [from, to, config.businessTimezone]
  );
  res.json(rows);
}

// GET /api/reports/export?type=queue-performance|agent-performance|call-volume&format=csv|json
export async function exportReport(req, res) {
  const { type = 'queue-performance', format = 'csv' } = req.query;
  const { from, to } = dateRange(req);

  let rows = [], columns = [];

  if (type === 'queue-performance') {
    const r = await query(
      `SELECT c.queue_name,
         COUNT(*)::INT AS offered,
         COUNT(*) FILTER (WHERE c.disposition='answered')::INT AS answered,
         COUNT(*) FILTER (WHERE c.abandoned=true AND NOT EXISTS(
           SELECT 1 FROM agent_history ah WHERE ah.call_uuid=c.call_uuid AND ah.missed=true))::INT AS abandoned_queue,
         COUNT(*) FILTER (WHERE c.abandoned=true AND EXISTS(
           SELECT 1 FROM agent_history ah WHERE ah.call_uuid=c.call_uuid AND ah.missed=true))::INT AS abandoned_agent,
         COALESCE(AVG(c.wait_seconds) FILTER (WHERE c.disposition='answered'),0)::INT AS asa_seconds,
         COALESCE(AVG(c.talk_seconds) FILTER (WHERE c.disposition='answered'),0)::INT AS aht_seconds,
         COALESCE(100.0*COUNT(*) FILTER (WHERE c.abandoned=true)/NULLIF(COUNT(*),0),0)::NUMERIC(5,1) AS abandon_rate_pct,
         ${slaPct({ thr: SLA_THRESHOLD_BY_QUEUE })} AS sla_pct
       FROM calls c WHERE c.start_time >= $1 AND c.start_time < $2 AND c.queue_name IS NOT NULL
       GROUP BY c.queue_name ORDER BY offered DESC`,
      [from, to]
    );
    rows = r.rows;
    columns = ['queue_name','offered','answered','abandoned_queue','abandoned_agent','asa_seconds','aht_seconds','abandon_rate_pct','sla_pct'];

  } else if (type === 'agent-performance') {
    const r = await query(
      `SELECT ah.agent_id, a.full_name,
         COUNT(*)::INT AS calls_offered,
         COUNT(*) FILTER (WHERE ah.missed=false AND ah.talk_start IS NOT NULL)::INT AS calls_answered,
         COUNT(*) FILTER (WHERE ah.missed=true)::INT AS calls_missed,
         ROUND(COALESCE(
           SUM(ah.talk_seconds) FILTER (WHERE ah.missed=false)::NUMERIC
           / NULLIF(COUNT(*) FILTER (WHERE ah.missed=false AND ah.talk_start IS NOT NULL),0)
           / 60.0, 0), 2) AS avg_talk_min,
         ROUND(COALESCE(SUM(ah.talk_seconds) FILTER (WHERE ah.missed=false)::NUMERIC/60.0,0),2) AS total_talk_min
       FROM agent_history ah
       LEFT JOIN agents a ON a.agent_id=ah.agent_id
       WHERE ah.ring_start >= $1 AND ah.ring_start < $2
       GROUP BY ah.agent_id, a.full_name
       ORDER BY calls_answered DESC`,
      [from, to]
    );
    rows = r.rows;
    columns = ['agent_id','full_name','calls_offered','calls_answered','calls_missed','avg_talk_min','total_talk_min'];

  } else if (type === 'call-volume') {
    const r = await query(
      `SELECT date_trunc('day',start_time AT TIME ZONE $3)::date AS day,
         COUNT(*)::INT AS offered,
         COUNT(*) FILTER (WHERE disposition='answered')::INT AS answered,
         COUNT(*) FILTER (WHERE abandoned=true)::INT AS abandoned
       FROM calls WHERE start_time >= $1 AND start_time < $2
       GROUP BY day ORDER BY day ASC`,
      [from, to, config.businessTimezone]
    );
    rows = r.rows;
    columns = ['day','offered','answered','abandoned'];

  } else if (type === 'ivr-paths') {
    // Three typed sections: dtmf | queue | other — same logic as ivrPathDistribution()
    const [dtmf, queues, other] = await Promise.all([
      query(
        `SELECT 'dtmf' AS type, digit_val AS label, COUNT(DISTINCT call_uuid)::INT AS calls
         FROM (
           SELECT c.call_uuid, step_obj->>'digit' AS digit_val
           FROM calls c, jsonb_array_elements(c.ivr_path) AS step_obj
           WHERE c.start_time >= $1 AND c.start_time < $2
             AND jsonb_array_length(c.ivr_path) > 0
             AND (step_obj->>'digit') IS NOT NULL
             AND (step_obj->>'digit') <> ''
         ) sub
         GROUP BY digit_val ORDER BY calls DESC`,
        [from, to]
      ),
      query(
        `SELECT 'queue' AS type, split_part(queue_name,'@',1) AS label, COUNT(*)::INT AS calls
         FROM calls
         WHERE start_time >= $1 AND start_time < $2
           AND queue_name IS NOT NULL
         GROUP BY split_part(queue_name,'@',1) ORDER BY calls DESC`,
        [from, to]
      ),
      query(
        `SELECT 'other' AS type, step_val AS label, COUNT(DISTINCT call_uuid)::INT AS calls
         FROM (
           SELECT c.call_uuid, COALESCE(step_obj->>'step','(unknown)') AS step_val
           FROM calls c, jsonb_array_elements(c.ivr_path) AS step_obj
           WHERE c.start_time >= $1 AND c.start_time < $2
             AND jsonb_array_length(c.ivr_path) > 0
             AND (step_obj->>'digit') IS NULL
             AND COALESCE(step_obj->>'app','') <> 'callcenter'
         ) sub
         GROUP BY step_val ORDER BY calls DESC`,
        [from, to]
      ),
    ]);
    rows    = [...dtmf.rows, ...queues.rows, ...other.rows];
    columns = ['type', 'label', 'calls'];

  } else if (type === 'call-reasons') {
    // KPI groups (same data as GET /call-reasons) + a final Total row. Default grouping = pair.
    let rep;
    try {
      rep = await buildCallReasons({ query: { ...req.query, kpi_by: req.query.kpi_by || 'pair' } });
    } catch (err) {
      if (err.status === 400) return res.status(400).json({ error: err.message });
      throw err;
    }
    const NC = 'Not classified';
    const by = rep.kpis.by;
    const mk = (g, isTotal) => ({
      rows_category: by !== 'cols' ? (rep.matrix.rows || '') : '',
      row:  isTotal ? 'Total' : (by !== 'cols' ? (g.row ?? NC) : ''),
      cols_category: by !== 'rows' ? (rep.matrix.cols || '') : '',
      col:  isTotal ? '' : (by !== 'rows' ? (g.col ?? NC) : ''),
      offered: g.offered, answered: g.answered, abandoned: g.abandoned,
      abandon_pct: g.abandon_pct, avg_wait_seconds: g.avg_wait, avg_talk_seconds: g.avg_talk, sla_pct: g.sla_pct,
    });
    rows = [...rep.kpis.groups.map(g => mk(g, false)), mk(rep.kpis.total, true)];
    columns = ['rows_category','row','cols_category','col','offered','answered','abandoned','abandon_pct','avg_wait_seconds','avg_talk_seconds','sla_pct'];

  } else {
    return res.status(400).json({ error: 'Invalid report type' });
  }

  const fromStr  = from.toISOString().slice(0, 10);
  const toStr    = to.toISOString().slice(0, 10);
  const filename = `${type}-${fromStr}-${toStr}`;

  if (format === 'json') {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}.json"`);
    return res.json(rows);
  }

  const header = columns.join(',');
  const body   = rows.map(r =>
    columns.map(c => {
      let v = r[c] ?? '';
      if (typeof v !== 'string') return v;
      // Spreadsheet formula guard: IVR labels are free text set by flow authors.
      if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
      return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
    }).join(',')
  ).join('\n');

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}.csv"`);
  res.send(`${header}\n${body}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/reports/cdr
//
// Full CDR report — joins call_history, agent_history, queue_history.
//
// Query params (all optional):
//   from        YYYY-MM-DD   start of range  (default: 7 days ago)
//   to          YYYY-MM-DD   end of range    (default: now, inclusive)
//   queue       queue name   filter by queue
//   agent       agent_id     filter by agent (use "unanswered" to list abandoned/timeout only)
//   disposition answered | abandoned | timeout | no_agent
//   limit       int          max rows (default 500, max 5000)
//   offset      int          pagination offset (default 0)
// ─────────────────────────────────────────────────────────────────────────────
export async function getCDRReport(req, res) {
  const { from, to } = dateRange(req);
  const queueFilter  = req.query.queue       || null;
  const agentFilter  = req.query.agent       || null;
  const dispFilter   = req.query.disposition || null;   // answered|abandoned_queue|abandoned_agent
  const limit        = Math.min(parseInt(req.query.limit)  || 500, 5000);
  const offset       = Math.max(parseInt(req.query.offset) || 0,   0);

  const conditions = ['ch.start_time >= $1 AND ch.start_time < $2'];
  const params     = [from, to];
  let   p          = 3;

  if (queueFilter) {
    conditions.push(`ch.queue_name = $${p++}`);
    params.push(queueFilter);
  }
  if (agentFilter) {
    conditions.push(`ch.agent_id = $${p++}`);
    params.push(agentFilter);
  }
  // Translate the three UI disposition values to DB predicates.
  // DB has: disposition='answered' | disposition='abandoned' | ch.agent_id IS NULL/NOT NULL
  if (dispFilter === 'answered') {
    conditions.push(`ch.disposition = 'answered'`);
  } else if (dispFilter === 'abandoned_queue') {
    // Abandoned AND NOT agent-missed — matches the abandoned_queue aggregate and
    // the row-level disposition CASE below (which classifies by a missed=true row).
    // Keyed on missed=true so a stale offering row (missed=false) still lists here.
    conditions.push(`ch.abandoned = true`);
    conditions.push(`NOT EXISTS (SELECT 1 FROM agent_history ah WHERE ah.call_uuid = ch.call_uuid AND ah.missed = true)`);
  } else if (dispFilter === 'abandoned_agent') {
    // Agent was offered the call but missed; caller eventually hung up
    conditions.push(`ch.abandoned = true`);
    conditions.push(`EXISTS (SELECT 1 FROM agent_history ah WHERE ah.call_uuid = ch.call_uuid AND ah.missed = true)`);
  }

  // Call reasons: tag_<key>=<value> filters (exact label; key validated, value bound).
  for (const [qk, qv] of Object.entries(req.query)) {
    if (!qk.startsWith('tag_') || typeof qv !== 'string' || qv === '') continue;
    const key = qk.slice(4);
    if (!TAG_KEY_RE.test(key)) continue;
    conditions.push(`EXISTS (SELECT 1 FROM call_tags ct WHERE ct.call_uuid = ch.call_uuid AND ct.category_key = $${p} AND ct.value = $${p + 1})`);
    params.push(key, qv);
    p += 2;
  }

  const where = conditions.join(' AND ');

  const { rows } = await query(
    `SELECT
       ch.call_uuid,
       ch.ani,
       ch.cid_name AS caller_name,
       ch.dnis,
       ch.queue_name,

       -- ── Agent column ──────────────────────────────────────────────────────
       -- Answered: use calls.agent_id (set by bridge-agent-start, always correct)
       -- Abandoned-by-agent: show the most-recent agent who missed
       -- Abandoned-in-queue: NULL (no agent ever involved)
       CASE
         WHEN ch.agent_id IS NOT NULL
           THEN COALESCE(a_ans.full_name, ch.agent_id)
         WHEN ah_miss.agent_id IS NOT NULL
           THEN COALESCE(a_miss.full_name, ah_miss.agent_id)
         ELSE NULL
       END AS agent,

       -- ── Ring seconds ──────────────────────────────────────────────────────
       -- Answered: queue_enter_time → agent_answer_time (precise, from timestamps)
       -- Abandoned-by-agent: from agent_history.ring_seconds
       CASE
         WHEN ch.disposition = 'answered'
              AND ch.agent_answer_time IS NOT NULL
              AND ch.queue_enter_time  IS NOT NULL
           THEN EXTRACT(EPOCH FROM (ch.agent_answer_time - ch.queue_enter_time))::INT
         WHEN ch.abandoned = true AND ah_miss.ring_seconds IS NOT NULL
           THEN ah_miss.ring_seconds
         ELSE NULL
       END AS ring_seconds,

       -- ── Queue wait seconds (Phase 3B-A additive) ─────────────────────────
       -- Canonical answered-call queue wait (queue entry to agent answer). NULL
       -- when not applicable. The legacy ring_seconds column above (mixed
       -- semantics: wait for answered, agent ring for missed) is unchanged.
       CASE
         WHEN ch.disposition = 'answered'
              AND ch.agent_answer_time IS NOT NULL
              AND ch.queue_enter_time  IS NOT NULL
           THEN EXTRACT(EPOCH FROM (ch.agent_answer_time - ch.queue_enter_time))::INT
         ELSE NULL
       END AS queue_wait_seconds,

       -- ── Talk seconds ─────────────────────────────────────────────────────
       ch.talk_seconds,

       -- ── Abandoned seconds ────────────────────────────────────────────────
       -- Only populated when the call was NOT answered.
       -- Uses queue_enter_time → end_time (full wait time in system).
       CASE
         WHEN ch.abandoned = true
              AND ch.queue_enter_time IS NOT NULL
              AND ch.end_time         IS NOT NULL
           THEN EXTRACT(EPOCH FROM (ch.end_time - ch.queue_enter_time))::INT
         ELSE NULL
       END AS abandoned_seconds,

       -- ── Disposition ───────────────────────────────────────────────────────
       -- Three values surfaced to the UI:
       --   answered        → agent picked up
       --   abandoned_agent → agent was offered, did not answer; caller gave up
       --   abandoned_queue → caller hung up while waiting, no agent ever offered
       CASE
         WHEN ch.disposition = 'answered'
           THEN 'answered'
         WHEN ch.abandoned = true AND ah_miss.agent_id IS NOT NULL
           THEN 'abandoned_agent'
         WHEN ch.abandoned = true
           THEN 'abandoned_queue'
         ELSE COALESCE(ch.disposition, 'waiting')
       END AS disposition,

       -- ── Missed-by-agent (explicit field for ABANDONED_AGENT calls) ─────
       -- Shows which agent was offered but did not answer.
       -- NULL for answered calls and abandoned_queue calls.
       CASE
         WHEN ch.abandoned = true AND ah_miss.agent_id IS NOT NULL
           THEN COALESCE(a_miss.full_name, ah_miss.agent_id)
         ELSE NULL
       END AS missed_by_agent,

       -- ── All agent_history ring seconds for this call (for ring display) ─
       ah_miss.ring_seconds AS missed_ring_seconds,

       ch.start_time,
       ch.end_time,
       ch.ivr_path,
       -- Call reasons: {category_key: label}; {} when the call has none
       COALESCE((SELECT jsonb_object_agg(ct.category_key, ct.value) FROM call_tags ct WHERE ct.call_uuid = ch.call_uuid), '{}'::jsonb) AS tags,
       COALESCE(q.display_name, ch.queue_name) AS queue_display_name,

       -- ── Wrap-up outcome (M1) — NULL until the agent (or system) saves one ──
       w.disposition_code AS outcome_code,
       w.disposition_name AS outcome_name,
       w.notes            AS outcome_notes,
       w.source           AS outcome_source

     FROM call_history ch

     LEFT JOIN call_wrapups w ON w.call_uuid = ch.call_uuid

     -- Agent who answered: join directly on calls.agent_id (most reliable source)
     LEFT JOIN agents a_ans ON a_ans.agent_id = ch.agent_id

     -- Most-recent agent who missed (for abandoned_agent classification)
     LEFT JOIN LATERAL (
       SELECT agent_id, ring_seconds
       FROM   agent_history
       WHERE  call_uuid = ch.call_uuid AND missed = true
       ORDER  BY id DESC
       LIMIT  1
     ) ah_miss ON true

     LEFT JOIN agents a_miss ON a_miss.agent_id = ah_miss.agent_id
     LEFT JOIN queues q      ON q.name          = ch.queue_name

     WHERE ${where}
     ORDER BY ch.start_time DESC
     LIMIT  $${p}
     OFFSET $${p + 1}`,
    [...params, limit, offset]
  );

  res.json(rows);
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/reports/call-reasons?from&to&queue&rows=<K>&cols=<K>&kpi_by=rows|cols|pair
//
// Business report on call_tags. Population = EXACTLY the Queue Performance one
// (calls in range with a queue), optionally one queue, so the KPI total equals the
// sum of Queue Performance "offered" for the same filters. KPI formulas are the
// shared metricsSql helpers (same SLA threshold expression). "Not classified" =
// calls with no tag for that key (value/row/col = null).
// ─────────────────────────────────────────────────────────────────────────────
const TAG_KEY_RE = /^[a-z0-9_]{1,32}$/;

const KPI_SELECT = `
  COUNT(*)::INT                                                   AS offered,
  COUNT(*) FILTER (WHERE ${answered('c')})::INT                   AS answered,
  COUNT(*) FILTER (WHERE ${abandoned('c')})::INT                  AS abandoned,
  COALESCE(100.0 * COUNT(*) FILTER (WHERE ${abandoned('c')}) / NULLIF(COUNT(*), 0), 0)::NUMERIC(5,1) AS abandon_pct,
  COALESCE(AVG(c.wait_seconds) FILTER (WHERE ${answered('c')}), 0)::INT AS avg_wait,
  COALESCE(AVG(c.talk_seconds) FILTER (WHERE ${answered('c')}), 0)::INT AS avg_talk,
  ${slaPct({ thr: SLA_THRESHOLD_BY_QUEUE })}                      AS sla_pct`;

const numKpi = (r) => ({
  offered: r.offered, answered: r.answered, abandoned: r.abandoned,
  abandon_pct: r.abandon_pct == null ? null : Number(r.abandon_pct),
  avg_wait: r.avg_wait, avg_talk: r.avg_talk,
  sla_pct: r.sla_pct == null ? null : Number(r.sla_pct),
});

export async function buildCallReasons(req) {
  const { from, to } = dateRange(req);
  const queue  = req.query.queue || null;
  const kpiBy  = ['rows', 'cols', 'pair'].includes(req.query.kpi_by) ? req.query.kpi_by : 'rows';
  for (const k of ['rows', 'cols']) {
    if (req.query[k] && !TAG_KEY_RE.test(String(req.query[k]))) {
      const e = new Error(`Invalid ${k} category`); e.status = 400; throw e;
    }
  }
  const base = `c.start_time >= $1 AND c.start_time < $2 AND c.queue_name IS NOT NULL
                AND ($3::text IS NULL OR c.queue_name = $3)`;
  const baseParams = [from, to, queue];

  // Categories + values (calls counted once per call: PK is (call_uuid, key)).
  const cat = await query(
    `SELECT t.category_key AS key, MAX(t.category) AS name, t.value, COUNT(*)::INT AS calls
       FROM calls c JOIN call_tags t ON t.call_uuid = c.call_uuid
      WHERE ${base}
      GROUP BY t.category_key, t.value
      ORDER BY t.category_key, calls DESC, t.value`,
    baseParams
  );
  const tot = await query(`SELECT COUNT(*)::INT AS n FROM calls c WHERE ${base}`, baseParams);
  const offeredTotal = tot.rows[0]?.n || 0;

  const byKey = new Map();
  for (const r of cat.rows) {
    if (!byKey.has(r.key)) byKey.set(r.key, { key: r.key, name: r.name || r.key, values: [], tagged: 0 });
    const c = byKey.get(r.key);
    c.values.push({ value: r.value, calls: r.calls });
    c.tagged += r.calls;
  }
  const categories = [...byKey.values()]
    .map(c => ({ key: c.key, name: c.name, values: c.values, unclassified: offeredTotal - c.tagged, _t: c.tagged }))
    .sort((a, b) => b._t - a._t || a.key.localeCompare(b.key))
    .map(({ _t, ...c }) => c);

  const keys = categories.map(c => c.key);
  const rowsKey = req.query.rows || keys[0] || null;
  const colsKey = req.query.cols || keys.find(k => k !== rowsKey) || null;

  // Matrix + KPI queries: a LEFT JOIN per chosen key; the PK keeps it 1 row per call.
  const joinFor = (alias, idx) =>
    `LEFT JOIN call_tags ${alias} ON ${alias}.call_uuid = c.call_uuid AND ${alias}.category_key = $${idx}`;

  let cells = [];
  if (rowsKey && colsKey) {
    const m = await query(
      `SELECT tr.value AS row, tc.value AS col, COUNT(*)::INT AS calls
         FROM calls c ${joinFor('tr', 4)} ${joinFor('tc', 5)}
        WHERE ${base}
        GROUP BY tr.value, tc.value
        ORDER BY calls DESC, tr.value NULLS LAST, tc.value NULLS LAST`,
      [...baseParams, rowsKey, colsKey]
    );
    cells = m.rows;
  }

  // KPI groups
  let groups = [];
  const wantRows = kpiBy === 'rows' || kpiBy === 'pair';
  const wantCols = kpiBy === 'cols' || kpiBy === 'pair';
  if ((wantRows && !rowsKey) || (wantCols && !colsKey)) {
    groups = [];
  } else {
    const joins = [], sel = [], grp = [], params = [...baseParams];
    if (wantRows) { params.push(rowsKey); joins.push(joinFor('tr', params.length)); sel.push('tr.value AS row'); grp.push('tr.value'); }
    else sel.push('NULL::text AS row');
    if (wantCols) { params.push(colsKey); joins.push(joinFor('tc', params.length)); sel.push('tc.value AS col'); grp.push('tc.value'); }
    else sel.push('NULL::text AS col');
    const g = await query(
      `SELECT ${sel.join(', ')}, ${KPI_SELECT}
         FROM calls c ${joins.join(' ')}
        WHERE ${base}
        GROUP BY ${grp.join(', ')}
        ORDER BY offered DESC, ${grp.map(x => `${x} NULLS LAST`).join(', ')}`,
      params
    );
    groups = g.rows.map(r => ({ row: r.row, col: r.col, ...numKpi(r) }));
  }

  const t = await query(`SELECT ${KPI_SELECT} FROM calls c WHERE ${base}`, baseParams);
  const total = { row: null, col: null, ...numKpi(t.rows[0]) };

  return {
    categories,
    matrix: { rows: rowsKey, cols: colsKey, cells: cells.map(r => ({ row: r.row, col: r.col, calls: r.calls })) },
    kpis: { by: kpiBy, groups, total },
  };
}

export async function callReasons(req, res) {
  try {
    res.json(await buildCallReasons(req));
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    throw err;
  }
}
