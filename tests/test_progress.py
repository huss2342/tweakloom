"""Console progress stays throttled, on stderr only, and out of JSON/quiet runs."""
import io
from types import SimpleNamespace

from trainerctl.progress import Progress


class Clock:
    def __init__(self):
        self.now = 100.0

    def __call__(self):
        return self.now


def test_count_lines_are_throttled_but_phases_always_print():
    clock, stream = Clock(), io.StringIO()
    progress = Progress(stream, interval=2.0, clock=clock)
    for done in range(1, 21):
        clock.now += 0.25
        progress(f"maps {done}/20")
    progress.phase("rendering library page")
    lines = stream.getvalue().splitlines()
    assert [line.split("] ", 1)[1] for line in lines] == [
        "maps 8/20", "maps 16/20", "rendering library page"]
    assert lines[0].startswith("  [    2s]")


def test_quick_runs_print_nothing_until_the_interval_passes():
    clock, stream = Clock(), io.StringIO()
    progress = Progress(stream, interval=2.0, clock=clock)
    progress("titles 1/3")
    clock.now += 1.9
    progress("titles 3/3")
    assert stream.getvalue() == ""


def test_a_broken_console_never_fails_the_refresh():
    class Closed(io.StringIO):
        def write(self, _):
            raise OSError("closed console")

    progress = Progress(Closed(), interval=0)
    progress("maps 1/1")
    progress.phase("done")


def test_refresh_quiet_mode_prints_only_json(monkeypatch, capsys, tmp_path):
    import test_maintenance_runtime as helpers

    refresh = helpers.module('refresh_library')
    monkeypatch.setattr(refresh, 'ROOT', tmp_path)
    (tmp_path / 'data/library').mkdir(parents=True)
    monkeypatch.setattr(refresh.subprocess, 'run', lambda argv, **kw: SimpleNamespace(returncode=0))
    assert refresh.main(['--json']) == 0
    assert capsys.readouterr().out.strip() == '{"ok": true}'


def test_refresh_console_mode_names_each_step(monkeypatch, capsys, tmp_path):
    import test_maintenance_runtime as helpers

    refresh = helpers.module('refresh_library')
    monkeypatch.setattr(refresh, 'ROOT', tmp_path)
    (tmp_path / 'data/library/titles').mkdir(parents=True)
    monkeypatch.setattr(refresh.subprocess, 'run', lambda argv, **kw: SimpleNamespace(returncode=0))
    assert refresh.main([]) == 0
    out = capsys.readouterr().out
    assert out.index('Indexing catalog and maps...') < out.index('Rendering library pages...')
    assert out.count('  done in ') == 2
