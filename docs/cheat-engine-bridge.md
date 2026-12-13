# Cheat Engine table trainers (multi-mod C1)

Status: implemented and tested with fictional fixtures only. It has not yet been run with a real Cheat Engine or a
real game; the items marked *to verify* need an owner smoke test on the owner's own install.

## What it does

A Cheat Engine table (`.CT`) that the owner added under `Trainers/<title>/<mod>/` (`Mods/` before 2026-12-09) runs through the owner's own installed
Cheat Engine. Tweakloom shows the table's entries as controls on the game page.

Tweakloom never ships, downloads or modifies Cheat Engine. The table is third-party and unreviewed, and it is never
release-eligible. Use it only in single-player or consenting private sessions.

## Flow

1. **Prepare.** `tools/ce_target.py --mod` re-checks the table against `mod.json` and the owner's one-time consent
   (`mod_store.runnable`). It lists every labelled entry with its numeric ID, using the same `mod:` control IDs the
   page shows, with the trainer's name as category.
2. **Find Cheat Engine.** The owner's chosen path comes first, then read-only install hints (`installHints`: the
   `.CT` file association and the uninstall entries; the registry keys are *to verify*). Only an ordinary
   `cheatengine-x86_64*.exe` or `cheatengine-i386*.exe` main program is accepted; otherwise `CE_MISSING`.
3. **Fence.** The game process is fenced with a cleanup record (`engine: 'ce'`, `targetResident: 'unknown'`).
   Cheat Engine may load helpers into the game for some table features, so afterwards only another in-game DLL
   trainer must wait for a game restart.
4. **Private copy.** The exact recorded table bytes are copied to `.workbench/ce-sessions/<session>/table.CT`.
   Beside it goes `bridge.CT`: a table with no entries whose Lua script is `desktop/ce-bridge.lua` plus three
   one-time constants (pipe name, code, process ID).
5. **Start.** Cheat Engine is started on `bridge.CT`, visibly. It asks the owner whether to run the script;
   **Yes** is the consent. The script connects back over the local named pipe `\\.\pipe\tweakloom-ce-<uuid>` and
   presents the code. Tweakloom then asks it to open the chosen process and load the private table. Cheat Engine
   asks again about that table's own script, if it has one.
6. **Run.**
   - A script entry is a toggle: Cheat Engine runs its `[ENABLE]` / `[DISABLE]`.
   - A value entry is a number, or a toggle when it holds 0/1.
   - Freeze is Cheat Engine's own freeze, for value entries only.
   - Values shown are Cheat Engine's reports (`engine-reported`).
7. **Stop.** The bridge undoes only what it did, newest first: unfreeze; switch script entries off through their
   own `[DISABLE]` (never `disableWithoutExecute`); put values back only if memory still holds what it wrote,
   otherwise report `left`. Then it closes the Cheat Engine Tweakloom started.
   - An entry that will not switch off is `uncertain`. The session stays connected, so stop can be retried.
   - If Cheat Engine closes on its own, entries may stay on in the game (*to verify*), so the session becomes
     cleanup-required.

## Safety of the channel

- **Address.** Only a local named pipe; never a TCP port or host. `LOCAL_PIPE` is checked before listening.
- **Network clients are refused by Windows.**
  - A Node/libuv pipe server accepts a client arriving over the network: on 2026-12-01 a client through
    `\\127.0.0.1\pipe\…` (loopback SMB) connected to one. Node has no option to stop that.
  - So the pipe is held by the shipped Rust host in relay mode, `tweakloom-own-host --pipe-relay <name>`
    (`apps/trainer-host/src/pipe_relay.rs`). It is created with `PIPE_REJECT_REMOTE_CLIENTS`, as
    `FILE_FLAG_FIRST_PIPE_INSTANCE` with `MAX_INSTANCES = 1`. It only copies bytes between the one client and
    its stdin/stdout.
  - The desktop runs a private verified copy of that host (receipt and hash checked). The relay ends when the
    client leaves or the desktop closes its stdin, even before any client connected.
  - `tests/pipe_relay_process.rs` shows the loopback-network client is refused, a second client is refused, and
    a held name cannot be taken over.
  - `tests/test_offline.py` pins the relay flags and that `ce-bridge.cjs` uses no `node:net`.
- **The one-time code still guards the frames.** A local client must know the random pipe name and present the
  256-bit code in its first frame, or the channel closes. A stranger connecting first can only make the start
  fail.
- **Frames.** Length-prefixed and capped at 64 KiB; malformed or oversized frames end the channel.
- **The script.** It opens no files, starts no programs and connects only to its own pipe (`test_offline.py`
  checks this). It answers only fixed operations: attach, load, list, activate, deactivate, set, freeze, observe,
  restore, bye.

## Cheat Engine API used

Every call below is documented in `celua.txt`, both on master (`8576237`, 2023-11-29) and at tag `7.5`:

- `connectToPipe`, `createThread`, `synchronize`, `sleep`;
- `getAddressList` (`Count`, `getMemoryRecord`, `getMemoryRecordByID`);
- memory records: `ID`, `Description`, `VarType`, `Value`, `Active`, `Async`, `AsyncProcessing`,
  `IsGroupHeader`;
- `openProcess`, `getOpenedProcessID`, `getCEVersion`, `loadTable(file, merge)`, `closeCE`.

## To verify on the owner's own install (never in tests)

- Cheat Engine opening a `.CT` path given on its command line.
- The run-script prompts for the bootstrap table and for `loadTable`.
- The name `connectToPipe` expects: the bridge tries the bare name, then `\\.\pipe\` + name.
- The registry keys behind `installHints`.
- What happens to active entries when Cheat Engine exits.
- Entry IDs stay stable across loads. Entries created by a table's own Lua get IDs at run time, so they are not
  shown yet.

## Evidence (fixtures only)

| Suite | Covers | Result |
| --- | --- | --- |
| `apps/trainer-host/tests/ce_bridge_lua.rs` | The real `ce-bridge.lua` under Lua 5.4 with a stub Cheat Engine API and an in-memory pipe: framing, JSON, entries, exact undo, `left` and `uncertain` outcomes, refusals | 6/6 |
| `apps/workbench/tests/ce-session.test.cjs` | An in-memory relay and Cheat Engine (`ce-fakes.cjs`): one-time code, oversized frames, start/run/stop, the owner declining, Cheat Engine closing, retrying an uncertain undo, detection and install hints; plus one case through the real relay binary with a local pipe client (env-gated) | 11/11 |
| `apps/workbench/tests/ce-runtime.test.cjs` | Through the group controller: private table copy, verified relay copy, fence record, `CE_MISSING`, `CE_RELAY_UNAVAILABLE`, a changed table, store codes | 6/6 |
| `apps/trainer-host/tests/pipe_relay_process.rs` | The real relay: both directions, a loopback-network client refused, one client only, a held name not taken over, the desktop leaving | 4/4 |
| `tests/test_own_target.py` (CE tool) | Consent, IDs identical to the page's, changed table, format | 2/2 |
