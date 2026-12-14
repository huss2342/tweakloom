'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { fixtureTempDirectory } = require('./fixture-temp.cjs');
const { createLinuxStore } = require('../desktop/linux-store.cjs');

async function fixture(t, options) {
  const parent = fixtureTempDirectory();
  const root = await fs.mkdtemp(path.join(parent, 'tweakloom-linux-fixture-'));
  assert.equal(path.dirname(await fs.realpath(root)), parent);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, store: createLinuxStore(root, options) };
}

function inertElf() {
  const file = Buffer.alloc(192);
  // Fictional headers only. These bytes are never executed.
  Buffer.from([127, 69, 76, 70, 2, 1, 1]).copy(file);
  file.writeUInt16LE(2, 16);
  file.writeUInt16LE(62, 18);
  file.writeUInt32LE(1, 20);
  file.writeBigUInt64LE(0x400000n, 24);
  file.writeBigUInt64LE(64n, 32);
  file.writeUInt16LE(64, 52);
  file.writeUInt16LE(56, 54);
  file.writeUInt16LE(1, 56);
  file.writeUInt32LE(1, 64);
  file.writeUInt32LE(5, 68);
  file.writeBigUInt64LE(0x400000n, 80);
  file.writeBigUInt64LE(72n, 104);
  return file;
}

test('brand-new portable root accepts games and exact user files with no library', async t => {
  const { root, store } = await fixture(t);
  assert.deepEqual(await store.list(), { ok: true, games: [] });
  assert.deepEqual(await fs.readdir(root), []);

  const created = await store.addGame('  Fictional Game  ');
  await store.addGame('Second Game');
  await assert.rejects(store.addGame('FICTIONAL GAME'), { code: 'GAME_NAME_TAKEN' });
  await assert.rejects(store.addGame('Bad\u0000name'), { code: 'INVALID_NAME' });
  await assert.rejects(store.addGame('   '), { code: 'INVALID_NAME' });
  const { games } = await store.list();
  const [first, second] = games;
  assert.match(first.id, /^linux-game-[a-f0-9]{32}$/);
  assert.deepEqual(created, { ok: true, id: first.id });
  assert.equal(first.name, 'Fictional Game');

  const source = path.join(root, 'Example mod.zip');
  const original = Buffer.from('PK\u0003\u0004fictional archive kept as bytes');
  await fs.writeFile(source, original);
  await store.importMod(first.id, source);
  await store.importMod(first.id, source);
  await store.importMod(second.id, source);
  const moved = await createLinuxStore(root).list();
  assert.deepEqual(moved.games.map(game => game.mods.length), [1, 1]);
  const [mod] = moved.games[0].mods;
  assert.deepEqual(mod, { id: mod.id, name: 'Example mod.zip', launchable: false });
  const firstFolder = await store.gameFolder(first.id);
  const stored = path.join(firstFolder, mod.id, 'files', mod.name);
  assert.deepEqual(await fs.readFile(stored), original);
  assert.deepEqual(await fs.readFile(source), original);
  assert.deepEqual((await fs.readdir(root)).sort(), ['Example mod.zip', 'Trainers']);
  await assert.rejects(store.launchMod(first.id, mod.id, () => assert.fail('Archives stay inert')),
    { code: 'MOD_NOT_LAUNCHABLE' });
});

test('import rejects outside IDs, linked files, empty files and non-normal file paths', async t => {
  const { root, store } = await fixture(t);
  await store.addGame('Fictional Game');
  const [game] = (await store.list()).games;
  const source = path.join(root, 'sample.zip');
  const alias = path.join(root, 'duplicate');
  const empty = path.join(root, 'empty');
  await fs.writeFile(source, 'fictional');
  await fs.writeFile(empty, '');
  await fs.link(source, alias);
  await assert.rejects(store.importMod(game.id, source), { code: 'UNSAFE_PATH' });
  await assert.rejects(store.importMod(game.id, empty), { code: 'EMPTY_FILE' });
  await assert.rejects(store.importMod('../outside', source), { code: 'BAD_REQUEST' });
  await assert.rejects(store.importMod(game.id, `${root}${path.sep}..${path.sep}sample.zip`),
    { code: 'UNSAFE_PATH' });
  assert.deepEqual((await store.list()).games[0].mods, []);
});

test('refuses to follow a Trainers directory link', async t => {
  const { root, store } = await fixture(t);
  const other = path.join(root, 'other');
  await fs.mkdir(other);
  await fs.symlink(other, path.join(root, 'Trainers'), 'junction');
  await assert.rejects(store.addGame('Fictional Game'), { code: 'UNSAFE_PATH' });
  assert.deepEqual(await fs.readdir(other), []);
});

test('native launch needs renewed confirmation and refuses changed bytes', async t => {
  const copied = inertElf();
  const runs = [];
  const { root, store } = await fixture(t, { runProgram: async (file, folder) => {
    runs.push([await file.readFile(), folder]);
  } });
  await store.addGame('Fictional Game');
  const [game] = (await store.list()).games;
  const source = path.join(root, 'trainer');
  await fs.writeFile(source, copied);
  await store.importMod(game.id, source);
  const [mod] = (await store.list()).games[0].mods;
  assert.equal(mod.launchable, true);
  assert.deepEqual(await store.launchMod(game.id, mod.id, () => false), { ok: true, canceled: true });
  assert.deepEqual(runs, []);
  const programFolder = path.join(await store.gameFolder(game.id), mod.id, 'files');
  assert.deepEqual(await store.launchMod(game.id, mod.id, (name, hash) => {
    assert.equal(name, 'trainer');
    assert.match(hash, /^[a-f0-9]{64}$/);
    return true;
  }), { ok: true });
  assert.deepEqual(runs, [[copied, programFolder]]);

  await assert.rejects(store.launchMod(game.id, mod.id, async () => {
    await fs.appendFile(path.join(programFolder, mod.name), 'changed during the confirmation');
    return true;
  }), { code: 'MOD_CHANGED' });
  assert.equal(runs.length, 1);
  assert.deepEqual((await fs.readdir(path.dirname(programFolder))).sort(), ['files', 'mod.json']);
});

test('runs a harmless owned Linux fixture using the approved descriptor', {
  skip: process.platform !== 'linux' || process.arch !== 'x64',
}, async t => {
  const { root, store } = await fixture(t);
  const c = path.join(root, 'example.c');
  const elf = path.join(root, 'fixture-program');
  await fs.writeFile(c, '#include <stdio.h>\nint main(void) { FILE *f = fopen("fixture-ran", "w"); '
    + 'if (!f) return 1; fputs("fixture", f); return fclose(f); }\n');
  const compiled = spawnSync('cc', ['-o', elf, c], { encoding: 'utf8', timeout: 10_000 });
  if (compiled.error?.code === 'ENOENT') { t.skip('No C compiler for the test fixture'); return; }
  assert.equal(compiled.status, 0, compiled.stderr);
  await store.addGame('Fictional Game');
  const [game] = (await store.list()).games;
  await store.importMod(game.id, elf);
  const [mod] = (await store.list()).games[0].mods;
  assert.equal(mod.launchable, true);
  assert.deepEqual(await store.launchMod(game.id, mod.id, () => true), { ok: true });

  const marker = path.join(await store.gameFolder(game.id), mod.id, 'files', 'fixture-ran');
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { if (await fs.readFile(marker, 'utf8') === 'fixture') return; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await delay(20);
  }
  assert.fail('The approved fixture did not start');
});
