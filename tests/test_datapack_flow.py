"""Preview and publish fictional datapacks without contacting a real provider."""
from __future__ import annotations

import json
from io import BytesIO
from pathlib import Path
import re
import shutil
import sys
from types import SimpleNamespace

import pytest

from test_pack_format import catalog_payload, load_module, metadata, pack_format, publish
from test_mirror_maps import TINY_WEBP


ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def flow(tmp_path, monkeypatch):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "local"))
    companion = load_module("test_datapack_main", "main.py")
    (tmp_path / "north.json").write_text('{"name":"Fictional North"}', encoding="utf-8")
    (tmp_path / "south.json").write_text('{"name":"Fictional South"}', encoding="utf-8")
    (tmp_path / "north-content.json").write_text(
        '{"mapData":{"metadata":{"tileSource":{"type":"xyz","scheme":"xyz"}}}}', encoding="utf-8")
    (tmp_path / "north.webp").write_bytes(TINY_WEBP)
    spec = catalog_payload([
        {**metadata(), "files": {"map/metadata.json": "north.json", "map/content.json": "north-content.json",
                                "map/tiles/0/0/0.webp": "north.webp"}},
        {**metadata(), "id": "sequel-map", "game_id": "sequel", "title": "Fictional Sequel",
         "steam_app_ids": ["987655"], "files": {"map/metadata.json": "south.json"}},
    ])
    feed = tmp_path / "published"
    key = Ed25519PrivateKey.from_private_bytes(bytes(range(32)))
    publish.write_feed(feed, spec, key, source_root=tmp_path)
    raw = (feed / "catalog.json").read_bytes()
    catalog = pack_format.verify_catalog(raw)
    project = tmp_path / "installation"
    project.mkdir()
    calls = []

    def read_catalog(url):
        calls.append(("catalog", url))
        return raw

    def read_package(_url, row, destination):
        calls.append(("package", row["id"]))
        shutil.copyfile(feed / row["path"], destination)

    def run_refresh(root):
        assert root == project
        calls.append(("refresh",))
        return True

    request = {"url": "https://fixture.example/catalog.json", "mode": "installed", "kinds": ["map"],
               "steam_ids": ["987654"], "scan_complete": True, "fingerprint": catalog["fingerprint"]}

    def command(operation, value=None, **overrides):
        return companion.execute(project, {**request, **(value or {}), "operation": operation},
                                 read_catalog=overrides.get("read_catalog", read_catalog),
                                 read_package=overrides.get("read_package", read_package),
                                 run_refresh=overrides.get("run_refresh", run_refresh))

    return companion, command, project, calls


def test_torrent_preview_consent_and_atomic_install(flow, tmp_path, monkeypatch):
    import base64
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    engine, command, project, calls = flow
    from torrent_feed import check_archive, make_torrent
    feed = tmp_path / "published"
    raw = (feed / "catalog.json").read_bytes()
    rows = pack_format.verify_catalog(raw)["packages"]
    pieces = b"".join(check_archive(feed / row["path"], row, last=row == rows[-1]) for row in rows)
    torrent = make_torrent(raw, Ed25519PrivateKey.from_private_bytes(bytes(range(32))), pieces)
    options = {"read_catalog": lambda url: torrent}
    local = {"url": "", "torrent_file": base64.b64encode(torrent).decode()}
    via_file = command("preview", local)
    assert via_file["peer_transfer"] and not via_file["peer_blocked"] and not calls
    assert Path(via_file["destination"]) == project / "data/library/_datapacks"
    assert via_file["free_bytes"] > 0
    with pytest.raises(engine.SyncError, match="BAD_REQUEST"):
        engine.read_request(BytesIO(b'{"operation":"preview","destination":"elsewhere"}'))
    with pytest.raises(engine.SyncError, match="CATALOG_INVALID"):
        command("preview", {**local, "torrent_file": "garbage"})
    marker = project / ".workbench/datapack-publisher/signing.key"
    marker.parent.mkdir(parents=True)
    marker.touch()
    with pytest.raises(engine.SyncError, match="OWNER_PEER_BLOCKED"):
        command("apply", {**local, "token": via_file["token"], "peer_consent": True})
    marker.unlink()
    guard = tmp_path / "local/Tweakloom/.workbench/block-peer-downloads"
    guard.parent.mkdir(parents=True)
    guard.touch()
    guarded = command("preview", local)
    assert guarded["peer_transfer"] and guarded["peer_blocked"]
    with pytest.raises(engine.SyncError, match="OWNER_PEER_BLOCKED"):
        command("apply", {**local, "token": via_file["token"], "peer_consent": True})
    guard.unlink()
    assert not calls
    request = {"url": "https://fixture.example/library.torrent"}

    def fake_download(_project, work, catalog, selected):
        assert _project == project and selected == ["sample-map"]
        calls.append(("peer",))
        row = next(r for r in rows if r["id"] in selected)
        target = work / "tweakloom" / row["path"]
        target.parent.mkdir(parents=True)
        shutil.copyfile(feed / row["path"], target)
        if len(calls) == 1:
            target.write_bytes(b"broken")

    monkeypatch.setattr(engine, "download_selected", fake_download)
    first = command("preview", {**request, "fingerprint": ""}, **options)
    assert first["verification_required"] and first["peer_transfer"]
    with pytest.raises(engine.SyncError, match="TRUST_REQUIRED"):
        command("apply", {**request, "fingerprint": "", "token": first["token"], "peer_consent": True}, **options)
    preview = command("preview", request, **options)
    assert preview["torrent"] and preview["trusted"] and not calls
    reviewed = {**request, "token": preview["token"]}
    for value in (False, "true", 1):
        with pytest.raises(engine.SyncError, match="PEER_CONSENT"):
            command("apply", {**reviewed, "peer_consent": value}, **options)
    assert not calls
    approved = {**reviewed, "peer_consent": True}
    with pytest.raises(engine.SyncError, match="PACKAGE_INVALID"):
        command("apply", approved, **options)
    assert command("sources")["sources"] == []
    assert command("apply", approved, **options)["applied"] == 1
    assert calls == [("peer",), ("peer",), ("refresh",)]
    again = command("preview", {**request, "fingerprint": ""}, **options)
    assert again["trusted"] and not again["peer_transfer"]
    with pytest.raises(engine.SyncError, match="CATALOG_INVALID"):
        command("preview", request, read_catalog=lambda url: raw)


def test_default_preview_and_apply_download_only_the_matching_game(flow):
    _engine, command, project, calls = flow
    assert command("sources") == {"ok": True, "sources": []}
    assert calls == []
    initial = command("preview", {"fingerprint": ""})
    assert not initial["trusted"] and not initial["verification_required"]
    assert not (project / "data").exists()
    assert [row["id"] for row in initial["actions"]] == ["sample-map"]
    assert initial["download_bytes"] == initial["actions"][0]["bytes"]
    assert all(call[0] == "catalog" for call in calls)
    applied = command("apply", {"fingerprint": "", "token": initial["token"]})
    assert applied == {"ok": True, "applied": 1, "preserved": 0, "refreshed": True}
    assert [call for call in calls if call[0] != "catalog"] == [("package", "sample-map"), ("refresh",)]
    again = command("preview", {"fingerprint": "", "verify": True})
    assert again["trusted"] and again["download_bytes"] == 0
    assert command("sources")["sources"][0]["installed"] == 1
    assert command("preview", {"mode": "all"})["actions"][0]["id"] == "sequel-map"


def test_first_install_binds_the_review_to_the_signing_key(flow):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    engine, command, project, calls = flow
    reviewed = command("preview", {"fingerprint": ""})
    raw = (project.parent / "published" / "catalog.json").read_bytes()
    payload = pack_format.verify_catalog(raw)
    payload.pop("fingerprint")
    payload.pop("digest")
    substituted = pack_format.sign_catalog(payload, Ed25519PrivateKey.generate())
    with pytest.raises(engine.SyncError, match="PREVIEW_CHANGED"):
        command("apply", {"fingerprint": "", "token": reviewed["token"]}, read_catalog=lambda _url: substituted)
    with pytest.raises(engine.SyncError, match="KEY_MISMATCH"):
        command("preview", {"fingerprint": "d" * 64})
    unsigned = {**json.loads(raw), "signature": "00" * 64}
    with pytest.raises(engine.SyncError, match="CATALOG_INVALID"):
        command("preview", {"fingerprint": ""}, read_catalog=lambda _url: pack_format.canonical_json(unsigned))
    assert all(call[0] == "catalog" for call in calls)
    assert not (project / "data").exists()


def test_shared_signing_key_does_not_forget_the_original_url(flow):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    _engine, command, project, _calls = flow
    first = command("preview", {"fingerprint": ""})
    command("apply", {"fingerprint": "", "token": first["token"]})
    alias = {"fingerprint": "", "mode": "all", "url": "https://mirror.example/catalog.json"}
    mirrored = command("preview", alias)
    command("apply", {**alias, "token": mirrored["token"]})
    assert command("preview", {"fingerprint": ""})["trusted"]

    original = pack_format.verify_catalog((project.parent / "published/catalog.json").read_bytes())
    replacement = pack_format.sign_catalog(catalog_payload(original["packages"]), Ed25519PrivateKey.generate())
    reviewed = command("preview", {"fingerprint": ""}, read_catalog=lambda _url: replacement)
    assert reviewed["verification_required"]


def test_excluded_pack_is_not_downloaded_and_selection_changes_require_a_new_preview(flow):
    engine, command, _project, calls = flow
    selection = {"steam_ids": ["987654", "987655"], "excluded_packages": ["sample-map"]}
    reviewed = command("preview", selection)
    assert [row["id"] for row in reviewed["actions"]] == ["sequel-map"]
    assert reviewed["download_bytes"] == reviewed["actions"][0]["bytes"]
    with pytest.raises(engine.SyncError, match="PREVIEW_CHANGED"):
        command("apply", {**selection, "excluded_packages": [], "token": reviewed["token"]})
    assert all(call[0] == "catalog" for call in calls)

    assert command("apply", {**selection, "token": reviewed["token"]})["applied"] == 1
    assert [call for call in calls if call[0] == "package"] == [("package", "sequel-map")]


def test_all_games_can_be_seeded_as_custom_for_a_maximum_size_catalog(flow):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    engine, _, project, _ = flow
    ids = [f"game-{index:059d}" for index in range(10_000)]
    digest = "a" * 64
    payload = catalog_payload([
        {**metadata(), "id": game_id, "game_id": game_id, "bytes": 101, "expanded_bytes": 202,
         "sha256": digest, "path": pack_format.immutable_path(game_id, 1, digest)} for game_id in ids
    ])
    raw = pack_format.sign_catalog(payload, Ed25519PrivateKey.from_private_bytes(bytes(range(32))))
    request = engine.read_request(BytesIO(json.dumps({
        "operation": "preview", "url": "https://fixture.example/catalog.json", "mode": "custom",
        "kinds": ["map"], "selected": ids, "excluded_packages": [ids[-1]],
    }).encode()))
    result = engine.execute(project, request, read_catalog=lambda _url: raw)
    assert len(result["actions"]) == 9_999 and result["download_bytes"] == 9_999 * 101
    assert all(action["id"] != ids[-1] for action in result["actions"])


def test_withdrawn_exclusion_requires_a_fresh_catalog_review(flow):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    engine, command, project, calls = flow
    selection = {"mode": "all", "excluded_packages": ["sample-map"]}
    reviewed = command("preview", selection)
    original = pack_format.verify_catalog((project.parent / "published" / "catalog.json").read_bytes())
    updated = pack_format.sign_catalog({
        **catalog_payload([row for row in original["packages"] if row["id"] != "sample-map"]), "revision": 2,
    }, Ed25519PrivateKey.from_private_bytes(bytes(range(32))))
    with pytest.raises(engine.SyncError, match="BAD_REQUEST"):
        command("apply", {**selection, "token": reviewed["token"]}, read_catalog=lambda _url: updated)
    assert all(call[0] == "catalog" for call in calls)
    fresh = command("preview", {"mode": "all"}, read_catalog=lambda _url: updated)
    assert [row["id"] for row in fresh["actions"]] == ["sequel-map"]


def test_stale_review_and_bad_archive_leave_existing_library_untouched(flow):
    engine, command, project, calls = flow
    manual = project / "Trainers" / "sample"
    manual.mkdir(parents=True)
    (manual / "private.txt").write_text("local", encoding="utf-8")
    reviewed = command("preview")
    with pytest.raises(engine.SyncError, match="PREVIEW_CHANGED"):
        command("apply", {"token": reviewed["token"], "steam_ids": ["987655"]})
    assert all(call[0] == "catalog" for call in calls)

    def corrupt(_url, _row, target):
        target.write_bytes(b"broken")

    with pytest.raises(engine.SyncError, match="PACKAGE_INVALID"):
        command("apply", {"token": reviewed["token"]}, read_package=corrupt)
    assert not (engine.managed_root(project) / "installed.json").exists()
    assert (manual / "private.txt").read_text(encoding="utf-8") == "local"


def test_space_check_refuses_before_downloading_any_archive(flow, monkeypatch):
    engine, command, project, calls = flow
    reviewed = command("preview")
    monkeypatch.setattr(engine.shutil, "disk_usage", lambda _root: SimpleNamespace(free=0))
    with pytest.raises(engine.SyncError, match="DISK_SPACE"):
        command("apply", {"token": reviewed["token"]})
    assert all(call[0] == "catalog" for call in calls)
    assert not (engine.managed_root(project) / "installed.json").exists()


def test_reinstall_one_damaged_trainer_keeps_map_and_personal_files(flow, tmp_path):
    import hashlib
    import zipfile
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from trainerctl import mod_store
    from test_mod_store import TABLE

    engine, command, project, calls = flow
    manifest = {"schema": mod_store.PACKAGE_SCHEMA, "version": mod_store.PACKAGE_VERSION,
                "format": "cheat-engine-table", "name": "Fixture", "entry": "Fixture.CT",
                "origin": "third-party", "derivedFrom": None, "exported": {"utc": "2026-01-01T00:00:00Z"},
                "files": [{"path": "Fixture.CT", "bytes": len(TABLE), "sha256": hashlib.sha256(TABLE).hexdigest()}]}
    with zipfile.ZipFile(tmp_path / "kit.mod", "x") as archive:
        archive.writestr(mod_store.PACKAGE_MANIFEST, json.dumps(manifest))
        archive.writestr("files/Fixture.CT", TABLE)
    feed = tmp_path / "repair-feed"
    publish.write_feed(feed, catalog_payload([
        {**metadata("trainer"), "files": {mod_store.MANAGED_PACKAGE: "kit.mod"}},
        {**metadata(), "files": {"map/metadata.json": "north.json"}},
    ]), Ed25519PrivateKey.from_private_bytes(bytes(range(32))), source_root=tmp_path)
    fetched = []

    def fetch(url, row, destination):
        fetched.append(row["id"])
        shutil.copyfile(feed / row["path"], destination)

    source = {"read_catalog": lambda url: (feed / "catalog.json").read_bytes(), "read_package": fetch}
    both = {"kinds": ["trainer", "map"]}
    command("apply", {**both, "token": command("preview", both, **source)["token"]}, **source)
    root = engine.managed_root(project)

    def active():
        return next(iter(engine.state_at(root)["sources"].values()))["packages"]

    original = active()
    damaged = next((root / "objects" / original["sample-trainer"]["object"]).rglob("Fixture.CT"))
    damaged.write_bytes(b"local edit")
    personal = project / "Trainers/sample/other.CT"
    personal.parent.mkdir(parents=True)
    personal.write_bytes(b"personal")
    fetched.clear()
    only = {**both, "mode": "custom", "selected": [], "repairs": ["sample-trainer"]}
    preview = command("preview", only, **source)
    assert [(a["action"], a["id"]) for a in preview["actions"]] == [("reinstall", "sample-trainer")]
    command("apply", {**only, "token": preview["token"]}, **source)
    current = active()
    assert fetched == ["sample-trainer"] and original["sample-map"] == current["sample-map"]
    restored = root / "objects" / current["sample-trainer"]["object"]
    assert next(restored.rglob("Fixture.CT")).read_bytes() == TABLE
    assert damaged.read_bytes() == b"local edit" and personal.read_bytes() == b"personal"


def test_sync_removal_is_explicit_and_reinstall_preserves_changed_bytes(flow):
    engine, command, project, calls = flow
    command("apply", {"token": command("preview")["token"]})
    root = engine.managed_root(project)

    def installed_folder():
        document = json.loads((root / "installed.json").read_text(encoding="utf-8"))
        receipt = next(iter(document["sources"].values()))["packages"]["sample-map"]
        return root / "objects" / receipt["object"]

    original = installed_folder()
    changes = {"steam_ids": [], "verify": True}
    assert command("preview", {**changes, "scan_complete": False})["removal_suggestions"] == []
    absent = command("preview", changes)
    assert absent["removal_suggestions"] == ["sample-map"] and not absent["actions"]
    (original / "map/metadata.json").write_text("my version", encoding="utf-8")
    repair = {**changes, "repairs": ["sample-map"]}
    command("apply", {**repair, "token": command("preview", repair)["token"]})
    repaired = installed_folder()
    assert repaired != original
    assert (original / "map/metadata.json").read_text(encoding="utf-8") == "my version"
    remove = {**changes, "removals": ["sample-map"]}
    before_removal = len([call for call in calls if call[0] == "package"])
    result = command("apply", {**remove, "token": command("preview", remove)["token"]})
    assert result["applied"] == 1 and result["preserved"] == 0
    assert len([call for call in calls if call[0] == "package"]) == before_removal
    assert not repaired.exists() and original.exists()


def test_unchanged_sync_retries_an_interrupted_library_refresh(flow):
    _engine, command, _project, calls = flow
    first = command("apply", {"token": command("preview")["token"]}, run_refresh=lambda _root: False)
    assert first["applied"] == 1 and not first["refreshed"]
    retry = command("preview")
    assert retry["refresh_pending"] and retry["actions"] == []
    assert command("apply", {"token": retry["token"]})["refreshed"]
    assert not command("preview")["refresh_pending"]
    assert [call for call in calls if call[0] == "package"] == [("package", "sample-map")]


def test_saved_source_can_remove_without_contacting_a_retired_provider(flow):
    _engine, command, _project, calls = flow
    command("apply", {"token": command("preview")["token"]})
    calls.clear()
    local = {"offline": True, "removals": ["sample-map"]}
    reviewed = command("preview", local)
    assert reviewed["trusted"] and reviewed["download_bytes"] == 0 and calls == []
    outcome = command("apply", {**local, "token": reviewed["token"]})
    assert outcome["applied"] == 1 and calls == [("refresh",)]


def test_an_old_signing_key_cannot_automatically_regain_trust_at_a_rotated_url(flow):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    engine, command, project, _calls = flow
    original = command("preview")
    command("apply", {"token": original["token"]})
    source = project.parent / "published"
    previous = pack_format.verify_catalog((source / "catalog.json").read_bytes())
    rotated = pack_format.sign_catalog(
        catalog_payload([row for row in previous["packages"] if row["id"] == "sequel-map"]),
        Ed25519PrivateKey.generate(),
    )

    def catalog(_url):
        return rotated

    new_key = pack_format.verify_catalog(rotated)["fingerprint"]
    pending = command("preview", {"fingerprint": "", "mode": "all"}, read_catalog=catalog)
    assert pending["verification_required"]
    change = {"fingerprint": new_key, "mode": "all"}
    accepted = command("preview", change, read_catalog=catalog)
    command("apply", {**change, "token": accepted["token"]}, read_catalog=catalog)
    assert command("preview", {"fingerprint": ""}, read_catalog=catalog)["trusted"]
    removal = {"offline": True, "removals": ["sample-map"]}
    command("apply", {**removal, "token": command("preview", removal)["token"]})
    assert command("preview", {"fingerprint": ""}, read_catalog=catalog)["trusted"]
    old = command("preview", {"fingerprint": ""})
    assert old["key_changed"] and not old["trusted"]
    with pytest.raises(engine.SyncError, match="TRUST_REQUIRED"):
        command("apply", {"fingerprint": "", "token": old["token"]})


def test_a_removed_version_cannot_be_published_again_with_changed_bytes(flow):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    engine, command, project, _calls = flow
    command("apply", {"token": command("preview")["token"]})
    removal = {"offline": True, "removals": ["sample-map"]}
    command("apply", {**removal, "token": command("preview", removal)["token"]})
    spec = catalog_payload([{**metadata(), "files": {"map/metadata.json": "south.json"}}])
    spec["revision"] = 2
    revised = project.parent / "changed"
    key = Ed25519PrivateKey.from_private_bytes(bytes(range(32)))
    publish.write_feed(revised, spec, key, source_root=project.parent)
    with pytest.raises(engine.SyncError, match="CATALOG_ROLLBACK"):
        command("preview", read_catalog=lambda _url: (revised / "catalog.json").read_bytes())


def test_signed_install_and_removal_refresh_the_offline_my_games_page(flow, monkeypatch):
    engine, command, project, calls = flow
    shutil.copytree(ROOT / "src/trainerctl", project / "src/trainerctl", ignore=shutil.ignore_patterns("__pycache__"))
    (project / "tools").mkdir()
    shutil.copyfile(ROOT / "tools/refresh_library.py", project / "tools/refresh_library.py")
    steam = project / "fictional-steam"
    apps = steam / "steamapps"
    for app_id, name in [("987654", "Renamed Fictional Game"), ("987656", "Fictional Game")]:
        (apps / "common" / app_id).mkdir(parents=True)
        (apps / f"appmanifest_{app_id}.acf").write_text(
            f'"AppState" {{ "appid" "{app_id}" "name" "{name}" "installdir" "{app_id}" }}', encoding="utf-8")
    # Only redirect the scanner's default root. The fixture runs the real Steam
    # manifest parser, companion pipeline and offline repository refresh.
    (project / "src/sitecustomize.py").write_text(
        'from pathlib import Path\nfrom trainerctl import installed_games\n'
        f'installed_games._default_steam_roots = lambda: [Path({str(steam)!r})]\n', encoding="utf-8")
    monkeypatch.setenv("PYTHONPATH", str(project / "src"))
    page = project / ".workbench/mirror-catalog/browser.html"
    run_subprocess = engine.subprocess.run

    def checked_refresh(argv, **kwargs):
        assert kwargs.get("stdin") == engine.subprocess.DEVNULL
        # The portable app uses an interpreter directly. A Windows venv's
        # launcher inserts a process between this test and the lease reader.
        python = getattr(sys, "_base_executable", argv[0]) if sys.platform == "win32" else argv[0]
        completed = run_subprocess([python, *argv[1:]], **kwargs)
        assert completed.returncode == 0, (completed.stdout, completed.stderr)
        return completed

    monkeypatch.setattr(engine.subprocess, "run", checked_refresh)

    def page_catalog():
        match = re.search(r'<script type="application/json" id="catalog-data">(.*?)</script>',
                          page.read_text(encoding="utf-8"), re.S)
        return json.loads(match[1])

    reviewed = command("preview")
    assert [row["id"] for row in reviewed["actions"]] == ["sample-map"]
    assert not page.exists()
    assert command("apply", {"token": reviewed["token"]}, run_refresh=engine.refresh)["refreshed"]
    assert [call for call in calls if call[0] == "package"] == [("package", "sample-map")]
    data = page_catalog()
    title, = data["datapack_titles"]
    assert {game["app_id"]: game["stable_id"] for game in data["installed"]} == {"987654": title, "987656": None}
    name, _slug, url, *_ = data["maps"][title][0]
    assert name == "Fictional North" and url and (page.parent / url).is_file()

    calls.clear()
    remove = {"offline": True, "removals": ["sample-map"]}
    token = command("preview", remove)["token"]
    result = command("apply", {**remove, "token": token}, run_refresh=engine.refresh)
    assert result["refreshed"] and result["applied"] == 1 and calls == []
    data = page_catalog()
    assert data["maps"] == {} and data["datapack_titles"] == []
    assert all(game["stable_id"] is None for game in data["installed"])
