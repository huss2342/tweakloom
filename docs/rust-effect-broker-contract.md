# Rust effect broker contract — revision 1

Status: implementation contract, 2026-10-15. This private library boundary does
not enable customer execution, prove entitlements, or provide a game adapter.
Lua proposes typed binding values; Rust owns target writes and restoration.

## Scope and trust

`apps/trainer-host/src/broker.rs` consumes the existing validated `Program`,
`Action`, `Scalar` and `Effect` types. No pointers, process selection, file paths,
network, arbitrary memory access or Lua callbacks are exposed by this API.
The trusted native coordinator supplies identity and authority; neither comes
from Lua. A cooperative owned fictional process is the integration fixture.

`TargetIdentity` has public fields `process_id: u32` (nonzero),
`instance_id: String` (64 lowercase hex), `game_id: String` (existing game-ID
grammar `[a-z][a-z0-9-]{1,62}`), `game_build: String` (1–128 Unicode characters,
trimmed, no control characters), `mode: String` and `adapter_id: String`
(existing canonical IDs, 1–64 bytes). All values must match the selected target.

`SessionContext` has public `game_id`, `game_build`, `permitted_modes: Vec<String>`
(1–16 unique canonical IDs), `subject_id: String` (32 lowercase hex), and
`deployment_id: String` (64 lowercase hex). Expected target game/build and mode
must match this context. The release is bound to `Program.release_id`.

`AuthoritySnapshot` has public `release_id`, `subject_id`, `deployment_id`,
`revision: u64`, `grants: Vec<String>`, `issued_at: Instant`,
`valid_until: Instant`. It is a caller assertion, not a token verifier. IDs must
match the fixed session; revision is positive; grants are unique canonical IDs,
at most 128. `issued_at <= now < valid_until` and validity is at most 60 seconds.
Revisions cannot decrease. The same revision cannot change sorted grants;
renewing its deadline is allowed. Record accepted revisions before target I/O.
Live runtime lease issuance, refresh and revocation remain separate work.

## Trusted adapter API

```rust
pub trait Target {
    fn state(&mut self, expected: &TargetIdentity) -> Result<TargetState, TargetError>;
    fn read(&mut self, expected: &TargetIdentity, binding: &str) -> Result<Scalar, TargetError>;
    fn compare_exchange(&mut self, expected: &TargetIdentity, binding: &str,
        old: &Scalar, new: &Scalar) -> Result<Exchange, TargetError>;
}
```

`TargetState` is `Bound | Retired | Changed`; `TargetError` is opaque
`Unavailable`; `Exchange` is `Applied | Conflict`. Conflict guarantees no write.
An error may have written. Every read and compare-exchange must check the held
instance, build, permitted mode and adapter identity within that operation.
Retired requires positive proof that the original held instance exited;
unavailable I/O or a reused PID is insufficient. Future OS adapters must prove
these requirements. Number comparisons use exact `f64::to_bits()` identity,
including signed zero; bool/string comparisons are exact.

## Broker API and lifecycle

`Broker::new(program: Program, context: SessionContext, identity: TargetIdentity,
target: T) -> Result<Broker<T>, BrokerError>` validates all fixed metadata.
Construction performs no target I/O; first prepare verifies the held instance.
`prepare(&mut self, action: Action, authority: &AuthoritySnapshot)
-> Result<PreparedAction, BrokerError>` returns an opaque non-clone ticket.
Its `action() -> &Action`, `snapshot() -> &[BindingValue]` and
`grants() -> &[String]` getters supply inputs to the independent Lua `Engine`.
It carries a private owner identity and increasing serial. One ticket may be
pending; `cancel_pending()` invalidates it without I/O.

Start is permitted once; Set requires a successful start and all benefits of
that control, valid value and exact control binding subset. Start uses bindings
of all currently accessible controls. Snapshot reads are sorted and validated
against declared binding types. Stop is rejected: independent `close()` owns
restoration. A preflight invalid action/access denial does not poison the broker;
identity, target, or authority failure does. Ready/Started may prepare; a fault
or cleanup permanently disables new proposals and writes.

`commit(&mut self, ticket: PreparedAction, effects: Vec<Effect>,
authority: &AuthoritySnapshot) -> Result<(), BrokerError>` consumes the exact
owner/serial ticket. A foreign or stale ticket must not clear a valid pending
ticket. Preflight validates the entire effect list (at most 64, serialized at
most 24 KiB), unique binding IDs, exact action capability subset and value types
before any write. Recheck current authority and target before each write; use
compare-exchange against the ticket snapshot, never a blind overwrite.
Recompute the action's capabilities under commit's current grants. A Set that
lost any required benefit is denied; each Start effect must also belong to the
currently accessible union. A higher revision cannot reuse removed benefits
from the prepared ticket. Effects outside the original ticket are InvalidEffects;
loss of current capability is AccessDenied.
Recheck time after adapter state/read calls and immediately before CAS, and
before handing out a prepared ticket. Adapters must bound each operation;
synchronous code cannot revoke a CAS that is already executing atomically.
An empty successful start still transitions to Started. Commit failure after
accepting the ticket faults the broker. Batches are not atomic across bindings.

Before each attempted write, journal the original baseline and possible owned
values. Keep the first baseline across subsequent changes. An ambiguous adapter
error retains the previous owned value and attempted new value; a conflict
cannot create ownership. Never lose records for earlier writes or partial
batches. At most the validated document's 128 bindings can be journaled.
Successful CAS replaces the owned candidates with only its new value. Conflict
retains prior ownership without the attempted value; ambiguity retains prior
ownership plus the attempted value and immediately faults (at most two values).
Earlier successful values are not ownership evidence after a later success.

`BrokerError` has fixed variants `InvalidContext | InvalidState | InvalidAction |
AccessDenied | InvalidAuthority | TargetUnavailable | InvalidEffects | Conflict`.
Display exposes only fixed snake-case codes. Debug for identity, authority,
context, ticket and broker is redacted; no source, values or subject IDs.

## Independent cleanup

`ExecutionFence`, `Broker::with_fence` and `close_until(Instant)` bound execution. The
monotonic fence is checked around execution adapter I/O and immediately before
CAS. In-flight writes settle into the same journal before revocation prevents
later execution. Restoration ignores the fence. `close()` uses one three-second
dispatch budget; `close_until` accepts an absolute deadline checked before each
new cleanup adapter call. Expiry retains unfinished obligations for retry. This
does not interrupt an in-flight bounded call or provide Target panic recovery.

`close(&mut self) -> CleanupReport` needs neither Lua nor authority and invalidates
pending work immediately. The public report has `status: CleanupStatus`,
`remaining: usize`, `restored: usize`, `conflicts: usize` for this call.
Statuses are `Restored | TargetRetired | Incomplete`.
Restored counts resolved binding obligations, including already-original values;
conflicts counts external values and CAS Conflict. I/O/Changed remain unresolved
without inflating the conflicts count.

Process the journal in reverse first-write order. Never write through Changed
or unavailable identity. Positive Retired proof clears obligations. For Bound,
read the binding: an exact original value is already clean; an exact owned
candidate permits compare-exchange back to original followed by a confirming
read. External values/conflicts remain unresolved and are never overwritten.
This is value-based ownership: equal values cannot distinguish an external ABA
change (owned A, external B, external A) from an unchanged owned A. Strict writer
ownership therefore requires exclusive binding custody or adapter generation
receipts before customer integration. “External values” here means values that
differ from the baseline and current owned candidates; no ABA proof is claimed.
Continue cleanup of other bindings despite one failure. Uncertain writes and
post-read errors retain their record. Incomplete cleanup can be retried but
cannot reopen execution. Empty journal closes as Restored. No Drop I/O and no
claim of cleanup merely from dropping/terminating the Lua worker.

`windows-rpm-v1` (`apps/trainer-host/src/windows_target.rs`, Windows only) is the
first real OS adapter. It opens a PID, derives `instance_id` from that held
handle's creation time rather than accepting one, proves every binding address
sits inside a single committed writable region, and performs reads and exchanges
through `ReadProcessMemory`/`WriteProcessMemory` with the identity re-checked
inside each operation. It implements `Target` only: `durable()` keeps its `None`
default, so a value compare-and-swap is never offered as binding custody, and one
exchange is read-compare-write-verify because Windows has no atomic
cross-process compare. `Applied` therefore means "the value matched before the
write and ours survived after it", not "no third party wrote in between".
Evidence: `apps/trainer-host/tests/windows_target_process.rs`, which proves each
claim against a second process that reads its own memory.

The developer-local `runner` module (`apps/trainer-host/src/runner.rs`) is the
first caller of that adapter. It reads one private control file supplying what
`controls.json` deliberately omits: the session metadata a coordinator owns and
the binding -> address table RE produces. A file whose address table is not
exactly one entry per declared binding, whose mode is outside the permitted
list, or whose program fails its own validation is refused before `OpenProcess`.
`Plan::attach` then lets the adapter prove every address, `Run::apply` performs
one prepare/propose/commit round trip, and `Run::close` is the restoration — the
in-memory journal path alone, because this adapter offers no `DurableTarget`.
The authority is locally asserted inside the same bounds the hosted coordinator
must satisfy, so a run is developer evidence, not an execution ingress.
Evidence: `apps/trainer-host/tests/runner_process.rs`, which writes into a second
process and shows the journal putting the value back, including after a poisoned
script, an ungranted control and an out-of-region address.

## Absent locations and partial start

Revision 1 addition, 2026-11-30, for the owner-local host
([owner host contract](owner-host-contract.md)). Existing adapters never
return the new variant, so customer, durable and fixture behaviour is
unchanged.

`TargetError::Unresolved` is positive proof of two things: the adapter
confirmed the held instance, and it attempted no write. The binding's location
is absent right now (a null or unreadable pointer link, an uncommitted page,
or bytes that are not the binding's shape). Only adapters that can prove both
halves may return it. Every other failure stays `Unavailable`.
`BrokerError::Unresolved` (`unresolved`) is its broker form.

- **Prepare.** A snapshot read that returns `Unresolved` never faults the
  broker. A Set is refused with `Unresolved`, and no ticket or state change
  results. A Start is refused the same way unless `enable_partial_start()`
  was called before the first prepare (never with durable custody). With
  partial start, the read continues, and the ticket's `unavailable()` lists
  the absent bindings. The snapshot keeps exactly the bindings of accessible
  controls none of whose bindings is absent. A binding shared with a fully
  resolved control stays in. `Engine::execute_start_available` computes the
  same set and rejects any other snapshot. `on_start` cannot propose an effect
  outside it, and commit rejects one as `InvalidEffects`.
- **Commit.** A compare-exchange that returns `Unresolved` creates no
  ownership (like Conflict). It returns `Unresolved` and leaves the broker
  Started: every earlier write of the batch is journaled. Any other commit
  failure still faults.
- **Close.** Close never writes through an absent location. Its obligation
  stays journaled, so cleanup reports `Incomplete` without counting it as a
  conflict.

`enable_retryable_conflicts()` (owner sessions only, before the first prepare,
never with durable custody) lets a commit that returned `Conflict` leave the
broker Started instead of Faulted. Conflict already proves no write for that
binding and keeps earlier batch writes journaled, so the caller may prepare
again. The owner host uses it to hold a value the game writes too. The
default, and every customer path, still faults on Conflict.

`observe()` is read-only. It reads every declared binding and returns its
`Reading` (`Value`, `Unresolved` or `Unavailable`). It relates each value to
the journal as an `Origin`: `Untouched`, `Original`, `Owned`, `External`, or
`Unknown` when there was no value. It marks whether an obligation remains.
It writes nothing, uses no authority, changes no lifecycle and never faults.
A durable session reports nothing here.

The owner adapter `windows-owner-v1` (`src/owner_target.rs`) is the first
adapter to return `Unresolved`. It keeps `windows-rpm-v1`'s handle-derived
identity, per-operation identity proof and `durable() == None`. Evidence:
`tests/broker_unresolved.rs` and `tests/owner_host_process.rs`.

## Verification and ownership

Manager owns this contract, Cargo/lib wiring, CI and reports. Core worker owns
`src/broker.rs` and `tests/broker.rs`. Process worker owns
`tests/fixtures/owned-target.rs` and `tests/broker_process.rs`. Reviewer is read
only. Preserve other edits; no recursive delegation or game workspace access.

Meaningful tests must show denied/malformed proposals cannot write, stale
snapshots cannot clobber external changes, ambiguous/partial writes remain
recoverable, cleanup survives Lua failure and lost authority, wrong target or
external conflicts preserve uncertainty, and confirmed retirement closes it.
The owned process binary and process integration test require the explicit
`owned-fixture` Cargo feature; ordinary release builds do not build that binary.
This uses Cargo's documented [target feature and integration-binary contracts](https://doc.rust-lang.org/cargo/reference/cargo-targets.html).
