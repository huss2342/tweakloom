"""Add a real map page and the demo dashboard beside a rendered library fixture.

Run after render-library-fixture.py: python render-titlebar-fixture.py <fixture-root>.
Every input is fictional; nothing reads game workspaces or a mirror harvest.
"""
from pathlib import Path
import re
import shutil
import sys

root = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(root / "src"), str(root / "tests")]
from test_mirror_maps import make_mirror  # noqa: E402
from trainerctl.dashboard import render_dashboard  # noqa: E402
from trainerctl.mirror_catalog import MirrorCatalog  # noqa: E402
from trainerctl.mirror_maps import map_stylesheet_css, write_map_page  # noqa: E402
from trainerctl.readiness import demo_rows  # noqa: E402

target = Path(sys.argv[1])
workbench = target / ".workbench"
source = target / "map-source"
catalog = MirrorCatalog(make_mirror(source), out_dir=source / "out", root=source)
catalog.build(maps_mode="deep")
page = write_map_page(catalog, "demo-game", "696", output=source / "out" / "world.html")
maps = workbench / "mirror-catalog" / "maps" / "demo-game"
maps.mkdir(parents=True, exist_ok=True)
shutil.copyfile(page, maps / "world.html")
# Map pages link one shared stylesheet (theme colors included) instead of embedding it:
# write it where the copied page looks for it, as a refresh does beside real pages.
link = re.search(r'<link rel="stylesheet" href="([^"]+)">', page.read_text(encoding="utf-8"))
if link:
    sheet = maps.joinpath(*link.group(1).split("/"))
    sheet.parent.mkdir(parents=True, exist_ok=True)
    sheet.write_text(map_stylesheet_css(), encoding="utf-8")
# Render in process: the CLI would also consult this checkout's own .workbench.
(workbench / "dashboard.html").write_text(
    render_dashboard(demo_rows(), target, {"demo": True}, page_path=workbench / "dashboard.html"),
    encoding="utf-8")
