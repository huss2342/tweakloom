# Owner-local session host — revision 1

Status: implementation contract, 2026-11-30. Owner-approved direction: the
owner's own controls run inside Tweakloom on the owner's own machine.
Customer Play, release gates, QA records, readiness and the hosted
runtime-authority endpoint are unchanged. Nothing in this path is an
entitlement, and nothing it does makes a trainer release-eligible.

Update 2026-12-09: the app's features are trainers and maps. The owner's own
project (`Labs/`, the `my-project` lane, `own:` control keys, Start your mod)
is removed. The host now runs only Lua trainers people added to the
`Trainers/<game>/<trainer>/` store (internal names keep `mod`: `modId`, `mod:`
keys, `--mod`, `mod.json`). Sections below that describe the owner project are
marked obsolete.

## What runs

`tweakloom-own-host` (`apps/trainer-host/src/bin/own_host.rs`, Windows) runs one
owner-authored program against one held process:

- Lua 5.4 in the existing sandboxed `Engine` proposes typed effects;
- the existing `Broker` journals each write before dispatch and restores from
  that journal independently of Lua;
- the owner adapter `windows-owner-v1` (`src/owner_target.rs`) resolves
  locations and performs reads and exchanges.

The caller decides which programs run. The desktop runs Lua trainers people
added, each after the person's explicit per-trainer consent bound to the file
hashes (see *Several mods on one process* below). Until 2026-12-09 it also ran
the owner's own project from `Labs/<Game>/trainer/`; that path is removed.
Every program runs in the same sandbox, with no I/O, and writes only through
its declared locations. Lua never sees an address. It receives typed
binding values and returns typed effects, exactly as in the customer path.

Use is limited to the owner's own machine and to single-player, offline or
consenting private sessions. The adapter uses documented Win32 memory calls
(`OpenProcess`, `ReadProcessMemory`, `WriteProcessMemory`, `VirtualQueryEx`,
`VirtualProtectEx`, `FlushInstructionCache`). It loads no driver, starts no
thread in the game, injects nothing, and does not hide a handle. It has no
anti-cheat bypass or evasion of any kind.

## Locations file

A trainer in the older project layout keeps its binding locations in
`locations.json` beside its `controls.json`, keyed by the exact game build
Tweakloom observes. Code-first Lua trainers declare the same locations in their
Lua file instead. The parser is `src/locations.rs`.

```json
{
  "schema_version": 1,
  "game_id": "example-game",
  "builds": {
    "1690000000": {
      "bindings": {
        "gold": {"kind": "value", "type": "i32", "module": "Game.exe", "offset": "1A2B0",
                 "pointers": ["10", "-8"]},
        "god":  {"kind": "patch", "module": "GameAssembly.dll", "pattern": "89 41 ?? 48 8B",
                 "offset": "0", "original": "89 41 10", "patched": "90 90 90"}
      }
    }
  }
}
```

- **Build key.** The exact build is used when it is listed. Otherwise the
  reserved key `any` is used, and only when every location in it is found by
  pattern without pointer links. Fixed offsets and object layouts are
  build-specific.
- **`value` locations.** Types are `bool` (one byte, exactly 0 or 1), `i8`,
  `u8`, `i16`, `u16`, `i32`, `u32`, `f32` and `f64`. A toggle binding needs
  `bool`. A number or slider binding needs a numeric type whose range holds
  the declared default, minimum and maximum exactly; integer types also need an
  integer step. A value the cell cannot hold exactly is refused before any
  write (`value_unrepresentable`).
- **`patch` locations.** These hold equal-length byte runs of 1–64 bytes. The
  toggle is on when `patched` is present and off when `original` is present. A
  patch site must be committed image memory of the named module. It is
  written through a temporary protection change that is put back, followed by
  an instruction-cache flush. Patches take no pointer links.
- **Anchors.**
  - `offset` alone is a fixed non-negative offset from the module base.
  - `pattern` is space-separated hex bytes with `??` wildcards. It has 1–128
    tokens, at least 4 concrete bytes, and its first and last tokens are
    concrete. It must match exactly once in the module's readable image. The
    scan is bounded to a 1 GiB image and 5 seconds. With a pattern, `offset`
    is a signed displacement from the match.
- **Pointer links.** Up to 16 links are allowed. Each reads a pointer of the
  target's own width at the current address and adds its signed offset. The
  first slot must lie inside the module image. Links are followed again on
  every read and exchange, so a game object that moved is found where it is
  now.
- **Validation.** Every location must be well formed and fit its binding's
  value specification. Keys are unique (duplicate keys are refused, not
  overwritten). Select and text bindings have no memory form here.
- **Partial authoring.** A declared binding with no location for the build is
  *unlocated*. Its controls are unavailable (the host reports `unlocated` at
  init and `located:false` when observing), and every other control still runs.
  A location for a binding the document no longer declares is ignored, so
  editing controls never blocks a start. If nothing at all is located for the
  build, attach refuses with `no_locations`.
- **Editing.** The in-app location form is retired (multi-mod phase F).
  Locations are declared in the trainer's Lua file (`mod.location` / `mod.patch`,
  see "Code-first Lua mods"), or in a hand-written `locations.json` in the older
  project layout. `src/trainerctl/own_locations.py`
  mirrors these rules in Python: `parse_locations` checks every declared or
  hand-written file before the host sees it, and
  `apps/trainer-host/tests/fixtures/location-cases.json` is checked by both the
  Rust and the Python tests. Its save path (`save_location`: atomic, refuses a
  stale revision, runnable at every step) has no in-app caller since the form
  was retired.

## Absent locations

An absent location is a null or unreadable pointer link, a page that is not
committed writable memory, or bytes that are not the binding's shape. The
adapter reports it as `TargetError::Unresolved` after it has re-proved the
held instance, and it has attempted no write. The broker treats that as soft
([broker contract](rust-effect-broker-contract.md#absent-locations-and-partial-start)):

- a Set on it is refused with `unresolved` and the session stays usable;
- Start leaves out the controls that touch it (partial start) and reports
  them in `unavailable`;
- restoration never writes through it.

## Wire

The host speaks private stdin/stdout NDJSON, one request in flight.

- A frame is at most 1 MiB and a reply at most 192 KiB.
- `request_id` is a positive integer of at most 2^53−1 and must strictly
  increase.
- `init` comes first and only once.
- Unknown or duplicate fields are refused.
- A malformed frame or a sequence error sends one fixed error, restores, then
  exits with status 2 (or 3 when restoration is uncertain).
- EOF restores, then exits with 0, or 3 when uncertain.
- Nothing is written to stderr. Replies carry fixed codes only; a location
  problem also names the owner's own binding ID.

| Request | Reply |
| --- | --- |
| `{op:"init", target:{process_id, creation_time, game_id, game_build, mode, permitted_modes}, program, locations}` | `{status:"ready", authority:"owner-local", identity:{…, adapter_id:"windows-owner-v1"}, build_key, unlocated:[binding…]}`. On error, `{status:"error", code[, binding]}` and exit 2. |
| `{op:"start"}` | `{status:"ok", unavailable:[binding…]}` |
| `{op:"set", control_id, value}` | `{status:"ok", unavailable:[]}`. Setting a held control changes its held value. |
| `{op:"hold", control_id, value[, interval_ms]}` | `{status:"ok", held:true, applied}`. Applies now, then again every `interval_ms` (100–5000, default 250) between requests. An absent location is held too and applies once it exists. |
| `{op:"release", control_id}` | `{status:"ok", held:false, released}`. The value is left as it is. |
| `{op:"observe"}` | `{status:"ok", target, usable, bindings:[{binding, kind, located, reading, value, origin, obligated}], holds:[{control_id, value, interval_ms, last}]}` |
| `{op:"restore"}` | `{status:"ok", cleanup:{status, remaining, restored, conflicts}, outcome, left, uncertain}` |
| `{op:"shutdown"}` | `{status:"ok"}` and exit 0, only after a `clean` or `left` restore |

Field notes:

- `creation_time` is the process creation FILETIME as a canonical decimal
  string, as `trainerctl.trainer_target` reports it. Attach refuses a process
  whose held handle reports a different creation time (`target_changed`).
- `locations` is the file text exactly as read, so duplicate keys stay
  visible.

Errors after `init` carry `usable`:

- Soft codes leave the session usable: `unresolved`, `value_unrepresentable`
  (with `binding`), `invalid_action`, `access_denied`, `invalid_state`,
  `invalid_hold`, and `conflict`. A write that met the game's own write in the
  same instant is retried twice first; the broker runs with retryable
  conflicts, because a conflict proves no write was made.
- `script_failed` and `budget_exceeded` end Lua for the session.
- Broker fault codes end execution.

In every case `restore` still runs from the journal.

Init codes:

- `invalid_target`, `mode_not_permitted`, `invalid_program`.
- Location codes, each with `binding` where it applies: `locations_invalid`,
  `build_unlisted`, `location_invalid`, `location_type_mismatch`,
  `location_build_specific`.
- Attach codes: `no_locations`, `attach_failed`, `target_exited`, `target_changed`,
  `module_missing`, `pattern_not_found`, `pattern_ambiguous`,
  `pattern_budget`, `location_outside_module`, `location_not_writable`,
  `patch_mismatch`.

## Local authority

The broker still checks an `AuthoritySnapshot` before every target call. The
host builds it locally:

- the subject is the fixed marker `OWNER_SUBJECT` ("owner-local") and the
  deployment is `OWNER_DEPLOYMENT`;
- the grants are every benefit the owner's own program names;
- it is revision 1 and valid for 30 seconds, minted fresh per action.

It names no account and no deployment, and never reaches the hosted
authority endpoint.

## Restoration and owner cleanup policy

`restore` runs `Broker::close` on the in-memory journal (`durable()` is `None`
for this adapter). Then:

- **`clean`:** the broker reports `Restored` or `TargetRetired`.
- **`left`:** every remaining obligation is a value binding that either holds
  a value the game itself wrote since (neither the original nor ours), or whose
  location no longer resolves (its object is gone). Those values are left as
  they are and listed in `left`. This is owner policy, not proof that nothing
  else wrote; customer Play keeps the strict reading, where any remaining
  obligation fences.
- **`uncertain`:** anything else. An unresolved code patch, our value still
  present after a failed put-back, an unreadable value, or a target that is
  not bound are all uncertain. The host stays alive so `restore` can be
  retried. Killing it loses the journal, and the caller must then fence the
  game process (restart before another session).

External exchanges are external reads and writes only, so after a clean
restore nothing of Tweakloom remains resident in the game. The one-engine
rule still applies at the desktop:

- one session at a time;
- a process that already hosted an in-process trainerlib session keeps
  `GAME_RESTART_REQUIRED`;
- an uncertain own session fences its process like any other.

## Desktop adapter

`apps/workbench/desktop/own-session.cjs` owns the host process from the
trusted main process. It provides `createOwnSession`, plus `ownProgram`, which
generates the default script: each control writes its value to every binding
it lists, so owners only write Lua for derived or multi-binding effects.

Snapshots use the trainerlib-session vocabulary, with two extra statuses:

- `changed`: the game moved the value;
- `unresolved`: the value is not in memory right now.

### Preparation and the controller (phase 3a)

> **Obsolete 2026-12-09:** the owner-workspace snapshot and its `own:` IDs are
> removed. `tools/own_target.py` prepares added Lua trainers only, with `--mod`
> (see *Added mods* under *Desktop: several mods on one game*). Admission,
> receipts, records and codes below still apply to them.

- **`tools/own_target.py`** (`src/trainerctl/own_project.py`) returns one JSON
  line `{plan, project, target}`:
  - `plan` is `build_own_plan`: the Steam store identity and version source,
    with loader `own` and no supported list.
  - `project` is the owner workspace bound to the catalog title, through the
    same title binding the library uses: `controls.json`, Lua (`null` while the
    entry point is the untouched starter, CRLF re-saves included) and the
    `locations.json` text. It includes catalog `own:` IDs computed exactly as
    the library computes them.
  - `target` is `discover_target`, which for an own plan observes the build
    instead of requiring a listed one. Trainerlib plans keep their list check.
- **`desktop/own-runtime.cjs`** admits that snapshot. It is separate from
  trainerlib admission and never loosens it:
  - It checks the same per-process journal under `.workbench/native-sessions`.
    A dirty record → `PREVIOUS_SESSION_UNCERTAIN`; a record left by an
    in-process trainer → `GAME_RESTART_REQUIRED`.
  - It verifies `app/native/own/receipt.json`
    (`{schema:1, filename:"tweakloom-own-host.exe", adapter:"windows-owner-v1", sha256}`).
  - It writes its own record (`engine:"own"`, `targetResident:false`) before
    spawning a private verified copy of the host.
  - It maps host refusals to owner-facing codes (`OWN_LOCATIONS_INVALID`,
    `OWN_BUILD_UNLISTED`, `OWN_LOCATION_NOT_FOUND`, …), carrying only the
    owner's binding ID or the observed build as `error.detail`.
- **Controller start.** `start({titleId, variantId, engine:"own"})` selects
  this engine. Without `engine`, the trainerlib engine runs unchanged. One
  session at a time still holds.
- **Statuses.** Own controls add `changed` and `unresolved` with provenance
  `memory-read`.
- **Codes.** `UNRESOLVED` is a soft refusal. A Lua failure restores and reports
  `SCRIPT_FAILED` without fencing the game.
- **IPC and shortcuts.** IPC accepts the optional `engine` and `own:` control
  IDs. Shortcuts accept an own plan's `own:` IDs. Auto-repeat is button-only,
  and own controls have no buttons.

### Library page (phase 3b)

> **Obsolete 2026-12-09:** Start your mod and the owner's own rows are removed.
> Each added Lua trainer has its own **Start** on its card in the game page's
> Trainers section; statuses, keys and the overlay work as described here.

- **Starting.** A game with your own controls shows **Start your mod** next to
  Start trainer, with the line "Your mod runs only on this PC. Use it offline
  or in private sessions." One engine runs at a time.
- **Live values.** Your rows bind to the running own session; third-party rows
  bind to their store's trainer. A row whose engine is not the one running says
  "Needs trainer" or "Needs your mod".
- **Statuses.** Values read from memory (`memory-read`) display like
  engine-reported ones. `changed` is shown as "Changed by the game", and
  `unresolved` as "Not in game" / "Not in game memory now".
- **Refusals.** Fixed text that names only the binding or the observed build,
  e.g. "Your locations have no entry for this game build (555). Add one in
  locations.json."
- **Keys and overlay.** Own toggles take key-scheme defaults like third-party
  ones (`key-scheme.cjs` and its library mirror stay identical). Own controls
  have no trainer group, so they are numbered on their own, as the own plan
  the native side receives. The overlay and shortcuts treat `memory-read`
  values as confirmed.

## Evidence

- `apps/trainer-host/tests/owner_host_process.rs` (`owned-fixture`, Windows)
  drives the real host binary against the owned memory fixture:
  - module statics;
  - a game-changed value left by policy;
  - wrong-instance and mode refusal;
  - binding-named location errors;
  - `f32` exactness;
  - EOF and broken-caller restoration;
  - Lua failure;
  - a two-link pointer chain that is absent, created, replaced and dropped;
  - a pattern-found patch in read-only image memory with its protection put
    back;
  - ambiguous, missing and mismatched patterns.
- `tests/broker_unresolved.rs` covers non-poisoning `Unresolved`, partial
  start, commit-time absence, cleanup and observation.
- `src/locations.rs` unit tests cover the file format.
- `apps/workbench/tests/own-session.test.cjs` covers the adapter. It has an
  optional real-host case.

No game was attached.

### Hold ("freeze", phase 4)

A held control is applied again on its own interval. A reader thread hands
frames to the thread that owns Lua and the broker, which runs due holds while
it waits.

- **Each tick.** Every tick is the normal prepare → Lua → compare-and-swap
  round trip, journaled like any set. When memory already holds the value,
  nothing is written.
- **Ending holds.** A fault, a Lua failure or `restore` ends every hold.
- **Restore.** `restore` first applies each held value once more. A value the
  game moved between ticks is then ours again, and the journal puts the
  original back (`clean`), as for any other write.
- **Desktop.** `setValue({controlId, value, hold:true|false})` (own engine
  only) maps to `hold` / `release`. Own controls report `held` in snapshots.
  While ready, `own-session.cjs` refreshes once a second (bounded, read-only),
  so held and game-changed values stay current.

## Several mods on one process (multi-mod phase B)

One host can run several Lua mods against one held process. Each mod has its
own Lua engine, its own broker journal and its own holds, so stopping one mod
undoes only that mod's changes while the others keep running.

**Wire (additive; `init` keeps its single-mod meaning as the mod `main`):**

- `attach {target}` → `{status: "attached", authority, identity}`: opens and
  proves the instance once, with no location yet. It comes first, instead of
  `init`.
- `load {mod, program, locations}` → `{status: "ready", mod, build_key,
  unlocated}`. `mod` is lowercase words joined by hyphens (at most 48 bytes);
  at most 32 mods per host. A refused load is soft and changes nothing
  (`invalid_mod`, `too_many_mods`, `invalid_state` for a mod that is still
  running, and the usual program and location codes). A restored mod can be
  loaded again under its name.
- `start`, `set`, `hold`, `release`, `observe` take an optional `mod`
  (default `main`); an unknown one is `unknown_mod`. `set` and `hold` take
  an optional `share: true`.
- `restore {mod}` restores that mod only; `restore` without `mod` restores
  every mod, last loaded first, and adds `mods: [...]` per mod (with one mod
  the reply is otherwise unchanged). `shutdown` succeeds once every mod has
  settled. EOF restores every mod.

**Two mods writing the same memory (the claims ledger, `src/claims.rs`):**

- **Asked first.** A `set` or `hold` whose write lands where another mod's
  change is in effect is refused, before anything is written, with
  `{code: "claimed", binding, holder: {mod, binding, control_id}}`. The
  owner decides: turn the other off first, or resend with `share: true`
  ("run both anyway"). A `start` never refuses on a claim; its reply lists
  `shared: [{binding, holder}]`.
- **In effect** means: walking that memory's stack from the most recent write
  down, the first mod whose memory no longer equals its journaled original.
  A mod that has put its original back (a toggle turned off) holds nothing.
- **Exact undo where ranges are identical** (same address, width and location
  kind). Each identical range keeps a stack of writers.
  - Stopping the top mod restores normally: its original is the value of the
    mod below.
  - Stopping a lower mod writes nothing: the mod directly above inherits its
    original, so whoever restores last puts back the true original. Any stop
    order ends at the original.
  - A lower mod writing again (with `share`) moves to the top.
  - Holds: only the write in effect ticks. A covered hold reports
    `last: "paused"` and resumes once the covering mod stops.
- **Partial overlaps** (different width or offset) are asked first the same
  way but are not stacked. Undo is compare-and-swap per mod, so a value that
  cannot be put back is reported `left` — restart the game to fully undo.
- `observe` names the `holder` on any binding another mod's write covers.
- Other engines (third-party trainers, Cheat Engine scripts) stay outside the
  ledger: compare-and-swap never overwrites their values, and anything left
  is reported.

**Evidence.** `tests/owner_host_process.rs` adds eight multi-mod cases
against the owned fixture: two mods restoring independently and reloading;
the asked-first refusal and exact undo in both stop orders; a covered mod
moving on top; turning the other off first; a covered hold pausing and
resuming; a partial overlap reported `left`; EOF restoring every mod; and
name, state and build checks. `src/claims.rs` unit tests cover the ledger.
No game was attached.

### Desktop: several mods on one game (multi-mod phase B)

- **Cleanup records** (`desktop/process-fence.cjs`). Each engine session writes its own record,
  `.workbench/native-sessions/process-<pid>-<creationTime>/<sessionId>.json` (schema 2). Running
  sessions never fence each other. An earlier session that is not running and did not confirm cleanup
  fences the process (`PREVIOUS_SESSION_UNCERTAIN`). Only another in-game trainer is refused while an
  earlier one stays resident (`GAME_RESTART_REQUIRED`); own, external trainers and added mods are not.
  Records from earlier versions are read and never rewritten.
- **Group controller** (`desktop/trainer-group.cjs`). One game at a time, any number of mods, one lane
  (single-session controller) per mod. `store-trainer` names the library lane, and added trainers
  normally use their folder name. A legacy added `store-trainer` folder uses `added:store-trainer`
  as its runtime lane and keeps its folder and control IDs. New imports reserve `store-trainer`.
  The snapshot keeps every single-session field and adds `mods[]` and `modId` per control. Requests
  route by control ID. `stop()` stops every mod, `stop({modId})` one mod.
- **Shared own host** (`desktop/own-session.cjs` `createOwnHost`, pooled in `own-runtime.cjs`). Every
  own mod on one game process joins one host (`attach`, then `load` per mod). `IN_USE` (host
  `claimed`) carries the holder's mod and control ID; the renderer resends with `share: true`.
- **Added mods** are prepared from `Trainers/<title>/<mod>/` (`Mods/` before 2026-12-09) only after `mod_store.runnable` confirms the
  files match `mod.json` and the owner acknowledged running them, and every byte read is hashed again
  (`MOD_CHANGED`). Lua mods take the own engine (`tools/own_target.py --mod`), trainer packages the
  trainerlib engine (`tools/trainer_target.py --mod`, no catalog index; an absent build list means
  any build). Their controls use `mod:` keys and the mod's name as category. They are third-party and
  never release-eligible.


## Code-first Lua mods (multi-mod E5/D)

A mod may declare its controls and memory locations in its own Lua file instead of
`controls.json` and `locations.json`. A file is code-first when it calls `tweakloom.mod` and the
folder has no `controls.json`; otherwise the hand-written files are used exactly as before.

```lua
local mod = tweakloom.mod { name = "Field Kit", game = "example-game" }
mod.location("gold", { build = "555", type = "i32", module = "Game.exe", offset = 0x10 })
mod.number("gold", { label = "Gold", min = 0, max = 9999, step = 1 })
mod.toggle("god-mode", { label = "God mode", bindings = { "god" } })
mod.location("god", { build = "555", type = "bool", module = "Game.exe", offset = 0x20 })
return mod.program()
```

- **API** (`src/declare.rs`). `mod.toggle`, `mod.number`, `mod.slider`, `mod.select`
  (`options = { { value, label } }`, default the first) and `mod.text` (`max_length`, default 256)
  declare a control with `label`, `description` and optional `required_benefits`. Its `bindings`
  default to its own ID; `bindings = {}` declares none yet. A binding takes the value of the first
  control that lists it, unless `mod.binding(id, { kind = ..., ... })` declares its own value (or a
  binding no control lists); declared bindings come first, in order. `mod.location` declares a value
  location and `mod.patch` a byte patch, per build (any build key `locations.json` accepts, or
  `"any"`), with the same fields and limits as `locations.json` (`offset`/`pointers` are numbers
  here and become hex strings). Callbacks are
  defined on the mod (`function mod.on_set(id, value) ... end`, `mod.on_start`, `mod.on_stop`), and
  `return mod.program()` hands them to the engine. A mod without `on_set` gets the default, which
  writes each control's value to every binding it lists.
- **Describe.** `tweakloom-own-host --describe` reads the file (at most 64 KiB) on stdin, runs it once
  in the engine sandbox (same instruction and memory budget, no I/O) with no game attached and no
  write path, and prints one JSON line: `{ok:true, name, game, document, locations, lines}` or
  `{ok:false, problems:[{line, code, message}]}`. `line` is the line of the declaration or error
  (`null` when unknown). Codes: `source_invalid`, `script_failed`, `budget_exceeded`,
  `mod_missing`, `mod_duplicate`, `mod_invalid`, `control_invalid`, `control_duplicate`,
  `binding_invalid`, `binding_duplicate`,
  `controls_missing`, `controls_invalid`, `location_invalid`, `location_duplicate`,
  `program_missing`, `sandbox_failed`. Every problem is reported, not only the first.
- **Running.** The engine installs the same API, so the file runs unchanged: declarations are
  recorded and ignored, and `mod.program()` returns the callbacks. Wire, ledger and restore rules
  are those of hand-written mods.
- **Platform side** (`src/trainerctl/lua_describe.py`). The shipped host is checked against its
  receipt and run from a private copy (`.workbench/describe/<uuid>.exe`, removed afterwards, no
  window, 10 s timeout). The reply is checked again with the same rules as hand-written files
  (`authoring.parse_controls`, `parse_locations`). `added_project` uses it for added Lua trainers
  (a single `mod.lua` needs no manifest).
- **Locations in one place.** The Lua or `locations.json`, never both (`LOCATIONS_TWICE`).
- **Errors.** `tools/own_target.py` reports `error.code = LUA_PROBLEMS` with `error.problems`
  (`[{line, code, message}]`, at most 64, messages at most 200 characters) and does not look for the
  game while the Lua has problems. A ready project carries `codeFirst: true` and `lines`
  (control ID → declaring line). The desktop maps `LUA_PROBLEMS` to `OWN_LUA_PROBLEMS` and
  `LOCATIONS_TWICE` to `OWN_LOCATIONS_TWICE`.
- **Live update** (`desktop/lua-watch.cjs`). The main process watches the folders of the mods on the
  open game page and reports `{titleId, modId}` once per burst of saves (300 ms) to a mod's `*.lua`,
  `controls.json`, `locations.json` or `manifest.toml`; editors' temporary files are ignored. The
  caller describes the mod again. A running mod keeps the version it started with until the owner
  restarts it. At most 40 folders are watched; the renderer never names a folder.

**Evidence.** `tests/declare.rs` (describe output and lines, the engine running a code-first file
with the default and a custom `on_set`, syntax and runtime error lines, declaration problems,
sandbox limits, plain programs unchanged, the `--describe` process), the code-first cases in
`tests/test_own_target.py` (with an env-gated case against the built host), and
`apps/workbench/tests/lua-watch.test.cjs`. No game was attached.

### Moving a form-made project to code-first (multi-mod phase F)

> **Obsolete 2026-12-09:** this migration worked only on the owner's `Labs/` projects and was
> removed with them (`tools/migrate_lua.py`, `src/trainerctl/lua_migrate.py`,
> `desktop/lua-migrate.cjs` and its IPC), as was owner title editing (`lua_mod_name.py`).
> Added trainers in the older project layout keep running as they are. The host's `--migrate`
> mode (`src/migrate.rs`) has no caller in the app. Kept below as history.

Before the authoring forms are retired, `python tools/migrate_lua.py --game <id>` (or `--title`,
`--all`) moves an owner project's `controls.json` and `locations.json` into its Lua file
(`src/trainerctl/lua_migrate.py`).

- **Generation** (`src/migrate.rs`, `tweakloom-own-host --migrate`). One JSON frame on stdin
  (`{document, locations, source, name, game}`) and one line out: `{ok:true, lua, controls,
  bindings, locations}` or `{ok:false, problems}`. Every control, binding (`mod.binding` only when
  the form's bindings differ from what the controls imply), benefit and location becomes a
  declaration; the owner's program follows unchanged. A project without its own program (the
  starter, or no file) gets `return mod.program()`, whose default `on_set` does what the desktop's
  generated program did.
- **Lossless or nothing.** The file is accepted only when `describe` of it returns exactly the
  original controls document and the same locations (offsets and pointers compared as numbers, an
  absent or `null` offset or pattern alike, so `"0x0010"` and `0x10` are one location). The host
  checks this, and `lua_migrate.plan` checks it again with `authoring.parse_controls` and
  `parse_locations`. Anything else (a location a declaration cannot hold, a Lua file that already
  calls `tweakloom.mod`, a result over 64 KiB) is refused with its problem. A `locations.json`
  with no builds yet is left in place.
- **Dry run by default.** Without `--apply` the tool prints the new file and what would change.
  `--apply` re-checks the original hashes, copies every file it replaces or removes to
  `.workbench/lua-migrations/<game>/<stamp>/files/` with `migration.json` (hashes), writes the Lua
  file, then removes `controls.json` and `locations.json`. `--restore <backup>` puts the originals
  back, refusing when the Lua file was edited since (unless `--force`).
- **Own projects only.** The project comes from the registry (`Labs/`). A folder with a
  third-party `mod.json` is refused unread, and added mods are never migrated.
- **Overlaps** (`mod_overlaps.py`) read a code-first project through `describe` and give the same
  targets as its form-made twin.
- **Desktop** (`desktop/lua-migrate.cjs`, `createLuaMigration({root, runTool})`). `preview(titleId)`
  returns the new file and what changes, `apply(titleId)` returns `{backupId}` (the backup folder's
  `<stamp>-<8 hex>` name only), and `restore(titleId, backupId, {force})` runs
  `--title <id> --undo <backupId>`. The renderer never sends or sees a path. Failures are fixed
  `MIGRATE_*` / `OWN_HOST_*` codes, with checked problem lines for `MIGRATE_NOT_LOSSLESS`.
- **New games** start code-first: `lua_describe.starter_lua(game_id, name)` declares the same
  single unbound example toggle the form-era starter had, with the default program.
- **The title lives in the file.** A code-first mod's title is `tweakloom.mod { name = "..." }`,
  and renaming it edits only that (`src/trainerctl/lua_mod_name.py`). `set_mod_name(source, name)`
  replaces just the name's string literal (keeping its quote style), or adds `name = "..."` as
  the declaration's first field. Every other byte stays as it was: comments, other strings, and
  CRLF or LF line endings. It refuses a declaration it cannot edit with certainty:
  `NAME_NOT_EDITABLE` for a computed name, a `["key"]` field, a table passed as a variable, or
  more than one `tweakloom.mod`; `NOT_CODE_FIRST` when the only `tweakloom.mod` is in a comment
  or string. Titles follow the host rule: 1–80 characters, trimmed, no control characters
  (`NAME_INVALID`). `rename(path, name, expected=, run=)` writes the change. The file must still
  be at `expected` (SHA-256 of its bytes), or the call fails with `CHANGED`. The host must
  describe the result with the new title and the same document, locations and game, or the call
  fails with `NOT_LOSSLESS`. The file's revision is checked once more right before the atomic
  replace, so an edit made in an editor meanwhile is never overwritten.

**Evidence.** `tests/migrate.rs` (round trips for every value kind, benefits, bound and unbound
bindings, every location shape and hex spelling, build keys with text; the engine running a
migrated file with the default and with the owner's program; refusals; the `--migrate` process),
`tests/test_lua_migrate.py` (dry run, backup, apply, restore, changed files, third-party refusal,
and an env-gated end-to-end round trip through the built host, including a fresh starter project),
`tests/test_mod_overlaps.py` and `tests/test_lua_mod_name.py` (title edits that keep every other
byte, including comments, odd quoting, long strings and CRLF; refusals; changed-meanwhile files;
and an env-gated check through the built host). No game was attached.
