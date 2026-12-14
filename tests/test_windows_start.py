"""Windows bootstrap checks over inert fixtures, without launching an app or installing tools."""

import json
import os
from pathlib import Path
import shutil
import subprocess

import pytest


pytestmark = pytest.mark.skipif(os.name != 'nt', reason='Windows command files')
ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def ready(tmp_path):
    root = tmp_path / 'Tweakloom test # checkout'
    (root / 'tools').mkdir(parents=True)
    for relative in ('tools/start_tweakloom.ps1',):
        shutil.copyfile(ROOT / relative, root / relative)
    for relative in (
        'Tweakloom.exe', 'app/Tweakloom Workbench.exe', 'app/resources/app.asar',
        'app/chrome_elf.dll', 'app/maintenance/node.exe', 'app/maintenance/runtime.json',
        'app/maintenance/python/python.exe', 'app/maintenance/python/python315.dll',
        'app/maintenance/python/python315.zip', 'app/maintenance/python/python315._pth',
        'app/native/x64/receipt.json', 'app/native/x64/tweakloom-trainerlib-host-x64.exe',
        'app/native/x64/tweakloom-trainerlib-bootstrap-x64.dll',
        'app/native/x86/receipt.json', 'app/native/x86/tweakloom-trainerlib-host-x86.exe',
        'app/native/x86/tweakloom-trainerlib-bootstrap-x86.dll',
        'app/native/input/receipt.json', 'app/native/input/trainer-input-x64.exe',
    ):
        file = root / relative
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(b'inert fixture')
    (root / 'app/portable-location.json').write_text('{"schema_version":1}', encoding='utf-8')
    files = [{'path': path, 'size': len(b'inert fixture')} for path in (
        'Tweakloom Workbench.exe', 'resources/app.asar', 'chrome_elf.dll',
    )]
    (root / 'app/portable-manifest.json').write_text(json.dumps({
        'schema_version': 1, 'kind': 'unsigned-developer-viewer-portable', 'files': files,
    }), encoding='utf-8')
    return root


def build(root, *args):
    # No external build prerequisites. A reuse path must work with empty PATH.
    shell = Path(os.environ['SystemRoot'], 'System32/WindowsPowerShell/v1.0/powershell.exe')
    # This fixture launches Windows PowerShell even when CI runs pytest from PowerShell 7.
    env = {**os.environ, 'PATH': '', 'PSModulePath': str(shell.parent / 'Modules')}
    return subprocess.run([str(shell), '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
                           '-File', str(root / 'tools/start_tweakloom.ps1'), 'build', *args],
                          cwd=root.parent, env=env,
                          stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=20)


def test_build_reuses_ready_app_without_build_tools(ready):
    result = build(ready)
    assert result.returncode == 0, result.stdout + result.stderr
    assert 'Using the existing build.' in result.stdout
    assert not (ready / '.workbench/build-tools').exists()


@pytest.mark.parametrize('missing', [
    'app/resources/app.asar', 'app/chrome_elf.dll', 'app/maintenance/python/python315.dll',
])
def test_build_checks_partial_runtime_before_reuse(ready, missing):
    (ready / missing).unlink()
    result = build(ready)
    assert result.returncode != 0
    assert 'Node.js 24.22.3 x64' in result.stdout + result.stderr
    assert 'Using the existing build.' not in result.stdout


def test_explicit_rebuild_bypasses_ready_build(ready):
    result = build(ready, '--rebuild')
    assert result.returncode != 0
    assert 'Node.js 24.22.3 x64' in result.stdout + result.stderr
    assert 'Using the existing build.' not in result.stdout
