"""Tests for the offline reference browser generated over the mirror catalog."""
from __future__ import annotations

import hashlib
import json
import re
from base64 import b64encode
from pathlib import Path

import pytest

from trainerctl import cli
from trainerctl.mirror_browser import base_css, render_browser, write_browser
from trainerctl.mirror_catalog import MirrorCatalog, MirrorError
from test_mirror_catalog import make_mirror


@pytest.fixture
def catalog(tmp_path: Path) -> MirrorCatalog:
    built = MirrorCatalog(make_mirror(tmp_path), out_dir=tmp_path / "out", root=tmp_path)
    built.build()
    return built


def data_payload(html: str) -> dict:
    match = re.search(r'<script type="application/json" id="catalog-data">(.*?)</script>',
                      html, re.S)
    assert match, "embedded catalog data is missing"
    return json.loads(match.group(1).replace("\\u003c", "<"))


def test_browse_holds_the_catalog_generation_through_page_publication(catalog, monkeypatch):
    def write_with_competing_refresh(current, **options):
        with pytest.raises(MirrorError, match="another catalog publication is in progress"):
            current.build()
        return write_browser(current, **options)

    monkeypatch.setattr(cli, "write_browser", write_with_competing_refresh)
    assert cli.main([
        "--root", str(catalog.root), "mirror-index", "browse", "--mirror", str(catalog.mirror_root),
        "--output", str(catalog.out_dir), "--library-only",
    ]) == 0
    assert (catalog.out_dir / "browser.html").is_file()
    catalog.build()


def test_browser_embeds_titles_and_counts(catalog: MirrorCatalog):
    html = render_browser(catalog)
    payload = data_payload(html)
    assert {row[0] for row in payload["titles"]} == {"ark-survival-evolved", "demo-game"}
    assert payload["counts"]["trainers"] == 1
    assert payload["mods"]["ark-survival-evolved"]
    health = next(row for row in payload["mods"]["ark-survival-evolved"]
                  if row[0] == "Unlimited Health")
    assert health[1] == "player"
    assert health[3] == "unlimited_health", "target is column 3"
    assert health[4] == "F1", "decoded hotkey label is column 4"
    assert payload["maps"]["ark-survival-evolved"][0][0] == "Kaifeng"


def test_my_games_count_excludes_matched_titles_without_content(catalog: MirrorCatalog):
    html = render_browser(catalog, installed_games=[
        {"app_id": "346110", "name": "ARK: Survival Evolved", "store": "Steam"},
        {"app_id": "42", "name": "Demo Game", "store": "Steam"},
        {"app_id": "43", "name": "Demo Game: Remastered", "store": "Steam"},
    ])
    payload = data_payload(html)
    assert payload["installed"][0]["stable_id"] == "ark-survival-evolved"
    assert payload["installed"][1]["stable_id"] == "demo-game"
    assert payload["installed"][2]["stable_id"] is None, "different editions must not match loosely"
    my_games_link = re.search(r'<a href="#my-games"[^>]*>.*?</a>', html, re.S)
    assert my_games_link and 'class="nav-count">1<' in my_games_link.group(0)
    assert 'href="#my-games"' in html
    assert 'href="#my-maps"' in html
    assert 'Map Library' in html


def test_installed_library_empty_is_explicit(catalog: MirrorCatalog):
    assert data_payload(render_browser(catalog, installed_games=[]))["installed"] == []


def test_my_games_is_first_and_default_in_browser_markup(catalog: MirrorCatalog):
    html = render_browser(catalog, installed_games=[])
    nav = re.search(r'<nav class="nav"[^>]*>(.*?)</nav>', html).group(1)
    assert re.findall(r'href="(#[^"]+)"', nav) == ['#my-games', '#games', '#maps', '#my-maps']
    assert '<title>My Games — Tweakloom</title>' in html
    assert '<a class="brand" href="#my-games"' in html
    assert '<h1 id="page-title" tabindex="-1">My Games</h1>' in html


def test_trainers_view_is_labelled_trainers(catalog: MirrorCatalog):
    html = render_browser(catalog, installed_games=[])
    games_link = re.search(r'<a href="#games"[^>]*>.*?</a>', html, re.S).group(0)
    assert 'Trainers' in games_link
    assert '>Mods<' not in games_link


def test_retired_owner_discovery_never_reaches_the_browser(catalog):
    discovery = {'requested': True, 'complete': False,
                 'issues': [{'path': 'Labs/Fictional', 'reason': 'invalid-manifest'}]}
    with catalog.connect() as connection:
        connection.execute('INSERT OR REPLACE INTO meta VALUES (?, ?)',
                           ('local_discovery', json.dumps(discovery)))
    html = render_browser(catalog, installed_games=[])
    payload = data_payload(html)
    assert 'local_discovery' not in payload and 'owned' not in payload
    assert 'Labs/Fictional' not in html
    assert payload['generated']
    assert all(len(row) == 9 for row in data_payload(html)['titles'])
    for label in ('Catalog updated', 'Source folder', 'Mirror snapshot', 'version claims'):
        assert f"['{label}'," not in html


def test_map_library_keeps_maps_with_missing_source_title_visible(catalog: MirrorCatalog):
    html = render_browser(catalog, installed_games=[])
    payload = data_payload(html)
    unmatched = payload['unmatched_maps']
    assert len(unmatched) == 1
    assert unmatched[0][0] == 'Orphan Map'
    assert unmatched[0][2] is None, 'do not invent a working map link'
    assert 'unavailable' in unmatched[0][13].lower()
    assert re.search(r'href="#maps".*?<span class="nav-count">2</span>', html)


def test_browser_does_not_link_unattested_legacy_slug_files(catalog: MirrorCatalog):
    target = catalog.out_dir / 'maps' / 'ark-survival-evolved' / 'kaifeng.html'
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text('<!doctype html><title>Fixture map</title>', encoding='utf-8')
    data = data_payload(render_browser(catalog, installed_games=[]))
    assert data['maps']['ark-survival-evolved'][0][2] is None
    assert target.is_file()


def test_new_generation_links_only_its_own_pages_and_restores_recovered_coverage(tmp_path):
    from trainerctl.mirror_maps import write_map_pages
    from test_mirror_maps import make_mirror as make_map_mirror

    library = make_map_mirror(tmp_path)
    catalog = MirrorCatalog(library, out_dir=tmp_path / 'out', root=tmp_path)
    coverage_files = [library / 'maps/1/696' / name for name in ('content.json', 'tile-manifest.json')]
    coverage = {path: path.read_bytes() for path in coverage_files}

    def links():
        data = data_payload(render_browser(catalog, installed_games=[]))
        return {row[0]: row[2] for row in data['maps']['demo-game']}

    catalog.build(maps_mode='deep')
    write_map_pages(catalog)
    initial = links()
    assert initial['Kaifeng'] and initial['Archive Hall']
    old_page = catalog.out_dir / initial['Kaifeng']
    old_bytes = old_page.read_bytes()
    unrelated = old_page.with_name('unrelated.html')
    unrelated.write_bytes(b'<!doctype html><title>Unrelated fixture</title>')

    for path in coverage:
        path.unlink()
    catalog.build(maps_mode='deep')
    assert all(link is None for link in links().values())
    write_map_pages(catalog)
    assert links() == {'Archive Hall': initial['Archive Hall'], 'Kaifeng': None, 'Shallow Map': None}
    assert old_page.read_bytes() == old_bytes
    assert unrelated.read_bytes() == b'<!doctype html><title>Unrelated fixture</title>'

    for path, content in coverage.items():
        path.write_bytes(content)
    catalog.build(maps_mode='deep')
    write_map_pages(catalog)
    assert links() == initial


def test_legacy_index_links_only_pages_generated_for_its_exact_contents(tmp_path):
    from trainerctl.mirror_maps import write_map_page
    from test_mirror_maps import make_mirror as make_map_mirror

    catalog = MirrorCatalog(make_map_mirror(tmp_path), out_dir=tmp_path / 'out', root=tmp_path)
    catalog.build(maps_mode='deep')
    with catalog.connect() as connection:
        connection.execute("DELETE FROM meta WHERE key = 'generation_id'")
    catalog.manifest_path.unlink()

    def kaifeng():
        data = data_payload(render_browser(catalog, installed_games=[]))
        return next(row[2] for row in data['maps']['demo-game'] if row[0] == 'Kaifeng')

    page = write_map_page(catalog, 'demo-game', '696')
    assert kaifeng() == page.relative_to(catalog.out_dir).as_posix()
    original = page.read_bytes()
    with catalog.connect() as connection:
        connection.execute('INSERT INTO meta VALUES (?, ?)', ('fixture_change', 'new legacy index contents'))
    assert kaifeng() is None
    assert page.read_bytes() == original
    assert write_map_page(catalog, 'demo-game', '696') == page
    assert kaifeng() == page.relative_to(catalog.out_dir).as_posix()


def test_browser_requires_the_receipt_for_the_specific_map(tmp_path):
    from trainerctl.mirror_maps import map_page_path, write_map_page
    from test_mirror_maps import make_mirror as make_map_mirror

    catalog = MirrorCatalog(make_map_mirror(tmp_path), out_dir=tmp_path / 'out', root=tmp_path)
    catalog.build(maps_mode='deep')
    viewer = write_map_page(catalog, 'demo-game', '696')
    wrong = map_page_path(catalog.out_dir, '700')
    wrong.write_bytes(viewer.read_bytes())
    data = data_payload(render_browser(catalog, installed_games=[]))
    links = {row[0]: row[2] for row in data['maps']['demo-game']}
    assert links['Kaifeng'] == viewer.relative_to(catalog.out_dir).as_posix()
    assert links['Archive Hall'] is None


def test_browser_reuses_the_shared_design_system(catalog: MirrorCatalog):
    css = base_css()
    assert "--tl-warp:#8bdbc0" in css, "library uses the quiet mint palette"
    assert "--accent:var(--tl-warp)" in css, "legacy names resolve to the shared tokens"
    assert css.index("--tl-warp:") < css.index(".tile-art {"), "shared tokens come first"
    assert ".tile-art {" in css, "browser-specific artwork rules are appended"


def test_optional_controls_styles_follow_the_catalog_styles(tmp_path, monkeypatch):
    from trainerctl import mirror_browser

    stylesheet = tmp_path / 'library-controls.css'
    monkeypatch.setattr(mirror_browser, 'CONTROLS_CSS', stylesheet)
    without_controls = base_css()
    stylesheet.write_text('.controls-test { display: grid; }', encoding='utf-8')
    assert base_css() == without_controls + stylesheet.read_text(encoding='utf-8')


def test_game_route_reads_the_encoded_fragment_the_dashboard_links(catalog: MirrorCatalog):
    # The dashboard links a title as #game%3A<id>; location.hash stays encoded,
    # so the route must decode it or the link silently opens the games grid.
    route = re.search(r"function route\(\).*?\n\}", render_browser(catalog), re.S).group(0)
    assert "decodeURIComponent" in route
    assert route.index("decodeURIComponent") < route.index("startsWith('game:')")


def test_promotions_are_carried_as_compact_port_rows(catalog: MirrorCatalog):
    html = render_browser(catalog, promotions={
        "demo-game": {"planned": 3, "in-progress": 1, "implemented": 2},
        "ark-survival-evolved": {"planned": 0, "implemented": 0},
    })
    payload = data_payload(html)
    assert payload["promotions"]["demo-game"] == [3, 1, 2]
    assert payload["promotions"]["ark-survival-evolved"] == [0, 0, 0]
    assert 'In your port queue' not in html


def test_promotions_are_absent_when_nothing_is_queued(catalog: MirrorCatalog):
    html = render_browser(catalog)
    assert data_payload(html)["promotions"] == {}
    assert "in your port queue</li>" not in html


def test_csp_hashes_match_the_inline_script_and_style(catalog: MirrorCatalog):
    html = render_browser(catalog)
    declared = re.search(r'Content-Security-Policy" content="([^"]+)"', html).group(1)
    style = re.search(r"<style>(.*?)</style>", html, re.S).group(1)
    script = re.search(r"<script>(.*?)</script>", html, re.S).group(1)
    for payload in (style, script):
        digest = b64encode(hashlib.sha256(payload.encode("utf-8")).digest()).decode()
        assert f"'sha256-{digest}'" in declared
    assert "default-src 'none'" in declared
    assert "connect-src 'none'" in declared
    assert "object-src 'none'" in declared
    assert "base-uri 'none'" in declared


def test_third_party_names_cannot_escape_the_embedded_payload(tmp_path: Path):
    root = make_mirror(tmp_path)
    payload = json.loads((root / "_meta" / "catalog_raw.json").read_text(encoding="utf-8"))
    hostile = '</script><img src=x onerror="alert(1)">'
    payload["titles"]["1"]["name"] = hostile
    (root / "_meta" / "catalog_raw.json").write_text(json.dumps(payload), encoding="utf-8")
    built = MirrorCatalog(root, out_dir=tmp_path / "out", root=tmp_path)
    built.build()
    html = render_browser(built)

    data_block = html.split('<script type="application/json" id="catalog-data">')[1]
    data_block = data_block.split("</script>")[0]
    assert "<" not in data_block, "no raw markup may survive inside the data island"
    assert html.count("</script>") == 2, "the data island must not open a third script tag"
    # The value still round-trips intact for display, which uses textContent.
    assert hostile in {row[1] for row in data_payload(html)["titles"]}


def test_artwork_urls_survive_a_hash_in_the_mirror_path(catalog: MirrorCatalog, tmp_path: Path):
    payload = data_payload(render_browser(catalog))
    assert not payload["base"].startswith("file:"), "data links must survive folder relocation"
    assert "#" not in payload["base"], "an unencoded '#' truncates the file URL"
    assert payload["titles"][0][2] == "_assets/images/aa/aaaa.webp"


def test_generated_browser_assets_survive_copy_without_original_data(tmp_path):
    import shutil
    from urllib.parse import urljoin, unquote, urlparse
    source = tmp_path / 'source'
    mirror = make_mirror(source / 'data')
    library = source / 'data' / 'library'
    mirror.rename(library)
    catalog = MirrorCatalog(library, out_dir=source / '.workbench' / 'mirror-catalog', root=source)
    catalog.build()
    browser = write_browser(catalog, installed_games=[])
    target = tmp_path / 'relocated # app'
    shutil.copytree(source, target)
    copied = target / browser.relative_to(source)
    payload = data_payload(copied.read_text(encoding='utf-8'))
    url = urljoin(copied.as_uri(), payload['base'] + payload['titles'][0][2])
    path = Path(unquote(urlparse(url).path).lstrip('/') if __import__('os').name == 'nt'
                else unquote(urlparse(url).path))
    assert path.is_relative_to(target)
    assert path.is_file()


def test_no_cheats_flag_keeps_the_page_light(catalog: MirrorCatalog):
    payload = data_payload(render_browser(catalog, include_mods=False))
    assert payload["mods"] == {}
    assert payload["titles"], "titles still render without mod detail"


def test_max_titles_caps_the_embedded_rows(catalog: MirrorCatalog):
    payload = data_payload(render_browser(catalog, limit=1))
    assert len(payload["titles"]) == 1


def test_write_browser_lands_in_the_catalog_directory(catalog: MirrorCatalog):
    target = write_browser(catalog)
    assert target == catalog.out_dir / "browser.html"
    assert target.is_file()
    assert "<!DOCTYPE html>" in target.read_text(encoding="utf-8")


def test_mods_destination_includes_manual_controls_and_retains_full_inventory(catalog: MirrorCatalog):
    """Every catalog title has a project, with a filter for available controls."""
    html = render_browser(catalog)
    assert "['mods', 'With trainers']" in html
    assert "if (mode === 'mods') return hasMods(row)" in html
    assert 'Show all games' not in html
    payload = data_payload(html)
    assert len(payload["titles"]) == payload["counts"]["titles"]


def test_page_control_rows_keep_the_flag_slot_at_zero(catalog: MirrorCatalog):
    payload = data_payload(render_browser(catalog))
    rows = [row for rows in payload["mods"].values() for row in rows]
    assert rows and all(len(row) == 7 and row[5] == 0 for row in rows)
