"""Real-process tests. Only self-authored fixture DLLs may be passed here."""
import hashlib
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
import ctypes
import msvcrt

ROOT = Path(__file__).resolve().parents[3]
BUILD = ROOT / '.workbench/native-adapter-2026-11-17/trainerlib-host-internal'
parser = argparse.ArgumentParser(add_help=False)
parser.add_argument('--architecture', choices=('x64', 'x86'), default=os.environ.get('TWEAKLOOM_HOST_TEST_ARCH', 'x64'))
parser.add_argument('--build-root', type=Path, default=BUILD)
options, remaining = parser.parse_known_args()
sys.argv = [sys.argv[0], *remaining]
ARCH = options.architecture
BUILD = options.build_root.resolve()
EXE = BUILD / ARCH / f'tweakloom-trainerlib-host-{ARCH}.exe'
FIXTURE = BUILD / ARCH / f'tophat_service_{ARCH}.dll'


class FixtureHarness(unittest.TestCase):
    def setUp(self):
        self.assertTrue(EXE.is_file(), f'Build host first: {EXE}')
        self.temp = tempfile.TemporaryDirectory(prefix='tweakloom-host-', dir=BUILD)
        self.dir = Path(self.temp.name)
        self.dll = self.dir / FIXTURE.name
        shutil.copyfile(FIXTURE, self.dll)
        self.marker = self.dir / 'loaded.marker'
        self.config_marker = self.dir / 'config.marker'
        self.procs = []

    def tearDown(self):
        for p in getattr(self, 'procs', []):
            if p.poll() is None:
                p.kill()
            p.communicate(timeout=5)
        if hasattr(self, 'temp'):
            self.temp.cleanup()

    def start(self, config=None, dll=None, digest=None, extra=(), guardian=False, env_overrides=None):
        dll = dll or self.dll
        digest = digest or hashlib.sha256(dll.read_bytes()).hexdigest()
        env = dict(os.environ, TWEAKLOOM_HOST_FIXTURE_MARKER=str(self.marker),
                   TWEAKLOOM_HOST_FIXTURE_CONFIG=str(self.config_marker))
        env.update(env_overrides or {})
        p = subprocess.Popen([str(EXE), *(['--guardian'] if guardian else []), '--service', str(dll), '--sha256', digest, *extra],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, env=env)
        self.procs.append(p)
        if config is not None:
            p.stdin.write(config + b'\n')
            p.stdin.flush()
        return p

    def reject(self, config=b'{"wandPort":12345,"clientId":"fixture"}', **kwargs):
        p = self.start(config, **kwargs)
        stdout, stderr = p.communicate(timeout=5)
        self.assertNotEqual(p.returncode, 0)
        rows = [json.loads(x) for x in stdout.splitlines()]
        self.assertEqual(rows[-1]['status'], 'start-failed')
        self.assertFalse(any(row['status'] == 'internal-pending' for row in rows),
                         'Admission rejection changed target state')
        self.assertLessEqual(len(stdout), 1024)
        self.assertEqual(stderr, b'')
        self.assertFalse(self.marker.exists(), 'Rejected input executed DllMain')
        return rows[-1]

    def wait_config(self):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if self.config_marker.exists():
                data = self.config_marker.read_bytes()
                if data.endswith(b'\0'):
                    return data
            time.sleep(.01)
        self.fail('Fixture thread did not copy bootstrap config')


class HostTests(FixtureHarness):
    def test_real_load_exact_config_thread_and_eof(self):
        config = b' {"wandPort":12345,"clientId":"fixture","trainerSessionId":"session","dumpBaseDir":"E:\\\\fixture","traceparent":"00-test"} '
        p = self.start(config)
        self.assertEqual(self.wait_config(), config + b'\0')
        self.assertTrue(self.marker.exists())
        stdout, stderr = p.communicate(timeout=5)
        self.assertEqual(p.returncode, 0)
        self.assertEqual([json.loads(x)['status'] for x in stdout.splitlines()], ['loaded', 'started'])
        self.assertEqual(stderr, b'')

    def test_stop_line_exits(self):
        p = self.start(b'{"wandPort":12345,"clientId":"fixture"}')
        self.wait_config()
        stdout, _ = p.communicate(input=b'stop\n', timeout=5)
        self.assertEqual(p.returncode, 0)
        self.assertEqual(len(stdout.splitlines()), 2)

    def test_source_and_ancestor_remain_pinned_until_exit(self):
        p = self.start(b'{"wandPort":12345,"clientId":"fixture"}')
        self.wait_config()
        with self.assertRaises(PermissionError):
            self.dll.open('wb')
        with self.assertRaises(PermissionError):
            self.dll.rename(self.dir / 'moved.dll')
        with self.assertRaises(PermissionError):
            self.dir.rename(self.dir.with_name(self.dir.name + '-moved'))
        p.communicate(timeout=5)
        # Process exit releases source handles; fixture cleanup can now write.
        self.dll.write_bytes(b'released')

    def test_unicode_config_preserved(self):
        config = '{"wandPort":12345,"clientId":"fixture","dumpBaseDir":"E:\\\\例子","operationId":"\\ud83d\\ude00"}'.encode()
        p = self.start(config)
        self.assertEqual(self.wait_config(), config + b'\0')
        p.communicate(timeout=5)
        self.assertEqual(p.returncode, 0)

    def test_invalid_control_line_fails_bounded(self):
        p = self.start(b'{"wandPort":12345,"clientId":"fixture"}')
        self.wait_config()
        stdout, stderr = p.communicate(input=b'execute\n', timeout=5)
        self.assertNotEqual(p.returncode, 0)
        rows = [json.loads(x) for x in stdout.splitlines()]
        self.assertEqual(rows[-1]['stage'], 'control')
        self.assertLess(len(stdout), 1024)
        self.assertEqual(stderr, b'')

    def test_uppercase_hash_accepted(self):
        digest = hashlib.sha256(self.dll.read_bytes()).hexdigest().upper()
        p = self.start(b'{"wandPort":12345,"clientId":"fixture"}', digest=digest)
        self.wait_config()
        p.communicate(timeout=5)
        self.assertEqual(p.returncode, 0)

    def test_hash_mismatch_before_load(self):
        self.assertEqual(self.reject(digest='0' * 64)['stage'], 'hash')

    def test_bad_hash_shape_before_load(self):
        self.assertEqual(self.reject(digest='x' * 64)['stage'], 'arguments')

    def test_wrong_machine_before_load(self):
        data = bytearray(self.dll.read_bytes())
        pe = int.from_bytes(data[0x3c:0x40], 'little')
        data[pe + 4:pe + 6] = (0x14c if ARCH == 'x64' else 0x8664).to_bytes(2, 'little')
        self.dll.write_bytes(data)
        self.assertEqual(self.reject()['stage'], 'pe')

    def test_invalid_pe_before_load(self):
        data = bytearray(self.dll.read_bytes())
        data[:2] = b'xx'
        self.dll.write_bytes(data)
        self.assertEqual(self.reject()['stage'], 'pe')

    def test_fixed_service_basename_required(self):
        other = self.dir / 'arbitrary.dll'
        shutil.copyfile(self.dll, other)
        self.assertEqual(self.reject(dll=other)['stage'], 'path')

    def test_device_path_rejected(self):
        self.assertEqual(self.reject(dll=Path('\\\\?\\' + str(self.dll)), digest='0' * 64)['stage'], 'path')

    def test_alternate_stream_rejected(self):
        self.assertEqual(self.reject(dll=Path(str(self.dll) + ':stream'), digest='0' * 64)['stage'], 'path')

    def test_hardlink_before_load(self):
        os.link(self.dll, self.dir / 'hardlink.dll')
        self.assertEqual(self.reject()['stage'], 'path')

    def test_existing_writer_prevents_load(self):
        with self.dll.open('r+b'):
            self.assertEqual(self.reject()['stage'], 'path')

    def test_junction_ancestor_before_load(self):
        real = self.dir / 'real'
        real.mkdir()
        shutil.copyfile(self.dll, real / self.dll.name)
        junction = self.dir / 'junction'
        subprocess.run(['cmd', '/d', '/c', 'mklink', '/J', str(junction), str(real)],
                       check=True, capture_output=True)
        try:
            self.assertEqual(self.reject(dll=junction / self.dll.name)['stage'], 'path')
        finally:
            junction.rmdir()

    def test_relative_path_before_load(self):
        self.assertEqual(self.reject(dll=Path(os.path.relpath(self.dll)), digest='0' * 64)['stage'], 'path')

    def test_dotdot_path_before_load(self):
        (self.dir / 'child').mkdir()
        self.assertEqual(self.reject(dll=self.dir / 'child/..' / self.dll.name)['stage'], 'path')

    def test_unrecognized_export_cli_rejected(self):
        self.assertEqual(self.reject(extra=('--export', 'Run'))['stage'], 'arguments')

    def test_config_missing_port(self):
        self.reject(b'{"clientId":"fixture"}')

    def test_config_bad_port(self):
        for value in (b'0', b'65536', b'-1', b'1.5', b'1e3', b'"12345"', b'true'):
            with self.subTest(value=value):
                self.reject(b'{"wandPort":' + value + b',"clientId":"fixture"}')

    def test_config_duplicate_key(self):
        self.reject(b'{"wandPort":1,"wandPort":2,"clientId":"fixture"}')

    def test_config_escaped_duplicate_key(self):
        self.reject(b'{"wandPort":1,"\\u0077andPort":2,"clientId":"fixture"}')

    def test_config_unknown_field(self):
        self.reject(b'{"wandPort":12345,"clientId":"fixture","command":"Run"}')

    def test_config_embedded_nul(self):
        self.reject(b'{"wandPort":12345,"clientId":"fixture\0"}')

    def test_config_escaped_nul(self):
        self.reject(b'{"wandPort":12345,"clientId":"fixture\\u0000"}')

    def test_config_invalid_utf8(self):
        self.reject(b'{"wandPort":12345,"clientId":"\xff"}')

    def test_config_trailing_data(self):
        self.reject(b'{"wandPort":12345,"clientId":"fixture"}{}')

    def test_config_empty_identifier(self):
        self.reject(b'{"wandPort":12345,"clientId":""}')

    def test_config_nested_object(self):
        self.reject(b'{"wandPort":12345,"clientId":{}}')

    def test_config_unpaired_surrogate(self):
        self.reject(b'{"wandPort":12345,"clientId":"fixture","operationId":"\\ud800"}')

    def test_config_long_identifier(self):
        self.reject(b'{"wandPort":12345,"clientId":"' + b'x' * 129 + b'"}')

    def test_config_oversized_line(self):
        self.reject(b' ' * 16385)

    def test_config_eof_before_line(self):
        p = self.start()
        stdout, _ = p.communicate(input=b'{"wandPort":12345,"clientId":"fixture"}', timeout=5)
        self.assertNotEqual(p.returncode, 0)
        self.assertEqual(json.loads(stdout)['stage'], 'config')
        self.assertFalse(self.marker.exists())

    def test_missing_export_reports_failure(self):
        shutil.copyfile(BUILD / ARCH / 'missing-export.dll', self.dll)
        p = self.start(b'{"wandPort":12345,"clientId":"fixture"}')
        stdout, _ = p.communicate(timeout=5)
        rows = [json.loads(x) for x in stdout.splitlines()]
        self.assertEqual([x['status'] for x in rows], ['loaded', 'start-failed'])
        self.assertEqual(rows[-1]['stage'], 'export')
        self.assertTrue(self.marker.exists())
        self.assertFalse(self.config_marker.exists())

    def test_loader_failure_reports_win32(self):
        shutil.copyfile(BUILD / ARCH / 'refuse-load.dll', self.dll)
        p = self.start(b'{"wandPort":12345,"clientId":"fixture"}')
        stdout, stderr = p.communicate(timeout=5)
        row = json.loads(stdout)
        self.assertEqual(row['status'], 'start-failed')
        self.assertEqual(row['stage'], 'load')
        self.assertGreater(row['win32'], 0)
        self.assertNotEqual(p.returncode, 0)
        self.assertEqual(stderr, b'')
        self.assertTrue(self.marker.exists())
        self.assertFalse(self.config_marker.exists())


kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
kernel32.OpenProcess.restype = ctypes.c_void_p
kernel32.OpenProcess.argtypes = (ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32)
kernel32.WaitForSingleObject.argtypes = (ctypes.c_void_p, ctypes.c_uint32)
kernel32.CloseHandle.argtypes = (ctypes.c_void_p,)
kernel32.PeekNamedPipe.argtypes = (ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32,
                                 ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p)


class GuardianTests(FixtureHarness):
    proofs = []

    def guarded_line(self, process):
        deadline = time.monotonic() + 5
        handle = msvcrt.get_osfhandle(process.stdout.fileno())
        while time.monotonic() < deadline:
            available = ctypes.c_uint32()
            if kernel32.PeekNamedPipe(handle, None, 0, None, ctypes.byref(available), None) and available.value:
                row = json.loads(process.stdout.readline())
                self.assertEqual(row['status'], 'guarded')
                return row
            self.assertIsNone(process.poll(), 'Guardian exited before custody record')
            time.sleep(.01)
        self.fail('Guardian did not report custody within 5 seconds')

    def owned_worker(self, row):
        handle = kernel32.OpenProcess(0x100000, False, row['workerPid'])
        self.assertTrue(handle, 'Could not retain authored worker lifetime handle')
        self.addCleanup(kernel32.CloseHandle, handle)
        return handle

    def retired(self, handle, row, scenario):
        self.assertEqual(kernel32.WaitForSingleObject(handle, 5000), 0, 'Owned worker remained alive')
        self.proofs.append({'scenario': scenario, 'guardian_pid': row['pid'],
                            'worker_pid': row['workerPid'], 'worker_retired': True})

    def test_guardian_exact_bootstrap(self):
        config = b' {"wandPort":12345,"clientId":"fixture","trainerSessionId":"fixture-session"} '
        p = self.start(config, guardian=True)
        # Keep stdin open until the real fixture thread copies config.
        row = self.guarded_line(p)
        handle = self.owned_worker(row)
        self.assertEqual(self.wait_config(), config + b'\0')
        stdout, stderr = p.communicate(timeout=7)
        self.assertEqual(p.returncode, 0)
        self.assertEqual([json.loads(x)['status'] for x in stdout.splitlines()], ['loaded', 'started'])
        self.assertEqual(stderr, b'')
        self.retired(handle, row, 'normal-eof')

    def test_guardian_killed_retires_worker(self):
        p = self.start(b'{"wandPort":12345,"clientId":"fixture"}', guardian=True)
        row = self.guarded_line(p)
        handle = self.owned_worker(row)
        self.wait_config()
        p.kill()
        p.communicate(timeout=7)
        self.retired(handle, row, 'guardian-killed')

    def test_guardian_hanging_attach_bounded(self):
        shutil.copyfile(BUILD / ARCH / 'hang-attach.dll', self.dll)
        p = self.start(b'{"wandPort":12345,"clientId":"fixture"}', guardian=True)
        row = self.guarded_line(p)
        handle = self.owned_worker(row)
        deadline = time.monotonic() + 5
        while not self.marker.exists() and time.monotonic() < deadline:
            time.sleep(.01)
        self.assertTrue(self.marker.exists())
        began = time.monotonic()
        p.communicate(timeout=7)
        self.assertLess(time.monotonic() - began, 6)
        self.assertNotEqual(p.returncode, 0)
        self.retired(handle, row, 'hanging-dll-attach')

    def test_guardian_hanging_detach_bounded(self):
        shutil.copyfile(BUILD / ARCH / 'hang-detach.dll', self.dll)
        p = self.start(b'{"wandPort":12345,"clientId":"fixture"}', guardian=True)
        row = self.guarded_line(p)
        handle = self.owned_worker(row)
        self.wait_config()
        began = time.monotonic()
        p.communicate(timeout=7)
        self.assertLess(time.monotonic() - began, 6)
        self.assertNotEqual(p.returncode, 0)
        self.retired(handle, row, 'hanging-dll-detach')

    def test_guardian_blocked_output_does_not_block_eof_cleanup(self):
        shutil.copyfile(BUILD / ARCH / 'output-flood.dll', self.dll)
        p = self.start(b'{"wandPort":12345,"clientId":"fixture"}', guardian=True)
        row = self.guarded_line(p)
        handle = self.owned_worker(row)
        self.wait_config()
        # Stop reading stdout/stderr while the fixture fills both pipe paths.
        time.sleep(.1)
        began = time.monotonic()
        p.stdin.close()
        p.stdin = None
        p.wait(timeout=7)
        self.assertLess(time.monotonic() - began, 6)
        stdout, stderr = p.communicate(timeout=1)
        self.assertLessEqual(len(stdout) + len(stderr) + 256, 65536)
        self.assertNotEqual(p.returncode, 0)
        self.retired(handle, row, 'output-backpressure-eof')

    def test_guardian_input_overflow_terminates_hung_worker(self):
        shutil.copyfile(BUILD / ARCH / 'hang-attach.dll', self.dll)
        p = self.start(b'{"wandPort":12345,"clientId":"fixture"}', guardian=True)
        row = self.guarded_line(p)
        handle = self.owned_worker(row)
        deadline = time.monotonic() + 5
        while not self.marker.exists() and time.monotonic() < deadline:
            time.sleep(.01)
        self.assertTrue(self.marker.exists())
        stdout, stderr = p.communicate(input=b'x' * 32768, timeout=7)
        self.assertIn(b'guardian-input-limit', stdout)
        self.assertLess(len(stdout) + len(stderr), 1024)
        self.assertNotEqual(p.returncode, 0)
        self.retired(handle, row, 'input-overflow')

    def test_guardian_child_creation_denied(self):
        shutil.copyfile(BUILD / ARCH / 'deny-child.dll', self.dll)
        shutil.copyfile(BUILD / ARCH / 'fixture-child.exe', self.dir / 'fixture-child.exe')
        p = self.start(b'{"wandPort":12345,"clientId":"fixture"}', guardian=True)
        row = self.guarded_line(p)
        handle = self.owned_worker(row)
        self.wait_config()
        marker = self.dir / 'child-creation.marker'
        deadline = time.monotonic() + 5
        while not marker.exists() and time.monotonic() < deadline:
            time.sleep(.01)
        denial = int.from_bytes(marker.read_bytes(), 'little')
        self.assertIn(denial, (5, 367, 1816), 'Child failed for a reason other than process/job restrictions')
        self.assertFalse((self.dir / 'spawned.marker').exists())
        p.communicate(timeout=7)
        self.assertEqual(p.returncode, 0)
        self.retired(handle, row, 'child-creation-denied')
        self.proofs[-1]['child_creation_win32'] = denial

    def test_guardian_environment_allowlist(self):
        p = self.start(b'{"wandPort":12345,"clientId":"fixture"}', guardian=True,
                       env_overrides={'TWEAKLOOM_FAKE_SECRET': 'authored-test-value'})
        row = self.guarded_line(p)
        handle = self.owned_worker(row)
        self.wait_config()
        self.assertEqual(int.from_bytes((self.dir / 'environment.marker').read_bytes(), 'little'), 0)
        p.communicate(timeout=7)
        self.assertEqual(p.returncode, 0)
        self.retired(handle, row, 'environment-allowlist')

    def test_guardian_output_overflow_bounded(self):
        shutil.copyfile(BUILD / ARCH / 'output-flood.dll', self.dll)
        p = self.start(b'{"wandPort":12345,"clientId":"fixture"}', guardian=True)
        row = self.guarded_line(p)
        handle = self.owned_worker(row)
        self.wait_config()
        stdout, stderr = p.communicate(timeout=7)
        self.assertTrue(self.config_marker.exists(), 'Overflow fixture never reached its entry thread')
        self.assertLessEqual(len(stdout) + len(stderr) + len(json.dumps(row)) + 2, 65536)
        self.assertNotEqual(p.returncode, 0)
        self.assertIn(b'guardian-output-limit', stdout)
        self.retired(handle, row, 'output-overflow')

    def test_guardian_failed_setup_never_loads(self):
        digest = hashlib.sha256(self.dll.read_bytes()).hexdigest()
        env = dict(os.environ, TWEAKLOOM_HOST_FIXTURE_MARKER=str(self.marker),
                   TWEAKLOOM_HOST_FIXTURE_CONFIG=str(self.config_marker))
        p = subprocess.Popen([str(BUILD / ARCH / 'job-limit-launcher.exe'), str(EXE),
                              '--guardian', '--service', str(self.dll), '--sha256', digest],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
        self.procs.append(p)
        stdout, stderr = p.communicate(input=b'{"wandPort":12345,"clientId":"fixture"}\n', timeout=7)
        self.assertNotEqual(p.returncode, 0)
        rows = [json.loads(x) for x in stdout.splitlines()]
        self.assertIn(rows[-1]['stage'], ('guardian-create', 'guardian-assign'))
        self.assertEqual(stderr, b'')
        self.assertFalse(self.marker.exists())

    def test_guardian_eof_without_config_retires_worker(self):
        p = self.start(guardian=True)
        row = self.guarded_line(p)
        handle = self.owned_worker(row)
        p.communicate(timeout=7)
        self.assertNotEqual(p.returncode, 0)
        self.assertFalse(self.marker.exists())
        self.retired(handle, row, 'eof-before-bootstrap')


class PinTests(FixtureHarness):
    config = b'{"wandPort":12345,"clientId":"fixture"}'

    def setUp(self):
        super().setUp()
        self.dependencies = self.dir / 'deps'
        self.dependencies.mkdir()
        self.dep = self.dependencies / 'dependency.dll'
        self.trainer = self.dependencies / 'trainer.dll'
        shutil.copyfile(FIXTURE, self.dep)
        shutil.copyfile(FIXTURE, self.trainer)

    def pin(self, path, digest=None):
        return ('--pin', str(path), digest or hashlib.sha256(path.read_bytes()).hexdigest())

    def test_dependency_and_trainer_pins_before_bootstrap(self):
        p = self.start(self.config, extra=(*self.pin(self.dep), *self.pin(self.trainer)))
        first = p.stdout.readline()
        self.assertEqual(json.loads(first)['status'], 'loaded')
        self.assertEqual(self.wait_config(), self.config + b'\0')
        stdout, stderr = p.communicate(timeout=5)
        self.assertEqual([json.loads(x)['status'] for x in stdout.splitlines()], ['started'])
        self.assertEqual(p.returncode, 0)
        self.assertEqual(stderr, b'')

    def test_eight_pins_accepted(self):
        paths = []
        for index in range(8):
            path = self.dependencies / f'dependency-{index}.dll'
            shutil.copyfile(FIXTURE, path)
            paths.append(path)
        extra = tuple(item for path in paths for item in self.pin(path))
        p = self.start(self.config, extra=extra)
        self.wait_config()
        with self.assertRaises(PermissionError):
            paths[-1].open('wb')
        p.communicate(timeout=5)
        self.assertEqual(p.returncode, 0)

    def test_bad_last_pin_hash_rejects_before_service(self):
        row = self.reject(extra=(*self.pin(self.dep), *self.pin(self.trainer, '0' * 64)))
        self.assertEqual(row['stage'], 'pin-hash')

    def test_pin_wrong_machine_rejects_before_service(self):
        data = bytearray(self.dep.read_bytes())
        pe = int.from_bytes(data[0x3c:0x40], 'little')
        data[pe + 4:pe + 6] = (0x14c if ARCH == 'x64' else 0x8664).to_bytes(2, 'little')
        self.dep.write_bytes(data)
        self.assertEqual(self.reject(extra=self.pin(self.dep))['stage'], 'pin-pe')

    def test_pin_non_dll_pe_rejects_before_service(self):
        data = bytearray(self.dep.read_bytes())
        pe = int.from_bytes(data[0x3c:0x40], 'little')
        flags = int.from_bytes(data[pe + 22:pe + 24], 'little')
        data[pe + 22:pe + 24] = (flags & ~0x2000).to_bytes(2, 'little')
        self.dep.write_bytes(data)
        self.assertEqual(self.reject(extra=self.pin(self.dep))['stage'], 'pin-pe')

    def test_missing_pin_rejects_before_service(self):
        self.assertEqual(self.reject(extra=self.pin(self.dependencies / 'missing.dll', '0' * 64))['stage'], 'pin-path')

    def test_hardlinked_pin_rejects_before_service(self):
        os.link(self.dep, self.dependencies / 'alias.dll')
        self.assertEqual(self.reject(extra=self.pin(self.dep))['stage'], 'pin-path')

    def test_writable_pin_rejects_before_service(self):
        with self.dep.open('r+b'):
            self.assertEqual(self.reject(extra=self.pin(self.dep))['stage'], 'pin-path')

    def test_reparse_pin_ancestor_rejects_before_service(self):
        junction = self.dir / 'deps-junction'
        subprocess.run(['cmd', '/d', '/c', 'mklink', '/J', str(junction), str(self.dependencies)],
                       check=True, capture_output=True)
        try:
            self.assertEqual(self.reject(extra=self.pin(junction / self.dep.name))['stage'], 'pin-path')
        finally:
            junction.rmdir()

    def test_dependencies_and_ancestors_held_until_exit(self):
        p = self.start(self.config, extra=(*self.pin(self.dep), *self.pin(self.trainer)))
        self.wait_config()
        for path in (self.dep, self.trainer):
            with self.assertRaises(PermissionError):
                path.open('wb')
            with self.assertRaises(PermissionError):
                path.unlink()
            with self.assertRaises(PermissionError):
                path.rename(path.with_name('renamed.dll'))
        with self.assertRaises(PermissionError):
            self.dependencies.rename(self.dir / 'moved-deps')
        p.communicate(timeout=5)
        self.assertEqual(p.returncode, 0)
        self.dep.write_bytes(b'handles released')

    def test_guardian_forwards_and_retains_all_pins(self):
        p = self.start(self.config, guardian=True, extra=(*self.pin(self.dep), *self.pin(self.trainer)))
        self.wait_config()
        for path in (self.dep, self.trainer):
            with self.assertRaises(PermissionError):
                path.open('wb')
        stdout, stderr = p.communicate(timeout=7)
        self.assertEqual([json.loads(x)['status'] for x in stdout.splitlines()], ['guarded', 'loaded', 'started'])
        self.assertEqual(p.returncode, 0)
        self.assertEqual(stderr, b'')

    def test_guardian_forwards_wrong_pin_hash_rejection(self):
        p = self.start(self.config, guardian=True, extra=self.pin(self.dep, '0' * 64))
        stdout, _ = p.communicate(timeout=7)
        rows = [json.loads(x) for x in stdout.splitlines()]
        self.assertEqual(rows[-1]['stage'], 'pin-hash')
        self.assertNotEqual(p.returncode, 0)
        self.assertFalse(self.marker.exists())

    def test_duplicate_pin_paths_reject(self):
        second = ('--pin', str(self.dep).upper().replace('\\', '/'), self.pin(self.dep)[2])
        self.assertEqual(self.reject(extra=(*self.pin(self.dep), *second))['stage'], 'arguments')

    def test_service_cannot_repeat_as_pin(self):
        self.assertEqual(self.reject(extra=self.pin(self.dll))['stage'], 'arguments')

    def test_more_than_eight_pins_reject(self):
        paths = []
        for index in range(9):
            path = self.dependencies / f'excess-{index}.dll'
            shutil.copyfile(FIXTURE, path)
            paths.append(path)
        extra = tuple(item for path in paths for item in self.pin(path))
        self.assertEqual(self.reject(extra=extra)['stage'], 'arguments')

    def test_malformed_pin_arguments_reject(self):
        for extra in (('--pin',), ('--pin', str(self.dep)), ('--pin', str(self.dep), 'x' * 64),
                      ('--pins', str(self.dep), '0' * 64)):
            with self.subTest(extra=extra):
                self.assertEqual(self.reject(extra=extra)['stage'], 'arguments')


class FileTime(ctypes.Structure):
    _fields_ = [('low', ctypes.c_uint32), ('high', ctypes.c_uint32)]


kernel32.GetProcessTimes.argtypes = (ctypes.c_void_p, ctypes.POINTER(FileTime), ctypes.POINTER(FileTime),
                                    ctypes.POINTER(FileTime), ctypes.POINTER(FileTime))


class TargetTests(FixtureHarness):
    config = b'{"wandPort":12345,"clientId":"fixture"}'

    def target(self, exit259=False):
        process = subprocess.Popen([str(BUILD / ARCH / 'fixture-target.exe'), *(['exit259'] if exit259 else [])],
                                   stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.procs.append(process)
        handle = kernel32.OpenProcess(0x100000 | 0x1000, False, process.pid)
        self.assertTrue(handle)
        try:
            creation, end, kernel, user = FileTime(), FileTime(), FileTime(), FileTime()
            self.assertTrue(kernel32.GetProcessTimes(handle, ctypes.byref(creation), ctypes.byref(end),
                                                    ctypes.byref(kernel), ctypes.byref(user)))
            return process, (creation.high << 32) | creation.low
        finally:
            kernel32.CloseHandle(handle)

    def identity(self, process, creation):
        return ('--target', str(process.pid), str(creation))

    def test_matching_identity_bootstraps_and_target_survives_close(self):
        target, creation = self.target()
        p = self.start(self.config, extra=self.identity(target, creation))
        row = json.loads(p.stdout.readline())
        self.assertEqual(row['status'], 'loaded')
        self.wait_config()
        p.communicate(timeout=5)
        self.assertEqual(p.returncode, 0)
        self.assertIsNone(target.poll(), 'Host terminated target process')

    def test_wrong_creation_rejects_before_dllmain(self):
        target, creation = self.target()
        self.assertEqual(self.reject(extra=self.identity(target, creation + 1))['stage'], 'target-identity')
        self.assertIsNone(target.poll())

    def test_retired_target_rejects_before_dllmain(self):
        target, creation = self.target()
        target.communicate(timeout=5)
        row = self.reject(extra=self.identity(target, creation))
        self.assertIn(row['stage'], ('target-open', 'target-state'))

    def test_retired_exit259_is_not_still_active(self):
        target, creation = self.target(exit259=True)
        target.communicate(timeout=5)
        self.assertEqual(target.returncode, 259)
        row = self.reject(extra=self.identity(target, creation))
        self.assertIn(row['stage'], ('target-open', 'target-state'))

    def test_nonexistent_target_rejects_before_dllmain(self):
        self.assertEqual(self.reject(extra=('--target', '4294967295', '1'))['stage'], 'target-open')

    def test_guardian_forwards_identity_and_does_not_custody_target(self):
        target, creation = self.target()
        p = self.start(self.config, guardian=True, extra=self.identity(target, creation))
        row = GuardianTests.guarded_line(self, p)
        self.assertGreater(row['workerPid'], 0)
        self.wait_config()
        p.kill()
        p.communicate(timeout=7)
        self.assertIsNone(target.poll(), 'Target was included in worker Job')

    def test_guardian_forwards_identity_mismatch(self):
        target, creation = self.target()
        p = self.start(self.config, guardian=True, extra=self.identity(target, creation + 1))
        stdout, _ = p.communicate(timeout=7)
        self.assertEqual(json.loads(stdout.splitlines()[-1])['stage'], 'target-identity')
        self.assertNotEqual(p.returncode, 0)
        self.assertFalse(self.marker.exists())

    def test_eight_pins_then_target_accepted(self):
        target, creation = self.target()
        extra = []
        for index in range(8):
            path = self.dir / f'bound-{index}.dll'
            shutil.copyfile(FIXTURE, path)
            extra.extend(('--pin', str(path), hashlib.sha256(path.read_bytes()).hexdigest()))
        p = self.start(self.config, extra=(*extra, *self.identity(target, creation)))
        self.wait_config()
        p.communicate(timeout=5)
        self.assertEqual(p.returncode, 0)

    def test_target_must_follow_all_pins(self):
        target, creation = self.target()
        extra = (*self.identity(target, creation), '--pin', str(self.dll), '0' * 64)
        self.assertEqual(self.reject(extra=extra)['stage'], 'arguments')

    def test_duplicate_target_rejects(self):
        target, creation = self.target()
        identity = self.identity(target, creation)
        self.assertEqual(self.reject(extra=(*identity, *identity))['stage'], 'arguments')

    def test_malformed_target_decimals_reject(self):
        for pid, creation in [('0', '1'), ('01', '1'), ('-1', '1'), ('4294967296', '1'),
                              ('1', '0'), ('1', '01'), ('1', '-1'), ('1', '1.5'),
                              ('1', '18446744073709551616'), ('1', '1e4')]:
            with self.subTest(pid=pid, creation=creation):
                self.assertEqual(self.reject(extra=('--target', pid, creation))['stage'], 'arguments')

    def test_incomplete_target_arguments_reject(self):
        for extra in (('--target',), ('--target', '1')):
            with self.subTest(extra=extra):
                self.assertEqual(self.reject(extra=extra)['stage'], 'arguments')


class InternalTests(FixtureHarness):
    config = TargetTests.config
    target = TargetTests.target
    identity = TargetTests.identity
    def internal(self, target, creation, bootstrap=None, digest=None, pins=()):
        bootstrap = bootstrap or BUILD / ARCH / f'tweakloom-trainerlib-bootstrap-{ARCH}.dll'
        digest = digest or hashlib.sha256(bootstrap.read_bytes()).hexdigest()
        return ('--in-process', '--bootstrap', str(bootstrap), '--bootstrap-sha256', digest,
                *pins, *self.identity(target, creation))

    def test_internal_starts_exact_bytes_inside_target(self):
        target, creation = self.target()
        config = b' {"wandPort":12345,"clientId":"internal-fixture","trainerSessionId":"session"} '
        p = self.start(config, extra=self.internal(target, creation), guardian=True)
        self.assertEqual(self.wait_config(), config + b'\0')
        self.assertEqual(int.from_bytes((self.dir / 'process.marker').read_bytes(), 'little'), target.pid)
        stdout, stderr = p.communicate(timeout=7)
        self.assertEqual(p.returncode, 0, stdout)
        self.assertEqual([json.loads(x)['status'] for x in stdout.splitlines()],
                         ['guarded', 'internal-pending', 'loaded', 'started'])
        self.assertEqual(stderr, b'')
        self.assertIsNone(target.poll(), 'Internal host killed target')

    def test_internal_requires_target(self):
        self.assertEqual(self.reject(extra=('--in-process', '--bootstrap', f'E:\\tweakloom-trainerlib-bootstrap-{ARCH}.dll',
                                            '--bootstrap-sha256', '0' * 64))['stage'], 'arguments')

    def test_internal_wrong_bootstrap_hash_before_service(self):
        target, creation = self.target()
        row = self.reject(extra=self.internal(target, creation, digest='0' * 64))
        self.assertEqual(row['stage'], 'bootstrap-hash')

    def test_internal_reinjection_rejected_and_target_survives(self):
        target, creation = self.target()
        p = self.start(self.config, extra=self.internal(target, creation))
        self.wait_config()
        p.communicate(timeout=7)
        # First service marker already exists; second failure must precede remote work.
        again = self.start(self.config, extra=self.internal(target, creation))
        stdout, _ = again.communicate(timeout=7)
        self.assertNotEqual(again.returncode, 0)
        self.assertEqual(json.loads(stdout.splitlines()[-1])['stage'], 'internal-present')
        self.assertFalse(any(json.loads(x)['status'] == 'internal-pending' for x in stdout.splitlines()))
        self.assertIsNone(target.poll())

    def test_internal_wrong_birth_rejects_before_target_dllmain(self):
        target, creation = self.target()
        self.assertEqual(self.reject(extra=self.internal(target, creation + 1))['stage'], 'target-identity')
        self.assertIsNone(target.poll())

    def test_internal_retired_target_rejects_before_dllmain(self):
        target, creation = self.target()
        target.communicate(timeout=5)
        self.assertIn(self.reject(extra=self.internal(target, creation))['stage'], ('target-open', 'target-state'))

    def test_internal_bad_service_hash_before_any_remote_dispatch(self):
        target, creation = self.target()
        self.assertEqual(self.reject(extra=self.internal(target, creation), digest='0' * 64)['stage'], 'hash')

    def test_internal_wrong_service_machine_before_remote_dispatch(self):
        target, creation = self.target()
        data = bytearray(self.dll.read_bytes())
        pe = int.from_bytes(data[60:64], 'little')
        data[pe + 4:pe + 6] = (0x14c if ARCH == 'x64' else 0x8664).to_bytes(2, 'little')
        self.dll.write_bytes(data)
        self.assertEqual(self.reject(extra=self.internal(target, creation))['stage'], 'pe')

    def test_internal_missing_or_hardlinked_bootstrap_before_dllmain(self):
        target, creation = self.target()
        boot = self.dir / f'tweakloom-trainerlib-bootstrap-{ARCH}.dll'
        self.assertEqual(self.reject(extra=self.internal(target, creation, boot, '0' * 64))['stage'], 'bootstrap-path')
        os.link(BUILD / ARCH / boot.name, boot)
        self.assertEqual(self.reject(extra=self.internal(target, creation, boot))['stage'], 'bootstrap-path')

    def test_internal_wrong_bootstrap_machine_before_dllmain(self):
        target, creation = self.target()
        boot = self.dir / f'tweakloom-trainerlib-bootstrap-{ARCH}.dll'
        data = bytearray((BUILD / ARCH / boot.name).read_bytes())
        pe = int.from_bytes(data[60:64], 'little')
        data[pe + 4:pe + 6] = (0x14c if ARCH == 'x64' else 0x8664).to_bytes(2, 'little')
        boot.write_bytes(data)
        self.assertEqual(self.reject(extra=self.internal(target, creation, boot))['stage'], 'bootstrap-pe')

    def test_internal_bad_final_pin_rejects_before_remote_dispatch(self):
        target, creation = self.target()
        dependency = self.dir / 'fixture-dependency.dll'
        shutil.copyfile(FIXTURE, dependency)
        self.assertEqual(self.reject(extra=self.internal(target, creation,
            pins=('--pin', str(dependency), '0' * 64)))['stage'], 'pin-hash')

    def test_internal_bootstrap_reparse_ancestor_rejects_before_dllmain(self):
        target, creation = self.target()
        linked = self.dir / 'linked'
        proc = subprocess.run(['cmd', '/d', '/c', 'mklink', '/J', str(linked), str(BUILD / ARCH)],
                              capture_output=True)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        try:
            boot = linked / f'tweakloom-trainerlib-bootstrap-{ARCH}.dll'
            self.assertEqual(self.reject(extra=self.internal(target, creation, boot))['stage'], 'bootstrap-path')
        finally:
            linked.rmdir()

    def test_internal_all_artifact_and_ancestor_handles_survive_worker_exit(self):
        target, creation = self.target()
        boot_dir = self.dir / 'bootstrap'
        dep_dir = self.dir / 'dependencies'
        boot_dir.mkdir(); dep_dir.mkdir()
        boot = boot_dir / f'tweakloom-trainerlib-bootstrap-{ARCH}.dll'
        dep = dep_dir / 'fixture-dependency.dll'
        shutil.copyfile(BUILD / ARCH / boot.name, boot); shutil.copyfile(FIXTURE, dep)
        pins = ('--pin', str(dep), hashlib.sha256(dep.read_bytes()).hexdigest())
        p = self.start(self.config, extra=self.internal(target, creation, boot, pins=pins), guardian=True)
        self.wait_config()
        stdout, _ = p.communicate(timeout=7)
        self.assertEqual(p.returncode, 0, stdout)
        for item in (boot, dep, self.dll):
            with self.assertRaises(PermissionError):
                item.open('wb')
        for directory in (boot_dir, dep_dir):
            with self.assertRaises(PermissionError):
                directory.rename(directory.with_name(directory.name + '-renamed'))
        self.assertIsNone(target.poll())
        target.kill(); target.communicate(timeout=5)
        # Target exit releases target-owned file/ancestor custody.
        dep.rename(dep.with_name('retired.dll'))
        boot.rename(boot.with_name('retired.dll'))

    def test_internal_slow_dllmain_timeout_retains_args_fence_and_pins(self):
        target, creation = self.target()
        shutil.copyfile(BUILD / ARCH / 'hang-attach.dll', self.dll)
        before = time.monotonic()
        p = self.start(self.config, extra=self.internal(target, creation))
        stdout, stderr = p.communicate(timeout=6)
        self.assertLess(time.monotonic() - before, 5)
        rows = [json.loads(x) for x in stdout.splitlines()]
        self.assertEqual(rows[0]['status'], 'internal-pending')
        self.assertEqual(rows[-1]['stage'], 'internal-start-timeout')
        self.assertNotEqual(p.returncode, 0)
        self.assertEqual(stderr, b'')
        self.assertTrue(self.marker.exists(), 'Authored DllMain not reached')
        self.assertFalse(self.config_marker.exists())
        self.assertIsNone(target.poll())
        with self.assertRaises(PermissionError):
            self.dll.rename(self.dir / 'not-retired.dll')

    def test_internal_guardian_killed_never_kills_target(self):
        target, creation = self.target()
        p = self.start(self.config, extra=self.internal(target, creation), guardian=True)
        self.wait_config()
        p.kill(); p.communicate(timeout=7)
        self.assertIsNone(target.poll())
        with self.assertRaises(PermissionError):
            self.dll.open('wb')

    def test_internal_bootstrap_missing_export_rejects_before_dispatch(self):
        target, creation = self.target()
        boot = self.dir / f'tweakloom-trainerlib-bootstrap-{ARCH}.dll'
        shutil.copyfile(FIXTURE, boot)
        self.assertEqual(self.reject(extra=self.internal(target, creation, boot))['stage'], 'bootstrap-export')

    def test_internal_fixed_bootstrap_filename_and_cli_order(self):
        target, creation = self.target()
        for extra in (
            ('--in-process',),
            ('--bootstrap', str(self.dll), '--bootstrap-sha256', '0' * 64),
            ('--in-process', '--bootstrap', str(self.dll), '--bootstrap-sha256', '0' * 64, *self.identity(target, creation)),
            (*self.identity(target, creation), '--in-process', '--bootstrap', str(self.dll), '--bootstrap-sha256', '0' * 64),
        ):
            with self.subTest(extra=extra):
                self.assertIn(self.reject(extra=extra)['stage'], ('arguments', 'bootstrap-path'))

    def test_internal_other_target_architecture_rejects_before_dispatch(self):
        other = 'x86' if ARCH == 'x64' else 'x64'
        target = subprocess.Popen([str(BUILD / other / 'fixture-target.exe')], stdin=subprocess.PIPE,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.procs.append(target)
        handle = kernel32.OpenProcess(0x100000 | 0x1000, False, target.pid)
        self.assertTrue(handle)
        try:
            creation, end, kernel, user = FileTime(), FileTime(), FileTime(), FileTime()
            self.assertTrue(kernel32.GetProcessTimes(handle, ctypes.byref(creation), ctypes.byref(end),
                                                    ctypes.byref(kernel), ctypes.byref(user)))
            born = (creation.high << 32) | creation.low
        finally:
            kernel32.CloseHandle(handle)
        self.assertEqual(self.reject(extra=self.internal(target, born))['stage'], 'internal-machine')
        self.assertIsNone(target.poll())

    def test_internal_borrowed_json_and_delayed_dependency_after_worker_exit(self):
        target, creation = self.target()
        shutil.copyfile(BUILD / ARCH / 'delayed-read.dll', self.dll)
        dependencies = self.dir / 'dependencies'; dependencies.mkdir()
        dependency = dependencies / 'delayed-dependency.dll'
        shutil.copyfile(BUILD / ARCH / dependency.name, dependency)
        config = b' {"wandPort":12345,"clientId":"borrowed-after-worker-retired"} '
        pins = ('--pin', str(dependency), hashlib.sha256(dependency.read_bytes()).hexdigest())
        p = self.start(config, extra=self.internal(target, creation, pins=pins))
        self.wait_config()
        stdout, _ = p.communicate(timeout=7)
        self.assertEqual(p.returncode, 0, stdout)
        with self.assertRaises(PermissionError):
            dependency.write_bytes(b'substitution')
        (self.dir / 'release.marker').write_bytes(b'go')
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not (self.dir / 'late-dependency-result.marker').exists():
            time.sleep(.01)
        self.assertEqual((self.dir / 'late-config.marker').read_bytes(), config + b'\0')
        self.assertEqual((dependencies / 'dependency-loaded.marker').read_bytes(), b'admitted')
        self.assertEqual((self.dir / 'late-dependency-result.marker').read_bytes(), b'\0' * 4)
        self.assertIsNone(target.poll())

    def test_internal_remote_loader_timeout_keeps_target_alive_and_fenced(self):
        target, creation = self.target()
        boot = self.dir / f'tweakloom-trainerlib-bootstrap-{ARCH}.dll'
        shutil.copyfile(BUILD / ARCH / 'hang-bootstrap.dll', boot)
        p = self.start(self.config, extra=self.internal(target, creation, boot))
        before = time.monotonic()
        stdout, stderr = p.communicate(timeout=6)
        self.assertLess(time.monotonic() - before, 5)
        rows = [json.loads(x) for x in stdout.splitlines()]
        self.assertEqual(rows[0]['status'], 'internal-pending')
        self.assertEqual(rows[-1]['stage'], 'internal-load-timeout')
        self.assertEqual(stderr, b'')
        self.assertNotEqual(p.returncode, 0)
        self.assertFalse(self.marker.exists())
        self.assertIsNone(target.poll())
        with self.assertRaises(PermissionError):
            boot.open('wb')
        again = self.start(self.config, extra=self.internal(target, creation, boot))
        stdout, _ = again.communicate(timeout=6)
        self.assertNotEqual(again.returncode, 0)
        self.assertNotIn('internal-pending', [json.loads(x)['status'] for x in stdout.splitlines()])

    def test_internal_service_export_failure_is_honest_residency(self):
        target, creation = self.target()
        shutil.copyfile(BUILD / ARCH / 'missing-export.dll', self.dll)
        p = self.start(self.config, extra=self.internal(target, creation))
        stdout, _ = p.communicate(timeout=7)
        rows = [json.loads(x) for x in stdout.splitlines()]
        self.assertEqual(rows[0]['status'], 'internal-pending')
        self.assertEqual(rows[-1]['stage'], 'internal-service')
        self.assertEqual(rows[-1]['win32'], 127)
        self.assertTrue(self.marker.exists())
        self.assertFalse(self.config_marker.exists())
        self.assertIsNone(target.poll())

    def test_internal_missing_dependency_rejects_before_dispatch(self):
        target, creation = self.target()
        self.assertEqual(self.reject(extra=self.internal(target, creation,
            pins=('--pin', str(self.dir / 'missing.dll'), '0' * 64)))['stage'], 'pin-path')

    def test_internal_service_hardlink_rejects_before_dispatch(self):
        target, creation = self.target()
        os.link(self.dll, self.dir / 'service-alias.dll')
        self.assertEqual(self.reject(extra=self.internal(target, creation))['stage'], 'path')

    def test_internal_oversized_bootstrap_rejects_before_dispatch(self):
        target, creation = self.target()
        boot = self.dir / f'tweakloom-trainerlib-bootstrap-{ARCH}.dll'
        boot.write_bytes((BUILD / ARCH / boot.name).read_bytes() + b'\0' * (1024 * 1024))
        self.assertEqual(self.reject(extra=self.internal(target, creation, boot))['stage'], 'bootstrap-pe')


if __name__ == '__main__':
    print(f'Testing {ARCH}: {EXE}', flush=True)
    result = unittest.main(verbosity=2, exit=False).result
    if GuardianTests.proofs:
        (BUILD / f'guardian-proofs-{ARCH}.json').write_text(json.dumps(GuardianTests.proofs, indent=2))
    sys.exit(0 if result.wasSuccessful() else 1)
