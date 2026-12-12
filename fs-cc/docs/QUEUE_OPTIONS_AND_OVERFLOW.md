# Queue options, "when nobody answers", announcements and Apply to FreeSWITCH

## What an admin can set per queue (Queues → Edit)

| Section | Settings | Goes to |
|---|---|---|
| Basics | Routing strategy (all 9 mod_callcenter strategies), max wait, max size, service level, action after max-no-answer | `callcenter.conf.xml` |
| Waiting and no agents | `max-wait-time-with-no-agent`, `max-wait-time-with-no-agent-time-reached` | `callcenter.conf.xml` |
| Caller experience | `moh-sound`, `announce-sound` + `announce-frequency`, `record-template` | `callcenter.conf.xml` |
| Tiers | `tier-rules-apply`, `tier-rule-wait-second`, `tier-rule-wait-multiply-level`, `tier-rule-no-agent-no-wait` | `callcenter.conf.xml` |
| Abandoned and other | `discard-abandoned-after`, `abandoned-resume-allowed`, `time-base-score`, `skip-agents-with-external-calls`, `ring-progressively-delay` | `callcenter.conf.xml` |
| Position announcement | on/off, repeat interval, text with `{n}` | portal (`services/positionAnnouncer.js`) |
| When nobody answers | retries with an announcement, then: end / voicemail / transfer / other queue / callback | `CC_HOURS_DIR/overflow/<queue>.ovf` → `cc_overflow.lua` |

Defaults equal what the export wrote before, so an existing queue behaves the same until an admin changes it.
Agent no-answer settings (max no answer, no-answer / reject / busy delay, ring timeout, wrap-up) are on the Agents page.

## Apply to FreeSWITCH

Queues page → **Apply to FreeSWITCH** shows the generated `callcenter.conf.xml`, then writes it
(`POST /api/queues/export-xml`): backup kept, hand-written queues kept, `reloadxml`, then each portal queue is
loaded or reloaded. A queue with callers in it is not reloaded; the result says so and the next apply picks it up.

## When nobody answers (cc_overflow.lua)

mod_callcenter ends the `callcenter` application with `cc_cancel_reason` = `NO_AGENT_TIMEOUT` (nobody logged in for
max-wait-time-with-no-agent) or `TIMEOUT` (max-wait-time reached). One-time setup per queue extension:

```xml
<action application="callcenter" data="support@default"/>
<action application="lua"        data="cc_overflow.lua support@default"/>
```

1. Copy `freeswitch/scripts/cc_overflow.lua` to FreeSWITCH's scripts folder (next to `cc_hours.lua`).
2. `CC_HOURS_DIR` must be set on the portal and shared with FreeSWITCH (as for business hours).
3. Set "Max wait with no agent logged in" (e.g. 20 s) or a max wait time, or callers simply keep waiting.

Without a rule (or with the rule off) the script does nothing and the dialplan continues as before.
Kill switch: global variable `CC_OVERFLOW_ENFORCE=false`.
Callback: the script fires CUSTOM event `fscc::overflow`; the backend adds a caller callback (source `caller`) to
the queue's callback list, due at the next calling-hours time, at most one open callback per number and queue.

## Announcements: typed text (Piper) or recordings

- **Typed text:** set `PIPER_URL` to the Piper TTS service fs-enrs runs (`POST /synthesize`). After a save the portal
  makes the wav files in the background into `CC_HOURS_DIR/sounds/tts_<hash>.wav` (never during a call) and removes
  unused ones. If Piper is down, the text is not played yet and calls go on normally.
- **Recordings:** a file name such as `all_agents_busy.wav` in `<sounds_dir>/cc/`.
- **Position announcement:** every 5 s the portal reads `callcenter_config queue list members`, orders waiting
  callers like mod_callcenter (score), and plays place N with `uuid_displace <uuid> start <file> 0` over the hold
  music, first after the interval, then every interval. Files: the Piper file for the queue's text with N filled in
  (N = 1..20), or recordings `<sounds_dir>/cc/position_<N>.wav`. FreeSWITCH folders are read with `global_getvar`
  (`cc_hours_dir`, else `storage_dir/cc-hours`; `sounds_dir`), and each file is checked with `file_exists`.
