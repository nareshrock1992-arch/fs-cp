-- ── M4a: Business hours and holidays (saved only, no call change) ────────────
-- Adds (all additive; no existing table or row is changed):
--   1. schedules          — a named set of opening hours with its own time zone
--   2. schedule_hours     — weekly opening periods (0 = Sunday … 6 = Saturday)
--   3. schedule_closures  — holidays and special days (closed all day or shorter hours)
--   4. queue_schedule     — which schedule a queue follows + what callers get when closed
--
-- No row in queue_schedule = the queue is always open (today's behaviour).
-- No FreeSWITCH, dialplan, Lua or mod_callcenter change: calls do not follow these hours
-- until phase 4b switches the phone-system step on.
--
-- No BEGIN/COMMIT: the migration runner wraps this file in one transaction.
-- Idempotent: safe on fresh and existing databases and safe to re-run.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS schedules (
  id          SERIAL PRIMARY KEY,
  name        VARCHAR(64)  NOT NULL,
  timezone    VARCHAR(64),                                  -- NULL = BUSINESS_TIMEZONE
  created_by  VARCHAR(128),
  updated_by  VARCHAR(128),
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_schedules_name_lower ON schedules (lower(name));

DROP TRIGGER IF EXISTS trg_schedules_updated_at ON schedules;
CREATE TRIGGER trg_schedules_updated_at BEFORE UPDATE ON schedules
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- close_time < open_time = the period runs past midnight into the next day.
-- close_time '24:00' = until the end of the day.
CREATE TABLE IF NOT EXISTS schedule_hours (
  id           SERIAL PRIMARY KEY,
  schedule_id  INT      NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  weekday      SMALLINT NOT NULL,
  open_time    TIME     NOT NULL,
  close_time   TIME     NOT NULL,
  CONSTRAINT schedule_hours_weekday_chk CHECK (weekday BETWEEN 0 AND 6),
  CONSTRAINT schedule_hours_times_chk   CHECK (open_time <> close_time)
);

CREATE INDEX IF NOT EXISTS idx_schedule_hours_schedule_weekday ON schedule_hours (schedule_id, weekday);

-- open_time/close_time both NULL = closed all day; both set = open only in [open, close).
CREATE TABLE IF NOT EXISTS schedule_closures (
  id           SERIAL PRIMARY KEY,
  schedule_id  INT          NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  name         VARCHAR(64)  NOT NULL,
  start_date   DATE         NOT NULL,
  end_date     DATE         NOT NULL,
  open_time    TIME,
  close_time   TIME,
  created_by   VARCHAR(128),
  updated_by   VARCHAR(128),
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT schedule_closures_range_chk CHECK (end_date >= start_date),
  CONSTRAINT schedule_closures_times_chk CHECK (
    (open_time IS NULL AND close_time IS NULL)
    OR (open_time IS NOT NULL AND close_time IS NOT NULL AND open_time < close_time))
);

CREATE INDEX IF NOT EXISTS idx_schedule_closures_schedule_start ON schedule_closures (schedule_id, start_date);

DROP TRIGGER IF EXISTS trg_schedule_closures_updated_at ON schedule_closures;
CREATE TRIGGER trg_schedule_closures_updated_at BEFORE UPDATE ON schedule_closures
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- voicemail / callback closed actions come in phase 4d.
CREATE TABLE IF NOT EXISTS queue_schedule (
  queue_id        INT          PRIMARY KEY REFERENCES queues(id) ON DELETE CASCADE,
  schedule_id     INT          NOT NULL REFERENCES schedules(id) ON DELETE RESTRICT,
  closed_action   VARCHAR(16)  NOT NULL DEFAULT 'message',
  closed_target   VARCHAR(64),
  closed_message  VARCHAR(255),                            -- sound file name or text; stored only in 4a
  updated_by      VARCHAR(128),
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT queue_schedule_action_chk CHECK (closed_action IN ('message', 'queue', 'number')),
  CONSTRAINT queue_schedule_target_chk CHECK (closed_action = 'message' OR closed_target IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_queue_schedule_schedule ON queue_schedule (schedule_id);

DROP TRIGGER IF EXISTS trg_queue_schedule_updated_at ON queue_schedule;
CREATE TRIGGER trg_queue_schedule_updated_at BEFORE UPDATE ON queue_schedule
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
