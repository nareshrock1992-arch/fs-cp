--[[
cc_overflow.lua <queue name>  —  what a caller gets when the queue lets them go (fs-cc).

Put it right AFTER the callcenter line of each queue extension:
  <action application="callcenter" data="support@default"/>
  <action application="lua"        data="cc_overflow.lua support@default"/>

mod_callcenter returns from `callcenter` and sets cc_cancel_reason when it lets a caller go:
  NO_AGENT_TIMEOUT  nobody was logged in for max-wait-time-with-no-agent seconds
  TIMEOUT           the caller waited max-wait-time seconds and nobody answered
For those two (and only those) this script follows the queue's overflow rule, written by
fs-cc (backend/services/overflowFileService.js) to <hours folder>/overflow/<queue>.ovf:

  1. retries:   play the announcement (e.g. "all our agents are busy"), back into the queue,
                up to `retries` times (skipped when nobody is logged in, if the rule says so)
  2. final step: play the final message, then one of
                hangup     the call ends
                voicemail  voicemail default <domain> <box>
                transfer   transfer <extension | IVR | number> XML <context, default "default">
                queue      callcenter <other queue>, then the call ends
                callback   the caller is put on the portal's callback list (CUSTOM event
                           fscc::overflow, read by the fs-cc backend), then the call ends

Anything else (answered call, caller hung up, exit key, no file, bad file, any error)
→ return: the dialplan continues as it did before this script was added.

Globals (all optional):
  CC_OVERFLOW_ENFORCE=false  kill switch: the script does nothing
  cc_hours_dir               hours folder; if unset: <storage_dir>/cc-hours, then
                             /opt/freeswitch/var/lib/freeswitch/cc-hours (same as cc_hours.lua)
  sounds_dir                 recorded messages are read from <sounds_dir>/cc/;
                             typed ones (tts_*.wav, Piper) from <hours folder>/sounds/

Caller numbers are never logged.
]]

local DEFAULT_DIR = "/opt/freeswitch/var/lib/freeswitch/cc-hours"
local SUBDIR = "overflow"
local MAX_FILE_BYTES = 16384
local MAX_RETRIES = 10
local EVENT_SUBCLASS = "fscc::overflow"

-- Must match overflowFileName() in backend/services/overflowFileService.js.
function cc_overflow_file_name(queue)
  return (string.gsub(tostring(queue or ""), "[^A-Za-z0-9_%.@%-]", "_")) .. ".ovf"
end

function cc_overflow_dirs(configured, storage)
  if configured ~= nil and configured ~= "" then return { configured .. "/" .. SUBDIR } end
  local list = {}
  if storage ~= nil and storage ~= "" then list[#list + 1] = storage .. "/cc-hours/" .. SUBDIR end
  list[#list + 1] = DEFAULT_DIR .. "/" .. SUBDIR
  return list
end

local function valid_sound(m)
  return type(m) == "string" and (string.match(m, "^[A-Za-z0-9_%-]+%.wav$") ~= nil
    or string.match(m, "^[A-Za-z0-9_%-]+%.mp3$") ~= nil)
end

local ACTIONS = { hangup = true, voicemail = true, transfer = true, queue = true, callback = true }
local TARGET_RE = {
  voicemail = "^[A-Za-z0-9_%.@%+%-]+$",
  transfer  = "^[A-Za-z0-9_%.@%+%*#%-]+$",
  queue     = "^[A-Za-z0-9_%.@%+%-]+$",
}

-- Pure: parse an overflow file. Returns cfg table, or nil and a reason.
function cc_overflow_parse(text)
  if type(text) ~= "string" or text == "" then return nil, "no_file" end
  local kv, ended = {}, false
  for raw in string.gmatch(text .. "\n", "([^\n]*)\n") do
    local line = string.gsub(raw, "\r$", "")
    if line ~= "" then
      if ended then return nil, "malformed" end
      local k, v = string.match(line, "^([%a_]+)=(.*)$")
      if not k then return nil, "malformed" end
      if k == "end" then
        if v ~= "1" then return nil, "malformed" end
        ended = true
      else
        kv[k] = v
      end
    end
  end
  if kv.version ~= "1" then return nil, "bad_version" end
  if not ended then return nil, "no_end" end
  local retries = tonumber(kv.retries or "0")
  if not retries or retries < 0 or retries ~= math.floor(retries) then return nil, "malformed" end
  if retries > MAX_RETRIES then retries = MAX_RETRIES end
  local action = kv.final_action or "hangup"
  if not ACTIONS[action] then return nil, "malformed" end
  local target = kv.final_target or ""
  if TARGET_RE[action] and (target == "" or not string.match(target, TARGET_RE[action]) or #target > 64) then
    return nil, "bad_target"
  end
  local context = kv.final_context or ""
  if context == "" or not string.match(context, "^[A-Za-z0-9_%.%-]+$") then context = "default" end
  return {
    retries = retries,
    skip_retries_no_agent = kv.skip_retries_no_agent ~= "0",
    announce = valid_sound(kv.announce) and kv.announce or nil,
    final_action = action,
    final_target = target,
    final_context = context,
    final_message = valid_sound(kv.final_message) and kv.final_message or nil,
  }
end

-- Pure: does this cc_cancel_reason mean "the queue let the caller go"?
function cc_overflow_applies(reason)
  return reason == "TIMEOUT" or reason == "NO_AGENT_TIMEOUT"
end

-- Pure: one more try in the queue? (tries = retries done so far)
function cc_overflow_should_retry(cfg, reason, tries)
  if tries >= cfg.retries then return false end
  if reason == "NO_AGENT_TIMEOUT" and cfg.skip_retries_no_agent then return false end
  return true
end

local function log(level, queue, what)
  freeswitch.consoleLog(level, string.format("[cc_overflow] queue=%s %s\n", tostring(queue), tostring(what)))
end

local function file_exists(p)
  local f = io.open(p, "rb")
  if f then f:close(); return true end
  return false
end

-- Typed announcements (tts_*.wav, made by Piper) are in <hours folder>/sounds;
-- recorded ones in <sounds_dir>/cc/. A file that is not there is skipped.
local TTS_DIR = nil
local function play(name)
  if not name or not session:ready() then return end
  local file = (freeswitch.getGlobalVariable("sounds_dir") or "") .. "/cc/" .. name
  if TTS_DIR and string.match(name, "^tts_") then file = TTS_DIR .. "/" .. name end
  if file_exists(file) then session:streamFile(file) end
end

local function queue_listed(target)
  local list = freeswitch.API():executeString("callcenter_config queue list") or ""
  for line in string.gmatch(list, "[^\r\n]+") do
    if string.match(line, "^([^|]+)|") == target then return true end
  end
  return false
end

local function final_step(queue, cfg, reason)
  log("INFO", queue, "reason=" .. reason .. " final=" .. cfg.final_action)
  session:setVariable("cc_overflow_result", cfg.final_action)
  play(cfg.final_message)
  if not session:ready() then return end
  local a = cfg.final_action
  if a == "voicemail" then
    local domain = session:getVariable("domain_name") or freeswitch.getGlobalVariable("domain") or ""
    session:execute("voicemail", "default " .. domain .. " " .. cfg.final_target)
  elseif a == "transfer" then
    session:execute("transfer", cfg.final_target .. " XML " .. cfg.final_context)
    return   -- the call continues in the new extension
  elseif a == "queue" then
    if queue_listed(cfg.final_target) then
      session:execute("callcenter", cfg.final_target)
    else
      log("WARNING", queue, "target_queue_missing")
    end
  elseif a == "callback" then
    local e = freeswitch.Event("CUSTOM", EVENT_SUBCLASS)
    e:addHeader("FSCC-Action", "callback")
    e:addHeader("FSCC-Queue", queue)
    e:addHeader("FSCC-Caller-Number", session:getVariable("caller_id_number") or "")
    e:addHeader("FSCC-Caller-Name", session:getVariable("caller_id_name") or "")
    e:addHeader("FSCC-Call-UUID", session:getVariable("uuid") or "")
    e:fire()
  end
  if session:ready() then session:hangup("NORMAL_CLEARING") end
end

local function main()
  local queue = argv and argv[1] or ""
  if freeswitch.getGlobalVariable("CC_OVERFLOW_ENFORCE") == "false" then return end
  if not session or not session:ready() then return end
  local reason = session:getVariable("cc_cancel_reason") or ""
  if not cc_overflow_applies(reason) then return end   -- answered, hung up, exit key, ...
  if queue == "" then log("WARNING", queue, "no_queue_name"); return end

  local text = nil
  local name = cc_overflow_file_name(queue)
  for _, dir in ipairs(cc_overflow_dirs(freeswitch.getGlobalVariable("cc_hours_dir"),
                                        freeswitch.getGlobalVariable("storage_dir"))) do
    local f = io.open(dir .. "/" .. name, "rb")
    if f then
      text = f:read(MAX_FILE_BYTES); f:close()
      TTS_DIR = string.sub(dir, 1, #dir - #SUBDIR) .. "sounds"
      break
    end
  end
  local cfg, why = cc_overflow_parse(text)
  if not cfg then
    log(why == "no_file" and "INFO" or "WARNING", queue, "reason=" .. reason .. " rule=" .. why .. " (dialplan continues)")
    return
  end

  local tries = 0
  while cc_overflow_should_retry(cfg, reason, tries) do
    tries = tries + 1
    log("INFO", queue, "reason=" .. reason .. " retry=" .. tries .. "/" .. cfg.retries)
    play(cfg.announce)
    if not session:ready() then return end
    session:execute("unset", "cc_cancel_reason")
    session:execute("callcenter", queue)
    if not session:ready() then return end
    reason = session:getVariable("cc_cancel_reason") or ""
    if not cc_overflow_applies(reason) then return end   -- answered this time (or left another way)
  end
  final_step(queue, cfg, reason)
end

if freeswitch ~= nil and not CC_OVERFLOW_AS_LIBRARY then
  local ok, err = pcall(main)
  if not ok then
    pcall(log, "WARNING", argv and argv[1], "error " .. string.gsub(tostring(err), "[\r\n]", " "))
  end
end
