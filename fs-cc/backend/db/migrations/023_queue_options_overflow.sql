-- 023_queue_options_overflow.sql
-- 1. Every mod_callcenter queue parameter becomes a queue setting in the portal.
--    Defaults are the values queueXml.js wrote before (or mod_callcenter's own
--    defaults for parameters it did not write), so existing queues behave the same.
-- 2. queue_overflow: what happens to a caller when the queue lets go of them
--    (no agent logged in / nobody answered in time). Read by
--    freeswitch/scripts/cc_overflow.lua through a small file per queue
--    (services/overflowFileService.js). No row = off (the dialplan continues as before).
--
-- 3. Position announcement ("you are caller number 4"): mod_callcenter has none, so the
--    backend plays it over the hold music (services/positionAnnouncer.js, uuid_displace).
--
-- Migration-runner contract: no BEGIN/COMMIT (one transaction per file), idempotent.

ALTER TABLE queues ADD COLUMN IF NOT EXISTS announce_sound                VARCHAR(255);
ALTER TABLE queues ADD COLUMN IF NOT EXISTS announce_frequency            INT     NOT NULL DEFAULT 0;
ALTER TABLE queues ADD COLUMN IF NOT EXISTS record_template               VARCHAR(255);
ALTER TABLE queues ADD COLUMN IF NOT EXISTS time_base_score               VARCHAR(8) NOT NULL DEFAULT 'queue';
ALTER TABLE queues ADD COLUMN IF NOT EXISTS max_wait_time_no_agent_reached INT    NOT NULL DEFAULT 5;
ALTER TABLE queues ADD COLUMN IF NOT EXISTS tier_rules_apply              BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE queues ADD COLUMN IF NOT EXISTS tier_rule_wait_second         INT     NOT NULL DEFAULT 300;
ALTER TABLE queues ADD COLUMN IF NOT EXISTS tier_rule_wait_multiply_level BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE queues ADD COLUMN IF NOT EXISTS tier_rule_no_agent_no_wait    BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE queues ADD COLUMN IF NOT EXISTS discard_abandoned_after       INT     NOT NULL DEFAULT 60;
ALTER TABLE queues ADD COLUMN IF NOT EXISTS abandoned_resume_allowed      BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE queues ADD COLUMN IF NOT EXISTS ring_progressively_delay      INT     NOT NULL DEFAULT 10;
ALTER TABLE queues ADD COLUMN IF NOT EXISTS skip_agents_with_external_calls BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE queues ADD COLUMN IF NOT EXISTS position_announce_enabled     BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE queues ADD COLUMN IF NOT EXISTS position_announce_interval    INT     NOT NULL DEFAULT 60;
-- Text with {n} for the number, made into wav files by Piper (services/ttsService.js).
-- NULL = recorded files position_<n>.wav in <sounds_dir>/cc/.
ALTER TABLE queues ADD COLUMN IF NOT EXISTS position_announce_text        VARCHAR(300);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'queues_position_announce_interval_chk') THEN
    ALTER TABLE queues ADD CONSTRAINT queues_position_announce_interval_chk CHECK (position_announce_interval BETWEEN 15 AND 3600);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'queues_time_base_score_chk') THEN
    ALTER TABLE queues ADD CONSTRAINT queues_time_base_score_chk CHECK (time_base_score IN ('queue', 'system'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'queues_cc_seconds_chk') THEN
    ALTER TABLE queues ADD CONSTRAINT queues_cc_seconds_chk CHECK (
      announce_frequency BETWEEN 0 AND 86400
      AND max_wait_time_no_agent_reached BETWEEN 0 AND 86400
      AND tier_rule_wait_second BETWEEN 0 AND 86400
      AND discard_abandoned_after BETWEEN 0 AND 86400
      AND ring_progressively_delay BETWEEN 0 AND 86400);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS queue_overflow (
  queue_id               INT PRIMARY KEY REFERENCES queues(id) ON DELETE CASCADE,
  enabled                BOOLEAN      NOT NULL DEFAULT true,
  announce_message       VARCHAR(64),                    -- sound file in <sounds_dir>/cc/, before each retry
  announce_text          VARCHAR(300),                   -- or typed text (Piper TTS); wins over the file
  retries                INT          NOT NULL DEFAULT 0,
  skip_retries_no_agent  BOOLEAN      NOT NULL DEFAULT true,
  final_action           VARCHAR(16)  NOT NULL DEFAULT 'hangup',
  final_target           VARCHAR(128),
  final_context          VARCHAR(64),
  final_message          VARCHAR(64),                    -- sound file in <sounds_dir>/cc/, before the final step
  final_text             VARCHAR(300),                   -- or typed text (Piper TTS); wins over the file
  updated_by             VARCHAR(128),
  created_at             TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT qo_retries_chk CHECK (retries BETWEEN 0 AND 10),
  CONSTRAINT qo_final_action_chk CHECK (final_action IN ('hangup', 'voicemail', 'transfer', 'queue', 'callback'))
);

DROP TRIGGER IF EXISTS trg_queue_overflow_updated_at ON queue_overflow;
CREATE TRIGGER trg_queue_overflow_updated_at BEFORE UPDATE ON queue_overflow
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
