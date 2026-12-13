'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { fixtureTempDirectory } = require('./fixture-temp.cjs');
const path = require('node:path');
const policy = require('../desktop/policy.cjs');

const MANIFEST = {
  catalog_schema_version: 2,
  generated_utc: '2026-11-06T17:50:43Z',
  counts: { titles: 3652, cheats: 64102, maps: 995, trainers: 4597, local_mods: 1, local_controls: 5 },
};

function fixture(manifest) {
  const root = fs.mkdtempSync(path.join(fixtureTempDirectory(), 'workbench-status-'));
  fs.mkdirSync(path.join(root, 'mirror-catalog'), { recursive: true });
  if (manifest !== undefined)
    fs.writeFileSync(path.join(root, 'mirror-catalog', 'manifest.json'), manifest);
  return root;
}

test('a built catalog reports the counts the index actually recorded', async () => {
  const root = fixture(JSON.stringify(MANIFEST));
  const status = policy.catalogStatus(await policy.readManifest(root));
  assert.deepEqual(status, {
    built: true,
    generated: '2026-11-06T17:50:43Z',
    schema: 2,
    titles: 3652,
    mods: 64102,
    maps: 995,
    trainers: 4597,
    ownControls: 5,
  });
});

test('a missing, unreadable or oversized manifest is reported as not built', async () => {
  assert.deepEqual(policy.catalogStatus(await policy.readManifest(fixture())), { built: false });
  assert.deepEqual(policy.catalogStatus(await policy.readManifest(fixture('{'))), { built: false });
  assert.deepEqual(policy.catalogStatus(await policy.readManifest(fixture('null'))), { built: false });
  assert.deepEqual(policy.catalogStatus(null), { built: false });
  const huge = fixture('x'.repeat(policy.MAX_MANIFEST_BYTES + 1));
  assert.deepEqual(policy.catalogStatus(await policy.readManifest(huge)), { built: false });
});

test('junk manifest fields degrade to zeros instead of printing undefined', () => {
  const status = policy.catalogStatus({
    catalog_schema_version: 'two',
    generated_utc: 'yesterday',
    counts: { titles: 'many', maps: null, local_controls: NaN },
  });
  assert.equal(status.built, true);
  assert.equal(status.generated, null);
  assert.equal(status.schema, 0);
  assert.equal(status.titles, 0);
  assert.equal(status.maps, 0);
  assert.equal(status.ownControls, 0);
});

test('native titles match the view labels whether or not a manifest is present', () => {
  const labels = [
    ['catalog', 'Trainers'], ['my-games', 'My Games'], ['maps', 'Map Library'],
    ['my-maps', 'My Maps'], ['dashboard', 'Dashboard'],
  ];
  for (const [id, label] of labels) {
    const target = policy.view(id);
    assert.equal(target.label, label);
    for (const manifest of [MANIFEST, null]) {
      const status = policy.catalogStatus(manifest);
      assert.equal(policy.describe(target, status, true), label);
      assert.equal(policy.describe(target, status, false), `${label} — not generated yet`);
    }
  }
});

test('the default view opens My Games with four library destinations', () => {
  assert.equal(policy.DEFAULT_VIEW, 'my-games');
  assert.deepEqual(
    policy.VIEWS.map((entry) => entry.id),
    ['catalog', 'my-games', 'maps', 'my-maps', 'dashboard']
  );
  const maps = policy.view('maps');
  assert.equal(maps.relative, path.join('mirror-catalog', 'browser.html'));
  assert.equal(maps.fragment, 'maps');
});
