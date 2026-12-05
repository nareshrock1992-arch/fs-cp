-- M3 part C: the supervisor's "phone for listening" may be on another phone system (Avaya, Cisco, …)
-- reached through a FreeSWITCH SIP gateway (same idea as gateway agents).
--   monitor_gateway NULL      → the extension is on this FreeSWITCH (user/<ext>@domain)  — as before
--   monitor_gateway '<name>'  → FreeSWITCH calls sofia/gateway/<name>/<number>
-- Existing rows keep NULL, so nothing changes for them.
ALTER TABLE users ADD COLUMN IF NOT EXISTS monitor_gateway VARCHAR(64);
-- "+" plus up to 15 digits is 16 characters (018 made the column 15). Widening only; safe to re-run.
ALTER TABLE users ALTER COLUMN monitor_extension TYPE VARCHAR(16);

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_monitor_gateway_chk;
ALTER TABLE users ADD CONSTRAINT users_monitor_gateway_chk
  CHECK (monitor_gateway IS NULL OR monitor_gateway ~ '^[A-Za-z0-9_.-]{1,64}$');

-- Through a gateway the number may also be in +E.164 form (e.g. a mobile); on this system digits only.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_monitor_extension_chk;
ALTER TABLE users ADD CONSTRAINT users_monitor_extension_chk
  CHECK (monitor_extension IS NULL
         OR monitor_extension ~ '^[0-9]{2,15}$'
         OR (monitor_gateway IS NOT NULL AND monitor_extension ~ '^\+[0-9]{2,15}$'));
