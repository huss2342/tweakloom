# Tweakloom trainerlib service host

Source-owned Windows guardian and worker for the statically observed Tophat
bootstrap boundary. Default external mode loads a hash-pinned service in the
worker and starts its known `StartTophatServiceThread` entry. Optional external
target access queries identity/liveness only. Explicit `--in-process` mode loads
the source-owned bootstrap into the held target and starts that same service
entry there. Neither mode calls trainer `Initialize`, engine `Run`, guessed
shutdown exports, or remote FreeLibrary.

This is a local native hosting primitive. A `started` status proves thread
creation, not a Tophat connection, trainer readiness, applied effects, or restored
game state. Guardian owns the worker's kill-on-close Job. Parent controls guardian
deadlines and runs protocol stop/unload/disconnect before closing stdin. Forced
or ordinary process exit is not restoration evidence.

## Build and fixture gates

Use the existing Visual Studio 2022 Community MSVC 14.37 toolchain; no download
or global configuration change is performed. The build script pins vcvars 14.37
and supports `-Architecture x64`, `x86`, or `all` (default). Output stays under
Git-ignored `.workbench/native-adapter-2026-11-17/trainerlib-host-internal/`;
`-OutputRoot` can name an explicit package staging root. Earlier worker-only
guardian-only and pin-only artifacts remain in their original directories. Source uses C++17,
`/W4 /WX /O2 /MT /guard:cf`, ASLR and NX.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File apps/trainerlib-host/build.ps1 -Fixtures
python apps/trainerlib-host/tests/test_host.py
python apps/trainerlib-host/tests/test_host.py --architecture x86
```

Each architecture produces `tweakloom-trainerlib-host-{arch}.exe`,
`tweakloom-trainerlib-bootstrap-{arch}.dll`, and
schema-2 `receipt.json` binding binary/source hashes, ABI and custody limits.
Production target-capable receipts explicitly emit
`target_identity.held_handle: true`. The additive `in_process` object binds the
exact source-owned bootstrap filename, SHA256, byte count, fixed export/ABI and
target-residency/custody limits. Earlier target/receipt builds remain frozen.
`-Fixtures` also compiles authored DLLs and test launchers. Package only the host
EXE, exact architecture bootstrap DLL and receipt; use a fresh staging directory
without `-Fixtures` for delivery.
Tests never select installed service,
plug-in, trainer or game files. Fixture `DllMain` and bootstrap markers prove
that malformed configuration, unsafe paths, wrong hashes and wrong machine
reject before target code runs. Positive gates load the actual fixture DLL and
invoke its actual thread entry point.

## Explicit in-process mode

```text
tweakloom-trainerlib-host-x64.exe --guardian --service E:\engine\tophat_service_x64.dll --sha256 <hex> --in-process --bootstrap E:\session\tweakloom-trainerlib-bootstrap-x64.dll --bootstrap-sha256 <hex> --pin E:\engine\TrainerLib_x64.dll <hex> --pin E:\trainers\selected.dll <hex> --target <pid> <creation FILETIME>
```

Internal options must occur immediately after the service/hash pair. Pins follow;
one final `--target` is mandatory. Bootstrap basename is fixed by architecture,
ordinary paths remain bounded to fewer than 240 characters, and bootstrap size
is limited to 1 MiB. Parent selects the mode from trusted activation metadata;
there is no implicit internal/external fallback.

All service, bootstrap, dependency and trainer file/ancestor checks finish before
target execution. Internal process rights add CREATE_THREAD, DUP_HANDLE,
QUERY_INFORMATION, VM_OPERATION, VM_WRITE and VM_READ to the existing query and
synchronize rights. The same retained process handle is verified by creation
FILETIME and active nonsignaled state; target and host architectures must match.
No privilege changes or protected-process workaround is attempted.

Before any target modification the worker emits:

```json
{"status":"internal-pending","pid":123,"targetPid":456,"targetResident":true,"remoteArgumentsRetained":true}
```

Parent must durably fence that PID **and creation FILETIME** before dispatching
this mode; the record is conservative possible residency, not successful load.
The worker duplicates every verified artifact/ancestor handle and its named
incarnation fence into the target. These handles remain target-owned until game
exit, even after worker/guardian death. Repeated attempts are rejected by loaded
module checks, the surviving named fence and bootstrap's Interlocked guard.

The worker resolves local LoadLibraryW's actual containing KernelBase/Kernel32
image, verifies same system file identity and matching target PE headers/code
bytes, then uses target module base plus RVA. It never assumes shared ASLR bases
or reads an x64 HMODULE from DWORD GetExitCodeThread. After the exact loader
thread retires, the bootstrap's full-width module base comes from module/path
identity. Its one fixed export RVA is parsed from the pinned own PE, with bounds,
executable-section and forwarder checks. No remote shellcode or executable
anonymous allocation is used.

The fixed, pointer-free 17,020-byte block contains magic/schema/size, service
absolute path/SHA256, exact validated JSON length/bytes plus one NUL, and bootstrap
phase/error fields. The bootstrap rehashes the service, loads it with
DLL_LOAD_DIR|SYSTEM32 (without changing game-global search policy), verifies the
loaded file identity and fixed export owner, then creates its local service
thread. Only phase 3 plus successful wrapper-thread retirement permits the
existing `loaded`/`started` records; these still never mean trainer readiness.

Remote loader and bootstrap waits are each bounded to three seconds. A loader
pathname is freed only if no thread borrowed it or that exact loader thread has
retired. The remote config block is never freed after bootstrap dispatch, even
on startup failure or wrapper return: service code can retain its JSON pointer.
Target-owned handles, fence and bounded argument memory intentionally persist
until target exit. On post-dispatch failure, timeout, lost output or helper EOF,
parent must keep restart-required state until the original game incarnation
retires. No remote TerminateThread, FreeLibrary or guessed cleanup is used.

Guardian's Job contains only its injector worker. **It does not contain or retire
target-resident code.** The game is never assigned to that Job or terminated by
the host. EOF/stop closes the worker only; `hostRetired` cannot establish that
target code stopped, native restoration, or reinjection eligibility. Target code
also does not inherit guardian output/child-process limits.

## Parent CLI contract

```text
tweakloom-trainerlib-host-x64.exe --guardian --service E:\engine\tophat_service_x64.dll --sha256 <64 hex> --pin E:\engine\runtime.dll <64 hex> --pin E:\trainers\selected.dll <64 hex> --target <pid decimal> <creation FILETIME decimal>
```

Production integration always uses `--guardian`. Omitting it retains the direct
worker CLI for compatibility fixture gates only. These ordered options are the
complete interface. Optional repeated `--pin <absolute .dll path> <64 hex>`
triples follow the service/hash options. At most eight dependency/trainer pins
are allowed; each normalized path must be distinct, and service cannot repeat.
Pinned DLL basenames are unrestricted; source must still be an ordinary
same-architecture native PE DLL. Optional `--target` occurs once, after all pins.
No export name, function address, arbitrary command or child executable selector exists.
Service basename must be `tophat_service_x64.dll` for x64 host or
`tophat_service_x86.dll` for x86 host. Parent supplies independently trusted
path and hash; renderer-provided values are not admission authority.

Worker pins every declared dependency's file and ancestors, hashes it and
checks its PE machine/DLL flags **before loading the service**. Pin failures
use fixed `pin-path`, `pin-hash`, `pin-pe` stages without a path in output.
Validation does not load/execute pinned DLLs. The service's successful `loaded`
status implies all supplied pins were verified and remain held. Handles live
through worker detach/process termination. Guardian uses the same bounded CLI
parser and forwards every validated pin to its same-image worker. Path
separators/digest case may be normalized; configuration bytes are unchanged.
Parent must supply the complete admitted runtime/plug-in/trainer dependency set;
optional pins are a custody mechanism, not automatic dependency discovery.

`--target <pid> <creation-FILETIME>` binds an optional target identity before
service loading. Both arguments are canonical positive decimal integers without
signs, leading zeros, fractions or exponents: uint32 PID, uint64 creation
FILETIME. Preserve FILETIME as a string/BigInt through JavaScript; Number cannot
represent current FILETIME values exactly. Guardian forwards the exact integer
values to its worker. Worker opens only
`PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE`, verifies `GetProcessTimes`
creation equality, `GetExitCodeProcess == STILL_ACTIVE`, and an unsignaled
zero-time wait, then retains that same process handle through service detach.
Mismatched, retired or inaccessible targets reject before DllMain with bounded
`target-open`, `target-identity` or `target-state` stages. A retired process whose
exit code equals 259 still rejects. Target handle is never assigned to the
worker Job, written, injected or terminated. This binds the initial process
object; parent still monitors later target exit and owns protocol cleanup.

Stdin first line is UTF-8 JSON terminated by LF (CRLF also accepted). Maximum
line size is 16,384 bytes before LF, including a possible CR. Config without a
line terminator rejects on EOF. Raw NUL, malformed UTF-8/JSON, duplicate decoded
keys, unknown fields and nested values reject before loading. The validated
line is preserved byte-for-byte excluding LF/optional CR, followed by exactly
one NUL. Its storage lives until process exit, even if the entry thread returns.

| Key | Requirement |
| --- | --- |
| Port key (wire name fixed by the vendored service; `BOOTSTRAP_PORT_KEY` in `apps/workbench/desktop/tophat-protocol.cjs`) | Required integer, 1–65535; no sign, leading zero, fraction or exponent |
| `clientId` | Required nonempty string, at most 128 decoded UTF-8 bytes |
| `trainerSessionId`, `operationId` | Optional nonempty strings, at most 128 decoded UTF-8 bytes each |
| `traceparent`, `sessionTraceparent`, `tracestate` | Optional nonempty strings, at most 512 decoded UTF-8 bytes each |
| `dumpBaseDir` | Optional nonempty string, at most 2048 decoded UTF-8 bytes |

Control characters in strings, including escaped controls, reject. Unicode
escapes must contain valid surrogate pairs. Optional strings are bounded
carriers; this host does not interpret trace formats or create dump directories.
Parent chooses permitted dump destinations and session identities.

After protocol cleanup, parent closes stdin to begin bounded shutdown. A
`stop\n` line is forwarded unchanged for compatibility; EOF starts the guardian's
grace deadline. Other worker control lines reject and terminate. No native
cleanup export is called. Worker retains configuration and validation handles
through DLL detach; guardian kills its Job if the worker does not exit on time.

Host writes compact UTF-8 JSON lines to stdout, each below 256 bytes:

```json
{"status":"guarded","pid":1233,"workerPid":1234}
{"status":"loaded","pid":1234}
{"status":"started","pid":1234}
```

Failure writes `{"status":"start-failed","stage":"hash","win32":13,"pid":1234}`
and exits 1. Exit 0 means stdin stop/EOF was handled, not that effects were
restored. Stages are `arguments`, `path`, `config`, `hash`, `pe`, `search`, `load`,
`export`, `thread`, `control`, `pin-path`, `pin-hash`, `pin-pe`, `target-open`,
`target-identity`, `target-state`; guardian setup/transport failures use
`guardian-*` stages. Input rejection uses a fixed Win32 validation
error; OS operation failures report the available Win32 error. No paths or
configuration are logged. Native code loaded into the process can independently
write standard handles. Guardian bounds their combined lifetime output; parent
must validate its expected protocol/session as readiness authority.

## Guardian process custody

Guardian pins its own executable path, then creates only that exact image in
direct worker mode. It creates an unnamed non-inherited Job with
`KILL_ON_JOB_CLOSE` and active-process limit 1. Child is created suspended with
`PROCESS_CREATION_CHILD_PROCESS_RESTRICTED`; its inherited handle list contains
only three private stdin/stdout/stderr pipe ends. Job assignment and all pump
setup complete before resume. Any unsupported/failed setup aborts; no breakaway,
unsandboxed fallback or elevation exists. `DETACHED_PROCESS` avoids requiring a
console-host child under the child-creation restriction; stdio uses explicit
pipes. Guardian status confirms Job custody, not native readiness.

Only an explicit small Windows environment allowlist reaches the worker;
`SystemRoot`/`WINDIR` derive from the actual Windows directory. Account paths,
temporary paths, Program Files paths and processor metadata may pass through;
arbitrary environment variables/credentials and PATH do not. Parent should
still supply minimal environment values.

Input reader and child-input writer are separate pumps using stable heap-owned
storage, capped at 32 KiB over the guardian lifetime. Parent EOF can wake the
supervisor even if a child write is blocked. Child stdout/stderr have separate
pumps and a **combined lifetime output cap of 64 KiB**, including guardian
records. Overflow terminates only the owned Job. No bytes are fed back from
output into stdin, and guardian never parses/rewrites the bootstrap line.

On EOF: 2,000 ms normal-exit grace, then exact Job termination if needed,
2,000 ms retirement wait and up to 500 ms output drain. Failure-record writes
receive at most 100 ms. Guardian never joins a blocked pump indefinitely;
buffers and contexts remain alive until process termination. Guardian final
termination closes its non-inherited Job without running DLL detach callbacks.
Guardian death therefore retires its worker; no game or foreign process joins
this Job. Parent still owns its outer startup/handshake deadline and can kill
guardian if it fails to start or answer. These limits establish process custody,
not game-effect restoration.

Fixture gates cover guardian kill, hung DLL attach/detach, denied authored child
creation, environment filtering, failed Job-constrained setup, input/output
overflow and blocked-output EOF cleanup. `guardian-proofs-{arch}.json` records
observed worker PIDs and signaled retained process handles after retirement.

## File identity and loading

- Accept only ordinary absolute drive paths below 240 UTF-16 code units. Reject
  UNC/device paths, alternate streams, dot/dot-dot components, DOS device names,
  trailing dot/space aliases and unexpected normalized names.
- Open every ancestor and the source without following reparse points. Reject
  symlinks/junctions/devices and a source with more than one hard link. Compare
  normalized handle paths to the supplied ordinary path.
- Retain all handles with `FILE_SHARE_READ` only, denying compatible write and
  delete handles throughout validation, loading and process lifetime. A source
  already held writable rejects. Hash and PE checks read the pinned source
  handle, preventing ordinary path substitution between validation and load.
- Reject source sizes outside 64 bytes–128 MiB; SHA-256 must match exactly. PE
  signature, architecture, optional-header magic and DLL characteristic must
  match host before `DllMain` can execute.
- Use `LoadLibraryExW` with only `LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR` and
  `LOAD_LIBRARY_SEARCH_SYSTEM32`, after setting process defaults to System32.
  No current-directory/PATH search, source copy, source ACL change or elevation.
  Parent admits its engine directory/dependency set and supplies hashes with
  `--pin`; undeclared dependencies are not covered by pin custody. Dependencies
  outside the service directory are held but not added to the DLL search path.

This protects against ordinary concurrent filesystem replacement. It does not
claim resistance to an administrator/kernel attacker or correctness of an
authorized DLL's implementation. Receipt hashes bind local build bytes; they
are not publisher signatures or customer entitlement checks.
