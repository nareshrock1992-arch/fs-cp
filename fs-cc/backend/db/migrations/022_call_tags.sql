-- ── Call reasons: business labels saved per call (IVR reporting) ─────────────
-- Adds (additive; no existing table or row is changed):
--   call_tags — one row per (call, category). Written by the ESL service from the
--               caller channel's cx_tag_<key> variables (set by the fs-enrs IVR
--               engine or by a hand-made dialplan). The resolved label AND the raw
--               digit are kept, so renaming an option later never rewrites history.
--
-- call_uuid matches calls.call_uuid (VARCHAR(64) UNIQUE).
-- ON DELETE CASCADE: tags are removed together with their call (data retention).
--
-- No BEGIN/COMMIT: the migration runner wraps this file in one transaction.
-- Idempotent: safe on fresh and existing databases and safe to re-run.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS call_tags (
  call_uuid    VARCHAR(64)  NOT NULL REFERENCES calls(call_uuid) ON DELETE CASCADE,
  category_key VARCHAR(32)  NOT NULL,                       -- lowercase key, e.g. 'language'
  category     VARCHAR(40),                                  -- name as typed by the admin, e.g. 'Language'
  value        VARCHAR(64)  NOT NULL,                       -- label at call time, e.g. 'Arabic'
  digit        VARCHAR(4),                                   -- raw key pressed
  menu_name    VARCHAR(128),                                 -- IVR / flow name
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT call_tags_pkey PRIMARY KEY (call_uuid, category_key)
);

CREATE INDEX IF NOT EXISTS idx_call_tags_key_value ON call_tags (category_key, value);
