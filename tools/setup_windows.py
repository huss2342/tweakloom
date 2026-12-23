#!/usr/bin/env python3
"""Build the Windows setup executable from an already verified release ZIP."""

from __future__ import annotations

import argparse
import hmac
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import BadZipFile, ZIP_DEFLATED, ZIP_STORED, ZipFile

from release_windows import (
    APP_FILES, ASSET_LIMIT, ASSET_NAME as ZIP_NAME, CACHE_FILES, COMPANION, ELECTRON_FILES,
    MAINTENANCE_FILES, OWN_FILES, PACKAGES, PYTHON_FILES, ROOT, ROOT_FILES, TOOL_FILES, plain, sha256,
)


ASSET_NAME = 'Tweakloom-Setup-windows-x64.exe'
REQUIRED = frozenset({'Tweakloom.exe', 'app/Tweakloom Workbench.exe', 'app/resources/app.asar'})
MAX_MEMBERS = 4096
MAX_FILE_BYTES = 1024**3
MAX_UNPACKED_BYTES = 4 * 1024**3
WINDOWS_NAME = re.compile(r'[A-Za-z0-9_.+ -]{1,255}')
WINDOWS_DEVICE = re.compile(r'(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)', re.IGNORECASE)
FIXED = frozenset((
    *ROOT_FILES, *(f'app/{name}' for name in (*APP_FILES, *ELECTRON_FILES)),
    *(f'app/maintenance/{name}' for name in MAINTENANCE_FILES),
    *(f'app/maintenance/python/{name}' for name in PYTHON_FILES),
    *(f'app/native/{name}' for name in CACHE_FILES),
    *(f'app/native/own/{name}' for name in OWN_FILES),
    *(f'apps/datapack-sync/{name}' for name in COMPANION),
    *(f'tools/{name}' for name in TOOL_FILES),
))
WHEEL_ROOTS = frozenset(PACKAGES) | frozenset(f'{name}-{version}.dist-info' for name, version in PACKAGES.items())
INSTALL_MANIFEST = """\
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity type="win32" name="Tweakloom.Setup" version="1.0.0.0" processorArchitecture="amd64"/>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security><requestedPrivileges><requestedExecutionLevel level="asInvoker" uiAccess="false"/>
    </requestedPrivileges></security>
  </trustInfo>
</assembly>
"""


def approved_member(name):
    if name in FIXED or re.fullmatch(
        r'(?:app/locales/[A-Za-z0-9_-]+\.pak|src/trainerctl/(?:ui/)?[A-Za-z0-9_-]+\.(?:py|js|css|json)|'
        r'app/maintenance/python/(?:python3t\.dll|vcruntime[0-9]+(?:_[0-9]+)?\.dll|DLLs/[A-Za-z0-9_.-]+\.(?:dll|pyd)))',
        name, re.IGNORECASE,
    ):
        return True
    prefix = 'app/maintenance/python/site-packages/'
    if name.startswith(prefix):
        wheel_path = name.removeprefix(prefix)
        first, _, _ = wheel_path.partition('/')
        return first in WHEEL_ROOTS or re.fullmatch(r'_cffi_backend[\w.-]*\.pyd', wheel_path) is not None
    return False


def verify_payload(bundle, expected_sha256):
    if not re.fullmatch(r'[0-9a-fA-F]{64}', expected_sha256):
        raise ValueError('Expected SHA-256 must have 64 hexadecimal digits')
    bundle = plain(bundle)
    info = bundle.lstat()
    if bundle.name != ZIP_NAME or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not 0 < info.st_size < ASSET_LIMIT:
        raise ValueError(f'Expected an ordinary {ZIP_NAME} release ZIP')
    if not hmac.compare_digest(sha256(bundle), expected_sha256.lower()):
        raise ValueError('Release ZIP SHA-256 does not match the verified asset')

    files = {}
    directories = {}
    total = 0
    with ZipFile(bundle) as archive:
        if len(archive.infolist()) > MAX_MEMBERS:
            raise ValueError('The release ZIP has too many members')
        for entry in archive.infolist():
            name = entry.orig_filename
            parts = name.split('/')
            if (len(name) > 512 or any(not WINDOWS_NAME.fullmatch(part) or part.endswith((' ', '.'))
                                      or WINDOWS_DEVICE.match(part) for part in parts) or not approved_member(name)):
                raise ValueError(f'Unapproved release ZIP member: {name!r}')
            mode = stat.S_IFMT(entry.external_attr >> 16)
            if (name.casefold() in files or mode not in (0, stat.S_IFREG)
                    or entry.external_attr & (stat.FILE_ATTRIBUTE_REPARSE_POINT | stat.FILE_ATTRIBUTE_DIRECTORY)
                    or entry.flag_bits & 1 or entry.compress_type not in (ZIP_STORED, ZIP_DEFLATED)
                    or not 0 <= entry.file_size <= MAX_FILE_BYTES):
                raise ValueError(f'Invalid or duplicate release ZIP member: {name!r}')
            files[name.casefold()] = name
            total += entry.file_size
            for index in range(1, len(parts)):
                parent = '/'.join(parts[:index])
                if directories.setdefault(parent.casefold(), parent) != parent:
                    raise ValueError(f'Aliased release ZIP member: {name!r}')
    if files.keys() & directories.keys() or not REQUIRED <= set(files.values()) or total > MAX_UNPACKED_BYTES:
        raise ValueError('The release ZIP member inventory is incomplete, ambiguous, or too large')
    return bundle


def build_setup(bundle, destination, expected_sha256):
    bundle = verify_payload(bundle, expected_sha256)
    destination = plain(destination.parent) / destination.name
    if destination.name != ASSET_NAME:
        raise ValueError(f'The release asset must be named {ASSET_NAME}')
    if os.path.lexists(destination):
        raise FileExistsError(f'Existing setup executable retained at {destination}')
    if os.name != 'nt':
        raise ValueError('Building Windows setup requires Windows')

    framework = Path(os.environ['SystemRoot']) / 'Microsoft.NET/Framework64/v4.0.30319'
    source = ROOT / 'apps/workbench/scripts/Setup.cs'
    with TemporaryDirectory(prefix='tweakloom-setup-build-', dir=destination.parent) as directory:
        staged = Path(directory) / destination.name
        receipt = staged.with_name('SetupPayload.cs')
        manifest = staged.with_name('Setup.manifest')
        receipt.write_text('internal static class SetupPayload { internal const string Sha256 = "'
                           + expected_sha256.lower() + '"; }\n', encoding='ascii')
        manifest.write_text(INSTALL_MANIFEST, encoding='utf-8')
        subprocess.run([str(framework / 'csc.exe'), '/nologo', '/target:winexe', '/platform:x64', '/optimize+',
                        '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll',
                        f'/reference:{framework / "System.IO.Compression.dll"}',
                        f'/resource:{bundle},Tweakloom.zip,private', f'/win32manifest:{manifest}', f'/out:{staged}',
                        str(source), str(receipt)],
                       check=True)
        if staged.stat().st_size >= ASSET_LIMIT or sha256(bundle) != expected_sha256.lower():
            raise ValueError('The setup executable exceeds the release limit or its ZIP changed during build')
        os.link(staged, destination)
    print(f'Built {destination.name} from the verified release ZIP')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('bundle', type=Path)
    parser.add_argument('destination', type=Path)
    parser.add_argument('--sha256', required=True)
    args = parser.parse_args()
    try:
        build_setup(args.bundle, args.destination, args.sha256)
    except (ValueError, OSError, BadZipFile, subprocess.CalledProcessError) as error:
        parser.exit(1, f'{error}\n')


if __name__ == '__main__':
    main()
