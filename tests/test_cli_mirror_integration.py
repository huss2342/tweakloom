"""The reference catalog as a workbench surface: config, matches, promote, dashboard."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from test_mirror_catalog import make_mirror
from trainerctl.cli import main
from trainerctl.mirror_catalog import default_mirror_root
from trainerctl.mirror_catalog import MirrorCatalog
from trainerctl.state import WorkbenchState


def test_browse_generates_map_pages_before_linking_them(tmp_path, capsys):
    from trainerctl.mirror_maps import map_page_path
    from test_mirror_maps import make_mirror as make_map_mirror
    from test_mirror_browser import data_payload

    root = tmp_path / 'workbench'
    root.mkdir()
    mirror = make_map_mirror(tmp_path)
    catalog = MirrorCatalog(mirror, out_dir=root / '.workbench' / 'mirror-catalog', root=root)
    catalog.build(maps_mode='deep')
    assert main(['--root', str(root), 'mirror-index', 'browse', '--mirror', str(mirror)]) == 0
    html = (catalog.out_dir / 'browser.html').read_text(encoding='utf-8')
    rows = data_payload(html)['maps']['demo-game']
    linked = [row for row in rows if row[2]]
    assert len(linked) == 2, 'deep XYZ and PMTiles inventory pages both get links'
    assert all((catalog.out_dir / row[2]).is_file() for row in linked)
    assert {catalog.out_dir / row[2] for row in linked} == {
        map_page_path(catalog.out_dir, source_id) for source_id in ('696', '700')}
    assert '2 offline map viewer pages' in capsys.readouterr().out


def test_library_refresh_keeps_existing_map_pages_and_refreshes_installations(tmp_path, capsys, monkeypatch):
    from test_mirror_maps import make_mirror as make_map_mirror
    from test_mirror_browser import data_payload
    from trainerctl import installed_games
    from trainerctl.mirror_maps import write_map_page

    monkeypatch.setattr(installed_games, 'discover_installed_games', lambda: [
        {'app_id': '42', 'name': 'Demo Game', 'store': 'Steam'}])
    root = tmp_path / 'workbench'
    root.mkdir()
    mirror = make_map_mirror(tmp_path)
    catalog = MirrorCatalog(mirror, out_dir=root / '.workbench' / 'mirror-catalog', root=root)
    catalog.build(maps_mode='deep')
    page = write_map_page(catalog, 'demo-game', '696')
    original = page.read_bytes()
    args = ['--root', str(root), 'mirror-index', 'browse', '--mirror', str(mirror), '--library-only']
    browser = catalog.out_dir / 'browser.html'
    assert main(args) == 0
    assert page.read_bytes() == original
    payload = data_payload(browser.read_text(encoding='utf-8'))
    assert payload['installed'][0]['stable_id'] == 'demo-game'
    assert [row[2] for row in payload['maps']['demo-game'] if row[2]] == [
        page.relative_to(catalog.out_dir).as_posix()]
    assert 'Existing map viewers kept' in capsys.readouterr().out

    catalog.build(maps_mode='deep')
    assert main(args) == 0
    assert page.read_bytes() == original
    payload = data_payload(browser.read_text(encoding='utf-8'))
    assert all(row[2] is None for row in payload['maps']['demo-game'])

@pytest.fixture
def bench(tmp_path: Path) -> Path:
    """A workbench root whose machine-default mirror holds the fixture data."""
    workbench = tmp_path / "workbench"
    (workbench / ".git").mkdir(parents=True)
    generated = make_mirror(workbench / 'data')
    generated.rename(default_mirror_root(workbench))
    return workbench


def cli(root: Path, *args: str, capsys) -> str:
    assert main(["--root", str(root), *args]) == 0, args
    return capsys.readouterr().out


def build(bench: Path, capsys, *extra: str) -> str:
    return cli(bench, "mirror-index", "build", "--maps", "skip", "--no-artwork", *extra,
               capsys=capsys)


def state(bench: Path) -> WorkbenchState:
    return WorkbenchState(bench / ".workbench" / "state.sqlite3")


def test_config_reports_then_stores_machine_local_settings(bench, capsys):
    mirror = default_mirror_root(bench).as_posix()
    output = cli(bench, "mirror-index", "config", capsys=capsys)
    assert "source        default" in output
    assert "Machine-local and Git-ignored" in output

    assert "source        flag" in cli(bench, "mirror-index", "config", "--mirror", mirror,
                                       capsys=capsys)

    cli(bench, "mirror-index", "config", "--set-root", mirror, capsys=capsys)
    stored = (bench / ".workbench" / "mirror.toml").read_text(encoding="utf-8")
    assert "root =" in stored and "[mirror]" in stored
    assert "source        local-config" in cli(bench, "mirror-index", "config", capsys=capsys)


def test_config_is_the_repair_path_for_a_stale_setting(bench, tmp_path, capsys):
    cli(bench, "mirror-index", "config", "--set-root",
        str(default_mirror_root(bench)), capsys=capsys)
    broken = tmp_path / "gone"
    (bench / ".workbench" / "mirror.toml").write_text(
        f'[mirror]\nroot = "{(tmp_path / "moved-away").as_posix()}"\n', encoding="utf-8")
    # Repairing must be possible even though the stored root no longer exists.
    output = cli(bench, "mirror-index", "config", capsys=capsys)
    assert "not found" in output
    assert "--set-root" in output
    with pytest.raises(SystemExit) as refusal:
        main(["--root", str(bench), "mirror-index", "status", "--mirror", str(broken)])
    assert "does not exist" in str(refusal.value.code)


def test_config_refuses_missing_and_credential_shaped_roots(bench, tmp_path, capsys):
    with pytest.raises(SystemExit) as failure:
        main(["--root", str(bench), "mirror-index", "config",
              "--set-root", str(tmp_path / "nowhere")])
    assert "does not exist" in str(failure.value.code)

    secret = tmp_path / "research-mirror" / "research_mirror_token"
    secret.mkdir(parents=True)
    with pytest.raises(SystemExit) as refusal:
        main(["--root", str(bench), "mirror-index", "config", "--set-root", str(secret)])
    assert "credential-shaped" in str(refusal.value.code)


def test_disable_only_stops_the_automatic_surfaces(bench, capsys):
    build(bench, capsys)
    cli(bench, "mirror-index", "config", "--disable", capsys=capsys)
    assert "enabled       no" in cli(bench, "mirror-index", "config", capsys=capsys)
    cli(bench, "dashboard", capsys=capsys)
    html = (bench / ".workbench" / "dashboard.html").read_text(encoding="utf-8")
    assert "Library unavailable" in html
    assert "Refresh Library.cmd" in html
    # The explicit commands still work against the stored setting.
    assert "ark-survival-evolved" in cli(bench, "mirror-index", "search", "ark", capsys=capsys)
    cli(bench, "mirror-index", "config", "--enable", capsys=capsys)
    cli(bench, "dashboard", capsys=capsys)
    assert "Catalog mods" in (bench / ".workbench" / "dashboard.html").read_text(encoding="utf-8")


def test_matches_lists_recorded_promotions(bench, capsys):
    build(bench, capsys)
    assert main(["--root", str(bench), "mirror-index", "matches"]) == 1
    assert "No promotion is recorded." in capsys.readouterr().out

    state(bench).record_promotion("ark-survival-evolved", "40scrv4q", game_id="demo-game")
    output = cli(bench, "mirror-index", "matches", capsys=capsys)
    assert "ark-survival-evolved" in output
    assert "inventory, not verification" in output
    payload = json.loads(cli(bench, "mirror-index", "matches", "--json", capsys=capsys))
    row, = payload["matches"]
    assert row["stable_id"] == "ark-survival-evolved"
    assert row["source"] == "promoted"
    assert row["promoted"] == 1
    assert row["mirror_mods"] == 2
    assert "implemented" not in row and "controls" not in row


def test_promote_defaults_to_a_dry_run_and_writes_nothing(bench, capsys):
    build(bench, capsys)
    output = cli(bench, "mirror-index", "promote", "ark-survival-evolved", capsys=capsys)
    assert "Unlimited Health" in output
    assert "Dry run only" in output
    assert "promote ark-survival-evolved --record" in output
    assert not (bench / "Labs").exists()
    assert state(bench).count_promotions() == 0
    assert "anti-cheat" not in output.lower()


def test_promote_record_logs_intent_under_the_title_id(bench, capsys):
    build(bench, capsys)
    cli(bench, "mirror-index", "promote", "ark-survival-evolved", "--record", capsys=capsys)
    assert state(bench).count_promotions() == 2
    assert not (bench / "Labs").exists()


@pytest.mark.parametrize("retired", ["--note", "--force", "--with-local"])
def test_promote_has_no_workspace_options(bench, capsys, retired):
    build(bench, capsys)
    with pytest.raises(SystemExit) as failure:
        main(["--root", str(bench), "mirror-index", "promote", "ark-survival-evolved", retired])
    assert failure.value.code == 2


def test_promote_rejects_an_invalid_game_id(bench, capsys):
    build(bench, capsys)
    with pytest.raises(SystemExit) as failure:
        main(["--root", str(bench), "mirror-index", "promote", "ark-survival-evolved",
              "--game", "Not A Game ID", "--record"])
    assert "--game" in str(failure.value.code)
    assert state(bench).count_promotions() == 0


@pytest.mark.parametrize("command", [["mods"], ["list"], ["game", "init", "demo-game"],
                                     ["mirror-index", "build", "--with-local"]])
def test_retired_owner_project_commands_are_gone(bench, command):
    with pytest.raises(SystemExit) as failure:
        main(["--root", str(bench), *command])
    assert failure.value.code == 2


def test_dashboard_map_links_resolve_only_to_generated_viewer_pages(tmp_path, capsys):
    from test_mirror_maps import make_mirror as make_map_mirror
    from trainerctl.cli import _map_groups
    from trainerctl.mirror_maps import write_map_pages

    root = tmp_path / "workbench"
    (root / ".workbench").mkdir(parents=True)
    mirror = make_map_mirror(tmp_path)
    catalog = MirrorCatalog(mirror, out_dir=root / ".workbench" / "mirror-catalog", root=root)
    catalog.build(maps_mode="deep")
    assert write_map_pages(catalog), "browse writes these; the dashboard only links them"
    page_out = root / ".workbench" / "dashboard.html"
    groups = _map_groups(catalog, page_out, root)
    assert {group["stable_id"] for group in groups} == {"demo-game"}
    maps = groups[0]["maps"]
    assert {item["name"] for item in maps} == {"Kaifeng", "Archive Hall"}
    for item in maps:
        assert (page_out.parent / item["href"]).is_file()
    assert groups[0]["mirror"] is True and "local_mod" not in groups[0]

    catalog.build(maps_mode="deep")
    assert _map_groups(catalog, page_out, root) == []
    assert all((page_out.parent / item["href"]).is_file() for item in maps)


def test_dashboard_lists_catalog_mods_and_generated_map_pages(bench, capsys):
    build(bench, capsys)
    cli(bench, "dashboard", capsys=capsys)
    html = (bench / ".workbench" / "dashboard.html").read_text(encoding="utf-8")
    assert "browser.html#games" in html
    assert "2 catalog mods" in html
    assert 'id="maps"' in html
    # The summary-mode fixture declares maps without tile geometry, so no
    # viewer pages exist yet and no file href may be promised.
    assert "No map pages in this index" in html
    assert "mirror-catalog/maps/ark-survival-evolved" not in html

    cli(bench, "mirror-index", "build", "--maps", "deep", "--no-artwork", capsys=capsys)
    capsys.readouterr()
    cli(bench, "dashboard", capsys=capsys)
    deep = (bench / ".workbench" / "dashboard.html").read_text(encoding="utf-8")
    # This fixture's map has no tile geometry, so even a deep build promises
    # no viewer file; the row falls back to the catalog instead.
    assert "mirror-catalog/maps/ark-survival-evolved" not in deep

    cli(bench, "dashboard", "--demo", capsys=capsys)
    demo = (bench / ".workbench" / "dashboard-demo.html").read_text(encoding="utf-8")
    assert "Library unavailable" in demo
    assert 'class="card-link"' not in demo


def test_dashboard_renders_the_catalog_and_demo_stays_fictional(bench, capsys):
    build(bench, capsys)
    cli(bench, "dashboard", capsys=capsys)
    html = (bench / ".workbench" / "dashboard.html").read_text(encoding="utf-8")
    assert 'id="reference"' in html
    assert "Catalog mods" in html
    assert "ark-survival-evolved" in html
    assert "Third-party entries remain in your local library." in html

    cli(bench, "dashboard", "--demo", capsys=capsys)
    demo = (bench / ".workbench" / "dashboard-demo.html").read_text(encoding="utf-8")
    assert "Library unavailable" in demo
    assert "ark-survival-evolved" not in demo


def test_doctor_and_browse_use_the_stored_settings(bench, capsys):
    build(bench, capsys)
    doctor = cli(bench, "doctor", capsys=capsys)
    assert "reference catalog" in doctor
    assert "0 promotion(s) recorded" in doctor
    page = cli(bench, "mirror-index", "browse", capsys=capsys)
    assert "offline reference browser" in page
    html = (bench / ".workbench" / "mirror-catalog" / "browser.html").read_text(encoding="utf-8")
    assert '"promotions"' in html


def test_commands_explain_a_missing_index(bench, capsys):
    assert main(["--root", str(bench), "mirror-index", "matches"]) == 1
    assert "No catalog index" in capsys.readouterr().out
    with pytest.raises(SystemExit) as failure:
        main(["--root", str(bench), "mirror-index", "promote", "ark-survival-evolved"])
    assert "mirror-index build" in str(failure.value.code)
