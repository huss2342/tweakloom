# Foreground-only trainer input helper

Source-owned Windows x64 shortcut relay. It never loads trainer/service/original
code, attaches a debugger, reads target memory, injects a DLL, changes privileges,
or suppresses a key. It uses a normal WH_KEYBOARD_LL callback in its own process
and **always calls CallNextHookEx**, including for ignored events.

## Build

Use the existing pinned MSVC 14.37 installation from the repository root:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File apps/trainer-input/build.ps1 -Fixtures
python apps/trainer-input/tests/test_input.py
```

For quiet decision and pipe checks without windows, hooks or keyboard input:

```powershell
powershell -NoProfile -File apps/trainer-input/build.ps1 -UnitsOnly
python apps/trainer-input/tests/test_input.py InputCoreTests
```

Default output is
`.workbench/native-adapter-2026-11-17/trainer-input-build/`. `-OutputRoot` selects
an absolute ordinary owned staging directory, rejects drive roots, reparse
ancestors and shell metacharacters, and preserves the default when omitted.
No installer, network, elevation or global toolchain change runs.

A fresh plain build compiles only `trainer-input-x64.exe` and writes its
`receipt.json` plus build intermediates. `-Fixtures` additionally builds owned
GUI/I/O fixtures and compiled assertions under `fixtures/`. `-UnitsOnly` builds
only those compiled unit/I/O assertions. Packaging must copy only the helper and
receipt; this project performs no packaging. The receipt records the executable
SHA-256 and exact source hashes. It is a local build receipt, not publication or
entitlement evidence.

## Frozen native CLI

```text
trainer-input-x64.exe --target <uint32-pid> --created <uint64-raw-FILETIME>
  [--bind <stable-control-id> <modifier-mask> <virtual-key>] ...
```

`created` must stay an exact decimal string or BigInt in a JavaScript caller;
Windows FILETIME does not fit safely in a JavaScript Number. Zero identities,
noncanonical/overflowing decimals, unknown arguments and extra selectors reject.
Maximum 128 total bindings. IDs use ASCII `[A-Za-z0-9:_-]`, length 1–160.
**Repeated IDs with distinct combos are supported**, so source default aliases
remain available. Every repeated combo rejects, whether IDs match or differ.

Modifier bits are Control=1, Alt=2, Shift=4, Super=8. Matching is exact: extra
modifiers cannot activate a bare binding. Main keys are A–Z, 0–9, Num0–Num9,
F1–F24, Backspace, Tab, Enter, Escape, Space, PageUp/PageDown, End/Home, arrows,
Insert/Delete. Modifier keys, OEM/media/power keys and unsupported VK values are
not bindable. Num bindings use their Windows VK_NUMPAD value; NumLock/layout can
change the virtual key reported by Windows.

Reserved chord policy rejects Alt+Tab/Escape/Space/F4, Ctrl+Escape (including
Ctrl+Shift+Escape), Ctrl+Alt+Delete, and Super combinations except F13–F24.
This policy avoids shell/window lifecycle shortcuts without swallowing them.
Default bare Num1–Num5 correspond to VK values 97–101 and mask 0.

Only private stdin/stdout pipes are accepted. Runtime never consults inherited
environment variables. Stdin accepts exact `stop\n` or EOF; any other command
rejects without echo. No key data, paths, text, scan codes, timestamps or user
input enter diagnostics. Stderr remains empty; failures use fixed exit codes.

Stdout JSONL contains only:

```json
{"status":"ready","pid":1234}
{"controlId":"ref:fixture:health","kind":"shortcut"}
```

`ready.pid` is the **admitted target PID**, not the helper PID. Ready is queued
only after target admission and successful hook installation; event handling
stays inactive until that ready record is actually written. The parent already
owns the helper PID through process creation. Trigger records carry only the
validated stable control ID and constant kind. There are no renderer/path/native
commands, capture mode, fake physical-event mode or original-code exports.

## Foreground and identity boundary

OpenProcess requests only QUERY_LIMITED_INFORMATION and SYNCHRONIZE. The helper
retains that original handle, verifies its creation FILETIME with GetProcessTimes,
and refuses an unavailable, retired or mismatched instance before hook readiness.
It never reopens by PID after admission. Exact target retirement stops it even
when no keyboard messages arrive, and a reused PID cannot replace the held birth.

The callback supplies its event through a lazy function: held-instance liveness,
exact creation time and foreground process PID are checked **before dereferencing
the keyboard event**. Other-app events are immediately forwarded without reading
their key/flags. Injected LLKHF_INJECTED events cannot trigger or rearm repeat
state. Only bound-key held bits are retained for debounce; no sequence/text/key
history exists. A real keyup rearms the binding. After focus loss the helper
resynchronizes only bound-key physical-down state after the target regains focus,
so a held key cannot activate merely by refocusing.

Foreground/identity are checked again before queuing a trigger and at the writer
dispatch boundary; queued triggers are dropped after focus loss. Windows focus
and IPC delivery are not an atomic transaction. The parent must still bind the
helper to the current native session and reject stale-session records before any
deferred engine action. Readiness is status, not a key trigger, and may be sent
while the target is in the background. Secure/elevated desktops are not bypassed.

## Bounded lifetime and cleanup

Hook callbacks publish precomputed control-ID records into a fixed 64-entry SPSC
queue and never perform pipe I/O. A separate writer owns stdout. Individual
records are at most 224 bytes; the lifetime reservation budget is 2 MiB including
queued records/readiness. Queue or byte-budget overflow terminates with exit 5.
Dropped records do not refund the lifetime budget. A partial/broken write stops
the helper; the parent must discard a trailing incomplete JSONL frame.

A separate reader detects parent EOF or stop while the message pump is idle.
The main wait and an independent monitor retain the exact target handle. Stop
unhooks first, cancels both synchronous I/O threads, and waits for actual thread
retirement. Slow stdout cannot prevent EOF/target-exit detection. A bounded
watchdog terminates only this helper if cleanup cannot retire; the parent owns
its outer Job/deadline. No game state requires restoration in this input helper.

| Exit | Meaning |
| --- | --- |
| 0 | Parent stop/EOF or normal quit |
| 2 | Invalid CLI, private-pipe transport or control command |
| 3 | Target unavailable/retired/creation mismatch at admission |
| 4 | Admitted target exited or identity became unavailable |
| 5 | Bounded output queue/lifetime budget exceeded |
| 6 | Stdout closed, failed or short write |
| 7 | Hook, thread or message runtime failure |
| 8 | Cleanup could not be confirmed within the internal bound |

## Verification scope

Compiled assertions exercise lazy gate ordering, injected events, exact modifiers,
real keyup/repeat/refocus behavior, aliases, unsafe/duplicate admission, JSON shape,
queue concurrency and budget boundaries. Real process tests use only the authored
GUI fixture and this helper: actual FILETIME admission, hook readiness, target exit,
EOF/stop, broken stdout, bounded output and observed pending pipe I/O cancellation.

The optional OS-dependent interactive check activates only the owned fixture via
normal SetForegroundWindow and sends ordinary SendInput events. Production still
ignores their injected flag. It records an explicit skip if Windows refuses focus;
it never clears LLKHF_INJECTED to fabricate a positive trigger. Successful physical
key delivery to the live hook remains separate manual evidence; compiled event
decisions are not represented as that physical proof. Current measured results
belong in `.workbench/native-adapter-2026-11-17/input-report.md`.
