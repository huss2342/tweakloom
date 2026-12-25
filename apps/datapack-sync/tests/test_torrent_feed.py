import hashlib
from pathlib import Path
import subprocess
import sys
from zipfile import ZipFile

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
try:
    from format import immutable_path, sign_catalog
    from peer_runtime import unpack
    from seeder.seed import authenticate
    from seed_export import SHARE_FILENAME, rebuild_share_kit, stage_approved
    from publish import create_key
    from local_feed import build_local, rebuild_torrent
    from torrent_feed import PIECE, check_archive, make_torrent, verify_torrent
finally:
    sys.path.pop(0)


def fixture(root):
    key = Ed25519PrivateKey.generate()
    rows, pieces = [], bytearray()
    for index, size in enumerate((1200, PIECE + 37, 4200)):
        data = bytes([index + 1]) * size
        sha = hashlib.sha256(data).hexdigest()
        name = f"station-{index}"
        row = {"id": name, "game_id": "station", "title": "Station", "kind": "map", "version": 1,
               "steam_app_ids": ["42"], "bytes": size, "expanded_bytes": size, "sha256": sha,
               "path": immutable_path(name, 1, sha)}
        path = root / "tweakloom" / row["path"]
        path.parent.mkdir(parents=True)
        path.write_bytes(data)
        pieces.extend(check_archive(path, row, last=index == 2))
        rows.append(row)
    raw = sign_catalog({"schema": 1, "publisher": "Fixture", "revision": 1, "packages": rows}, key)
    return make_torrent(raw, key, pieces)


def test_canonical_signed_torrent_rejects_extra_fields_tampering_and_overflow(tmp_path):
    raw = fixture(tmp_path)
    catalog = verify_torrent(raw)
    assert catalog["indexes"] == {"station-0": 0, "station-1": 2, "station-2": 4}
    info = raw.split(b"4:info", 1)[1][:-71]
    assert catalog["info_hash"] == hashlib.sha1(info, usedforsecurity=False).hexdigest()
    for invalid in (raw + b"e", raw[:-1] + b"8:announce3:bade", raw[:4] + b"0" + raw[4:],
                    raw.replace(b"packs", b"..\\.."), raw.replace(b"tweakloom", b"tweakhack"),
                    raw[:-90] + bytes([raw[-90] ^ 1]) + raw[-89:], raw[:-66] + bytes(65) + b"e",
                    raw[:44], raw + bytes(8 * 1024**2)):
        with pytest.raises(ValueError):
            verify_torrent(invalid)


def test_seed_projection_and_approval(tmp_path):
    settings = tmp_path / "private"
    settings.mkdir()
    create_key(settings / "signing.key")
    source = settings / "metadata.json"
    source.write_text('{"name":"Station"}')
    package = {"id": "station-map", "game_id": "station", "title": "Station",
               "kind": "map", "steam_app_ids": ["42"], "files": {"map/metadata.json": source}}
    report = build_local(settings, "Fixture", [package], {})
    directory = tmp_path / "datapack-seed"
    kit = tmp_path / "datapack-share" / SHARE_FILENAME
    assert not kit.exists()
    assert not directory.exists()
    feed = settings / "local-feed"
    (feed / "packs/private.txt").write_text("must never appear")
    descriptor = feed / "library.torrent"
    raw = descriptor.read_bytes()
    descriptor.unlink()
    rebuild_torrent(settings, "Fixture")
    assert descriptor.read_bytes() == raw
    catalog = verify_torrent(raw)
    assert authenticate(raw, catalog["fingerprint"])["revision"] == 1
    with pytest.raises(ValueError):
        authenticate(raw, "0" * 64)
    with pytest.raises(ValueError):
        stage_approved(settings, raw, approve="0" * 64)
    assert not directory.exists()
    assert stage_approved(settings, raw, approve=report["torrent_sha256"]) == "ready"
    with ZipFile(kit) as share:
        assert share.namelist() == ["library.torrent", "magnet.txt", "README.txt"]
        assert share.read("library.torrent") == raw
        assert share.read("magnet.txt").decode().strip() == "magnet:?xt=urn:btih:" + catalog["info_hash"] + "&dn=Tweakloom"
        instructions = share.read("README.txt").decode()
        assert catalog["fingerprint"] in instructions and report["torrent_sha256"] in instructions
        assert "Optional seeding" in instructions and "public IP" in instructions
        assert "individual maps and trainers" in instructions and "installation folder" in instructions
        assert str(tmp_path) not in instructions
        assert all(entry.date_time == (1980, 1, 1, 0, 0, 0) for entry in share.infolist())
    original_kit = kit.read_bytes()
    kit.unlink()
    assert rebuild_share_kit(settings, raw) == kit and kit.read_bytes() == original_kit
    assert {f.relative_to(directory).as_posix() for f in directory.rglob("*") if f.is_file()} == {
        "library.torrent", "tweakloom/" + catalog["packages"][0]["path"]}
    approved = directory / "library.torrent"
    original = approved.stat().st_ino
    assert stage_approved(settings, raw) == "ready"
    assert approved.stat().st_ino == original
    row = catalog["packages"][0]
    target = directory / "tweakloom" / row["path"]
    target.write_bytes(b"corrupt")
    assert stage_approved(settings, raw) == "ready"
    assert hashlib.sha256(target.read_bytes()).hexdigest() == row["sha256"]
    assert approved.stat().st_ino != original
    source.write_text('{"name":"New Station"}')
    build_local(settings, "Fixture", [package], {})
    latest = (directory / "library.torrent").read_bytes()
    assert latest == descriptor.read_bytes() and latest != raw
    with ZipFile(kit) as share:
        assert share.read("library.torrent") == latest
        assert verify_torrent(latest)["info_hash"] in share.read("magnet.txt").decode()
    updated_kit = kit.read_bytes()
    assert updated_kit != original_kit
    with pytest.raises(ValueError, match="staged"):
        rebuild_share_kit(settings, raw)
    with pytest.raises(ValueError, match="approval"):
        build_local(settings, "Fixture", [package, {**package, "id": "owner-personal"}], {})
    assert (directory / "library.torrent").read_bytes() == latest
    assert kit.read_bytes() == updated_kit
    (settings / "seed-approval.json").unlink()
    with pytest.raises(FileNotFoundError):
        rebuild_share_kit(settings, latest)


def test_cold_peer_lookup_retries_do_not_extend_stall_timeout(monkeypatch):
    import runpy
    from types import SimpleNamespace
    from unittest.mock import Mock

    monkeypatch.setitem(sys.modules, "libtorrent", SimpleNamespace())
    download = runpy.run_path(str(HERE / "peer_worker.py"))["download"]
    clock = SimpleNamespace(now=0)
    clock.monotonic = lambda: clock.now
    clock.sleep = lambda duration: setattr(clock, "now", clock.now + duration)
    download.__globals__["time"] = clock
    session = Mock()
    handle = session.add_torrent.return_value
    state = handle.status.return_value
    state.errc.value.return_value = 0
    state.is_finished = False
    state.total_wanted_done = 0
    attempts = []
    handle.force_dht_announce.side_effect = lambda: attempts.append(clock.now)
    with pytest.raises(RuntimeError, match="stalled"):
        download(session, object())
    assert attempts == [45, 105, 165, 225]
    assert clock.now == 240.5
    handle.pause.assert_called_once()
    session.remove_torrent.assert_called_once_with(handle)


@pytest.mark.parametrize("damaged", [False, True])
def test_windows_worker_loopback_only(tmp_path, damaged):
    cache = HERE.parents[1] / ".workbench/peer-build"
    if sys.platform != "win32" or not cache.exists():
        pytest.skip("Optional Windows peer dependencies not prepared")
    root = tmp_path / "moved # folder"
    raw = fixture(root / "seed")
    row = verify_torrent(raw)["packages"][1]
    if damaged:
        # Keep the size and paths correct but corrupt every requested piece.
        (root / "seed/tweakloom" / row["path"]).write_bytes(b"x" * row["bytes"])
    (root / "peer").mkdir()
    python = unpack(cache, root / "engine")
    script = """
import os, sys, time
sys.path.insert(0, sys.argv[1])
import peer_worker as worker
from seeder import seed as server
server.ROOT = os.path.abspath('seed')
lt = worker.lt
rules = worker.public_filter()
for address in ('127.0.0.1', '10.2.3.4', '192.168.1.1', '169.254.169.254', '::1'):
    assert rules.access(address) == 1
assert rules.access('8.8.8.8') == 0
raw = sys.stdin.buffer.read()
import hashlib
assert str(lt.torrent_info(raw).info_hash()) == hashlib.sha1(raw.split(b"4:info", 1)[1][:-71]).hexdigest()
settings = dict(worker.options(), listen_interfaces='127.0.0.1:0', dht_bootstrap_nodes='',
                enable_incoming_tcp=True, enable_incoming_utp=True)
assert not any(settings[key] for key in ('enable_lsd','enable_dht','enable_upnp','enable_natpmp'))
seed = lt.session(settings)
sender = seed.add_torrent(server.upload_parameters(lt, raw))
for _ in range(100):
    if sender.status().is_seeding:
        break
    time.sleep(.05)
assert sender.status().is_seeding, (sender.status().errc.message(), sender.get_file_priorities())
assert sender.flags() & lt.torrent_flags.seed_mode
client = lt.session(dict(settings, enable_incoming_tcp=False, enable_incoming_utp=False))
params = worker.parameters(raw, [2], os.path.abspath('peer'))
params.peers = [('127.0.0.1', seed.listen_port())]
if sys.argv[2] == 'damaged':
    peer = client.add_torrent(params)
    for _ in range(160):
        if not sender.status().is_seeding:
            break
        time.sleep(.05)
    assert not sender.status().is_seeding
    assert sender.status().total_payload_upload == 0
    assert peer.status().total_payload_download == 0 and not peer.status().is_finished
else:
    worker.download(client, params)
"""
    subprocess.run([python, "-I", "-S", "-c", script, HERE, "damaged" if damaged else "valid"],
                   input=raw, cwd=root, check=True, timeout=25)
    if damaged:
        return
    files = list((root / "peer").rglob("*.zip"))
    assert files == [root / "peer/tweakloom" / row["path"]]
    assert hashlib.sha256(files[0].read_bytes()).hexdigest() == row["sha256"]


@pytest.mark.skipif(sys.platform != "win32", reason="Windows peer channel")
def test_cancelling_peer_channel_reaps_child_before_cleaning_stage(tmp_path):
    # An inert child stands in for the native network worker. Exercise a real
    # stdin close and subprocess wait, including the isolated maintenance host.
    python = HERE.parents[1] / "app/maintenance/python/python.exe"
    if not python.exists():
        pytest.skip("No packaged maintenance interpreter")
    (tmp_path / "peer_worker.py").write_text(
        "import time, sys\nsys.stdin.buffer.read()\nprint('ready', file=sys.stderr, flush=True)\ntime.sleep(10)\n")
    script = """
import os, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import peer_runtime as worker
worker.__file__ = str(Path.cwd() / 'peer_runtime.py')
worker.unpack = lambda a, b: Path(sys.executable)
sys.argv = ['main.py', '--peer-channel']
try:
    worker.download_selected(Path.cwd(), Path.cwd(), {'indexes':{'demo':0},'torrent':b'demo'}, ['demo'])
except worker.Cancelled:
    print('cancelled')
"""
    with subprocess.Popen([python, "-I", "-S", "-c", script, HERE], cwd=tmp_path,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as process:
        assert process.stderr.readline().strip() == b"ready"
        out, _ = process.communicate(timeout=6)
        assert process.returncode == 0 and out.strip() == b"cancelled"
