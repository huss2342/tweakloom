from pathlib import Path
import importlib.util
import pytest

spec = importlib.util.spec_from_file_location('adopt_library', Path(__file__).parents[1] / 'tools/adopt_library.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def test_resumes_split_tree_without_losing_collisions(tmp_path):
    source, target, recovery = [tmp_path / name for name in ('source', 'target', 'recovery')]
    for root in (source, target):
        (root / 'maps/one').mkdir(parents=True)
    (source / 'maps/one/new').write_bytes(b'original')
    (target / 'maps/one/already-moved').write_bytes(b'moved')
    (target / 'maps/one/new').write_bytes(b'partial-copy')
    result = module.adopt(source, target, recovery)
    assert result['status'] == 'complete'
    assert not source.exists()
    assert (target / 'maps/one/new').read_bytes() == b'original'
    assert (target / 'maps/one/already-moved').read_bytes() == b'moved'
    assert Path(result['collisions'][0]['saved']).read_bytes() == b'partial-copy'


def test_refuses_overlapping_migration_paths_before_writes(tmp_path):
    source = tmp_path / 'source'
    source.mkdir()
    with pytest.raises(ValueError, match='disjoint'):
        module.adopt(source, source / 'target', tmp_path / 'recovery')
    assert list(source.iterdir()) == []
