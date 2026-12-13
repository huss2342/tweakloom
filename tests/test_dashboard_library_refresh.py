"""Library refresh keeps an existing dashboard on the selected catalog snapshot."""
import json
import os
import sqlite3

import pytest

from trainerctl import cli, files
from trainerctl.mirror_catalog import MirrorCatalog, default_mirror_root
from test_cli_mirror_integration import bench
from test_mirror_browser import data_payload


def marker(root, label):
    """Name a fixture title so a page shows which catalog snapshot it read."""
    path = default_mirror_root(root) / "titles/555/title.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"id": "555", "name": f"Marker {label}"}), encoding="utf-8")


def titles(page):
    return {row[1] for row in data_payload(page.read_text(encoding="utf-8"))["titles"]}


@pytest.mark.parametrize("alternate", [False, True])
def test_browse_refreshes_dashboard_from_the_selected_catalog(bench, alternate):
    source = default_mirror_root(bench)
    primary = MirrorCatalog(source, root=bench)
    marker(bench, "two")
    primary.build(artwork="none")
    assert cli.main(["--root", str(bench), "dashboard"]) == 0
    dashboard = bench / ".workbench/dashboard.html"
    assert "Marker two" in dashboard.read_text(encoding="utf-8")

    marker(bench, "one")
    selected = MirrorCatalog(source, root=bench,
                             out_dir=bench / "selected-catalog" if alternate else primary.out_dir)
    selected.build(artwork="none")
    args = ["--root", str(bench), "mirror-index", "browse", "--library-only",
            "--mirror", str(source), "--output", str(selected.out_dir)]
    assert cli.main(args) == 0
    assert "Marker one" in titles(selected.out_dir / "browser.html")
    html = dashboard.read_text(encoding="utf-8")
    assert "Marker one" in html
    assert "Marker two" not in html
    assert ("selected-catalog/browser.html" in html) == alternate


def test_dashboard_refresh_failure_keeps_previous_page_and_fails_command(bench, monkeypatch, capsys):
    catalog = MirrorCatalog(default_mirror_root(bench), root=bench)
    marker(bench, "two")
    catalog.build(artwork="none")
    assert cli.main(["--root", str(bench), "dashboard"]) == 0
    dashboard = bench / ".workbench/dashboard.html"
    previous = dashboard.read_bytes()
    marker(bench, "one")
    catalog.build(artwork="none")
    replace = files.os.replace

    def fail_dashboard(source, target):
        if target == dashboard:
            raise OSError("fictional dashboard publication failure")
        return replace(source, target)

    args = ["--root", str(bench), "mirror-index", "browse", "--library-only"]
    with monkeypatch.context() as patch:
        patch.setattr(files.os, "replace", fail_dashboard)
        assert cli.main(args) == 4
    assert "Library browser was updated, but dashboard refresh failed" in capsys.readouterr().err
    assert dashboard.read_bytes() == previous
    assert "Marker one" in titles(catalog.out_dir / "browser.html")
    assert not list(dashboard.parent.glob(".dashboard.html.*.tmp"))
    assert cli.main(args) == 0
    assert "Marker one" in dashboard.read_text(encoding="utf-8")


def test_browse_does_not_create_an_unsolicited_dashboard(bench):
    catalog = MirrorCatalog(default_mirror_root(bench), root=bench)
    catalog.build()
    assert cli.main(["--root", str(bench), "mirror-index", "browse", "--library-only"]) == 0
    assert not (bench / ".workbench/dashboard.html").exists()


def test_refresh_refuses_a_hardlinked_dashboard_without_overwriting_it(bench):
    catalog = MirrorCatalog(default_mirror_root(bench), root=bench)
    marker(bench, "two")
    catalog.build(artwork="none")
    assert cli.main(["--root", str(bench), "dashboard"]) == 0
    dashboard = bench / ".workbench/dashboard.html"
    other = bench / "retained-dashboard.html"
    os.link(dashboard, other)
    previous = other.read_bytes()
    marker(bench, "one")
    catalog.build(artwork="none")
    assert cli.main(["--root", str(bench), "mirror-index", "browse", "--library-only"]) == 1
    assert dashboard.read_bytes() == other.read_bytes() == previous


def test_browse_uses_custom_page_for_dashboard_links(bench):
    catalog = MirrorCatalog(default_mirror_root(bench), root=bench)
    marker(bench, "one")
    catalog.build(artwork="none")
    assert cli.main(["--root", str(bench), "dashboard"]) == 0
    custom = catalog.out_dir / "selected-browser.html"
    assert cli.main(["--root", str(bench), "mirror-index", "browse", "--library-only",
                     "--page", str(custom)]) == 0
    html = (bench / ".workbench/dashboard.html").read_text(encoding="utf-8")
    assert 'href="mirror-catalog/selected-browser.html#games"' in html


def test_browser_output_cannot_overwrite_dashboard(bench):
    catalog = MirrorCatalog(default_mirror_root(bench), root=bench)
    catalog.build()
    assert cli.main(["--root", str(bench), "dashboard"]) == 0
    dashboard = bench / ".workbench/dashboard.html"
    previous = dashboard.read_bytes()
    with pytest.raises(SystemExit, match="Browser output must be different"):
        cli.main(["--root", str(bench), "mirror-index", "browse", "--library-only",
                  "--page", str(dashboard)])
    assert dashboard.read_bytes() == previous


def test_browse_keeps_automatic_catalog_disabled(bench):
    catalog = MirrorCatalog(default_mirror_root(bench), root=bench)
    catalog.build()
    assert cli.main(["--root", str(bench), "mirror-index", "config", "--disable"]) == 0
    assert cli.main(["--root", str(bench), "dashboard"]) == 0
    assert cli.main(["--root", str(bench), "mirror-index", "browse", "--library-only"]) == 0
    html = (bench / ".workbench/dashboard.html").read_text(encoding="utf-8")
    assert "Library unavailable" in html
    assert 'href="mirror-catalog/browser.html#games"' not in html
    assert (catalog.out_dir / "browser.html").is_file()


def test_dashboard_prerequisites_fail_before_browser_changes(bench, monkeypatch, capsys):
    from trainerctl import dashboard as module

    catalog = MirrorCatalog(default_mirror_root(bench), root=bench)
    marker(bench, "two")
    catalog.build(artwork="none")
    args = ["--root", str(bench), "mirror-index", "browse", "--library-only"]
    assert cli.main(args) == 0
    assert cli.main(["--root", str(bench), "dashboard"]) == 0
    browser = catalog.out_dir / "browser.html"
    previous = browser.read_bytes()
    marker(bench, "one")
    catalog.build(artwork="none")
    def fail_render(*args, **kwargs):
        raise OSError("fictional dashboard render failure")

    monkeypatch.setattr(module, "render_dashboard", fail_render)
    assert cli.main(args) == 1
    assert "fictional dashboard render failure" in capsys.readouterr().err
    assert browser.read_bytes() == previous


def test_standalone_dashboard_and_browser_share_the_publication_lock(bench, monkeypatch):
    from trainerctl import dashboard as module

    catalog = MirrorCatalog(default_mirror_root(bench), root=bench)
    marker(bench, "two")
    catalog.build(artwork="none")
    args = ["--root", str(bench), "mirror-index", "browse", "--library-only"]
    assert cli.main(args) == 0
    assert cli.main(["--root", str(bench), "dashboard"]) == 0
    render = module.render_dashboard
    competing = []

    def render_with_competing_refresh(*values, **options):
        if not competing:
            competing.append(None)
            marker(bench, "one")
            catalog.build(artwork="none")
            previous = (catalog.out_dir / "browser.html").read_bytes()
            with pytest.raises(SystemExit, match="Dashboard publication unavailable"):
                cli.main(args)
            assert (catalog.out_dir / "browser.html").read_bytes() == previous
            competing[0] = 1
        return render(*values, **options)

    with monkeypatch.context() as patch:
        patch.setattr(module, "render_dashboard", render_with_competing_refresh)
        assert cli.main(["--root", str(bench), "dashboard"]) == 0
    assert competing == [1], "A competing writer must fail before publishing its browser"
    assert cli.main(args) == 0
    html = (bench / ".workbench/dashboard.html").read_text(encoding="utf-8")
    assert "Marker one" in html


@pytest.mark.parametrize("command", ["dashboard", "browse"])
def test_page_outputs_cannot_replace_the_dashboard_lock(bench, command):
    catalog = MirrorCatalog(default_mirror_root(bench), root=bench)
    catalog.build()
    assert cli.main(["--root", str(bench), "dashboard"]) == 0
    lock = bench / ".workbench/.dashboard-publish.lock"
    previous = lock.read_bytes()
    if command == "dashboard":
        assert cli.main(["--root", str(bench), "dashboard", "--output", str(lock)]) == 1
    else:
        with pytest.raises(SystemExit, match="publication lock"):
            cli.main(["--root", str(bench), "mirror-index", "browse", "--library-only", "--page", str(lock)])
    assert lock.read_bytes() == previous
    assert cli.main(["--root", str(bench), "dashboard"]) == 0


def test_selected_catalog_failure_preserves_both_pages(bench):
    catalog = MirrorCatalog(default_mirror_root(bench), root=bench)
    catalog.build()
    args = ["--root", str(bench), "mirror-index", "browse", "--library-only"]
    assert cli.main(args) == 0
    assert cli.main(["--root", str(bench), "dashboard"]) == 0
    paths = [catalog.out_dir / "browser.html", bench / ".workbench/dashboard.html"]
    previous = [path.read_bytes() for path in paths]
    with sqlite3.connect(catalog.db_path) as connection:
        connection.execute("UPDATE meta SET value = ? WHERE key = 'gaps'", ("{invalid",))
    assert cli.main(args) == 1
    assert [path.read_bytes() for path in paths] == previous
