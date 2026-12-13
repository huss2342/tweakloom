//! The workbench's Cheat Engine bridge script (`apps/workbench/desktop/ce-bridge.lua`)
//! run under this crate's vendored Lua with a stub of the documented Cheat
//! Engine Lua API and an in-memory pipe. No Cheat Engine, no game: this proves
//! the script's framing, JSON, entry handling and undo journal. Cheat Engine
//! embeds Lua 5.3; the script uses nothing 5.4-only.

use mlua::Lua;

const BRIDGE: &str = include_str!("../../workbench/desktop/ce-bridge.lua");

/// Stub Cheat Engine globals: an address list of fictional memory records
/// whose `Active` setter logs what Cheat Engine would run.
const STUB: &str = r#"
TWEAKLOOM_PIPE, TWEAKLOOM_NONCE, TWEAKLOOM_PID = 'tweakloom-ce-test', 'nonce-1', 4321
log, opened, loaded, threads, closed = {}, 0, nil, 0, false
function record(id, description, vartype, value)
  local active = false
  local r = { ID = id, Description = description, VarType = vartype, Value = value, Async = false,
    IsGroupHeader = vartype == 'group' }
  return setmetatable(r, {
    __index = function(_, key) if key == 'Active' then return active end end,
    __newindex = function(t, key, v)
      if key == 'Active' then
        if t.refuse then return end
        active = v == true
        log[#log + 1] = (active and 'enable ' or 'disable ') .. id
      else rawset(t, key, v) end
    end })
end
records = { record(1, 'Gold', 'vtDword', '7'), record(2, 'Player', 'group', ''),
  record(3, 'God mode', 'vtAutoAssembler', '<script>') }
byId = {}
for _, r in ipairs(records) do byId[r.ID] = r end
function getAddressList()
  return { Count = #records, getMemoryRecord = function(i) return records[i + 1] end,
    getMemoryRecordByID = function(id) return byId[id] end }
end
function getOpenedProcessID() return opened end
function openProcess(pid) opened = pid end
function getCEVersion() return 7.5 end
function loadTable(path, merge) loaded = { path = path, merge = merge } end
function closeCE() closed = true end
function sleep() end
function synchronize(f, ...) return f(...) end
function createThread() threads = threads + 1 end
function connectToPipe() return nil end

function fakePipe(texts)
  local input, position, output = {}, 1, {}
  local function push(text)
    local n = #text
    for _, b in ipairs({ n % 256, (n // 256) % 256, (n // 65536) % 256, (n // 16777216) % 256 }) do input[#input + 1] = b end
    for i = 1, n do input[#input + 1] = text:byte(i) end
  end
  for _, text in ipairs(texts) do push(text) end
  local pipe = {}
  function pipe.readBytes(n)
    if position + n - 1 > #input then return nil end
    local bytes = {}
    for i = 1, n do bytes[i] = input[position]; position = position + 1 end
    return bytes
  end
  function pipe.readString(n)
    local bytes = pipe.readBytes(n)
    if not bytes then return nil end
    local chars = {}
    for i, b in ipairs(bytes) do chars[i] = string.char(b) end
    return table.concat(chars)
  end
  function pipe.writeBytes(t) for _, b in ipairs(t) do output[#output + 1] = string.char(b) end end
  function pipe.writeString(s) output[#output + 1] = s end
  function pipe.frames()
    local text, frames, at = table.concat(output), {}, 1
    while at <= #text do
      local b1, b2, b3, b4 = text:byte(at, at + 3)
      local n = b1 + b2 * 256 + b3 * 65536 + b4 * 16777216
      frames[#frames + 1] = TWEAKLOOM_BRIDGE.json.decode(text:sub(at + 4, at + 3 + n))
      at = at + 4 + n
    end
    return frames
  end
  return pipe
end
function frames(list)
  local texts = {}
  for i, message in ipairs(list) do texts[i] = TWEAKLOOM_BRIDGE.json.encode(message) end
  return texts
end
"#;

fn run(script: &str) {
    let lua = Lua::new();
    lua.load(STUB).exec().expect("the stub loads");
    lua.load(BRIDGE).exec().expect("the bridge loads");
    lua.load(script).exec().expect("the scenario holds");
}

#[test]
fn the_bridge_starts_one_thread_and_never_connects_on_load() {
    run(
        r#"assert(threads == 1, 'one reader thread'); assert(type(TWEAKLOOM_BRIDGE.serve) == 'function')"#,
    );
}

#[test]
fn a_session_switches_sets_freezes_and_undoes_exactly_what_it_did() {
    run(r#"
      local pipe = fakePipe(frames({
        { id = 1, op = 'attach' }, { id = 2, op = 'load', path = 'C:\\fixture\\table.CT' }, { id = 3, op = 'list' },
        { id = 4, op = 'activate', key = '3' }, { id = 5, op = 'set', key = '1', value = 500 },
        { id = 6, op = 'freeze', key = '1', on = true }, { id = 7, op = 'observe' }, { id = 8, op = 'restore' },
        { id = 9, op = 'bye', close = true } }))
      assert(TWEAKLOOM_BRIDGE.serve(pipe) == 'close')
      local out = pipe.frames()
      assert(out[1].op == 'hello' and out[1].nonce == 'nonce-1' and out[1].ce == 7.5, 'hello first, with the code')
      for i = 2, #out do assert(out[i].id == i - 1 and out[i].ok == true, 'reply ' .. i) end
      assert(opened == 4321, 'the chosen process is opened')
      assert(loaded.path == 'C:\\fixture\\table.CT' and loaded.merge == true)
      local listed = out[4].entries
      assert(#listed == 2, 'group headers are not entries')
      assert(listed[1].key == '1' and listed[1].kind == 'value' and listed[1].value == '7')
      assert(listed[2].key == '3' and listed[2].kind == 'script')
      local restored = out[9]
      assert(restored.outcome == 'clean', 'outcome ' .. tostring(restored.outcome))
      assert(byId[3].Active == false and byId[1].Active == false, 'every switch and freeze is undone')
      assert(byId[1].Value == '7', 'the value is set back')
      assert(table.concat(log, ',') == 'enable 3,enable 1,disable 1,disable 3', table.concat(log, ','))
    "#);
}

#[test]
fn a_value_the_game_changed_since_is_left_and_reported() {
    run(r#"
      local pipe = fakePipe(frames({ { id = 1, op = 'set', key = '1', value = 9 }, { id = 2, op = 'restore' } }))
      local journal = TWEAKLOOM_BRIDGE.handlers
      -- The game spends gold between the set and the restore.
      local set = journal.set
      journal.set = function(message) local reply = set(message); byId[1].Value = '3'; return reply end
      assert(TWEAKLOOM_BRIDGE.serve(pipe) == 'lost', 'input ended without bye')
      local out = pipe.frames()
      assert(out[3].outcome == 'left' and out[3].entries[1].outcome == 'left')
      assert(byId[1].Value == '3', 'the game value is not overwritten')
    "#);
}

#[test]
fn an_entry_that_will_not_switch_off_is_uncertain() {
    run(r#"
      local pipe = fakePipe(frames({ { id = 1, op = 'activate', key = '3' }, { id = 2, op = 'restore' } }))
      local activate = TWEAKLOOM_BRIDGE.handlers.activate
      TWEAKLOOM_BRIDGE.handlers.activate = function(message)
        local reply = activate(message); byId[3].refuse = true; return reply end
      TWEAKLOOM_BRIDGE.serve(pipe)
      assert(pipe.frames()[3].outcome == 'uncertain')
    "#);
}

#[test]
fn refusals_and_bad_frames_are_answered_without_side_effects() {
    run(r#"
      local pipe = fakePipe(frames({ { id = 1, op = 'activate', key = '99' }, { id = 2, op = 'set', key = '3', value = 1 },
        { id = 3, op = 'load', path = 'C:\\x\\notes.txt' }, { id = 4, op = 'format_disk' } }))
      TWEAKLOOM_BRIDGE.serve(pipe)
      local out = pipe.frames()
      assert(out[2].ok == false and out[2].code == 'unknown_entry')
      assert(out[3].ok == false and out[3].code == 'unknown_entry', 'a script entry takes no value')
      assert(out[4].ok == false and out[4].code == 'invalid' and loaded == nil, 'only tables load')
      assert(out[5].ok == false and out[5].code == 'unknown_op')
      assert(#log == 0, 'nothing switched')
      local garbage = fakePipe({ 'not json at all' })
      assert(TWEAKLOOM_BRIDGE.serve(garbage) == 'lost')
      local huge = fakePipe({})
      huge.readBytes = function() return { 0, 0, 2, 0 } end
      assert(TWEAKLOOM_BRIDGE.serve(huge) == 'lost', 'an oversized frame ends the session')
    "#);
}

#[test]
fn json_round_trips_the_shapes_the_desktop_sends() {
    run(r#"
      local json = TWEAKLOOM_BRIDGE.json
      local text = '{"id":7,"op":"set","key":"1","value":1.5,"path":"C:\\\\x\\\\a \\"b\\".CT","on":false,"list":[1,"two",null]}'
      local value = json.decode(text)
      assert(value.id == 7 and value.value == 1.5 and value.on == false and value.path == 'C:\\x\\a "b".CT')
      assert(value.list[2] == 'two' and value.list[3] == json.null)
      assert(json.decode(json.encode(value)).path == value.path)
      assert(json.encode({ ok = true, entries = setmetatable({}, json.array) }) == '{"entries":[],"ok":true}')
      assert(not pcall(json.decode, '{"a":1'), 'truncated JSON is refused')
      assert(not pcall(json.decode, '{"a":1} trailing'), 'trailing data is refused')
    "#);
}
