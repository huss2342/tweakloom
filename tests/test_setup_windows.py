"""Exercise the installer and its build validation with fictional app bytes."""

import hashlib
import os
from pathlib import Path
import subprocess
import sys
import zipfile

import pytest


ROOT = Path(__file__).resolve().parents[1]
BUILDER = ROOT / 'tools/setup_windows.py'
ZIP_NAME = 'Tweakloom-windows-x64.zip'
SETUP_NAME = 'Tweakloom-Setup-windows-x64.exe'


def fixture_zip(folder, launcher=b'fictional launcher', extra=None):
    bundle = folder / ZIP_NAME
    with zipfile.ZipFile(bundle, 'w', zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('Tweakloom.exe', launcher)
        archive.writestr('app/Tweakloom Workbench.exe', b'fictional runtime')
        archive.writestr('app/resources/app.asar', b'fictional desktop')
        if extra is not None:
            archive.writestr(extra, b'fictional extra file')
    return bundle


def build_setup(bundle, digest):
    return subprocess.run([sys.executable, str(BUILDER), str(bundle), str(bundle.with_name(SETUP_NAME)),
                           '--sha256', digest], stdin=subprocess.DEVNULL, capture_output=True, text=True,
                          timeout=30)


def test_build_rejects_a_digest_mismatch(tmp_path):
    bundle = fixture_zip(tmp_path)
    result = build_setup(bundle, '0' * 64)
    assert result.returncode != 0
    assert 'SHA-256' in result.stderr
    assert not bundle.with_name(SETUP_NAME).exists()


def test_build_rejects_a_release_zip_without_its_runtime(tmp_path):
    bundle = tmp_path / ZIP_NAME
    with zipfile.ZipFile(bundle, 'w') as archive:
        archive.writestr('Tweakloom.exe', b'fictional launcher')
    result = build_setup(bundle, hashlib.sha256(bundle.read_bytes()).hexdigest())
    assert result.returncode != 0
    assert 'release ZIP member inventory is incomplete' in result.stderr
    assert not bundle.with_name(SETUP_NAME).exists()


@pytest.mark.parametrize('member', [
    'app/../outside.txt', 'app/COM1.txt', 'app/resource./extra.txt',
    'app/café.exe', 'app/resources/APP.ASAR', 'data/library/local-fixture.json',
])
def test_build_rejects_unapproved_windows_members(tmp_path, member):
    bundle = fixture_zip(tmp_path, extra=member)
    result = build_setup(bundle, hashlib.sha256(bundle.read_bytes()).hexdigest())
    assert result.returncode != 0
    assert 'release ZIP member' in result.stderr
    assert not bundle.with_name(SETUP_NAME).exists()


@pytest.mark.skipif(os.name != 'nt', reason='Windows setup uses the Windows .NET Framework compiler')
def test_setup_installs_and_opens_downloads_without_overwriting(tmp_path):
    compiler = (Path(os.environ['SystemRoot']) /
                'Microsoft.NET/Framework64/v4.0.30319/csc.exe')
    source = tmp_path / 'FictionalLauncher.cs'
    source.write_text('''\
using System;
using System.IO;
class FictionalLauncher {
    static void Main(string[] args) {
        File.WriteAllLines("opened.txt", new[] { Environment.CurrentDirectory, string.Join("|", args) });
    }
}
''', encoding='utf-8')
    fixture = tmp_path / 'FictionalLauncher.exe'
    subprocess.run([str(compiler), '/nologo', '/target:winexe', f'/out:{fixture}', str(source)],
                   check=True, capture_output=True, timeout=20)
    bundle = fixture_zip(tmp_path, launcher=fixture.read_bytes())
    build = build_setup(bundle, hashlib.sha256(bundle.read_bytes()).hexdigest())
    assert build.returncode == 0, build.stdout + build.stderr
    installer = tmp_path / SETUP_NAME
    assert installer.read_bytes().startswith(b'MZ')

    # Invoke the installed setup's entry points without driving its dialog.
    harness = tmp_path / 'Harness.cs'
    harness.write_text('''\
using System;
using System.Diagnostics;
using System.Reflection;
class Harness {
    static int Main(string[] args) {
        try {
            var setup = Assembly.LoadFile(args[0]).GetType("Setup", true);
            var scope = BindingFlags.NonPublic | BindingFlags.Static;
            setup.GetMethod("Install", scope).Invoke(null, new object[] { args[1] });
            using (var process = (Process)setup.GetMethod("OpenDownloads", scope)
                       .Invoke(null, new object[] { args[1] })) {
                if (!process.WaitForExit(10000)) return 2;
                return process.ExitCode;
            }
        } catch (TargetInvocationException failure) {
            Console.Error.WriteLine(failure.InnerException.Message);
            return 1;
        }
    }
}
''', encoding='utf-8')
    runner = tmp_path / 'Harness.exe'
    subprocess.run([str(compiler), '/nologo', f'/out:{runner}', str(harness)], check=True,
                   capture_output=True, timeout=20)
    destination = tmp_path / 'Fresh # installation'
    command = [str(runner), str(installer), str(destination)]
    first = subprocess.run(command, env={**os.environ, 'PATH': ''}, capture_output=True, text=True,
                           timeout=20)
    assert first.returncode == 0, first.stderr
    assert (destination / 'opened.txt').read_text().splitlines() == [str(destination), '--view=downloads']
    assert (destination / 'app/resources/app.asar').read_bytes() == b'fictional desktop'

    user_data = destination / 'user-fixture.txt'
    user_data.write_bytes(b'keep me')
    repeated = subprocess.run(command, capture_output=True, text=True, timeout=20)
    assert repeated.returncode == 1
    assert 'already exists' in repeated.stderr
    assert user_data.read_bytes() == b'keep me'
    assert not list(tmp_path.glob('.tweakloom-setup-*'))
