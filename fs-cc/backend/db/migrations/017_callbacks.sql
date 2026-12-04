-- ── M8 part 3a: Callbacks (agent-scheduled, preview dialling) ───────────────
-- Adds (all additive; no existing table or row is changed):
--   1. queue_callback_settings — per-queue callback rules (no row = safe defaults in code)
--   2. callbacks               — one promised call-back to a customer
--   3. callback_attempts       — one row per try (who, when, result, note)
--
-- No FreeSWITCH, dialplan or mod_callcenter change: the agent dials the customer from
-- the browser phone as for any outbound call today.
--
-- No BEGIN/COMMIT: the migration runner wraps this file in one transaction.
-- Idempotent: safe on fresh and existing databases and safe to re-run.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS queue_callback_settings (
  queue_id                 INT PRIMARY KEY REFERENCES queues(id) ON DELETE CASCADE,
  agent_callbacks_enabled  BOOLEAN     NOT NULL DEFAULT true,
  max_attempts             INT         NOT NULL DEFAULT 3,
  retry_minutes            INT         NOT NULL DEFAULT 15,
  expire_hours             INT         NOT NULL DEFAULT 72,
  calling_hours_enabled    BOOLEAN     NOT NULL DEFAULT true,
  calling_start            TIME        NOT NULL DEFAULT '09:00',
  calling_end              TIME        NOT NULL DEFAULT '18:00',
  calling_timezone         VARCHAR(64),                      -- NULL = BUSINESS_TIMEZONE
  default_owner            VARCHAR(8)  NOT NULL DEFAULT 'queue',
  updated_by               VARCHAR(128),
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT qcs_max_attempts_chk  CHECK (max_attempts BETWEEN 1 AND 10),
  CONSTRAINT qcs_retry_minutes_chk CHECK (retry_minutes BETWEEN 1 AND 1440),
  CONSTRAINT qcs_expire_hours_chk  CHECK (expire_hours BETWEEN 1 AND 720),
  CONSTRAINT qcs_calling_hours_chk CHECK (calling_start < calling_end),
  CONSTRAINT qcs_default_owner_chk CHECK (default_owner IN ('queue', 'agent'))
);

DROP TRIGGER IF EXISTS trg_queue_callback_settings_updated_at ON queue_callback_settings;
CREATE TRIGGER trg_queue_callback_settings_updated_at BEFORE UPDATE ON queue_callback_settings
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS callbacks (
  id                BIGSERIAL PRIMARY KEY,
  queue_id          INT REFERENCES queues(id) ON DELETE SET NULL,
  queue_name        VARCHAR(64)  NOT NULL,                  -- snapshot (history stays readable)
  number            VARCHAR(32)  NOT NULL,                  -- digits, optional leading +
  contact_name      VARCHAR(128),
  note              TEXT,
  owner_agent_id    VARCHAR(64),                            -- NULL = anyone in the queue
  status            VARCHAR(16)  NOT NULL DEFAULT 'pending',
  asap              BOOLEAN      NOT NULL DEFAULT false,
  due_at            TIMESTAMPTZ  NOT NULL,                  -- first time the customer asked for
  next_attempt_at   TIMESTAMPTZ  NOT NULL,
  expires_at        TIMESTAMPTZ  NOT NULL,
  attempts          INT          NOT NULL DEFAULT 0,
  last_result       VARCHAR(16),
  last_attempt_at   TIMESTAMPTZ,
  claimed_by        VARCHAR(64),
  claim_until       TIMESTAMPTZ,
  source            VARCHAR(8)   NOT NULL DEFAULT 'agent',
  origin_call_uuid  VARCHAR(64),
  created_by        VARCHAR(128) NOT NULL,
  closed_by         VARCHAR(128),
  closed_at         TIMESTAMPTZ,
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT callbacks_status_chk CHECK (status IN ('pending', 'completed', 'failed', 'expired', 'cancelled')),
  CONSTRAINT callbacks_source_chk CHECK (source IN ('agent', 'caller')),
  CONSTRAINT callbacks_result_chk CHECK (last_result IS NULL OR last_result IN
    ('reached', 'no_answer', 'busy', 'left_message', 'wrong_number')),
  CONSTRAINT callbacks_attempts_chk CHECK (attempts >= 0)
);

CREATE INDEX IF NOT EXISTS idx_callbacks_pending_next
  ON callbacks (next_attempt_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_callbacks_pending_expiry
  ON callbacks (expires_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_callbacks_queue_status ON callbacks (queue_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_callbacks_owner_pending
  ON callbacks (owner_agent_id) WHERE status = 'pending';

DROP TRIGGER IF EXISTS trg_callbacks_updated_at ON callbacks;
CREATE TRIGGER trg_callbacks_updated_at BEFORE UPDATE ON callbacks
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS callback_attempts (
  id           BIGSERIAL PRIMARY KEY,
  callback_id  BIGINT      NOT NULL REFERENCES callbacks(id) ON DELETE CASCADE,
  agent_id     VARCHAR(64) NOT NULL,
  result       VARCHAR(16) NOT NULL,
  note         TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT callback_attempts_result_chk CHECK (result IN
    ('reached', 'no_answer', 'busy', 'left_message', 'wrong_number'))
);

CREATE INDEX IF NOT EXISTS idx_callback_attempts_callback ON callback_attempts (callback_id, created_at);
