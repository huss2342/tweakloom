"""Command-line tools for the offline Tweakloom library."""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import json
import sqlite3
import sys
import time
from pathlib import Path

from . import __version__
from . import mirror_config, mirror_promote, mod_project
from .files import atomic_write_utf8, ensure_plain_directory, require_plain_path
from .manifests import GAME_ID_RE
from .catalog_publication import (CatalogPublication, CatalogPublicationError,
                                  CatalogPagePartialError, PAGE_PARTIAL_EXIT)
from .mirror_browser import write_browser, _relative_link
from .mirror_maps import (current_map_page, map_page_generation, recorded_pages_key, restamp_generation,
                          write_map_pages, write_map_stylesheet)
from .mirror_catalog import (
    INDEX_NAME,
    MAPS_MODES,
    MirrorCatalog,
    MirrorError,
    default_mirror_root,
)
from .progress import Progress
from .state import StateError, WorkbenchState

WORKBENCH_DIRNAME = ".workbench"


class WorkbenchError(ValueError):
    """A generated page cannot be written where it was asked to go."""


def _workbench_root(args: argparse.Namespace) -> Path:
    return Path(args.root).resolve() if args.root else Path.cwd().resolve()


def _state(root: Path) -> WorkbenchState:
    return WorkbenchState(root / WORKBENCH_DIRNAME / "state.sqlite3")


def cmd_doctor(args: argparse.Namespace) -> int:
    root = _workbench_root(args)
    checks = [
        ("Python >= 3.11", sys.version_info >= (3, 11), sys.version.split()[0]),
        ("Tweakloom folder", root.is_dir(), str(root)),
    ]
    if root.is_dir():
        checks.append(("reference catalog", *_mirror_health(root, _state(root))))

    ok = True
    print("trainerctl doctor")
    print(f"  version: {__version__}")
    print(f"  root:    {root}")
    for name, passed, detail in checks:
        mark = "OK " if passed else "FAIL"
        print(f"  [{mark}] {name}: {detail}")
        ok = ok and passed
    print("all checks passed" if ok else "some checks failed")
    return 0 if ok else 1


def _dashboard_output(args: argparse.Namespace, root: Path) -> Path:
    if getattr(args, "output", None):
        return Path(args.output)
    return root / WORKBENCH_DIRNAME / ("dashboard-demo.html" if getattr(args, "demo", False)
                                       else "dashboard.html")


def cmd_dashboard(args: argparse.Namespace) -> int:
    root = _workbench_root(args)
    out = _dashboard_output(args, root)
    if out.resolve() == (root / WORKBENCH_DIRNAME / ".dashboard-publish.lock").resolve():
        raise WorkbenchError("Dashboard output cannot replace the publication lock.")
    with _dashboard_lock(root):
        html = _render_dashboard_snapshot(root, out, demo=args.demo)
        atomic_write_utf8(out, html)
    print(f"wrote read-only dashboard snapshot to {out}")
    return 0


@contextmanager
def _dashboard_lock(root: Path):
    """Hold the existing guarded kernel lock through dashboard read and replace."""
    try:
        directory = root / WORKBENCH_DIRNAME
        ensure_plain_directory(directory)
        publication = CatalogPublication(directory / "dashboard.html", lock_name=".dashboard-publish.lock")
        # Reuse only the kernel lock; dashboard writes have no index/manifest journal.
        with publication.locked():
            yield
    except CatalogPagePartialError:
        raise
    except CatalogPublicationError as exc:
        raise MirrorError(f"Dashboard publication unavailable; retry the refresh. {exc}") from exc
    except ValueError as exc:
        raise WorkbenchError(str(exc)) from exc


def _render_dashboard_snapshot(root: Path, out: Path, *, demo: bool = False,
                               reference_catalog: MirrorCatalog | None = None,
                               browser_path: Path | None = None) -> str:
    """Render the offline library dashboard for the selected catalog."""
    from .dashboard import render_dashboard
    from .readiness import demo_rows

    catalog = None
    if not demo:
        catalog = _catalog_for_dashboard(root, _state(root), page_out=out, selected_catalog=reference_catalog)
        if catalog and catalog.get("exists") is True and browser_path is not None:
            catalog["browser_path"] = str(browser_path.absolute())
    return render_dashboard(demo_rows() if demo else [], root, {"demo": demo},
                            catalog=catalog, page_path=out)


def _mirror_settings(args: argparse.Namespace):
    return mirror_config.load_settings(_workbench_root(args),
                                       mirror=args.mirror, output=args.output)


def _mirror_catalog(args: argparse.Namespace) -> MirrorCatalog:
    root = _workbench_root(args)
    if args.local_only:
        if args.mirror is not None:
            raise MirrorError("--local-only uses the default library path")
        source = default_mirror_root(root)
        settings = mirror_config.load_settings(root, mirror=source, output=args.output, require_exists=False)
        return MirrorCatalog(source, out_dir=settings.catalog_dir, root=root, local_only=True)
    settings = _mirror_settings(args)
    return MirrorCatalog(settings.mirror_root, out_dir=settings.catalog_dir, root=root)


def _promotion_totals(state: WorkbenchState) -> dict[str, dict]:
    """Per-title promotion counts, grouped from the durable records."""
    totals: dict[str, dict] = {}
    for row in state.list_promotions():
        counts = totals.setdefault(row["stable_id"], {})
        counts[row["status"]] = counts.get(row["status"], 0) + 1
    return totals


def _catalog_out_dir(catalog: MirrorCatalog, root: Path) -> Path:
    """Absolute generated-catalog directory; config may store a portable posix path."""
    base = Path(str(catalog.out_dir))
    return base if base.is_absolute() else Path(root) / base


def _map_groups(catalog: MirrorCatalog, page_out: Path, root: Path) -> list[dict]:
    """Group current map viewers by title."""
    groups = {}
    out = _catalog_out_dir(catalog, root)
    try:
        with catalog.reading() as connection:
            generation = map_page_generation(catalog, connection)
            rows = connection.execute(
                "SELECT t.stable_id, t.name AS title_name, m.name, m.source_map_id"
                " FROM titles t JOIN maps m ON m.stable_id = t.stable_id"
                " WHERE m.coverage_kind != '' AND m.source_map_id != ''"
                " ORDER BY t.map_count DESC, t.name, m.name, m.source_map_id")
            for row in rows:
                target = current_map_page(out, generation, row["source_map_id"])
                href = _relative_link(page_out.parent, target) if target is not None else None
                if href is None:
                    continue
                stable_id = row["stable_id"]
                group = groups.setdefault(stable_id, {"stable_id": stable_id, "name": row["title_name"],
                                                      "mirror": True, "maps": []})
                group["maps"].append({"name": row["name"], "href": href})
    except (MirrorError, OSError, sqlite3.Error):
        return []
    return list(groups.values())


def _reference_summary(catalog: MirrorCatalog, state: WorkbenchState,
                       page_out: Path | None = None) -> dict:
    """Catalog snapshot joined with promotion progress."""
    summary = catalog.summary()
    if not summary.get("exists"):
        return summary
    page_dir = Path(page_out) if page_out else catalog.out_dir / "dashboard.html"
    summary["map_groups"] = _map_groups(catalog, page_dir, catalog.root)
    promotions = _promotion_totals(state)
    matches = []
    for stable_id, counts in promotions.items():
        title = catalog.titles_for([stable_id]).get(stable_id) or {}
        matches.append({
            "stable_id": stable_id,
            "source": "promoted",
            "name": title.get("name") or stable_id,
            "mirror_mods": int(title.get("cheat_count") or 0),
            "mirror_trainers": int(title.get("trainer_count") or 0),
            "maps": int(title.get("map_count") or 0),
            "promoted": sum(counts.values()),
            "implemented_promotions": counts.get("implemented", 0),
        })
    matches.sort(key=lambda row: (-row["mirror_mods"], row["name"].lower()))
    summary["matches"] = matches
    summary["promotions"] = promotions
    return summary


def _catalog_for_dashboard(root: Path, state: WorkbenchState,
                           page_out: Path | None = None,
                           selected_catalog: MirrorCatalog | None = None) -> dict | None:
    """Never let a research index break the dashboard: absent, disabled or broken is fine."""
    try:
        settings = mirror_config.load_settings(root, require_exists=False)
        if not settings.enabled:
            return {"exists": False, "commands": {
                "build": "trainerctl mirror-index config --enable",
                "browse": "trainerctl mirror-index browse"}}
        catalog = (selected_catalog if selected_catalog is not None else
                   MirrorCatalog(settings.mirror_root, out_dir=settings.catalog_dir, root=root))
        return _reference_summary(catalog, state, page_out=page_out)
    except (MirrorError, OSError, sqlite3.Error, ValueError):
        if selected_catalog is not None:
            raise
        return None


def _mirror_health(root: Path, state: WorkbenchState) -> tuple[bool, str]:
    """Doctor line for the optional research index; only a broken setting counts as a failure."""
    try:
        settings = mirror_config.load_settings(root, require_exists=False)
        promotions = state.count_promotions()
        if not settings.enabled:
            return True, f"disabled on this machine ({promotions} promotion(s) recorded)"
        if not settings.mirror_root.is_dir():
            if settings.source == mirror_config.SOURCE_DEFAULT:
                return True, (f"no mirror checkout at {settings.mirror_root} "
                              "(trainerctl mirror-index config --set-root PATH)")
            return False, f"configured mirror root is missing: {settings.mirror_root}"
        summary = MirrorCatalog(settings.mirror_root, out_dir=settings.catalog_dir,
                               root=root).summary(top=1)
        if not summary.get("exists"):
            return True, f"index not built yet ({summary.get('index_path')})"
        counts = summary["counts"]
        health = (f"{counts['titles']:,} titles, {counts['cheats']:,} mirrored mods, "
                  f"{counts['maps']:,} maps since {summary.get('generated_utc')}")
        if summary.get("mirror_changed_since_index"):
            health += " — mirror changed, rebuild"
        return True, f"{health} · {promotions} promotion(s) recorded"
    except (MirrorError, OSError, sqlite3.Error, ValueError) as exc:
        return False, f"unreadable: {exc}"


def _mirror_config(args: argparse.Namespace, catalog: MirrorCatalog | None = None) -> int:
    root = _workbench_root(args)
    if args.set_root or args.set_output or args.disable or args.enable:
        base = mirror_config.load_settings(root, require_exists=False)
        path = mirror_config.write_settings(
            root,
            Path(args.set_root) if args.set_root else base.mirror_root,
            Path(args.set_output) if args.set_output else base.catalog_dir,
            enabled=False if args.disable else (True if args.enable else base.enabled),
        )
        print(f"wrote machine-local mirror settings to {path}")
    settings = mirror_config.load_settings(root, mirror=args.mirror, output=args.output,
                                           require_exists=False)
    info = mirror_config.describe(settings)
    if args.json:
        print(json.dumps(info, indent=2, sort_keys=True))
        return 0
    print(f"mirror root   {info['mirror_root']}"
          + ("" if info["mirror_exists"] else "  (not found)"))
    print(f"catalog dir   {info['catalog_dir']}")
    print(f"enabled       {'yes' if info['enabled'] else 'no (automatic surfaces skip it)'}")
    print(f"source        {info['source']}")
    print(f"settings file {info['settings_path']}")
    print("\nMachine-local and Git-ignored, like the rest of .workbench/.")
    print("Build the library catalog from these settings with trainerctl mirror-index build.")
    if not info["mirror_exists"]:
        print("\nPoint it at your local library folder:")
        print("  trainerctl mirror-index config --set-root PATH")
    return 0


def _mirror_matches(args: argparse.Namespace, catalog: MirrorCatalog) -> int:
    state = _state(_workbench_root(args))
    summary = _reference_summary(catalog, state)
    if args.json:
        print(json.dumps({"exists": summary.get("exists"), "matches": summary.get("matches", [])},
                         indent=2, sort_keys=True))
        return 0
    if not summary.get("exists"):
        print(f"No catalog index at {summary.get('index_path')}.")
        return 1
    matches = summary.get("matches") or []
    if not matches:
        print("No promotion is recorded.")
        return 1
    print(f"{'STABLE ID':<34} {'MODS':>6} {'TRN':>5} {'MAPS':>5} {'PLANNED':>8} {'DONE':>5}  TITLE")
    for row in matches:
        print(f"{str(row['stable_id']):<34} {row['mirror_mods']:>6} "
              f"{row['mirror_trainers']:>5} {row['maps']:>5} "
              f"{row['promoted']:>8} {row['implemented_promotions']:>5}  {row['name']}")
    print("\nMirrored counts are inventory, not verification; promotion rows record intent, not work done.")
    print("Plan a port with: trainerctl mirror-index promote STABLE_ID")
    return 0


def _mirror_promote(args: argparse.Namespace, catalog: MirrorCatalog) -> int:
    if not args.target:
        raise SystemExit("error: mirror-index promote needs a stable title ID")
    plan = mirror_promote.plan(catalog, args.target,
                               limit=args.mod_limit if args.mod_limit else None)
    state = _state(_workbench_root(args))
    game_id = args.game or plan["stable_id"]
    if not GAME_ID_RE.fullmatch(game_id):
        raise SystemExit(f"error: --game needs a lowercase kebab-case game ID, not {game_id!r}")

    if args.json and not args.record:
        print(json.dumps(plan, indent=2, sort_keys=True))
        return 0

    counts = plan["counts"]
    print(f"{plan['title']}  [{plan['stable_id']}]")
    print(f"  source title {plan['source_title_id']} · {counts['trainers']} mirrored trainer(s)")
    print(f"  {counts['mods']} promotable mods in {counts['categories']} categories")
    for group in plan["groups"]:
        print(f"    {group['category']} ({len(group['mods'])})")
        for mod in group["mods"][:args.limit]:
            print(f"      - {mod['name']} [{mod['type'] or 'unknown'}] "
                  f"{mod['hotkey'] or 'no hotkey'}")
        if len(group["mods"]) > args.limit:
            print(f"      … {len(group['mods']) - args.limit} more")
    print(f"\n{plan['boundary']}")

    if args.record:
        recorded = mirror_promote.record(state, plan, game_id=game_id, status=args.status)
        print(f"recorded {recorded} promotion rows as {args.status!r} in local state")
    else:
        print("\nDry run only. Add --record to log intent:")
        print(f"  trainerctl mirror-index promote {plan['stable_id']} --record")
    return 0


class _PhaseTimes:
    """A progress sink that also adds up how long each kind of step took.

    Messages of one kind share their text without the trailing count
    ("maps 3/9" is "maps"); a step lasts until a message of another kind.
    """

    def __init__(self, sink, clock=time.monotonic):
        self.sink = sink
        self.clock = clock
        self.seconds: dict[str, float] = {}
        self.current: str | None = None
        self.since = clock()

    @staticmethod
    def kind(message: str) -> str:
        return message.rstrip("0123456789/ ").rstrip() or message

    def _switch(self, kind: str | None) -> None:
        now = self.clock()
        if self.current is not None:
            self.seconds[self.current] = self.seconds.get(self.current, 0.0) + now - self.since
        self.current, self.since = kind, now

    def __call__(self, message: str) -> None:
        if self.kind(message) != self.current:
            self._switch(self.kind(message))
        self.sink(message)

    def phase(self, message: str) -> None:
        self._switch(self.kind(message))
        self.sink.phase(message)

    def line(self) -> str:
        """``phase times: ...`` for tools/refresh_library.py's summary (this ends the last step)."""
        self._switch(None)
        return "phase times: " + ", ".join(f"{kind} {seconds:.1f}s" for kind, seconds in self.seconds.items())


def _mirror_build(args: argparse.Namespace, catalog: MirrorCatalog) -> int:
    started = time.monotonic()
    progress = None if args.json else _PhaseTimes(Progress())
    if progress:
        progress.phase("indexing titles, variants and maps")
    manifest = catalog.build(
        maps_mode=args.maps,
        artwork=not args.no_artwork,
        progress=progress,
        units_key=args.units_key or None,
        reuse_units=args.reuse_units,
        trust_library=args.trust_library,
    )
    counts = manifest["counts"]
    elapsed = time.monotonic() - started
    print(f"built mirror catalog in {elapsed:.1f}s -> {catalog.db_path}")
    units = catalog.last_units
    if args.units_key and units is not None:
        print(f"  reused {units.reused:,} of {units.reused + units.derived:,} library units "
              f"({'unchanged library' if units.trust else 'unchanged files'}); read {units.derived:,}")
    if progress:
        print(progress.line())
    for key, label in (
        ("titles", "titles"),
        ("title_variants", "store variants"),
        ("trainers", "trainers"),
        ("cheats", "listed mods"),
        ("maps", "maps"),
    ):
        print(f"  {label:<18} {counts.get(key, 0):>9,}")
    print(f"  {'assets':<18} {counts.get('assets', 0):>9,} "
          f"({counts.get('assets_available', 0):,} available)")
    print(f"  {'compiled binaries':<18} {counts.get('trainers_with_binaries', 0):>9,} "
          "- present, never executed")
    gaps = {key: value for key, value in counts["gaps"].items() if value}
    print(f"  {'coverage gaps':<18} "
          + (", ".join(f"{key}={value:,}" for key, value in sorted(gaps.items())) or "none"))
    print("\nInventory only: no trainer was run and no supported-version claim is a tested build.")
    print("Next: trainerctl mirror-index browse  ·  trainerctl mirror-index search <name>")
    return 0


def _mirror_status(args: argparse.Namespace, catalog: MirrorCatalog) -> int:
    status = catalog.status()
    if args.json:
        print(json.dumps(status, indent=2, sort_keys=True))
        return 0
    print(f"catalog {status['index_path']}")
    print(f"  generated {status['generated_utc']} from {status['mirror_root']}")
    print(f"  schema {status['schema_version']} · options "
          + ", ".join(f"{key}={value}" for key, value in status["options"].items()))
    for key, value in sorted(status["counts"].items()):
        rendered = f"{value:,}" if isinstance(value, int) else str(value)
        print(f"  {key.replace('_', ' '):<22} {rendered}")
    print("  gaps:")
    for key, value in sorted(status["gaps"].items()):
        print(f"    {key:<18} {value:,}")
    return 0


def _mirror_search(args: argparse.Namespace, catalog: MirrorCatalog) -> int:
    rows = catalog.search(args.target or "", limit=args.limit)
    if args.json:
        print(json.dumps(rows, indent=2, sort_keys=True))
        return 0
    if not rows:
        print(f"No catalog title matches {args.target!r}.")
        return 1
    for row in rows:
        print(f"{row['stable_id']:<40} mods={row['cheat_count']:<5} "
              f"trainers={row['trainer_count']:<3} maps={row['map_count']:<3} {row['name']}")
    print(f"\n{len(rows)} shown. Use `mirror-index show <stable_id>` for the mod list.")
    return 0


def _mirror_show(args: argparse.Namespace, catalog: MirrorCatalog) -> int:
    detail = catalog.detail(args.target)
    if args.json:
        print(json.dumps(detail, indent=2, sort_keys=True))
        return 0
    title = detail["title"]
    print(f"{title['name']}  [{title['stable_id']}]")
    print(f"  source title {title['source_title_id']} · mirror path {title['source_path']}")
    for trainer in detail["trainers"]:
        print(f"\n  trainer {trainer['source_trainer_id']} · loader {trainer['loader']} · "
              f"{trainer['supported_count']} version claims · "
              f"{trainer['cheat_count']} mods · binaries "
              f"{'present (unexecuted)' if trainer['has_binaries'] else 'absent'}")
        if trainer["binary_sha"]:
            print(f"    binary sha256 {trainer['binary_sha']}")
    categories: dict[str, list] = {}
    for cheat in detail["cheats"]:
        categories.setdefault(cheat["category"] or "general", []).append(cheat)
    print(f"\n  {len(detail['cheats'])} listed mods in {len(categories)} categories")
    for name in sorted(categories, key=lambda key: (-len(categories[key]), key))[:12]:
        items = categories[name]
        print(f"    {name} ({len(items)})")
        for cheat in items[:args.limit]:
            print(f"      - {cheat['name']} [{cheat['type']}] {cheat['label'] or '-'}")
    for entry in detail["maps"]:
        print(f"\n  map {entry['name']} [{entry['slug']}] teleport="
              f"{bool(entry['teleport'])} checklist={bool(entry['checklist'])} "
              f"coverage={entry['gap']}")
    return 0


def _page_counts(counts: dict) -> str:
    """How many map pages were kept rather than rendered, when any was."""
    kept = counts.get("kept", 0) + counts.get("restamped", 0)
    return f" ({kept} unchanged and kept, {counts.get('rendered', 0)} rendered)" if kept else ""


def _mirror_browse(args: argparse.Namespace, catalog: MirrorCatalog) -> int:
    root = _workbench_root(args)
    dashboard = root / WORKBENCH_DIRNAME / "dashboard.html"
    target = Path(args.page) if args.page else catalog.out_dir / "browser.html"
    if target.resolve() == dashboard.resolve():
        raise MirrorError("Browser output must be different from the dashboard page.")
    if target.resolve() == (dashboard.parent / ".dashboard-publish.lock").resolve():
        raise MirrorError("Browser output cannot replace the dashboard publication lock.")
    try:
        with catalog.publication.locked(), _dashboard_lock(root):
            catalog.publication.check_readable()
            if dashboard.exists():
                require_plain_path(dashboard)
                if not dashboard.is_file() or dashboard.stat().st_nlink != 1:
                    raise WorkbenchError("Dashboard must be an ordinary single-link file.")
            progress = None if args.json else _PhaseTimes(Progress())
            pages, counts = [], {}
            if args.library_only and not catalog.local_only:
                # Kept map pages link this stylesheet, so a style edit reaches them here.
                write_map_stylesheet(catalog)
            elif not catalog.local_only:
                if progress:
                    progress.phase("writing offline map pages")
                pages = write_map_pages(catalog, progress=progress, restamp_from=restamp_generation(),
                                        pages_key=recorded_pages_key(), summary=counts)
            if progress and dashboard.exists():
                progress.phase("rendering dashboard")
            dashboard_html = (_render_dashboard_snapshot(root, dashboard, reference_catalog=catalog,
                                                         browser_path=target)
                              if dashboard.exists() else None)
            if progress:
                progress.phase("rendering library page")
            target = write_browser(
                catalog,
                output=Path(args.page) if args.page else None,
                include_mods=not args.no_mods,
                limit=args.max_titles,
                promotions=_promotion_totals(_state(_workbench_root(args))),
            )
            if dashboard_html is not None:
                try:
                    atomic_write_utf8(dashboard, dashboard_html)
                except (OSError, ValueError) as exc:
                    raise CatalogPagePartialError(f"Library browser was updated, but dashboard refresh failed. {exc}") from exc
    except CatalogPagePartialError:
        raise
    except CatalogPublicationError as exc:
        raise MirrorError(str(exc)) from exc
    print(f"wrote offline reference browser to {target}")
    print("  Existing map viewers kept; installed games refreshed" if args.library_only
          else f"  {len(pages)} offline map viewer pages" + _page_counts(counts))
    if progress:
        print(progress.line())
    return 0


def cmd_export_mod_project(args: argparse.Namespace) -> int:
    settings = mirror_config.load_settings(_workbench_root(args), output=args.catalog_dir,
                                           require_exists=False)
    content = mod_project.export_mod_projects(settings.catalog_dir / INDEX_NAME, title_id=args.title_id)
    if args.output:
        mod_project.write_mod_project_export(args.output, content)
    else:
        sys.stdout.write(content)
    return 0


def cmd_mirror_index(args: argparse.Namespace) -> int:
    if args.action == "show" and not args.target:
        raise SystemExit("error: mirror-index show needs a stable title ID")
    if args.action == "promote" and not args.target:
        raise SystemExit("error: mirror-index promote needs a stable title ID")
    if args.action == "config":
        # Reading and writing settings must work even when the configured mirror is gone.
        try:
            return _mirror_config(args)
        except MirrorError as exc:
            raise SystemExit(f"error: {exc}")
    handler = {
        "build": _mirror_build,
        "status": _mirror_status,
        "search": _mirror_search,
        "show": _mirror_show,
        "matches": _mirror_matches,
        "promote": _mirror_promote,
        "browse": _mirror_browse,
    }[args.action]
    try:
        return handler(args, _mirror_catalog(args))
    except CatalogPagePartialError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return PAGE_PARTIAL_EXIT
    except MirrorError as exc:
        raise SystemExit(f"error: {exc}")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="trainerctl",
        description="Maintain the offline Tweakloom trainer and map library.",
    )
    parser.add_argument("--version", action="version", version=__version__)
    parser.add_argument(
        "--root",
        help="Tweakloom folder (default: current directory)",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("doctor", help="check the local environment and library catalog")
    p = sub.add_parser("dashboard", help="generate an offline library dashboard")
    p.add_argument("--demo", action="store_true", help="preview fictional data without reading local state")
    p.add_argument("--output", help="write the HTML snapshot to this path")

    p = sub.add_parser(
        "mirror-index",
        help="build and query the catalog from local library files",
    )
    p.add_argument("action",
                   choices=("build", "status", "config", "search", "show", "matches",
                            "promote", "browse"))
    p.add_argument("target", nargs="?", default="",
                   help="search text, or a stable title ID for show and promote")
    p.add_argument("--mirror", help="library data folder (default: data/library)")
    p.add_argument("--output", help="generated catalog directory (default: .workbench/mirror-catalog)")
    p.add_argument("--set-root", help="store the library folder in .workbench/mirror.toml")
    p.add_argument("--set-output", help="store the generated catalog directory alongside it")
    p.add_argument("--disable", action="store_true",
                   help="stop the dashboard and doctor from reading the catalog automatically")
    p.add_argument("--enable", action="store_true", help="allow automatic catalog reads again")
    p.add_argument("--page", help="path for the generated offline HTML browser")
    p.add_argument("--maps", choices=MAPS_MODES, default="summary",
                   help="summary reads map inventory only; deep also reads tiles, pins and provenance")
    p.add_argument("--no-artwork", action="store_true", help="skip the per-title image index")
    p.add_argument("--no-mods", action="store_true", help="omit per-mod detail from the HTML page")
    p.add_argument("--library-only", action="store_true",
                   help="refresh library and Steam installations without regenerating map viewers")
    p.add_argument("--local-only", action="store_true",
                   help="keep a catalog without the library when the default data/library is absent")
    p.add_argument("--units-key",
                   help="build: record each library unit's rows and source files under this key "
                        "(the caller's fingerprint of index code and settings)")
    p.add_argument("--reuse-units", action="store_true",
                   help="build with --units-key: reuse units an earlier build recorded under the same key "
                        "whose source files are unchanged")
    p.add_argument("--trust-library", action="store_true",
                   help="build with --reuse-units: reuse the published build's units without checking files "
                        "(only when the library is proven unchanged since that build)")
    p.add_argument("--limit", type=int, default=50, help="rows, or mods per category when showing")
    p.add_argument("--max-titles", type=int, default=0, help="title cap for browse (0 = every title)")
    p.add_argument("--mod-limit", type=int, default=0,
                   help="cap the mods a promote covers (0 = every listed mod)")
    p.add_argument("--game", help="game ID to record promotions under (default: the title ID)")
    p.add_argument("--record", action="store_true",
                   help="record planned promotion rows in local state (intent, never progress)")
    p.add_argument("--status", default="planned",
                   choices=sorted(mirror_promote.STATUS_KEYS), help="promotion status to record")
    p.add_argument("--json", action="store_true")

    p = sub.add_parser("export-mod-project", help="export portable mod project metadata from the local catalog")
    selection = p.add_mutually_exclusive_group(required=True)
    selection.add_argument("title_id", nargs="?", metavar="TITLE_ID", help="stable catalog title ID")
    selection.add_argument("--all", action="store_true", help="export every indexed title")
    p.add_argument("--catalog-dir", help="catalog directory, relative paths use the Tweakloom folder")
    p.add_argument("--output", type=Path, metavar="FILE",
                   help="create a new JSON file in an existing directory (default: stdout)")

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    handlers = {
        "doctor": cmd_doctor,
        "export-mod-project": cmd_export_mod_project,
        "mirror-index": cmd_mirror_index,
        "dashboard": cmd_dashboard,
    }
    handler = handlers.get(args.command)
    if handler is None:
        parser.error(f"unknown command {args.command!r}")
    try:
        return handler(args)
    except (WorkbenchError, StateError, MirrorError, OSError, sqlite3.Error) as exc:
        if isinstance(exc, sqlite3.Error):
            exc = StateError(f"local state database error: {exc}")
        print(f"error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
