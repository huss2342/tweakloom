'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { fixtureTempDirectory } = require('./fixture-temp.cjs');
const path = require('node:path');
const { discoverInstalledGames } = require('../desktop/steam.cjs');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-steam-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const steam = path.join(root, 'Steam');
  await fs.mkdir(path.join(steam, 'steamapps'), { recursive: true });
  return { root, steam };
}

async function install(root, id, name, directory = name) {
  await fs.mkdir(path.join(root, 'steamapps', 'common', directory), { recursive: true });
  await fs.writeFile(path.join(root, 'steamapps', `appmanifest_${id}.acf`),
    `"AppState" { "appid" "${id}" "name" "${name}" "installdir" "${directory}" }`);
}

test('live Steam discovery follows direct modern and legacy libraries and exposes labels only', async (t) => {
  const { root, steam } = await fixture(t);
  const modern = path.join(root, 'Modern');
  const legacy = path.join(root, 'Legacy');
  await install(steam, '1', 'Demo Game');
  await install(modern, '2', 'Map Game');
  await install(legacy, '3', 'Other Game');
  await install(modern, '1', 'Duplicate');
  const quoted = (value) => value.replaceAll('\\', '\\\\');
  await fs.writeFile(path.join(steam, 'steamapps', 'libraryfolders.vdf'),
    `"libraryfolders" { "0" { "path" "${quoted(steam)}" } ` +
    `"1" { "path" "${quoted(modern)}" } "2" "${quoted(legacy)}" }`);
  const result = await discoverInstalledGames({ steamRoots: [steam] });
  assert.equal(result.complete, true);
  assert.match(result.checked_utc, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(result.games, [
    { app_id: '1', name: 'Demo Game', store: 'Steam' },
    { app_id: '2', name: 'Map Game', store: 'Steam' },
    { app_id: '3', name: 'Other Game', store: 'Steam' },
  ]);
  assert.equal(result.error, undefined);
  assert.ok(!JSON.stringify(result).includes(root.replaceAll('\\', '\\\\')));
});

test('another scan replaces removed installations instead of retaining generated or previous claims', async (t) => {
  const { steam } = await fixture(t);
  await install(steam, '10', 'Previous machine game');
  assert.equal((await discoverInstalledGames({ steamRoots: [steam] })).games.length, 1);
  await fs.rm(path.join(steam, 'steamapps', 'appmanifest_10.acf'));
  await install(steam, '20', 'Current machine game');
  assert.deepEqual((await discoverInstalledGames({ steamRoots: [steam] })).games,
    [{ app_id: '20', name: 'Current machine game', store: 'Steam' }]);
  const unavailable = await discoverInstalledGames({ steamRoots: [] });
  assert.deepEqual(unavailable.games, []);
  assert.equal(unavailable.complete, false);
});

test('only a readable empty Steam library qualifies as a complete empty scan', async (t) => {
  const { root, steam } = await fixture(t);
  const empty = await discoverInstalledGames({ steamRoots: [steam] });
  assert.equal(empty.complete, true);
  assert.deepEqual(empty.games, []);
  const unplugged = path.join(root, 'Unavailable Library').replaceAll('\\', '\\\\');
  await fs.writeFile(path.join(steam, 'steamapps', 'libraryfolders.vdf'),
    `"libraryfolders" { "1" { "path" "${unplugged}" } }`);
  const partial = await discoverInstalledGames({ steamRoots: [steam] });
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.games, []);
});

test('malformed, mismatched, missing and traversing installations never become installed claims', async (t) => {
  const { steam } = await fixture(t);
  await install(steam, '1', 'Valid');
  const apps = path.join(steam, 'steamapps');
  const invalid = [
    '"AppState" { "appid" "2" "name" "Broken"',
    '"AppState" { "appid" "99" "name" "Wrong ID" "installdir" "Valid" }',
    '"AppState" { "appid" "4" "name" "Missing directory" "installdir" "Absent" }',
    '"AppState" { "appid" "5" "name" "Traversal" "installdir" "../outside" }',
    '"AppState" { "appid" "6" "name" "First" "NAME" "Duplicate key" "installdir" "Valid" }',
  ];
  for (let i = 0; i < invalid.length; i++)
    await fs.writeFile(path.join(apps, `appmanifest_${i + 2}.acf`), invalid[i]);
  const result = await discoverInstalledGames({ steamRoots: [steam] });
  assert.deepEqual(result.games, [{ app_id: '1', name: 'Valid', store: 'Steam' }]);
  assert.equal(result.complete, false);
  assert.ok(result.error.length > 0);
});

test('discovery refuses linked roots, library metadata, manifests and game directories', async (t) => {
  const { root, steam } = await fixture(t);
  await install(steam, '1', 'Linked Game');
  const linked = path.join(root, 'redirect');
  await fs.symlink(steam, linked, 'junction');
  assert.deepEqual((await discoverInstalledGames({ steamRoots: [linked] })).games, []);
  const game = path.join(steam, 'steamapps', 'common', 'Linked Game');
  await fs.rename(game, path.join(root, 'outside'));
  await fs.symlink(path.join(root, 'outside'), game, 'junction');
  assert.deepEqual((await discoverInstalledGames({ steamRoots: [steam] })).games, []);
  await install(steam, '2', 'Hardlink Game');
  await fs.link(path.join(steam, 'steamapps', 'appmanifest_2.acf'), path.join(root, 'shared.acf'));
  assert.deepEqual((await discoverInstalledGames({ steamRoots: [steam] })).games, []);
});

test('oversized metadata is bounded and incomplete results are explicit', async (t) => {
  const { steam } = await fixture(t);
  await install(steam, '1', 'Valid');
  await fs.writeFile(path.join(steam, 'steamapps', 'appmanifest_2.acf'), 'x'.repeat(1024 * 1024 + 1));
  const result = await discoverInstalledGames({ steamRoots: [steam] });
  assert.equal(result.games.length, 1);
  assert.equal(result.complete, false);
  assert.match(result.error, /metadata/i);
});
