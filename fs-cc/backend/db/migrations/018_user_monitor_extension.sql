-- ── M3: Supervisor monitoring — "phone for listening" per staff user ─────────
-- Adds (additive; no existing row or column changes):
--   users.monitor_extension — the internal extension FreeSWITCH rings when this
--   supervisor/admin presses Listen. NULL = not set (Listen is refused with a
--   clear message). Digits only, 2–15 (same limits as agent extensions).
--
-- No BEGIN/COMMIT: the migration runner wraps this file in one transaction.
-- Idempotent: safe on fresh and existing databases and safe to re-run.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE users ADD COLUMN IF NOT EXISTS monitor_extension VARCHAR(15);

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_monitor_extension_chk;
ALTER TABLE users ADD CONSTRAINT users_monitor_extension_chk
  CHECK (monitor_extension IS NULL OR monitor_extension ~ '^[0-9]{2,15}$');
