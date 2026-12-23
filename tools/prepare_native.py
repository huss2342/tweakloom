"""Build and stage source-owned native helpers; never package reference DLLs.

A verified build is kept in .workbench/native-cache under a key that covers every
build input: all files of both native source folders (sources, headers, build
scripts with their compiler flags), this script, and the exact MSVC/SDK toolchain
that vcvars selects (versions, include/lib paths, compiler, linker and CRT/SDK
library hashes). A later build reuses it only when that key matches and every
cached file re-hashes to its record; the same receipt and custody checks then run
as for a fresh build. Any mismatch falls back to a full MSVC build.

With --own-host-stage / --add-own-host it also builds (or reuses from its own
verified cache) the owner-local host and adds it at native/own of the prepared
export; see the owner-local host section below.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import time

from prepare_maintenance import ROOT, copy_plain, mkdir_plain, plain, publish, select_app, sha256

NATIVE_SOURCES = ('apps/trainerlib-host', 'apps/trainer-input')
# Written by test runs inside the source folders; never read by the MSVC build.
GENERATED_DIRECTORIES = frozenset({'__pycache__', '.pytest_cache'})
VCVARS = {'x64': 'vcvars64.bat', 'x86': 'vcvarsamd64_x86.bat'}
TOOLSET = '14.37'
TOOLSET_VERSION = '14.37.32822'
TOOLCHAIN_ENV = ('VCToolsVersion', 'VCToolsInstallDir', 'WindowsSdkDir', 'WindowsSDKVersion', 'UCRTVersion',
                 'VSCMD_ARG_HOST_ARCH', 'VSCMD_ARG_TGT_ARCH', 'INCLUDE', 'LIB', 'LIBPATH')
CACHE_SCHEMA = 1
CACHE_DIRECTORY = '.workbench/native-cache'
# Published layout (prepared tree) -> compiler output layout read by checked_pair.
LAYOUT = {'x64': 'hosts/x64', 'x86': 'hosts/x86', 'input': 'input'}
CACHE_FILES = tuple(f'{arch}/{name}' for arch in ('x64', 'x86') for name in (
    f'tweakloom-trainerlib-host-{arch}.exe', f'tweakloom-trainerlib-bootstrap-{arch}.dll', 'receipt.json')
) + ('input/trainer-input-x64.exe', 'input/receipt.json')
MAX_CACHED_FILE = 8 * 1024 * 1024


def compile_helpers(project, output):
    powershell = Path(os.environ.get('SystemRoot', r'C:\Windows')) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
    environment = os.environ.copy()
    # A PowerShell 7 caller may supply a module path that omits the inbox modules
    # needed by the Windows PowerShell compiler scripts.
    environment['PSMODULEPATH'] = str(powershell.parent / 'Modules')
    for relative, destination in [('apps/trainerlib-host/build.ps1', output / 'hosts'),
                                  ('apps/trainer-input/build.ps1', output / 'input')]:
        script = plain(project / relative)
        # A hidden Windows subprocess cannot inherit console handles. Forward
        # both streams explicitly so compiler diagnostics reach the caller.
        subprocess.run([str(powershell), '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
                        str(script), '-OutputRoot', str(destination)], cwd=project,
                       env=environment, check=True, stdin=subprocess.DEVNULL, stdout=sys.stdout, stderr=sys.stderr,
                       creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))


def checked_pair(source, target, filename, architecture, *, trainer):
    receipt_file = plain(source / 'receipt.json')
    if receipt_file.stat().st_size > 32768 or receipt_file.stat().st_nlink != 1:
        raise ValueError('Native helper receipt exceeds bounds')
    receipt = json.loads(receipt_file.read_text(encoding='utf-8-sig'))
    if (receipt.get('filename') != filename or receipt.get('architecture') != architecture or
            receipt.get('schema') != (2 if trainer else 1)):
        raise ValueError('Native helper receipt identity mismatch')
    if trainer:
        if (receipt.get('guardian', {}).get('kill_on_job_close') is not True or
                receipt.get('guardian', {}).get('active_process_limit') != 1 or
                receipt.get('guardian', {}).get('child_creation_restricted') is not True or
                receipt.get('dependency_pins', {}).get('retained_until_exit') is not True or
                receipt.get('dependency_pins', {}).get('verified_before_service_load') is not True or
                receipt.get('target_identity', {}).get('retained_until_exit') is not True or
                receipt.get('target_identity', {}).get('verified_before_service_load') is not True):
            raise ValueError('Native helper custody contract unavailable')
    elif (receipt.get('foreground_only') is not True or receipt.get('process_birth_pinned') is not True or
          receipt.get('injected_events_accepted') is not False):
        raise ValueError('Native shortcut custody contract unavailable')
    binary = plain(source / filename)
    info = binary.stat()
    if not binary.is_file() or info.st_nlink != 1 or not 1 <= info.st_size <= 8 * 1024 * 1024:
        raise ValueError('Native helper file size/link invalid')
    with binary.open('rb') as handle:
        actual = hashlib.file_digest(handle, 'sha256').hexdigest()
    if actual != receipt.get('sha256'):
        raise ValueError('Native helper hash mismatch')
    if trainer:
        mode = receipt.get('in_process', {})
        bootstrap_name = f'tweakloom-trainerlib-bootstrap-{architecture}.dll'
        if (mode.get('supported') is not True or mode.get('bootstrap_filename') != bootstrap_name or
                mode.get('bootstrap_export') != 'TweakloomStartService' or
                mode.get('target_resident_until_game_exit') is not True or
                mode.get('reinjection_rejected') is not True or
                mode.get('remote_arguments_retained') is not True or
                mode.get('artifact_pins_retained_in_target') is not True or
                mode.get('target_never_job_member') is not True or
                mode.get('target_never_terminated') is not True):
            raise ValueError('Native internal hosting contract unavailable')
        bootstrap = plain(source / bootstrap_name)
        bootstrap_info = bootstrap.stat()
        if (not bootstrap.is_file() or bootstrap_info.st_nlink != 1 or
                not 1 <= bootstrap_info.st_size <= 1024 * 1024 or
                bootstrap_info.st_size != mode.get('bootstrap_bytes')):
            raise ValueError('Native bootstrap size/link invalid')
        with bootstrap.open('rb') as handle:
            bootstrap_hash = hashlib.file_digest(handle, 'sha256').hexdigest()
        if bootstrap_hash != mode.get('bootstrap_sha256'):
            raise ValueError('Native bootstrap hash mismatch')
        copy_plain(bootstrap, target / bootstrap_name)
        with (target / bootstrap_name).open('rb') as handle:
            if hashlib.file_digest(handle, 'sha256').hexdigest() != bootstrap_hash:
                raise ValueError('Copied native bootstrap hash mismatch')
    copy_plain(binary, target / filename)
    copy_plain(receipt_file, target / 'receipt.json')
    with (target / filename).open('rb') as handle:
        if hashlib.file_digest(handle, 'sha256').hexdigest() != actual:
            raise ValueError('Copied native helper hash mismatch')


def checked_helpers(output, prepared):
    """Admit exactly the owned helpers and receipts from one compiler output tree."""
    prepared.mkdir()
    for architecture in ('x64', 'x86'):
        checked_pair(output / 'hosts' / architecture, prepared / architecture,
                     f'tweakloom-trainerlib-host-{architecture}.exe', architecture, trainer=True)
    checked_pair(output / 'input', prepared / 'input', 'trainer-input-x64.exe', 'x64', trainer=False)


def _source_digests(project, folders, *, skip_top=frozenset()):
    """SHA-256 of every file in the folders plus this script.

    Every file counts, not only the compiled ones, so any edit forces a build.
    Generated folders anywhere, and ``skip_top`` names directly in a folder, are
    left out. A link or junction anywhere in the inputs refuses the fingerprint.
    """
    digests = {}
    for relative in folders:
        base = plain(project / relative)
        pending = [base]
        while pending:
            directory = pending.pop()
            with os.scandir(directory) as listing:
                entries = sorted(listing, key=lambda item: item.name)
            for entry in entries:
                path = plain(Path(entry.path))
                info = path.lstat()
                if stat.S_ISDIR(info.st_mode):
                    if entry.name not in GENERATED_DIRECTORIES and not (
                            directory == base and entry.name in skip_top):
                        pending.append(path)
                elif stat.S_ISREG(info.st_mode):
                    digests[path.relative_to(project).as_posix()] = sha256(path)
                else:
                    raise ValueError('Native inputs must be ordinary files')
    script = plain(project / 'tools/prepare_native.py')
    digests['tools/prepare_native.py'] = sha256(script)
    return dict(sorted(digests.items()))


def native_sources(project):
    """SHA-256 of every file in both native source folders plus this script."""
    return _source_digests(project, NATIVE_SOURCES)


def _toolchain_files(environment, architecture):
    tools = Path(environment['VCToolsInstallDir'])
    sdk = Path(environment['WindowsSdkDir']) / 'Lib' / environment['WindowsSDKVersion'].strip('\\/')
    host = 'Host' + environment['VSCMD_ARG_HOST_ARCH']
    files = [tools / 'bin' / host / architecture / name
             for name in ('cl.exe', 'c1.dll', 'c1xx.dll', 'c2.dll', 'link.exe')]
    files += [tools / 'lib' / architecture / name for name in ('libcmt.lib', 'libcpmt.lib', 'libvcruntime.lib')]
    files += [sdk / 'ucrt' / architecture / 'libucrt.lib']
    files += [sdk / 'um' / architecture / name for name in ('kernel32.lib', 'user32.lib')]
    return files


def native_toolchain(stage):
    """The exact pinned toolchain the build scripts get from vcvars, per architecture."""
    vs_2022 = Path(os.environ.get('ProgramFiles', 'C:/Program Files')) / 'Microsoft Visual Studio/2022'
    for edition in ('Community', 'Enterprise'):
        vc = vs_2022 / edition / 'VC'
        if (vc / 'Tools/MSVC' / TOOLSET_VERSION).is_dir():
            break
    else:
        raise ValueError(f'Installed MSVC {TOOLSET_VERSION} is required')
    runs = {}
    for architecture, script in VCVARS.items():
        vcvars = plain(vc / 'Auxiliary/Build' / script)
        batch = stage / f'toolchain-{architecture}.cmd'
        for literal in (vcvars, batch):
            if any(character in str(literal) for character in '"%\r\n&|<>^!'):
                raise ValueError('Toolchain paths contain unsupported shell metacharacters')
        batch.write_text(f'@call "{vcvars}" -vcvars_ver={TOOLSET} >nul\r\nif errorlevel 1 exit /b 1\r\nset\r\n',
                         encoding='ascii', newline='')
        comspec = os.environ.get('ComSpec', r'C:\Windows\System32\cmd.exe')
        runs[architecture] = (vcvars, subprocess.Popen(
            f'"{comspec}" /d /c ""{batch}""', stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0)))
    identity = {}
    try:
        outputs = {architecture: (vcvars, process.communicate(timeout=120)[0], process.returncode)
                   for architecture, (vcvars, process) in runs.items()}
    finally:
        for _, process in runs.values():
            if process.poll() is None:
                process.kill()
                process.wait()
    for architecture, (vcvars, output, returncode) in outputs.items():
        if returncode != 0:
            raise ValueError(f'MSVC {TOOLSET} environment unavailable for {architecture}')
        lines = output.decode('mbcs' if os.name == 'nt' else 'utf-8', errors='strict').splitlines()
        variables = dict(line.split('=', 1) for line in lines if '=' in line and not line.startswith('='))
        environment = {key: variables.get(key) for key in TOOLCHAIN_ENV}
        if (any(value is None for value in environment.values())
                or environment['VCToolsVersion'] != TOOLSET_VERSION
                or environment['VSCMD_ARG_TGT_ARCH'] != architecture):
            raise ValueError(f'Unexpected MSVC environment for {architecture}')
        identity[architecture] = {
            'vcvars': {'path': str(vcvars), 'sha256': sha256(vcvars)},
            'environment': environment,
            'files': {str(path): sha256(plain(path)) for path in _toolchain_files(environment, architecture)},
        }
    return identity


def cache_key(inputs):
    return hashlib.sha256(json.dumps(inputs, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def _read_record(path):
    path = plain(path)
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 1024 * 1024:
        raise ValueError('Native cache record invalid')
    return json.loads(path.read_text(encoding='utf-8'))


def restore_cached(project, inputs, stage):
    """Copy a matching cached build into compiler layout, or return None for a full build."""
    key = cache_key(inputs)
    entry = project / CACHE_DIRECTORY / key
    try:
        plain(entry)
    except FileNotFoundError:
        return None
    try:
        record = _read_record(entry / 'cache.json')
        files = record.get('files') if isinstance(record, dict) else None
        if (record.get('schema') != CACHE_SCHEMA or record.get('key') != key or record.get('inputs') != inputs
                or not isinstance(files, dict) or sorted(files) != sorted(CACHE_FILES)):
            raise ValueError('Native cache record does not match these inputs')
        restored = stage / 'cached'
        for relative in CACHE_FILES:
            source = plain(entry / 'published' / relative)
            info = source.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not 1 <= info.st_size <= MAX_CACHED_FILE:
                raise ValueError('Cached native helper size/link invalid')
            top, name = relative.split('/', 1)
            target = restored / LAYOUT[top] / name
            copy_plain(source, target)
            if sha256(target) != files[relative]:
                raise ValueError('Cached native helper hash mismatch')
        return restored
    except (OSError, ValueError, TypeError, AttributeError) as error:
        print(f'Native cache not used ({error}); building with MSVC.', file=sys.stderr)
        return None


def store_cached(project, inputs, prepared, *, directory=CACHE_DIRECTORY, schema=CACHE_SCHEMA,
                 names=CACHE_FILES, label='Native'):
    """Keep a verified published tree for identical future inputs. Never fails the build."""
    key = cache_key(inputs)
    temporary = None
    try:
        root = mkdir_plain(project / directory)
        temporary = Path(tempfile.mkdtemp(prefix='.store-', dir=root))
        files = {}
        for relative in names:
            source = plain(prepared / relative)
            target = temporary / 'published' / relative
            copy_plain(source, target)
            digest = sha256(target)
            if digest != sha256(source):
                raise ValueError(f'{label} cache copy changed')
            files[relative] = digest
        (temporary / 'cache.json').write_text(json.dumps(
            {'schema': schema, 'key': key, 'inputs': inputs, 'files': files}, indent=1, sort_keys=True),
            encoding='utf-8')
        try:
            (root / key).lstat()
        except FileNotFoundError:
            pass
        else:
            # An entry with this key was refused (else no build ran). Set it aside,
            # unread and undeleted, for the retention tool; never rewrite it in place.
            (root / key).rename(root / f'.stale-{key[:12]}-{temporary.name[7:]}')
        temporary.rename(root / key)
        temporary = None
    except (OSError, ValueError) as error:
        print(f'{label} cache not stored ({error}).', file=sys.stderr)
    finally:
        if temporary is not None:
            shutil.rmtree(temporary, ignore_errors=True)


def build(project=ROOT, app_dir=None, *, builder=compile_helpers, sources=None, toolchain=None):
    """Build, verify and publish native helpers.

    With ``sources`` and ``toolchain`` fingerprint callables, a verified cache
    entry for identical inputs replaces the MSVC build. Without them (library
    callers and tests), every call builds, exactly as before.
    """
    project = plain(Path(project).absolute())
    app = select_app(project, app_dir)
    staging = mkdir_plain(project / '.workbench/staging')
    stage = Path(tempfile.mkdtemp(prefix='native-', dir=staging))
    inputs = None
    if sources is not None and toolchain is not None:
        try:
            inputs = {'schema': CACHE_SCHEMA, 'sources': sources(project), 'toolchain': toolchain(stage)}
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            print(f'Native inputs not fingerprinted ({error}); building with MSVC.', file=sys.stderr)
    prepared = None
    cached = restore_cached(project, inputs, stage) if inputs is not None else None
    if cached is not None:
        try:
            checked_helpers(cached, stage / 'published-cached')
            prepared = stage / 'published-cached'
            print(f'Reused native helpers from verified cache {cache_key(inputs)[:12]} (inputs unchanged).')
        except (OSError, ValueError) as error:
            print(f'Native cache not used ({error}); building with MSVC.', file=sys.stderr)
    if prepared is None:
        output = stage / 'build'
        output.mkdir()
        builder(project, output)
        prepared = stage / 'published'
        checked_helpers(output, prepared)
        if inputs is not None:
            # Sources edited during the build no longer describe these binaries.
            try:
                unchanged = sources(project) == inputs['sources']
            except (OSError, ValueError):
                unchanged = False
            if unchanged:
                store_cached(project, inputs, prepared)
    publish(prepared, app / 'native', project / '.workbench/archive')
    return app / 'native'


# ------------------------------------------------------------ owner-local host
# The own-mod host of docs/owner-host-contract.md, built feature-free with the
# pinned workspace-local Rust toolchain of apps/trainer-host/README.md. Its
# verified build is cached like the native helpers, under a key covering every
# trainer-host file (not the cargo target folder), this script, the exact cargo
# command and pinned environment, the rustc/cargo identity, and the MSVC
# toolsets and SDK libraries rustc and cc can select. Cargo configuration above
# the checkout is not keyed. A missing toolchain stages nothing (the desktop
# reports OWN_HOST_MISSING); a failed build fails preparation.
OWN_HOST_SOURCE = 'apps/trainer-host'
OWN_HOST_BIN = 'tweakloom-own-host'
OWN_HOST_NAME = f'{OWN_HOST_BIN}.exe'
OWN_HOST_ADAPTER = 'windows-owner-v1'
OWN_HOST_FOLDER = 'own'
OWN_HOST_MAX_BYTES = 32 * 1024 * 1024  # desktop/own-runtime.cjs MAX_HOST_BYTES
OWN_RECEIPT_MAX_BYTES = 16384
OWN_FILES = (OWN_HOST_NAME, 'receipt.json')
OWN_RECEIPT_KEYS = frozenset({'schema', 'filename', 'adapter', 'sha256'})
OWN_CACHE_SCHEMA = 1
OWN_CACHE_DIRECTORY = '.workbench/own-host-cache'
RUST_TOOLCHAIN = '1.99.0'
RUST_TRIPLE = 'x86_64-pc-windows-msvc'
RUSTUP_HOME = '.workbench/rust-toolchains'
CARGO_HOME = '.workbench/rust-cargo'
OWN_HOST_TARGET = '.workbench/own-host-target'
CARGO_ARGUMENTS = ('build', '--locked', '--release', '--manifest-path', f'{OWN_HOST_SOURCE}/Cargo.toml',
                   '--bin', OWN_HOST_BIN)
OWN_HOST_MISSING = 'Own mods: not packaged - Rust toolchain missing'
# The owner host only (this build makes no other binary): incremental with 16
# codegen units, so a small trainer-host edit recompiles in parallel instead of
# re-optimizing one unit for minutes. Cargo.toml's release profile still sets
# thin LTO and panic=unwind. Agreed with own-runtime, provided its Lua and
# owner-host release tests run with these same variables.
OWN_HOST_PROFILE = {'CARGO_INCREMENTAL': '1', 'CARGO_PROFILE_RELEASE_CODEGEN_UNITS': '16'}
# Ambient variables that would change what cargo, rustc or cc build without
# appearing in the command: removed, so the key describes the whole build.
CARGO_ENV_EXACT = frozenset({'RUSTFLAGS', 'RUSTDOCFLAGS', 'CC', 'CXX', 'AR', 'CFLAGS', 'CXXFLAGS', 'ARFLAGS',
                             'LDFLAGS', 'CL', '_CL_', 'LINK', '_LINK_', 'INCLUDE', 'LIB', 'LIBPATH',
                             'VCINSTALLDIR', 'VSINSTALLDIR', 'VCTOOLSINSTALLDIR', 'VCTOOLSVERSION',
                             'WINDOWSSDKDIR', 'WINDOWSSDKVERSION', 'UCRTVERSION'})
CARGO_ENV_PREFIXES = ('CARGO_', 'RUSTC', 'RUSTUP_', 'CC_', 'CXX_', 'AR_', 'CFLAGS_', 'CXXFLAGS_', 'TARGET_',
                      'HOST_', 'CRATE_CC_')
VS_ROOTS = (Path('C:/Program Files/Microsoft Visual Studio'), Path('C:/Program Files (x86)/Microsoft Visual Studio'))
SDK_LIB_ROOT = Path('C:/Program Files (x86)/Windows Kits/10/Lib')
NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)


class ToolchainMissing(Exception):
    """The pinned Rust toolchain is not installed here: the own host is not packaged."""


def rustup_proxy(environment):
    profile = environment.get('USERPROFILE')
    if not profile:
        raise ToolchainMissing('USERPROFILE is not set, so the rustup proxy cannot be located')
    return Path(profile) / '.cargo' / 'bin'


def rust_environment(project, base=None):
    """The README's pinned toolchain environment, with ambient build overrides removed."""
    base = dict(os.environ if base is None else base)
    environment = {key: value for key, value in base.items()
                   if key.upper() not in CARGO_ENV_EXACT and not key.upper().startswith(CARGO_ENV_PREFIXES)}
    path = next((value for key, value in base.items() if key.upper() == 'PATH'), '')
    environment = {key: value for key, value in environment.items() if key.upper() != 'PATH'}
    environment.update({'RUSTUP_HOME': str(project / RUSTUP_HOME), 'CARGO_HOME': str(project / CARGO_HOME),
                        'CARGO_TARGET_DIR': str(project / OWN_HOST_TARGET), 'RUSTUP_AUTO_INSTALL': '0',
                        'PATH': f'{rustup_proxy(base)}{os.pathsep}{path}', **OWN_HOST_PROFILE})
    return environment


def rust_toolchain(project, environment, *, run=subprocess.run):
    """rustc and cargo identity of the pinned toolchain; ToolchainMissing when absent."""
    proxy = rustup_proxy(environment)
    installed = project / RUSTUP_HOME / 'toolchains' / f'{RUST_TOOLCHAIN}-{RUST_TRIPLE}'
    for path in (proxy / 'cargo.exe', proxy / 'rustc.exe', installed):
        try:
            plain(path)
        except FileNotFoundError:
            raise ToolchainMissing(f'{path} not found') from None
        except ValueError:
            raise ToolchainMissing(f'{path} is redirected') from None
    identity = {}
    for tool in ('rustc', 'cargo'):
        try:
            result = run([str(proxy / f'{tool}.exe'), f'+{RUST_TOOLCHAIN}', '-vV'], cwd=project, env=environment,
                         capture_output=True, text=True, timeout=120, creationflags=NO_WINDOW)
        except (OSError, subprocess.SubprocessError) as error:
            raise ToolchainMissing(f'{tool} {RUST_TOOLCHAIN} did not start ({error})') from None
        if result.returncode != 0:
            raise ToolchainMissing(f'{tool} {RUST_TOOLCHAIN} is not usable (exit {result.returncode})')
        identity[tool] = result.stdout
    lines = identity['rustc'].splitlines()
    if f'release: {RUST_TOOLCHAIN}' not in lines or f'host: {RUST_TRIPLE}' not in lines:
        raise ValueError(f'The pinned Rust toolchain does not report {RUST_TOOLCHAIN} for {RUST_TRIPLE}')
    return identity


def rust_linker():
    """Every MSVC toolset and Windows SDK library set rustc and cc can select here."""
    toolsets = {}
    for root in VS_ROOTS:
        if not root.is_dir():
            continue
        for default in sorted(root.glob('*/*/VC/Auxiliary/Build/Microsoft.VCToolsVersion.default.txt')):
            version = plain(default).read_text(encoding='utf-8').strip()
            vc = default.parents[2]
            host = vc / 'Tools/MSVC' / version / 'bin/Hostx64/x64'
            toolsets[default.parents[3].as_posix()] = {
                'default': version,
                'installed': sorted(path.name for path in plain(vc / 'Tools/MSVC').iterdir()),
                'files': {name: sha256(plain(host / name)) for name in ('cl.exe', 'c1.dll', 'c2.dll', 'link.exe')},
            }
    if not toolsets:
        raise ValueError('No MSVC toolset for rustc')
    sdks = {}
    for version in sorted(path for path in plain(SDK_LIB_ROOT).iterdir() if path.is_dir()):
        libraries = {}
        for relative in ('um/x64/kernel32.lib', 'ucrt/x64/libucrt.lib'):
            try:
                libraries[relative] = sha256(plain(version / relative))
            except FileNotFoundError:
                libraries[relative] = None
        sdks[version.name] = libraries
    return {'msvc': toolsets, 'sdk': sdks}


def own_host_sources(project):
    """Every trainer-host file plus this script; cargo's own target folder excluded."""
    return _source_digests(project, (OWN_HOST_SOURCE,), skip_top=frozenset({'target'}))


def own_host_inputs(project, environment, identity, *, sources=own_host_sources, linker=rust_linker):
    pinned = {key: Path(environment[key]).relative_to(project).as_posix()
              for key in ('RUSTUP_HOME', 'CARGO_HOME', 'CARGO_TARGET_DIR')}
    return {'schema': OWN_CACHE_SCHEMA, 'sources': sources(project), 'toolchain': identity,
            'linker': linker(), 'command': {'cargo': list(CARGO_ARGUMENTS), 'toolchain': RUST_TOOLCHAIN,
                                            'environment': pinned,
                                            'profile': {key: environment[key] for key in OWN_HOST_PROFILE}}}


def cargo_build(project, environment):
    """Run the pinned feature-free release build; return the built executable."""
    proxy = rustup_proxy(environment)
    subprocess.run([str(proxy / 'cargo.exe'), f'+{RUST_TOOLCHAIN}', *CARGO_ARGUMENTS], cwd=project,
                   env=environment, check=True, stdout=sys.stderr, creationflags=NO_WINDOW)
    return project / OWN_HOST_TARGET / 'release' / OWN_HOST_NAME


def own_receipt(digest):
    return (json.dumps({'schema': 1, 'filename': OWN_HOST_NAME, 'adapter': OWN_HOST_ADAPTER, 'sha256': digest},
                       indent=2) + '\n').encode('ascii')


def checked_own_host(directory):
    """Admit exactly the host and its receipt as desktop/own-runtime.cjs verifies them."""
    directory = plain(Path(directory))
    if sorted(os.listdir(directory)) != sorted(OWN_FILES):
        raise ValueError('Own host folder must hold exactly the host and its receipt')
    receipt_file = plain(directory / 'receipt.json')
    info = receipt_file.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > OWN_RECEIPT_MAX_BYTES:
        raise ValueError('Own host receipt exceeds bounds')
    receipt = json.loads(receipt_file.read_text(encoding='utf-8'))
    digest = receipt.get('sha256') if isinstance(receipt, dict) else None
    if (not isinstance(receipt, dict) or set(receipt) != OWN_RECEIPT_KEYS or type(receipt['schema']) is not int
            or receipt['schema'] != 1 or receipt['filename'] != OWN_HOST_NAME
            or receipt['adapter'] != OWN_HOST_ADAPTER or not isinstance(digest, str) or len(digest) != 64
            or digest.strip('0123456789abcdef')):
        raise ValueError('Own host receipt identity mismatch')
    binary = plain(directory / OWN_HOST_NAME)
    info = binary.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not 1 <= info.st_size <= OWN_HOST_MAX_BYTES:
        raise ValueError('Own host file size/link invalid')
    if sha256(binary) != digest:
        raise ValueError('Own host hash mismatch')
    return digest


def admit_built_host(binary, directory):
    """Copy a fresh cargo output (cargo may hard-link it) and write its receipt."""
    binary = plain(Path(binary))
    info = binary.lstat()
    if not stat.S_ISREG(info.st_mode) or not 1 <= info.st_size <= OWN_HOST_MAX_BYTES:
        raise ValueError('Built own host size invalid')
    digest = sha256(binary)
    copy_plain(binary, directory / OWN_HOST_NAME)
    if sha256(directory / OWN_HOST_NAME) != digest:
        raise ValueError('Copied own host hash mismatch')
    (directory / 'receipt.json').write_bytes(own_receipt(digest))
    checked_own_host(directory)
    return directory


def restore_own_cached(project, inputs, stage):
    """A verified copy of the cached host for these exact inputs, or None for a cargo build."""
    key = cache_key(inputs)
    entry = project / OWN_CACHE_DIRECTORY / key
    try:
        plain(entry)
    except FileNotFoundError:
        return None
    try:
        record = _read_record(entry / 'cache.json')
        files = record.get('files')
        if (record.get('schema') != OWN_CACHE_SCHEMA or record.get('key') != key or record.get('inputs') != inputs
                or not isinstance(files, dict) or sorted(files) != sorted(OWN_FILES)):
            raise ValueError('Own host cache record does not match these inputs')
        restored = mkdir_plain(stage / 'cached')
        for name in OWN_FILES:
            source = plain(entry / 'published' / name)
            info = source.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not 1 <= info.st_size <= OWN_HOST_MAX_BYTES:
                raise ValueError('Cached own host size/link invalid')
            copy_plain(source, restored / name)
            if sha256(restored / name) != files[name]:
                raise ValueError('Cached own host hash mismatch')
        checked_own_host(restored)
        return restored
    except (OSError, ValueError, TypeError, AttributeError) as error:
        print(f'Own host cache not used ({error}); building with cargo.', file=sys.stderr)
        return None


def prepare_own_host(project, destination, *, builder=cargo_build, toolchain=rust_toolchain,
                     fingerprint=own_host_inputs, base_environment=None):
    """Write a verified host and receipt to ``destination`` (a new staging folder).

    Returns the folder, or None (with the notice printed) when the pinned
    toolchain is missing. ``fingerprint`` None builds every time, uncached.
    """
    project = plain(Path(project).absolute())
    staging = mkdir_plain(project / '.workbench/staging')
    destination = Path(os.path.abspath(destination))
    if destination.parent != staging:
        raise ValueError('Own host stage must be a new folder in .workbench/staging')
    try:
        destination.lstat()
    except FileNotFoundError:
        pass
    else:
        raise ValueError('Own host stage already exists')
    try:
        environment = rust_environment(project, base_environment)
        identity = toolchain(project, environment)
    except ToolchainMissing as missing:
        print(f'{OWN_HOST_MISSING} ({missing}).')
        return None
    stage = Path(tempfile.mkdtemp(prefix='own-host-', dir=staging))
    try:
        inputs = None
        if fingerprint is not None:
            try:
                inputs = fingerprint(project, environment, identity)
            except (OSError, ValueError, subprocess.SubprocessError) as error:
                print(f'Own host inputs not fingerprinted ({error}); building with cargo.', file=sys.stderr)
        verified = restore_own_cached(project, inputs, stage) if inputs is not None else None
        if verified is not None:
            print(f'Own mods host: reused verified cache {cache_key(inputs)[:12]} (inputs unchanged).')
        else:
            started = time.monotonic()
            built = builder(project, environment)
            verified = admit_built_host(built, mkdir_plain(stage / 'built'))
            print(f'Own mods host: built with cargo {RUST_TOOLCHAIN} in {time.monotonic() - started:.1f}s.')
            if inputs is not None:
                # Sources edited during the build no longer describe this binary.
                try:
                    unchanged = fingerprint(project, environment, identity) == inputs
                except (OSError, ValueError, subprocess.SubprocessError):
                    unchanged = False
                if unchanged:
                    store_cached(project, inputs, verified, directory=OWN_CACHE_DIRECTORY,
                                 schema=OWN_CACHE_SCHEMA, names=OWN_FILES, label='Own host')
        destination.mkdir()
        for name in OWN_FILES:
            copy_plain(verified / name, destination / name)
        checked_own_host(destination)
        return destination
    except BaseException:
        shutil.rmtree(destination, ignore_errors=True)
        raise
    finally:
        shutil.rmtree(stage, ignore_errors=True)


def add_own_host(project, app_dir, source):
    """Place a verified staged host at native/own of an unpublished export."""
    project = plain(Path(project).absolute())
    app = select_app(project, app_dir)
    if app == project / 'app':
        raise ValueError('The own host is added only to an unpublished export')
    source = plain(Path(os.path.abspath(source)))
    if source.parent != project / '.workbench/staging':
        raise ValueError('Own host stage must be a folder in .workbench/staging')
    digest = checked_own_host(source)
    try:
        native = plain(app / 'native')
    except FileNotFoundError:
        native = None
    if native is None or not native.is_dir():
        raise ValueError('Native helpers must be prepared before the own host')
    target = native / OWN_HOST_FOLDER
    try:
        target.lstat()
    except FileNotFoundError:
        pass
    else:
        raise ValueError('The native folder already holds an own host')
    pending = Path(tempfile.mkdtemp(prefix='.own-', dir=native))
    try:
        for name in OWN_FILES:
            copy_plain(source / name, pending / name)
        if checked_own_host(pending) != digest:
            raise ValueError('Copied own host differs from its stage')
        pending.rename(target)
    except BaseException:
        shutil.rmtree(pending, ignore_errors=True)
        raise
    return target


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project-root', type=Path, default=ROOT)
    parser.add_argument('--app-dir', type=Path)
    parser.add_argument('--no-cache', action='store_true', help='Always build; do not reuse or store')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--own-host-stage', type=Path, metavar='FOLDER',
                      help='Build or reuse the owner-local host into a new .workbench/staging folder')
    mode.add_argument('--add-own-host', type=Path, metavar='FOLDER',
                      help='Add a staged owner-local host to the prepared export at --app-dir')
    args = parser.parse_args()
    if args.own_host_stage is not None:
        prepare_own_host(args.project_root, args.own_host_stage,
                         fingerprint=None if args.no_cache else own_host_inputs)
    elif args.add_own_host is not None:
        print(f'Own mods host staged: {add_own_host(args.project_root, args.app_dir, args.add_own_host)}')
    else:
        fingerprints = {} if args.no_cache else {'sources': native_sources, 'toolchain': native_toolchain}
        print(f'Source-owned native helpers ready: {build(args.project_root, args.app_dir, **fingerprints)}')
