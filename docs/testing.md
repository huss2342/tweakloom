# Check Tweakloom locally

Run checks from a source checkout with fictional fixtures. The tests do not need your downloaded library, personal trainers, Steam games, or Cheat Engine.

## Python library and maps

Use Python 3.11 or newer and the pinned Node.js 24.22.3. The browser cases use Chromium from Workbench's Playwright dependency. Install Chromium host dependencies with `npx --no-install playwright install --with-deps --only-shell chromium` on Linux.

```powershell
python -m pip install -e '.[dev]'
Set-Location apps/workbench
npm ci --ignore-scripts
npx --no-install playwright install --only-shell chromium
Set-Location ../..
python -m pytest tests/ -q -p no:cacheprovider
```

For isolated wheel verification, install `build`, run `python -m build --wheel`, then run `python tools/smoke_wheel.py dist`. Give the smoke script the exact wheel path if `dist/` contains several.

## Windows desktop

Use Windows x64, Node.js 24.22.3 and CPython 3.15 x64 with the GIL. Use a fresh fixture checkout for portable and packaged checks, which prepare generated files under `app/` and `.workbench/`.

```powershell
python -m pip install -e '.[dev]'
python -m pip install --only-binary=:all: --require-hashes -r tools/maintenance-requirements.txt
New-Item -ItemType Directory -Path app -Force
python tools/prepare_maintenance.py
Set-Location apps/workbench
npm ci
npx --no-install install-electron
npx --no-install playwright install chromium
npm test
npm run test:portable
npm run test:ui
npm audit
```

The portable tests exercise relocated Windows launch entries with an empty `PATH`. The desktop tests cover the local library, trainer store, controls, overlay and offline behavior. See the [desktop guide](../apps/workbench/README.md) for packaging and smoke commands.

## Lua host and native helpers

With the pinned Rust toolchain, run fixture tests for Lua, the broker and the Cheat Engine bridge.

```powershell
cargo +1.99.0 fmt --manifest-path apps/trainer-host/Cargo.toml --all -- --check
cargo +1.99.0 clippy --locked --manifest-path apps/trainer-host/Cargo.toml --lib --bin tweakloom-own-host -- -D warnings
cargo +1.99.0 test --locked --manifest-path apps/trainer-host/Cargo.toml --test broker --test broker_execution_fence --test broker_timing --test broker_unresolved --test ce_bridge_lua --test declare --test engine --test model
```

On Windows, run the owner host and relay tests against owned fixture processes.

```powershell
cargo +1.99.0 test --locked --manifest-path apps/trainer-host/Cargo.toml --lib -- owner_host:: owner_target:: pipe_relay:: claims:: locations:: engine:: broker::
cargo +1.99.0 test --locked --manifest-path apps/trainer-host/Cargo.toml --features owned-fixture --test owner_host_process --test pipe_relay_process --test runner_process --test windows_target_process
```

Use the [DLL host checks](../apps/trainerlib-host/README.md#build-and-fixture-gates) for both native architectures and the [input helper checks](../apps/trainer-input/README.md#build) for shortcut decisions. Both need the pinned MSVC 14.37 tools. The quiet input checks send no physical keyboard input.

[GitHub Actions](../.github/workflows/platform.yml) runs the Python, Windows desktop and focused Rust checks. Fixture success verifies the exercised app behavior. Game compatibility requires separate owner verification.
