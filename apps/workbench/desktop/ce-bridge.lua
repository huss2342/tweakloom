-- Tweakloom bridge for the owner's own installed Cheat Engine.
--
-- Tweakloom writes a small bootstrap table holding only this script, with
-- three constants set before it: TWEAKLOOM_PIPE (a one-time pipe name),
-- TWEAKLOOM_NONCE (a one-time code) and TWEAKLOOM_PID (the game process the
-- owner chose). Cheat Engine asks the owner whether to run it. The script then
-- connects back to Tweakloom over that pipe and does only what Tweakloom asks:
-- open that process, load the owner's chosen table (Cheat Engine asks again
-- about that table's own script), list entries, switch entries on or off, set
-- or freeze values, and undo exactly what it did. It writes no files, opens no
-- network connection and never skips a table's [DISABLE] section.
--
-- Cheat Engine Lua API used (documented in celua.txt, master and 7.5):
-- connectToPipe, createThread, synchronize, getAddressList,
-- getMemoryRecordByID, MemoryRecord.ID/Description/VarType/Value/Active/
-- Async/AsyncProcessing/Count/Child, openProcess, getOpenedProcessID,
-- getCEVersion, loadTable, closeCE. Written for Lua 5.3.

local PIPE, NONCE, PID = TWEAKLOOM_PIPE, TWEAKLOOM_NONCE, TWEAKLOOM_PID
local MAX_FRAME = 65536
local MAX_ENTRIES = 512

-- ------------------------------------------------------------ JSON (minimal)

local json = {}
local escapes = { ['"'] = '\\"', ['\\'] = '\\\\', ['\b'] = '\\b', ['\f'] = '\\f',
  ['\n'] = '\\n', ['\r'] = '\\r', ['\t'] = '\\t' }

local function encodeString(text)
  return '"' .. text:gsub('[%c"\\]', function(c)
    return escapes[c] or string.format('\\u%04x', c:byte())
  end) .. '"'
end

function json.encode(value)
  local kind = type(value)
  if value == nil or value == json.null then return 'null'
  elseif kind == 'boolean' then return value and 'true' or 'false'
  elseif kind == 'number' then
    if value ~= value or value == math.huge or value == -math.huge then return 'null' end
    if math.type and math.type(value) == 'integer' then return tostring(value) end
    if value == math.floor(value) and math.abs(value) < 2^53 then return string.format('%d', value) end
    return string.format('%.17g', value)
  elseif kind == 'string' then return encodeString(value)
  elseif kind == 'table' then
    if value[1] ~= nil or next(value) == nil and getmetatable(value) == json.array then
      local parts = {}
      for i = 1, #value do parts[i] = json.encode(value[i]) end
      return '[' .. table.concat(parts, ',') .. ']'
    end
    local keys = {}
    for k in pairs(value) do keys[#keys + 1] = tostring(k) end
    table.sort(keys)
    local parts = {}
    for _, k in ipairs(keys) do parts[#parts + 1] = encodeString(k) .. ':' .. json.encode(value[k]) end
    return '{' .. table.concat(parts, ',') .. '}'
  end
  error('unencodable')
end

json.null = setmetatable({}, { __tostring = function() return 'null' end })
json.array = {}
local function array(list) return setmetatable(list, json.array) end

function json.decode(text)
  local index = 1
  local function fail() error('invalid json') end
  local function skip() index = text:find('[^ \t\r\n]', index) or #text + 1 end
  local value
  local function str()
    local out, i = {}, index + 1
    while true do
      local c = text:sub(i, i)
      if c == '' then fail() end
      if c == '"' then index = i + 1; return table.concat(out) end
      if c == '\\' then
        local e = text:sub(i + 1, i + 1)
        local map = { ['"'] = '"', ['\\'] = '\\', ['/'] = '/', b = '\b', f = '\f', n = '\n', r = '\r', t = '\t' }
        if map[e] then out[#out + 1] = map[e]; i = i + 2
        elseif e == 'u' then
          local code = tonumber(text:sub(i + 2, i + 5), 16) or fail()
          out[#out + 1] = code < 128 and string.char(code) or '?'; i = i + 6
        else fail() end
      else out[#out + 1] = c; i = i + 1 end
    end
  end
  function value()
    skip()
    local c = text:sub(index, index)
    if c == '{' then
      local result = {}; index = index + 1; skip()
      if text:sub(index, index) == '}' then index = index + 1; return result end
      while true do
        skip(); if text:sub(index, index) ~= '"' then fail() end
        local key = str(); skip()
        if text:sub(index, index) ~= ':' then fail() end
        index = index + 1; result[key] = value(); skip()
        local d = text:sub(index, index); index = index + 1
        if d == '}' then return result elseif d ~= ',' then fail() end
      end
    elseif c == '[' then
      local result = array({}); index = index + 1; skip()
      if text:sub(index, index) == ']' then index = index + 1; return result end
      while true do
        result[#result + 1] = value(); skip()
        local d = text:sub(index, index); index = index + 1
        if d == ']' then return result elseif d ~= ',' then fail() end
      end
    elseif c == '"' then return str()
    elseif text:sub(index, index + 3) == 'true' then index = index + 4; return true
    elseif text:sub(index, index + 4) == 'false' then index = index + 5; return false
    elseif text:sub(index, index + 3) == 'null' then index = index + 4; return json.null
    else
      local number = text:match('^-?%d+%.?%d*[eE]?[-+]?%d*', index)
      if not number or number == '' then fail() end
      index = index + #number
      return tonumber(number) or fail()
    end
  end
  local result = value(); skip()
  if index <= #text then fail() end
  return result
end

-- ------------------------------------------------------------ framing

local function readFrame(pipe)
  local header = pipe.readBytes(4)
  if not header or #header ~= 4 then return nil end
  local size = header[1] + header[2] * 256 + header[3] * 65536 + header[4] * 16777216
  if size < 2 or size > MAX_FRAME then return nil end
  local text = pipe.readString(size)
  if not text or #text ~= size then return nil end
  local ok, message = pcall(json.decode, text)
  if ok and type(message) == 'table' then return message end
  return nil
end

local function writeFrame(pipe, message)
  local text = json.encode(message)
  local size = #text
  if size > MAX_FRAME then text = json.encode({ id = message.id, ok = false, code = 'too_large' }); size = #text end
  pipe.writeBytes({ size % 256, (size // 256) % 256, (size // 65536) % 256, (size // 16777216) % 256 })
  pipe.writeString(text)
end

-- ------------------------------------------------------------ entries and undo

local activated = {}  -- keys switched on by this bridge, in order
local written = {}    -- key -> { original = text, last = text }
local frozen = {}     -- keys frozen by this bridge

local function record(key)
  local id = tonumber(key)
  if not id or id ~= math.floor(id) then return nil end
  return getAddressList().getMemoryRecordByID(id)
end

local function kind(mr)
  local t = tostring(mr.VarType or mr.Type or '')
  if t:find('AutoAssembler') or t:find('Auto Assembler') or t == 'vtAutoAssembler' or t == '13' then return 'script' end
  return 'value'
end

-- Waits (bounded) while an asynchronous script entry is still switching.
local function settle(mr)
  for _ = 1, 200 do
    if not (mr.Async and mr.AsyncProcessing) then return true end
    sleep(25)
  end
  return false
end

local function processReady()
  if getOpenedProcessID() ~= PID then openProcess(PID) end
  return getOpenedProcessID() == PID
end

local function entry(mr)
  return { key = tostring(mr.ID), description = tostring(mr.Description or ''), kind = kind(mr),
    active = mr.Active == true, value = kind(mr) == 'value' and tostring(mr.Value or '') or json.null }
end

local handlers = {}

function handlers.attach()
  return { ok = processReady(), pid = getOpenedProcessID() }
end

function handlers.load(message)
  if type(message.path) ~= 'string' or not message.path:match('%.[Cc][Tt]$') then return { ok = false, code = 'invalid' } end
  loadTable(message.path, true)
  return { ok = true }
end

function handlers.list()
  local list, al = array({}), getAddressList()
  for i = 0, math.min(al.Count, MAX_ENTRIES) - 1 do
    local mr = al.getMemoryRecord and al.getMemoryRecord(i) or al[i]
    if mr and not mr.IsGroupHeader then list[#list + 1] = entry(mr) end
  end
  return { ok = true, entries = list }
end

function handlers.activate(message)
  local mr = record(message.key)
  if not mr then return { ok = false, code = 'unknown_entry' } end
  if not processReady() then return { ok = false, code = 'wrong_process' } end
  if mr.Active then return { ok = true, entry = entry(mr) } end
  mr.Active = true
  settle(mr)
  if mr.Active then activated[#activated + 1] = tostring(mr.ID) end
  return { ok = mr.Active == true, code = mr.Active and nil or 'refused', entry = entry(mr) }
end

function handlers.deactivate(message)
  local mr = record(message.key)
  if not mr then return { ok = false, code = 'unknown_entry' } end
  mr.Active = false
  settle(mr)
  frozen[tostring(mr.ID)] = nil
  return { ok = mr.Active ~= true, code = mr.Active and 'refused' or nil, entry = entry(mr) }
end

function handlers.set(message)
  local mr = record(message.key)
  if not mr or kind(mr) ~= 'value' then return { ok = false, code = 'unknown_entry' } end
  if type(message.value) ~= 'string' and type(message.value) ~= 'number' then return { ok = false, code = 'invalid' } end
  if not processReady() then return { ok = false, code = 'wrong_process' } end
  local key = tostring(mr.ID)
  if not written[key] then written[key] = { original = tostring(mr.Value or '') } end
  mr.Value = tostring(message.value)
  written[key].last = tostring(mr.Value or '')
  return { ok = true, entry = entry(mr) }
end

function handlers.freeze(message)
  local mr = record(message.key)
  if not mr or kind(mr) ~= 'value' then return { ok = false, code = 'unknown_entry' } end
  if message.on then
    if not processReady() then return { ok = false, code = 'wrong_process' } end
    mr.Active = true
    frozen[tostring(mr.ID)] = mr.Active == true or nil
  else
    mr.Active = false
    frozen[tostring(mr.ID)] = nil
  end
  return { ok = true, entry = entry(mr) }
end

function handlers.observe()
  local list = array({})
  for key in pairs(written) do local mr = record(key); if mr then list[#list + 1] = entry(mr) end end
  for _, key in ipairs(activated) do local mr = record(key); if mr then list[#list + 1] = entry(mr) end end
  return { ok = true, pid = getOpenedProcessID(), entries = list }
end

-- Undo what this bridge did, newest first: frozen values unfrozen, script
-- entries switched off through their own [DISABLE], values set back only if
-- memory still holds what this bridge wrote.
function handlers.restore()
  local results = array({})
  for key in pairs(frozen) do local mr = record(key); if mr then mr.Active = false end end
  frozen = {}
  for i = #activated, 1, -1 do
    local key = activated[i]
    local mr = record(key)
    local outcome = 'restored'
    if mr and mr.Active then
      mr.Active = false
      settle(mr)
      if mr.Active then outcome = 'uncertain' end
    end
    results[#results + 1] = { key = key, outcome = outcome }
  end
  activated = {}
  for key, change in pairs(written) do
    local mr = record(key)
    local outcome = 'uncertain'
    if mr then
      if tostring(mr.Value or '') == change.last then
        mr.Value = change.original
        outcome = tostring(mr.Value or '') == change.original and 'restored' or 'uncertain'
      elseif tostring(mr.Value or '') == change.original then outcome = 'restored'
      else outcome = 'left' end
    end
    results[#results + 1] = { key = key, outcome = outcome }
  end
  written = {}
  local worst = 'clean'
  for _, row in ipairs(results) do
    if row.outcome == 'uncertain' then worst = 'uncertain' elseif row.outcome == 'left' and worst == 'clean' then worst = 'left' end
  end
  return { ok = true, outcome = worst, entries = results }
end

-- ------------------------------------------------------------ connection

local function connect()
  return connectToPipe(PIPE, 0) or connectToPipe('\\\\.\\pipe\\' .. PIPE, 0)
end

local function serve(pipe)
  writeFrame(pipe, { op = 'hello', nonce = NONCE, ce = getCEVersion(), pid = getOpenedProcessID() })
  while true do
    local message = readFrame(pipe)
    if not message or type(message.op) ~= 'string' or type(message.id) ~= 'number' then return 'lost' end
    if message.op == 'bye' then
      writeFrame(pipe, { id = message.id, ok = true })
      return message.close == true and 'close' or 'stay'
    end
    local handler = handlers[message.op]
    local reply
    if handler then
      local ok, result = true, nil
      synchronize(function() ok, result = pcall(handler, message) end)
      reply = ok and result or { ok = false, code = 'failed' }
    else
      reply = { ok = false, code = 'unknown_op' }
    end
    reply.id = message.id
    writeFrame(pipe, reply)
  end
end

TWEAKLOOM_BRIDGE = { json = json, handlers = handlers, serve = serve, readFrame = readFrame, writeFrame = writeFrame }

if PIPE and NONCE and PID then
  createThread(function(thread)
    local pipe = connect()
    if not pipe then return end
    local ending = serve(pipe)
    -- The pipe closing without a bye means Tweakloom is gone: undo anyway.
    if ending == 'lost' then synchronize(function() pcall(handlers.restore) end) end
    if ending == 'close' then synchronize(function() closeCE() end) end
  end)
end
