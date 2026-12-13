"""Render fictional store variants for browser interaction tests."""
from pathlib import Path
import json
import sys

repo = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(repo / 'src'), str(repo / 'tests')]
from test_mirror_catalog import make_mirror
from trainerctl.catalog_publication import sha256_file
from trainerctl.mirror_catalog import MirrorCatalog
from trainerctl.mirror_browser import write_browser

target = Path(sys.argv[1])
target.mkdir(parents=True, exist_ok=True)
mirror = make_mirror(target)
steam = mirror / 'games/1/1/trainer.json'
# A third store control, so lists, sections and Arrange have three rows to work with.
trainer = json.loads(steam.read_text(encoding='utf-8'))
trainer['blueprint']['cheats'].append({'uuid': '62um3x0s', 'name': 'Movement Speed', 'category': 'General',
                                       'type': 'toggle', 'target': 'speed', 'hotkeys': [[101]]})
steam.write_text(json.dumps(trainer), encoding='utf-8')
epic = dict(trainer, id='epic-trainer', gameId='30946')
(mirror / 'games/1/30946/trainer.json').write_text(json.dumps(epic), encoding='utf-8')
catalog = MirrorCatalog(mirror, out_dir=target / '.workbench/mirror-catalog', root=target)
catalog.build()
with catalog.connect() as connection:
    connection.execute('UPDATE titles SET artwork_path=NULL')
    connection.execute('UPDATE maps SET thumbnail=NULL')
connection.close()
manifest = catalog.publication.read_manifest()
manifest['index_sha256'] = sha256_file(catalog.db_path)
catalog.manifest_path.write_text(json.dumps(manifest), encoding='utf-8')
write_browser(catalog, installed_games=[
    {'app_id': '346110', 'name': 'ARK: Survival Evolved', 'store': 'Steam'},
])
