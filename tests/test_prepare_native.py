"""Native packaging tests use owned text executables, never native code."""
import hashlib
import importlib.util
import json
from pathlib import Path
import shutil
import sys

import pytest

TOOLS = Path(__file__).resolve().parents[1] / 'tools'
sys.path.insert(0, str(TOOLS))
spec = importlib.util.spec_from_file_location('prepare_native', TOOLS / 'prepare_native.py')
native = importlib.util.module_from_spec(spec)
spec.loader.exec_module(native)


def fixture(tmp_path, stamp=lambda: b''):
    project = tmp_path / 'project'
    (project / 'app').mkdir(parents=True)
    def builder(root, output):
        for arch in ('x64', 'x86'):
            directory = output / 'hosts' / arch
            directory.mkdir(parents=True)
            name = f'tweakloom-trainerlib-host-{arch}.exe'
            (directory / name).write_bytes(b'authored host ' + arch.encode() + stamp())
            bootstrap = f'tweakloom-trainerlib-bootstrap-{arch}.dll'
            bootstrap_bytes = b'authored bootstrap ' + arch.encode()
            (directory / bootstrap).write_bytes(bootstrap_bytes)
            (directory / 'receipt.json').write_text(json.dumps({'schema': 2, 'filename': name,
                'architecture': arch, 'sha256': hashlib.sha256((directory / name).read_bytes()).hexdigest(),
                'guardian': {'kill_on_job_close': True, 'active_process_limit': 1, 'child_creation_restricted': True},
                'dependency_pins': {'retained_until_exit': True, 'verified_before_service_load': True},
                'target_identity': {'retained_until_exit': True, 'verified_before_service_load': True},
                'in_process': {'supported': True, 'bootstrap_filename': bootstrap,
                    'bootstrap_sha256': hashlib.sha256(bootstrap_bytes).hexdigest(),
                    'bootstrap_bytes': len(bootstrap_bytes), 'bootstrap_export': 'TweakloomStartService',
                    'target_resident_until_game_exit': True, 'reinjection_rejected': True,
                    'remote_arguments_retained': True, 'target_never_job_member': True,
                    'artifact_pins_retained_in_target': True,
                    'target_never_terminated': True}}))
            (directory / 'do-not-copy.dll').write_bytes(b'fictional fixture')
        directory = output / 'input'
        directory.mkdir()
        (directory / 'trainer-input-x64.exe').write_bytes(b'authored input')
        (directory / 'receipt.json').write_text(json.dumps({'schema': 1, 'architecture': 'x64',
            'filename': 'trainer-input-x64.exe', 'sha256': hashlib.sha256(b'authored input').hexdigest(),
            'foreground_only': True, 'process_birth_pinned': True, 'injected_events_accepted': False}))
    return project, builder


def test_packages_only_own_helpers_and_receipts(tmp_path):
    project, builder = fixture(tmp_path)
    native.build(project, builder=builder)
    assert sorted(path.relative_to(project / 'app/native').as_posix()
                  for path in (project / 'app/native').rglob('*') if path.is_file()) == [
        'input/receipt.json', 'input/trainer-input-x64.exe', 'x64/receipt.json',
        'x64/tweakloom-trainerlib-bootstrap-x64.dll', 'x64/tweakloom-trainerlib-host-x64.exe',
        'x86/receipt.json', 'x86/tweakloom-trainerlib-bootstrap-x86.dll', 'x86/tweakloom-trainerlib-host-x86.exe']


def test_bad_build_preserves_live_native_runtime(tmp_path):
    project, builder = fixture(tmp_path)
    (project / 'app/native').mkdir()
    (project / 'app/native/previous').write_text('keep')
    def broken(root, output):
        builder(root, output)
        (output / 'hosts/x64/tweakloom-trainerlib-host-x64.exe').write_bytes(b'tampered')
    with pytest.raises(ValueError, match='hash'):
        native.build(project, builder=broken)
    assert (project / 'app/native/previous').read_text() == 'keep'


def test_exported_staging_app_supported(tmp_path):
    project, builder = fixture(tmp_path)
    exported = project / '.workbench/exports/fixture'
    exported.mkdir(parents=True)
    native.build(project, app_dir=exported, builder=builder)
    assert (exported / 'native/x64/receipt.json').is_file()
    assert not (project / 'app/native').exists()


def test_external_destination_refused_before_build(tmp_path):
    project, _ = fixture(tmp_path)
    external = tmp_path / 'elsewhere'
    external.mkdir()
    with pytest.raises(ValueError):
        native.build(project, app_dir=external, builder=lambda *_: pytest.fail('must not build'))
    assert list(external.iterdir()) == []


@pytest.mark.parametrize('defect', ['hash', 'missing', 'size', 'contract', 'resident-pins'])
def test_bad_bootstrap_preserves_previous_native_pair(tmp_path, defect):
    project, builder = fixture(tmp_path)
    (project / 'app/native').mkdir()
    (project / 'app/native/previous').write_text('keep')
    def broken(root, output):
        builder(root, output)
        directory = output / 'hosts/x64'
        bootstrap = directory / 'tweakloom-trainerlib-bootstrap-x64.dll'
        if defect == 'hash':
            bootstrap.write_bytes(b'x' * bootstrap.stat().st_size)
        elif defect == 'missing':
            bootstrap.unlink()
        else:
            receipt = json.loads((directory / 'receipt.json').read_text())
            field = {'size': 'bootstrap_bytes', 'resident-pins': 'artifact_pins_retained_in_target'}.get(defect, 'target_never_terminated')
            receipt['in_process'][field] = 999
            (directory / 'receipt.json').write_text(json.dumps(receipt))
    with pytest.raises((ValueError, FileNotFoundError)):
        native.build(project, builder=broken)
    assert (project / 'app/native/previous').read_text() == 'keep'


@pytest.mark.parametrize('section,key', [
    ('guardian', 'active_process_limit'), ('guardian', 'child_creation_restricted'),
    ('dependency_pins', 'verified_before_service_load')])
def test_publication_requires_full_consumer_custody_contract(tmp_path, section, key):
    project, builder = fixture(tmp_path)
    (project / 'app/native').mkdir()
    (project / 'app/native/previous').write_text('keep')
    def incomplete(root, output):
        builder(root, output)
        filename = output / 'hosts/x64/receipt.json'
        receipt = json.loads(filename.read_text())
        del receipt[section][key]
        filename.write_text(json.dumps(receipt))
    with pytest.raises(ValueError, match='custody'):
        native.build(project, builder=incomplete)
    assert (project / 'app/native/previous').read_text() == 'keep'


# Verified build cache: reuse only identical inputs, re-verify every reused byte.

def counted(tmp_path):
    """Each real build stamps distinct bytes, so reuse is visible in the output."""
    builds = []
    project, builder = fixture(tmp_path, stamp=lambda: f' build {len(builds)}'.encode())
    def counting(root, output):
        builder(root, output)
        builds.append(output)
    return project, counting, builds


def tree(directory):
    return {path.relative_to(directory).as_posix(): path.read_bytes()
            for path in sorted(directory.rglob('*')) if path.is_file()}


def fingerprints(state):
    return {'sources': lambda project: dict(state['sources']), 'toolchain': lambda stage: dict(state['toolchain'])}


def cache_entry(project):
    entries = [path for path in (project / '.workbench/native-cache').iterdir() if not path.name.startswith('.')]
    assert len(entries) == 1
    return entries[0]


def test_identical_inputs_publish_the_cached_verified_build_without_compiling(tmp_path):
    project, builder, builds = counted(tmp_path)
    state = {'sources': {'host.cpp': 'a'}, 'toolchain': {'cl': '14.37'}}
    native.build(project, builder=builder, **fingerprints(state))
    first = tree(project / 'app/native')
    native.build(project, builder=builder, **fingerprints(state))
    assert len(builds) == 1
    assert tree(project / 'app/native') == first
    receipt = json.loads((project / 'app/native/x64/receipt.json').read_text())
    host = (project / 'app/native/x64/tweakloom-trainerlib-host-x64.exe').read_bytes()
    assert hashlib.sha256(host).hexdigest() == receipt['sha256']


@pytest.mark.parametrize('changed', ['sources', 'toolchain'])
def test_any_changed_input_builds_again(tmp_path, changed):
    project, builder, builds = counted(tmp_path)
    state = {'sources': {'host.cpp': 'a'}, 'toolchain': {'cl': '14.37'}}
    native.build(project, builder=builder, **fingerprints(state))
    state[changed] = {**state[changed], 'edited': 'b'}
    native.build(project, builder=builder, **fingerprints(state))
    assert len(builds) == 2
    assert (project / 'app/native/x64/tweakloom-trainerlib-host-x64.exe').read_bytes().endswith(b'build 1')


@pytest.mark.parametrize('damage', ['binary', 'binary-and-record', 'record-inputs', 'missing', 'receipt-contract'])
def test_damaged_cache_entry_falls_back_to_a_full_verified_build(tmp_path, damage):
    project, builder, builds = counted(tmp_path)
    state = {'sources': {'host.cpp': 'a'}, 'toolchain': {'cl': '14.37'}}
    native.build(project, builder=builder, **fingerprints(state))
    entry = cache_entry(project)
    record = json.loads((entry / 'cache.json').read_text())
    host = entry / 'published/x64/tweakloom-trainerlib-host-x64.exe'
    if damage.startswith('binary'):
        host.write_bytes(b'tampered host')
        if damage == 'binary-and-record':
            # A consistent cache record still has to match the helper's own receipt.
            record['files']['x64/tweakloom-trainerlib-host-x64.exe'] = hashlib.sha256(b'tampered host').hexdigest()
    elif damage == 'record-inputs':
        record['inputs']['sources'] = {'host.cpp': 'other'}
    elif damage == 'missing':
        (entry / 'published/input/trainer-input-x64.exe').unlink()
    else:
        receipt_path = entry / 'published/x64/receipt.json'
        receipt = json.loads(receipt_path.read_text())
        receipt['in_process']['target_never_terminated'] = False
        receipt_path.write_text(json.dumps(receipt))
        record['files']['x64/receipt.json'] = hashlib.sha256(receipt_path.read_bytes()).hexdigest()
    (entry / 'cache.json').write_text(json.dumps(record))
    native.build(project, builder=builder, **fingerprints(state))
    assert len(builds) == 2
    published = (project / 'app/native/x64/tweakloom-trainerlib-host-x64.exe').read_bytes()
    assert published.endswith(b'build 1')
    receipt = json.loads((project / 'app/native/x64/receipt.json').read_text())
    assert receipt['in_process']['target_never_terminated'] is True
    # The refused entry is set aside unread, and the fresh verified build is cached.
    assert [path.name.startswith('.stale-') for path in (project / '.workbench/native-cache').iterdir()].count(True) == 1
    native.build(project, builder=builder, **fingerprints(state))
    assert len(builds) == 2


def test_sources_edited_during_a_build_are_not_cached(tmp_path):
    project, builder, builds = counted(tmp_path)
    # Fingerprint, post-build recheck; then the second build's pair.
    seen = iter([{'host.cpp': 'before'}, {'host.cpp': 'edited mid-build'},
                 {'host.cpp': 'before'}, {'host.cpp': 'before'}])
    def sources(_):
        return next(seen)
    native.build(project, builder=builder, sources=sources, toolchain=lambda stage: {'cl': '14.37'})
    assert not (project / '.workbench/native-cache').exists()
    native.build(project, builder=builder, sources=sources, toolchain=lambda stage: {'cl': '14.37'})
    assert len(builds) == 2


def test_unfingerprinted_toolchain_always_builds(tmp_path):
    project, builder, builds = counted(tmp_path)
    def unavailable(stage):
        raise ValueError('fictional missing vcvars')
    for _ in range(2):
        native.build(project, builder=builder, sources=lambda project: {'host.cpp': 'a'}, toolchain=unavailable)
    assert len(builds) == 2
    assert not (project / '.workbench/native-cache').exists()


def test_library_callers_without_fingerprints_build_every_time(tmp_path):
    project, builder, builds = counted(tmp_path)
    native.build(project, builder=builder)
    native.build(project, builder=builder)
    assert len(builds) == 2
    assert not (project / '.workbench/native-cache').exists()


def test_source_fingerprint_covers_every_input_file_and_refuses_links(tmp_path):
    project = tmp_path / 'project'
    files = {'apps/trainerlib-host/host.cpp': b'host', 'apps/trainerlib-host/internal.h': b'header',
             'apps/trainerlib-host/build.ps1': b'cl /O2', 'apps/trainerlib-host/tests/fixture.cpp': b'test',
             'apps/trainer-input/input.cpp': b'input', 'apps/trainer-input/README.md': b'notes',
             'tools/prepare_native.py': b'script'}
    for relative, data in files.items():
        (project / relative).parent.mkdir(parents=True, exist_ok=True)
        (project / relative).write_bytes(data)
    (project / 'apps/trainer-input/tests/__pycache__').mkdir(parents=True)
    (project / 'apps/trainer-input/tests/__pycache__/test.pyc').write_bytes(b'generated')
    digests = native.native_sources(project)
    assert digests == {relative: hashlib.sha256(data).hexdigest() for relative, data in sorted(files.items())}
    (project / 'apps/trainerlib-host/build.ps1').write_bytes(b'cl /Od')
    assert native.native_sources(project) != digests
    if sys.platform == 'win32':
        import _winapi
        outside = tmp_path / 'outside'
        outside.mkdir()
        _winapi.CreateJunction(str(outside), str(project / 'apps/trainerlib-host/redirected'))
        with pytest.raises(ValueError):
            native.native_sources(project)


# Owner-local host: pinned cargo build, verified cache, added at native/own of an export.

OWN_RECEIPT = {'schema': 1, 'filename': 'tweakloom-own-host.exe', 'adapter': 'windows-owner-v1'}


def own_fixture(tmp_path):
    """A fictional cargo whose every real build stamps distinct bytes."""
    project = tmp_path / 'project'
    (project / '.workbench').mkdir(parents=True)
    builds = []

    def builder(root, environment):
        release = root / '.workbench/own-host-target/release'
        release.mkdir(parents=True, exist_ok=True)
        binary = release / native.OWN_HOST_NAME
        binary.write_bytes(f'authored own host build {len(builds)}'.encode())
        builds.append(environment)
        return binary
    return project, builder, builds


def own_options(state, tmp_path):
    return {'toolchain': lambda project, environment: dict(state['toolchain']),
            'fingerprint': lambda project, environment, identity: {'sources': dict(state['sources']),
                                                                   'toolchain': identity},
            'base_environment': {'USERPROFILE': str(tmp_path / 'profile'), 'PATH': 'C:\\Windows'}}


def own_state():
    return {'sources': {'apps/trainer-host/src/bin/own_host.rs': 'a'}, 'toolchain': {'rustc': 'release: 1.99.0'}}


def stage_of(project, name='own-host-a'):
    return project / '.workbench/staging' / name


def own_cache_entry(project):
    entries = [path for path in (project / '.workbench/own-host-cache').iterdir() if not path.name.startswith('.')]
    assert len(entries) == 1
    return entries[0]


def test_own_host_stage_holds_exactly_the_host_and_its_contract_receipt(tmp_path, capsys):
    project, builder, builds = own_fixture(tmp_path)
    stage = native.prepare_own_host(project, stage_of(project), builder=builder,
                                    **own_options(own_state(), tmp_path))
    assert stage == stage_of(project)
    assert sorted(path.name for path in stage.iterdir()) == ['receipt.json', 'tweakloom-own-host.exe']
    host = (stage / 'tweakloom-own-host.exe').read_bytes()
    assert host == b'authored own host build 0'
    assert json.loads((stage / 'receipt.json').read_text()) == {**OWN_RECEIPT,
                                                                'sha256': hashlib.sha256(host).hexdigest()}
    assert 'Own mods host: built with cargo 1.99.0' in capsys.readouterr().out
    # The pinned workspace-local toolchain from apps/trainer-host/README.md.
    environment = builds[0]
    assert environment['RUSTUP_HOME'] == str(project / '.workbench/rust-toolchains')
    assert environment['CARGO_HOME'] == str(project / '.workbench/rust-cargo')
    assert environment['CARGO_TARGET_DIR'] == str(project / '.workbench/own-host-target')
    assert environment['PATH'].startswith(str(tmp_path / 'profile/.cargo/bin'))
    # Only the requested stage is left behind in staging.
    assert sorted(path.name for path in (project / '.workbench/staging').iterdir()) == ['own-host-a']


def test_missing_toolchain_stages_nothing_and_says_so(tmp_path, capsys):
    project, builder, builds = own_fixture(tmp_path)

    def missing(project, environment):
        raise native.ToolchainMissing('fictional cargo.exe not found')
    assert native.prepare_own_host(project, stage_of(project), builder=builder, toolchain=missing,
                                   base_environment={'USERPROFILE': str(tmp_path)}) is None
    out = capsys.readouterr().out
    assert out == 'Own mods: not packaged - Rust toolchain missing (fictional cargo.exe not found).\n'
    assert builds == []
    assert not stage_of(project).exists()


def test_identical_own_inputs_reuse_the_verified_cache_without_cargo(tmp_path, capsys):
    project, builder, builds = own_fixture(tmp_path)
    state = own_state()
    first = native.prepare_own_host(project, stage_of(project, 'a'), builder=builder, **own_options(state, tmp_path))
    second = native.prepare_own_host(project, stage_of(project, 'b'), builder=builder, **own_options(state, tmp_path))
    assert len(builds) == 1
    assert tree(first) == tree(second)
    assert 'Own mods host: reused verified cache' in capsys.readouterr().out


@pytest.mark.parametrize('changed', ['sources', 'toolchain'])
def test_any_changed_own_input_builds_again(tmp_path, changed):
    project, builder, builds = own_fixture(tmp_path)
    state = own_state()
    native.prepare_own_host(project, stage_of(project, 'a'), builder=builder, **own_options(state, tmp_path))
    state[changed] = {**state[changed], 'edited': 'b'}
    stage = native.prepare_own_host(project, stage_of(project, 'b'), builder=builder, **own_options(state, tmp_path))
    assert len(builds) == 2
    assert (stage / 'tweakloom-own-host.exe').read_bytes() == b'authored own host build 1'


@pytest.mark.parametrize('damage', ['binary', 'binary-and-record', 'receipt-contract', 'record-inputs', 'missing',
                                    'extra'])
def test_damaged_own_cache_entry_falls_back_to_a_verified_cargo_build(tmp_path, damage):
    project, builder, builds = own_fixture(tmp_path)
    state = own_state()
    native.prepare_own_host(project, stage_of(project, 'a'), builder=builder, **own_options(state, tmp_path))
    entry = own_cache_entry(project)
    record = json.loads((entry / 'cache.json').read_text())
    host = entry / 'published/tweakloom-own-host.exe'
    receipt = entry / 'published/receipt.json'
    if damage.startswith('binary'):
        host.write_bytes(b'tampered host')
        if damage == 'binary-and-record':
            # A consistent cache record still has to match the host's own receipt.
            record['files']['tweakloom-own-host.exe'] = hashlib.sha256(b'tampered host').hexdigest()
    elif damage == 'receipt-contract':
        receipt.write_text(json.dumps({**json.loads(receipt.read_text()), 'adapter': 'windows-customer-v1'}))
        record['files']['receipt.json'] = hashlib.sha256(receipt.read_bytes()).hexdigest()
    elif damage == 'record-inputs':
        record['inputs']['sources'] = {'apps/trainer-host/src/bin/own_host.rs': 'other'}
    elif damage == 'missing':
        receipt.unlink()
    else:
        (entry / 'published/notes.txt').write_text('not part of the host')
        record['files']['notes.txt'] = hashlib.sha256(b'not part of the host').hexdigest()
    (entry / 'cache.json').write_text(json.dumps(record))
    stage = native.prepare_own_host(project, stage_of(project, 'b'), builder=builder, **own_options(state, tmp_path))
    assert len(builds) == 2
    assert (stage / 'tweakloom-own-host.exe').read_bytes() == b'authored own host build 1'
    assert json.loads((stage / 'receipt.json').read_text())['adapter'] == 'windows-owner-v1'
    # The refused entry is set aside unread, and the fresh verified build is cached.
    stale = [path.name.startswith('.stale-') for path in (project / '.workbench/own-host-cache').iterdir()]
    assert stale.count(True) == 1
    native.prepare_own_host(project, stage_of(project, 'c'), builder=builder, **own_options(state, tmp_path))
    assert len(builds) == 2


def test_sources_edited_during_an_own_host_build_are_not_cached(tmp_path):
    project, builder, builds = own_fixture(tmp_path)
    seen = iter([{'own_host.rs': 'before'}, {'own_host.rs': 'edited mid-build'},
                 {'own_host.rs': 'before'}, {'own_host.rs': 'before'}])
    options = {**own_options(own_state(), tmp_path), 'fingerprint': lambda *_: next(seen)}
    native.prepare_own_host(project, stage_of(project, 'a'), builder=builder, **options)
    assert not (project / '.workbench/own-host-cache').exists()
    native.prepare_own_host(project, stage_of(project, 'b'), builder=builder, **options)
    assert len(builds) == 2


def test_uncached_own_host_builds_every_time(tmp_path):
    project, builder, builds = own_fixture(tmp_path)
    options = {**own_options(own_state(), tmp_path), 'fingerprint': None}
    for name in ('a', 'b'):
        native.prepare_own_host(project, stage_of(project, name), builder=builder, **options)
    assert len(builds) == 2
    assert not (project / '.workbench/own-host-cache').exists()


def test_failed_or_unacceptable_own_host_build_fails_preparation(tmp_path, monkeypatch):
    project, builder, builds = own_fixture(tmp_path)

    def failing(root, environment):
        raise native.subprocess.CalledProcessError(101, ['cargo'])
    with pytest.raises(native.subprocess.CalledProcessError):
        native.prepare_own_host(project, stage_of(project, 'a'), builder=failing, **own_options(own_state(), tmp_path))
    assert not stage_of(project, 'a').exists()
    monkeypatch.setattr(native, 'OWN_HOST_MAX_BYTES', 8)
    with pytest.raises(ValueError, match='size'):
        native.prepare_own_host(project, stage_of(project, 'b'), builder=builder, **own_options(own_state(), tmp_path))
    assert not stage_of(project, 'b').exists()
    assert not (project / '.workbench/own-host-cache').exists()


def test_own_host_stage_must_be_a_new_staging_folder(tmp_path):
    project, builder, builds = own_fixture(tmp_path)
    with pytest.raises(ValueError, match='staging'):
        native.prepare_own_host(project, project / '.workbench/elsewhere', builder=builder,
                                **own_options(own_state(), tmp_path))
    stage_of(project).mkdir(parents=True)
    with pytest.raises(ValueError, match='already exists'):
        native.prepare_own_host(project, stage_of(project), builder=builder, **own_options(own_state(), tmp_path))
    assert builds == []


def export_with_native(project):
    app = project / '.workbench/exports/runtime-a'
    (app / 'native/x64').mkdir(parents=True)
    (app / 'native/x64/receipt.json').write_text('{}')
    return app


def test_staged_own_host_joins_native_of_the_export(tmp_path):
    project, builder, builds = own_fixture(tmp_path)
    stage = native.prepare_own_host(project, stage_of(project), builder=builder, **own_options(own_state(), tmp_path))
    app = export_with_native(project)
    target = native.add_own_host(project, app, stage)
    assert target == app / 'native/own'
    assert tree(target) == tree(stage)
    assert sorted(path.name for path in (app / 'native').iterdir()) == ['own', 'x64']


@pytest.mark.parametrize('defect', ['live app', 'own exists', 'no native', 'tampered host', 'extra receipt key',
                                    'uppercase hash', 'extra file', 'stage outside staging'])
def test_adding_the_own_host_refuses_anything_but_a_verified_stage_and_an_export(tmp_path, defect):
    project, builder, builds = own_fixture(tmp_path)
    stage = native.prepare_own_host(project, stage_of(project), builder=builder, **own_options(own_state(), tmp_path))
    app = export_with_native(project)
    receipt = json.loads((stage / 'receipt.json').read_text())
    if defect == 'live app':
        app = project / 'app'
        (app / 'native').mkdir(parents=True)
    elif defect == 'own exists':
        (app / 'native/own').mkdir()
    elif defect == 'no native':
        shutil.rmtree(app / 'native')
    elif defect == 'tampered host':
        (stage / 'tweakloom-own-host.exe').write_bytes(b'tampered host')
    elif defect == 'extra receipt key':
        (stage / 'receipt.json').write_text(json.dumps({**receipt, 'features': ['owned-fixture']}))
    elif defect == 'uppercase hash':
        (stage / 'receipt.json').write_text(json.dumps({**receipt, 'sha256': receipt['sha256'].upper()}))
    elif defect == 'extra file':
        (stage / 'tweakloom-owned-runtime-fixture.exe').write_bytes(b'fixture')
    else:
        outside = tmp_path / 'outside'
        shutil.copytree(stage, outside)
        stage = outside
    with pytest.raises(ValueError):
        native.add_own_host(project, app, stage)
    if defect not in ('own exists', 'no native'):
        assert not (app / 'native/own').exists()
    if (app / 'native').is_dir():
        assert not [path for path in (app / 'native').iterdir() if path.name.startswith('.own-')]


def test_own_host_sources_cover_every_file_but_cargo_output_and_refuse_links(tmp_path):
    project = tmp_path / 'project'
    files = {'apps/trainer-host/Cargo.toml': b'[package]', 'apps/trainer-host/Cargo.lock': b'lock',
             'apps/trainer-host/rust-toolchain.toml': b'1.99.0', 'apps/trainer-host/src/bin/own_host.rs': b'fn main',
             'apps/trainer-host/tests/fixtures/target/kept.rs': b'nested target is a source',
             'tools/prepare_native.py': b'script'}
    for relative, data in files.items():
        (project / relative).parent.mkdir(parents=True, exist_ok=True)
        (project / relative).write_bytes(data)
    (project / 'apps/trainer-host/target/release').mkdir(parents=True)
    (project / 'apps/trainer-host/target/release/tweakloom-own-host.exe').write_bytes(b'cargo output')
    (project / 'apps/trainer-host/src/__pycache__').mkdir()
    (project / 'apps/trainer-host/src/__pycache__/x.pyc').write_bytes(b'generated')
    digests = native.own_host_sources(project)
    assert digests == {relative: hashlib.sha256(data).hexdigest() for relative, data in sorted(files.items())}
    (project / 'apps/trainer-host/Cargo.lock').write_bytes(b'lock 2')
    assert native.own_host_sources(project) != digests
    if sys.platform == 'win32':
        import _winapi
        outside = tmp_path / 'outside'
        outside.mkdir()
        _winapi.CreateJunction(str(outside), str(project / 'apps/trainer-host/src/redirected'))
        with pytest.raises(ValueError):
            native.own_host_sources(project)


def test_rust_environment_pins_the_readme_toolchain_and_drops_ambient_build_overrides(tmp_path):
    project = tmp_path / 'project'
    base = {'USERPROFILE': str(tmp_path / 'profile'), 'Path': 'C:\\Windows', 'RUSTFLAGS': '-C debuginfo=2',
            'CARGO_PROFILE_RELEASE_LTO': 'false', 'CARGO_TARGET_DIR': 'C:\\elsewhere', 'RUSTUP_TOOLCHAIN': 'nightly',
            'CC': 'clang', 'CXX': 'clang++', 'CFLAGS_x86_64_pc_windows_msvc': '/Od', 'CL': '/Od', 'INCLUDE': 'x',
            'TEMP': 'C:\\Temp'}
    environment = native.rust_environment(project, base)
    assert environment == {
        'USERPROFILE': str(tmp_path / 'profile'), 'TEMP': 'C:\\Temp', 'RUSTUP_AUTO_INSTALL': '0',
        'RUSTUP_HOME': str(project / '.workbench/rust-toolchains'), 'CARGO_HOME': str(project / '.workbench/rust-cargo'),
        'CARGO_TARGET_DIR': str(project / '.workbench/own-host-target'),
        # The owner host's own profile replaces any ambient CARGO_PROFILE_* override.
        'CARGO_INCREMENTAL': '1', 'CARGO_PROFILE_RELEASE_CODEGEN_UNITS': '16',
        'PATH': str(tmp_path / 'profile/.cargo/bin') + native.os.pathsep + 'C:\\Windows'}


def rust_install(tmp_path):
    project = tmp_path / 'project'
    (project / '.workbench/rust-toolchains/toolchains/1.99.0-x86_64-pc-windows-msvc').mkdir(parents=True)
    proxy = tmp_path / 'profile/.cargo/bin'
    proxy.mkdir(parents=True)
    for name in ('cargo.exe', 'rustc.exe'):
        (proxy / name).write_bytes(b'fictional proxy')
    return project, native.rust_environment(project, {'USERPROFILE': str(tmp_path / 'profile'), 'PATH': ''})


RUSTC_VV = 'rustc 1.99.0 (fictional)\nbinary: rustc\nhost: x86_64-pc-windows-msvc\nrelease: 1.99.0\n'


def completed(argv, code=0, stdout=''):
    return native.subprocess.CompletedProcess(argv, code, stdout, '')


@pytest.mark.parametrize('missing', ['cargo.exe', 'rustc.exe', 'toolchain', 'run fails', 'cannot start'])
def test_an_absent_or_unusable_pinned_toolchain_is_reported_missing(tmp_path, missing):
    project, environment = rust_install(tmp_path)

    def run(argv, **kwargs):
        if missing == 'run fails':
            return completed(argv, 1)
        if missing == 'cannot start':
            raise OSError('fictional spawn failure')
        return completed(argv, 0, RUSTC_VV)
    if missing in ('cargo.exe', 'rustc.exe'):
        (tmp_path / 'profile/.cargo/bin' / missing).unlink()
    elif missing == 'toolchain':
        (project / '.workbench/rust-toolchains/toolchains/1.99.0-x86_64-pc-windows-msvc').rmdir()
    with pytest.raises(native.ToolchainMissing):
        native.rust_toolchain(project, environment, run=run)


def test_pinned_toolchain_identity_and_a_wrong_release_is_refused(tmp_path):
    project, environment = rust_install(tmp_path)
    calls = []

    def run(argv, **kwargs):
        calls.append((Path(argv[0]).name, argv[1:]))
        return completed(argv, 0, RUSTC_VV if 'rustc' in argv[0] else 'cargo 1.99.0\n')
    assert native.rust_toolchain(project, environment, run=run) == {'rustc': RUSTC_VV, 'cargo': 'cargo 1.99.0\n'}
    assert calls == [('rustc.exe', ['+1.99.0', '-vV']), ('cargo.exe', ['+1.99.0', '-vV'])]
    wrong = RUSTC_VV.replace('release: 1.99.0', 'release: 1.98.0')
    with pytest.raises(ValueError, match='1.99.0'):
        native.rust_toolchain(project, environment, run=lambda argv, **kwargs: completed(argv, 0, wrong))


def test_own_host_inputs_record_the_exact_command_and_pinned_folders(tmp_path):
    project, environment = rust_install(tmp_path)
    inputs = native.own_host_inputs(project, environment, {'rustc': RUSTC_VV}, sources=lambda project: {'a': '1'},
                                    linker=lambda: {'msvc': {}, 'sdk': {}})
    assert inputs['command'] == {
        'cargo': ['build', '--locked', '--release', '--manifest-path', 'apps/trainer-host/Cargo.toml',
                  '--bin', 'tweakloom-own-host'],
        'toolchain': '1.99.0',
        'environment': {'RUSTUP_HOME': '.workbench/rust-toolchains', 'CARGO_HOME': '.workbench/rust-cargo',
                        'CARGO_TARGET_DIR': '.workbench/own-host-target'},
        'profile': {'CARGO_INCREMENTAL': '1', 'CARGO_PROFILE_RELEASE_CODEGEN_UNITS': '16'}}
    assert inputs['sources'] == {'a': '1'} and inputs['toolchain'] == {'rustc': RUSTC_VV}
