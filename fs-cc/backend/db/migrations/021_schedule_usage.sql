-- ── M4c: which fs-enrs IVRs / ENS campaigns use which business-hours schedule ──
-- Adds (additive; no existing table or row is changed):
--   schedule_usage — written only by fs-enrs through PUT /internal/v1/schedule-usage/:app
--                    (the app's full list replaces its old rows). Admin DELETE /api/schedules/:id
--                    refuses (409 SCHEDULE_IN_USE) while rows exist for the schedule.
--
-- schedule_id is part of the key: one IVR may check two different schedules.
-- ON DELETE CASCADE: a schedule deleted anyway (e.g. a race with a usage update) only
-- sends callers down the IVR's "Can't check" exit; it never blocks the delete.
--
-- No BEGIN/COMMIT: the migration runner wraps this file in one transaction.
-- Idempotent: safe on fresh and existing databases and safe to re-run.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS schedule_usage (
  app          VARCHAR(16)  NOT NULL,                       -- 'enrs'
  kind         VARCHAR(16)  NOT NULL,                       -- 'ivr' | 'ens'
  ref_id       VARCHAR(64)  NOT NULL,                       -- id of the IVR / campaign in that app
  ref_name     VARCHAR(128) NOT NULL,                       -- shown to the admin ("Used by IVR: …")
  schedule_id  INT          NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  updated_at   TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT schedule_usage_pkey PRIMARY KEY (app, kind, ref_id, schedule_id),
  CONSTRAINT schedule_usage_kind_chk CHECK (kind IN ('ivr', 'ens'))
);

CREATE INDEX IF NOT EXISTS idx_schedule_usage_schedule ON schedule_usage (schedule_id);
