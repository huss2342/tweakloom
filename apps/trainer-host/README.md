# Tweakloom local trainer host

`tweakloom-own-host.exe` runs Lua trainers from the local `Trainers/` store on Windows after the user approves the trainer's files. It uses the Windows process selected by the desktop app. The host validates trainer declarations and game build bindings, tracks writes, and reports cleanup when a trainer stops.

The executable also provides the local named pipe relay for the [Cheat Engine bridge](../../docs/cheat-engine-bridge.md). Cheat Engine runs from the user's installation. The [host contract](../../docs/owner-host-contract.md) describes Lua declarations, requests, and supported behavior.

## Build

Install the pinned [Rust toolchain](rust-toolchain.toml) and the Windows build tools listed in [Build from source](../../README.md#build-from-source). Run `build.cmd` from the repository root to prepare the full app. When the Rust toolchain is present, the build places `tweakloom-own-host.exe` and its hash receipt in `app/native/own/`.

To compile the executable for development, run this from the repository root:

```powershell
cargo +1.99.0 build --locked --release --manifest-path apps/trainer-host/Cargo.toml --bin tweakloom-own-host
```

The Cargo build on its own does not prepare the app or its receipt. The source distribution ships no host binaries or trainers. Keep dependency notices with any redistributed runtime.

## Fixture checks

From the repository root on Windows:

```powershell
cargo +1.99.0 test --locked --manifest-path apps/trainer-host/Cargo.toml --features owned-fixture --test owner_host_process --test ce_bridge_lua --test pipe_relay_process
```

The fixtures cover local process attachment, typed values, stopping and cleanup, the Lua bridge with a simulated Cheat Engine API, and the Windows pipe relay. The checks use processes and data defined by the tests. See the [test guide](../../docs/testing.md) for the desktop and library checks.
