import { cleanText, ttsTextError } from './ttsService.js';

// ─────────────────────────────────────────────────────────────────────────────
// mod_callcenter queue parameters the portal manages (one place for the API,
// the XML export and the drift check).
//
// Every parameter mod_callcenter reads for a queue (FreeSWITCH 1.10,
// mod_callcenter.c load_queue config items) has a column here. Defaults are what
// the XML export wrote before this change, or mod_callcenter's own default for a
// parameter it did not write, so an existing queue keeps the same behaviour.
// ─────────────────────────────────────────────────────────────────────────────

/** Routing strategies mod_callcenter knows (anything else silently falls back to agent order). */
export const STRATEGIES = [
  'longest-idle-agent', 'round-robin', 'top-down', 'agent-with-least-talk-time', 'agent-with-fewest-calls',
  'sequentially-by-agent-order', 'ring-all', 'ring-progressively', 'random',
];

export const TIME_BASE_SCORES = ['queue', 'system'];

const MAX_SECONDS = 86400;            // mod_callcenter's config_int_0_86400

/**
 * Settable options beyond the original form fields.
 * key = API (camelCase) name, col = queues column, param = mod_callcenter parameter.
 */
export const QUEUE_OPTIONS = [
  { key: 'mohSound',                   col: 'moh_sound',                      param: 'moh-sound',                type: 'sound', def: 'local_stream://moh' },
  { key: 'announceSound',              col: 'announce_sound',                 param: 'announce-sound',           type: 'sound', def: null },
  { key: 'announceFrequency',          col: 'announce_frequency',             param: 'announce-frequency',       type: 'int',   def: 0 },
  { key: 'recordTemplate',             col: 'record_template',                param: 'record-template',          type: 'text',  def: null },
  { key: 'timeBaseScore',              col: 'time_base_score',                param: 'time-base-score',          type: 'enum',  def: 'queue', values: TIME_BASE_SCORES },
  { key: 'maxWaitTimeNoAgent',         col: 'max_wait_time_w_no_agent',       param: 'max-wait-time-with-no-agent', type: 'int', def: 0 },
  { key: 'maxWaitTimeNoAgentReached',  col: 'max_wait_time_no_agent_reached', param: 'max-wait-time-with-no-agent-time-reached', type: 'int', def: 5 },
  { key: 'tierRulesApply',             col: 'tier_rules_apply',               param: 'tier-rules-apply',         type: 'bool',  def: false },
  { key: 'tierRuleWaitSecond',         col: 'tier_rule_wait_second',          param: 'tier-rule-wait-second',    type: 'int',   def: 300 },
  { key: 'tierRuleWaitMultiplyLevel',  col: 'tier_rule_wait_multiply_level',  param: 'tier-rule-wait-multiply-level', type: 'bool', def: false },
  { key: 'tierRuleNoAgentNoWait',      col: 'tier_rule_no_agent_no_wait',     param: 'tier-rule-no-agent-no-wait', type: 'bool', def: true },
  { key: 'discardAbandonedAfter',      col: 'discard_abandoned_after',        param: 'discard-abandoned-after',  type: 'int',   def: 60 },
  { key: 'abandonedResumeAllowed',     col: 'abandoned_resume_allowed',       param: 'abandoned-resume-allowed', type: 'bool',  def: false },
  { key: 'ringProgressivelyDelay',     col: 'ring_progressively_delay',       param: 'ring-progressively-delay', type: 'int',   def: 10 },
  { key: 'skipAgentsWithExternalCalls', col: 'skip_agents_with_external_calls', param: 'skip-agents-with-external-calls', type: 'bool', def: true },
  // Not mod_callcenter parameters: the portal plays the caller's position (services/positionAnnouncer.js).
  { key: 'positionAnnounceEnabled',    col: 'position_announce_enabled',      param: null, type: 'bool', def: false },
  { key: 'positionAnnounceInterval',   col: 'position_announce_interval',     param: null, type: 'int',  def: 60, min: 15, max: 3600 },
  { key: 'positionAnnounceText',       col: 'position_announce_text',         param: null, type: 'positiontext', def: null },
];

// A sound is a file path, a local_stream:// / tone_stream:// / say: source, or a
// FreeSWITCH variable such as $${hold_music}. No quotes, angle brackets or line breaks.
const SOUND_RE = /^[^\s"<>\r\n]{1,255}$/;
// record-template is usually $${recordings_dir}/${strftime(...)}.${uuid}.wav: same rule.
const TEXT_RE = SOUND_RE;

function label(o) {
  return o.key.replace(/([A-Z])/g, ' $1').toLowerCase();
}

/**
 * Validate the option fields present in an API body.
 * Absent (undefined) keys are left out; empty text means "not set" (NULL), except
 * moh-sound, which falls back to the default music.
 * @returns {{ values: Record<string, any>, errors: string[] }} values keyed by column.
 */
export function validateQueueOptions(body = {}) {
  const values = {}; const errors = [];
  const b = body && typeof body === 'object' ? body : {};
  if (b.strategy !== undefined && b.strategy !== null && !STRATEGIES.includes(b.strategy)) {
    errors.push(`strategy must be one of: ${STRATEGIES.join(', ')}`);
  }
  for (const o of QUEUE_OPTIONS) {
    const v = b[o.key];
    if (v === undefined) continue;
    switch (o.type) {
      case 'int': {
        const n = Number(v);
        const min = o.min ?? 0; const max = o.max ?? MAX_SECONDS;
        if (v === null || v === '' || !Number.isInteger(n) || n < min || n > max) {
          errors.push(`${label(o)} must be a whole number of seconds between ${min} and ${max}`);
        } else values[o.col] = n;
        break;
      }
      case 'positiontext': {   // typed text with {n}, spoken by Piper
        const err = ttsTextError(v, { position: true });
        if (err) errors.push(err);
        else values[o.col] = cleanText(v);
        break;
      }
      case 'bool':
        if (typeof v !== 'boolean') errors.push(`${label(o)} must be true or false`);
        else values[o.col] = v;
        break;
      case 'enum':
        if (!o.values.includes(v)) errors.push(`${label(o)} must be one of: ${o.values.join(', ')}`);
        else values[o.col] = v;
        break;
      default: {   // sound / text
        const s = v === null ? '' : String(v).trim();
        if (!s) { values[o.col] = o.col === 'moh_sound' ? o.def : null; break; }
        const re = o.type === 'sound' ? SOUND_RE : TEXT_RE;
        if (!re.test(s)) errors.push(`${label(o)} cannot contain spaces, quotes, < or > (max 255 characters)`);
        else values[o.col] = s;
      }
    }
  }
  return { values, errors };
}

/** XML attribute value: escape the five XML specials (FreeSWITCH reads entities). */
export function xmlAttr(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** The <param> lines for one queue row (fixed order, defaults for missing columns). */
export function queueParamLines(q) {
  const val = (col, def) => (q[col] === undefined || q[col] === null ? def : q[col]);
  const lines = [
    ['strategy', q.strategy || 'longest-idle-agent'],
    ['moh-sound', val('moh_sound', 'local_stream://moh') || 'local_stream://moh'],
  ];
  const announce = val('announce_sound', null);
  if (announce) {
    lines.push(['announce-sound', announce]);
    lines.push(['announce-frequency', val('announce_frequency', 0)]);
  }
  const record = val('record_template', null);
  if (record) lines.push(['record-template', record]);
  lines.push(
    ['time-base-score', val('time_base_score', 'queue')],
    ['max-wait-time', val('max_wait_time', 0)],
    ['max-wait-time-with-no-agent', val('max_wait_time_w_no_agent', 0)],
    ['max-wait-time-with-no-agent-time-reached', val('max_wait_time_no_agent_reached', 5)],
    ['max-queue-size', val('max_queue_size', 50) || 50],
    ['tier-rules-apply', Boolean(val('tier_rules_apply', false))],
    ['tier-rule-wait-second', val('tier_rule_wait_second', 300)],
    ['tier-rule-wait-multiply-level', Boolean(val('tier_rule_wait_multiply_level', false))],
    ['tier-rule-no-agent-no-wait', Boolean(val('tier_rule_no_agent_no_wait', true))],
    ['discard-abandoned-after', val('discard_abandoned_after', 60)],
    ['abandoned-resume-allowed', Boolean(val('abandoned_resume_allowed', false))],
    ['agent-no-answer-status', val('agent_no_answer_status', 'On Break') || 'On Break'],
    ['skip-agents-with-external-calls', Boolean(val('skip_agents_with_external_calls', true))],
  );
  if ((q.strategy || '') === 'ring-progressively') lines.push(['ring-progressively-delay', val('ring_progressively_delay', 10)]);
  return lines.map(([n, v]) => `      <param name="${n}"${' '.repeat(Math.max(1, 34 - n.length))}value="${xmlAttr(v)}"/>`);
}

/** Columns the XML export and drift check read from the queues table. */
export const QUEUE_XML_COLUMNS = ['name', 'strategy', 'max_wait_time', 'max_queue_size', 'agent_no_answer_status',
  ...QUEUE_OPTIONS.map((o) => o.col)];
