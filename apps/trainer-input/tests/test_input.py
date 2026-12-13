"""Real owned-process/hook/pipe tests, plus compiled pure decision assertions.

Physical positive hook delivery is intentionally not simulated as non-injected.
"""
import argparse
import ctypes as C
from ctypes import wintypes as W
import hashlib
import json
import msvcrt
import os
from pathlib import Path
import subprocess
import time
import unittest

ROOT = Path(__file__).resolve().parents[3]
BUILD = ROOT / '.workbench/native-adapter-2026-11-17/trainer-input-build'
K = C.WinDLL('kernel32', use_last_error=True)
U = C.WinDLL('user32', use_last_error=True)
K.PeekNamedPipe.argtypes = [W.HANDLE, W.LPVOID, W.DWORD, C.POINTER(W.DWORD), C.POINTER(W.DWORD), C.POINTER(W.DWORD)]
K.PeekNamedPipe.restype = W.BOOL
K.GetNamedPipeInfo.argtypes = [W.HANDLE, C.POINTER(W.DWORD), C.POINTER(W.DWORD), C.POINTER(W.DWORD), C.POINTER(W.DWORD)]
K.GetNamedPipeInfo.restype = W.BOOL
K.CreateToolhelp32Snapshot.argtypes = [W.DWORD, W.DWORD]
K.CreateToolhelp32Snapshot.restype = W.HANDLE
K.CloseHandle.argtypes = [W.HANDLE]
K.CloseHandle.restype = W.BOOL
K.OpenThread.argtypes = [W.DWORD, W.BOOL, W.DWORD]
K.OpenThread.restype = W.HANDLE
K.GetThreadIOPendingFlag.argtypes = [W.HANDLE, C.POINTER(W.BOOL)]
K.GetThreadIOPendingFlag.restype = W.BOOL
U.GetForegroundWindow.argtypes = []
U.GetForegroundWindow.restype = W.HWND
U.SetForegroundWindow.argtypes = [W.HWND]
U.SetForegroundWindow.restype = W.BOOL
U.ShowWindow.argtypes = [W.HWND, C.c_int]
U.ShowWindow.restype = W.BOOL
U.GetWindowThreadProcessId.argtypes = [W.HWND, C.POINTER(W.DWORD)]
U.GetWindowThreadProcessId.restype = W.DWORD


class MouseInput(C.Structure):
    _fields_ = [('dx', W.LONG), ('dy', W.LONG), ('data', W.DWORD),
                ('flags', W.DWORD), ('time', W.DWORD), ('extra', C.c_size_t)]


class KeyInput(C.Structure):
    _fields_ = [('vk', W.WORD), ('scan', W.WORD), ('flags', W.DWORD),
                ('time', W.DWORD), ('extra', C.c_size_t)]


class InputUnion(C.Union):
    _fields_ = [('mouse', MouseInput), ('key', KeyInput)]


class Input(C.Structure):
    _fields_ = [('type', W.DWORD), ('event', InputUnion)]


U.SendInput.argtypes = [W.UINT, C.POINTER(Input), C.c_int]
U.SendInput.restype = W.UINT


class ThreadEntry(C.Structure):
    _fields_ = [('size', W.DWORD), ('usage', W.DWORD), ('id', W.DWORD),
                ('owner', W.DWORD), ('base', W.LONG), ('delta', W.LONG), ('flags', W.DWORD)]


K.Thread32First.argtypes = K.Thread32Next.argtypes = [W.HANDLE, C.POINTER(ThreadEntry)]
K.Thread32First.restype = K.Thread32Next.restype = W.BOOL


def pending_owned_threads(pid):
    snapshot = K.CreateToolhelp32Snapshot(4, 0)  # TH32CS_SNAPTHREAD; filter before opening any thread.
    if snapshot == W.HANDLE(-1).value:
        raise C.WinError(C.get_last_error())
    count = 0
    try:
        entry = ThreadEntry()
        entry.size = C.sizeof(entry)
        more = K.Thread32First(snapshot, C.byref(entry))
        while more:
            if entry.owner == pid:
                thread = K.OpenThread(0x40, False, entry.id)  # own THREAD_QUERY_INFORMATION only
                if thread:
                    pending = W.BOOL()
                    if K.GetThreadIOPendingFlag(thread, C.byref(pending)) and pending.value:
                        count += 1
                    K.CloseHandle(thread)
            more = K.Thread32Next(snapshot, C.byref(entry))
    finally:
        K.CloseHandle(snapshot)
    return count


def line_with_deadline(process, seconds=3):
    deadline = time.monotonic() + seconds
    handle = msvcrt.get_osfhandle(process.stdout.fileno())
    while time.monotonic() < deadline:
        buffer = C.create_string_buffer(4096)
        copied, available = W.DWORD(), W.DWORD()
        if K.PeekNamedPipe(handle, buffer, len(buffer), C.byref(copied), C.byref(available), None):
            sample = buffer.raw[:copied.value]
            if b'\n' in sample:
                return process.stdout.readline()
            if available.value >= 4096:
                raise AssertionError('Unbounded/non-JSONL owned process output')
        elif C.get_last_error() not in (109, 232):
            raise C.WinError(C.get_last_error())
        if process.poll() is not None:
            return process.stdout.readline()
        time.sleep(.01)
    raise AssertionError('Owned process produced no ready record within deadline')


class Window:
    def __init__(self):
        self.process = subprocess.Popen([str(BUILD / 'fixtures/owned-window.exe')],
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            self.identity = json.loads(line_with_deadline(self.process))
        except BaseException:
            self.close()
            raise

    def close(self):
        if self.process.poll() is None:
            self.process.stdin.close()
            self.process.stdin = None
            try:
                self.process.wait(3)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(3)
        for stream in (self.process.stdout, self.process.stderr):
            if stream:
                stream.close()


class InputCoreTests(unittest.TestCase):
    """Compiled decision and pipe checks; no window, hook or keyboard input."""

    def test_compiled_decision_and_admission_assertions(self):
        p = subprocess.run([str(BUILD / 'fixtures/decision-tests.exe')], capture_output=True, timeout=5)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn(b'compiled decision/admission assertions passed', p.stdout)

    def test_real_output_budget_has_exact_failure_code(self):
        p = subprocess.run([str(BUILD / 'fixtures/io-tests.exe')], capture_output=True, timeout=8)
        self.assertEqual(p.returncode, 5)
        record_size = len(b'{"controlId":"' + b'x' * 160 + b'","kind":"shortcut"}\n')
        diagnostic = json.loads(p.stderr)
        self.assertEqual(diagnostic['reason'], 5)
        self.assertGreater(diagnostic['reserved'], 2097152 - record_size)
        self.assertLessEqual(len(p.stdout), 2097152)
        for line in p.stdout.splitlines():
            self.assertEqual(set(json.loads(line)), {'controlId', 'kind'})


class InputTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.exe = BUILD / 'trainer-input-x64.exe'
        if not cls.exe.is_file():
            raise RuntimeError('Build with -Fixtures before running native input checks.')

    def setUp(self):
        self.window = Window()
        self.addCleanup(self.window.close)

    def args(self, *, created=None, bindings=()):
        row = self.window.identity
        return [str(self.exe), '--target', str(row['pid']), '--created',
                str(created if created is not None else row['created']), *bindings]

    def launch(self, *, bindings=()):
        p = subprocess.Popen(self.args(bindings=bindings), stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.addCleanup(self.reap, p)
        return p

    def reap(self, p):
        if p.poll() is None:
            if p.stdin:
                p.stdin.close()
                p.stdin = None
            try:
                p.wait(3)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait(3)
        for stream in (p.stdin, p.stdout, p.stderr):
            if stream:
                stream.close()

    def ready(self, p):
        self.assertEqual(json.loads(line_with_deadline(p)), {'status': 'ready', 'pid': self.window.identity['pid']})

    def test_real_hook_ready_then_idle_eof(self):
        p = self.launch(bindings=('--bind', 'ref:fixture:health', '0', '97'))
        self.ready(p)
        before = time.monotonic()
        p.stdin.close()
        p.stdin = None
        self.assertEqual(p.wait(3), 0)
        self.assertLess(time.monotonic() - before, 2.5)
        self.assertEqual(p.stdout.read(), b'')
        self.assertEqual(p.stderr.read(), b'')

    def test_explicit_stop_needs_no_keyboard_events(self):
        p = self.launch()
        self.ready(p)
        p.stdin.write(b'stop\n')
        p.stdin.flush()
        self.assertEqual(p.wait(3), 0)
        self.assertEqual(p.stdout.read(), b'')

    def test_invalid_stdin_command_fails_without_echo(self):
        p = self.launch()
        self.ready(p)
        p.stdin.write(b'private-invalid-command\n')
        p.stdin.flush()
        self.assertEqual(p.wait(3), 2)
        self.assertEqual(p.stdout.read(), b'')
        self.assertEqual(p.stderr.read(), b'')

    def test_filetime_mismatch_fails_before_ready(self):
        p = subprocess.run(self.args(created=int(self.window.identity['created']) + 1),
                           input=b'', capture_output=True, timeout=3)
        self.assertEqual(p.returncode, 3)
        self.assertEqual(p.stdout, b'')

    def test_retired_target_cannot_be_admitted(self):
        args = self.args()
        self.window.close()
        p = subprocess.run(args, input=b'', capture_output=True, timeout=3)
        self.assertEqual(p.returncode, 3)
        self.assertEqual(p.stdout, b'')

    def test_target_exit_without_any_key_events(self):
        p = self.launch()
        self.ready(p)
        self.window.close()
        self.assertEqual(p.wait(3), 4)
        self.assertEqual(p.stdout.read(), b'')

    def test_duplicate_and_unsafe_arguments_rejected_before_ready(self):
        cases = [
            ('--bind', 'same', '0', '97', '--bind', 'same', '0', '97'),
            ('--bind', 'one', '0', '97', '--bind', 'two', '0', '97'),
            ('--bind', 'bad id', '0', '97'), ('--bind', 'non-ascii-\u00e9', '0', '97'),
            ('--bind', 'unsafe', '2', '115'), ('--bind', 'unsafe', '3', '46'),
            ('--bind', 'unsafe', '8', '76'), ('--bind', 'bad-mask', '16', '97'),
            ('--bind', 'bad-key', '0', '16'), ('--bind', 'bad-key', '0', '255'),
            ('--target', str(self.window.identity['pid'])), ('--created', '1'),
            ('--created', '18446744073709551616'), ('--call-export', 'anything'),
        ]
        for extra in cases:
            with self.subTest(extra=extra):
                p = subprocess.run(self.args(bindings=extra), input=b'', capture_output=True, timeout=3)
                self.assertEqual(p.returncode, 2)
                self.assertEqual(p.stdout, b'')
                self.assertEqual(p.stderr, b'')

    def test_128_distinct_bindings_are_admitted(self):
        values = []
        for index in range(128):
            values.extend(('--bind', f'control-{index}', str(index // 26), str(65 + index % 26)))
        p = self.launch(bindings=values)
        self.ready(p)

    def test_multiple_default_combos_can_share_control_id(self):
        p = self.launch(bindings=('--bind', 'ref:fixture:alias', '0', '97',
                                  '--bind', 'ref:fixture:alias', '1', '98'))
        self.ready(p)

    def test_more_than_128_bindings_rejected(self):
        values = []
        for index in range(129):
            values.extend(('--bind', f'control-{index}', str(index // 26), str(65 + index % 26)))
        p = subprocess.run(self.args(bindings=values), input=b'', capture_output=True, timeout=3)
        self.assertEqual(p.returncode, 2)
        self.assertEqual(p.stdout, b'')

    def test_closed_stdout_exits_without_waiting_for_stdin(self):
        p = self.launch()
        p.stdout.close()
        self.assertEqual(p.wait(3), 6)

    def test_startup_pipe_close_races_do_not_strand_io(self):
        for _ in range(12):
            p = self.launch()
            p.stdout.close()
            p.stdin.close()
            p.stdin = None
            self.assertIn(p.wait(3), (0, 6))

    def full_stdout(self):
        read, write = os.pipe()
        self.addCleanup(os.close, read)
        size = W.DWORD()
        self.assertTrue(K.GetNamedPipeInfo(msvcrt.get_osfhandle(write), None, C.byref(size), None, None))
        self.assertGreater(size.value, 0)
        self.assertLessEqual(size.value, 1024 * 1024)
        self.assertEqual(os.write(write, b'x' * size.value), size.value)
        try:
            p = subprocess.Popen(self.args(), stdin=subprocess.PIPE, stdout=write, stderr=subprocess.PIPE)
        finally:
            os.close(write)
        self.addCleanup(self.reap, p)
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and p.poll() is None:
            # Reader + writer both have actual pending synchronous pipe I/O.
            if pending_owned_threads(p.pid) >= 2:
                return p
            time.sleep(.01)
        self.fail('Actual owned blocked stdout + pending stdin were not observed')

    def test_eof_cancels_observed_blocked_stdout(self):
        p = self.full_stdout()
        before = time.monotonic()
        p.stdin.close()
        p.stdin = None
        self.assertEqual(p.wait(3), 0)
        self.assertLess(time.monotonic() - before, 2.5)

    def test_target_exit_cancels_observed_blocked_stdout(self):
        p = self.full_stdout()
        self.window.close()
        self.assertEqual(p.wait(3), 4)

    def test_real_hook_ignores_injected_events_in_owned_foreground_window(self):
        hwnd = int(self.window.identity['hwnd'])
        U.ShowWindow(hwnd, 4)  # SW_SHOWNOACTIVATE: never focus an original application.
        if not U.SetForegroundWindow(hwnd):
            self.skipTest('Windows denied normal foreground activation of the owned fixture')
        foreground = U.GetForegroundWindow()
        pid = W.DWORD()
        U.GetWindowThreadProcessId(foreground, C.byref(pid))
        if foreground != hwnd or pid.value != self.window.identity['pid']:
            self.skipTest('Owned fixture did not retain foreground; no synthetic input was sent')
        p = self.launch(bindings=('--bind', 'ref:fixture:injected-must-not-fire', '0', '97'))
        self.ready(p)
        events = (Input * 2)()
        events[0].type = events[1].type = 1  # INPUT_KEYBOARD, normal SendInput injection.
        events[0].event.key = KeyInput(97, 0, 0, 0, 0)
        events[1].event.key = KeyInput(97, 0, 2, 0, 0)
        self.assertEqual(C.sizeof(Input), 40)
        # Recheck immediately before this local-only test input dispatch.
        if U.GetForegroundWindow() != hwnd:
            self.skipTest('Foreground changed before synthetic input; no keys sent')
        self.assertEqual(U.SendInput(2, events, C.sizeof(Input)), 2)
        # Stop is a separate private control pipe, never a key-event trigger.
        time.sleep(.1)
        p.stdin.write(b'stop\n')
        p.stdin.flush()
        self.assertEqual(p.wait(3), 0)
        self.assertEqual(p.stdout.read(), b'')

    def test_receipt_pins_exact_helper_and_source(self):
        receipt = json.loads((BUILD / 'receipt.json').read_text(encoding='utf-8'))
        self.assertEqual(receipt['filename'], self.exe.name)
        image = self.exe.read_bytes()
        pe = int.from_bytes(image[60:64], 'little')
        self.assertEqual(image[:2], b'MZ')
        self.assertEqual(image[pe:pe + 4], b'PE\x00\x00')
        self.assertEqual(int.from_bytes(image[pe + 4:pe + 6], 'little'), 0x8664)
        self.assertEqual(receipt['sha256'], hashlib.sha256(image).hexdigest())
        self.assertEqual(receipt['compiler'], 'MSVC 14.37.32822')
        for name, digest in receipt['sources'].items():
            self.assertEqual(digest, hashlib.sha256((ROOT / 'apps/trainer-input' / name).read_bytes()).hexdigest())


if __name__ == '__main__':
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument('--build-root', type=Path)
    args, remaining = parser.parse_known_args()
    if args.build_root:
        BUILD = args.build_root.resolve()
    unittest.main(argv=[__file__, *remaining], verbosity=2)
