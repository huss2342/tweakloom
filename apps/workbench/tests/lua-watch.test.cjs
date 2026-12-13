'use strict';

// Code-first Lua mods: one change report per burst of saves, only for a mod's
// own declaration files. A scripted fs.watch plus one real folder case.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { fixtureTempDirectory } = require('./fixture-temp.cjs');
const { createModWatcher } = require('../desktop/lua-watch.cjs');

function fakeWatch() {
  const watchers = [];
  const watch = (directory, options, listener) => {
    const watcher = new EventEmitter();
    watcher.directory = directory; watcher.options = options; watcher.listener = listener; watcher.closed = false;
    watcher.close = () => { watcher.closed = true; };
    watchers.push(watcher);
    return watcher;
  };
  return { watch, watchers };
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const DIR = path.resolve('C:/fictional/Trainers/fiction/field-kit');

test('a burst of saves to a mod\'s own files reports one change', async () => {
  const fake = fakeWatch(), changes = [];
  const watcher = createModWatcher({ watch: fake.watch, onChange: change => changes.push(change), debounceMs: 30 });
  assert.equal(watcher.watchMod({ titleId: 'fiction', modId: 'field-kit', directory: DIR }), true);
  assert.equal(watcher.watchMod({ titleId: 'fiction', modId: 'field-kit', directory: DIR }), false, 'once per mod');
  const [only] = fake.watchers;
  assert.deepEqual([only.directory, only.options], [DIR, { recursive: true, persistent: false }]);
  for (const file of ['mod.lua', 'src\\main.lua', 'locations.json', 'mod.lua']) only.listener('change', file);
  for (const file of ['notes.txt', '.mod.lua.swp', '~mod.lua', null]) only.listener('change', file);
  await wait(80);
  assert.deepEqual(changes, [{ titleId: 'fiction', modId: 'field-kit' }]);
  only.listener('rename', 'controls.json');
  await wait(80);
  assert.equal(changes.length, 2);
  // mod.json holds an added mod's title (your copy is titled there); its temporary files are not.
  only.listener('rename', 'mod.json');
  await wait(80);
  assert.equal(changes.length, 3);
  for (const file of ['.mod.json.1f2e.tmp', 'mod.json.bak']) only.listener('change', file);
  await wait(80);
  assert.equal(changes.length, 3);
});

test('unwatching and closing stop reports; a folder that goes away is reported once', async () => {
  const fake = fakeWatch(), changes = [], lost = [];
  const watcher = createModWatcher({ watch: fake.watch, onChange: c => changes.push(c), onLost: l => lost.push(l), debounceMs: 30 });
  watcher.watchMod({ titleId: 'fiction', modId: 'a', directory: DIR });
  watcher.watchMod({ titleId: 'fiction', modId: 'b', directory: DIR });
  watcher.watchMod({ titleId: 'other', modId: 'a', directory: DIR });
  fake.watchers[0].listener('change', 'mod.lua');
  watcher.unwatch({ titleId: 'fiction', modId: 'a' });
  await wait(80);
  assert.deepEqual(changes, [], 'a pending report is dropped with its watch');
  assert.equal(fake.watchers[0].closed, true);
  fake.watchers[1].emit('error', new Error('gone'));
  assert.deepEqual(lost, [{ titleId: 'fiction', modId: 'b' }]);
  watcher.unwatch({ titleId: 'other' });
  assert.equal(watcher.size, 0);
  watcher.close();
  assert.throws(() => watcher.watchMod({ titleId: 'fiction', modId: 'a', directory: DIR }), TypeError);
});

test('only checked IDs and absolute folders, and a bounded number of mods', () => {
  const fake = fakeWatch();
  assert.throws(() => createModWatcher({ watch: fake.watch }), TypeError);
  const watcher = createModWatcher({ watch: fake.watch, onChange: () => {} });
  for (const bad of [{ titleId: 'Fiction', modId: 'a', directory: DIR }, { titleId: 'fiction', modId: '../a', directory: DIR },
    { titleId: 'fiction', modId: 'a', directory: 'relative/dir' }, {}])
    assert.throws(() => watcher.watchMod(bad), TypeError);
  for (let index = 0; index < 40; index++) watcher.watchMod({ titleId: 'fiction', modId: `m-${index}`, directory: DIR });
  assert.throws(() => watcher.watchMod({ titleId: 'fiction', modId: 'one-more', directory: DIR }), RangeError);
  watcher.close();
});

test('a real folder: saving the mod\'s Lua is reported', async t => {
  const folder = await fs.mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-watch-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  await fs.writeFile(path.join(folder, 'mod.lua'), 'local mod = tweakloom.mod {}\n');
  const changes = [];
  const watcher = createModWatcher({ onChange: change => changes.push(change), debounceMs: 50 });
  t.after(() => watcher.close());
  watcher.watchMod({ titleId: 'fiction', modId: 'kit', directory: folder });
  await wait(100);
  await fs.writeFile(path.join(folder, 'mod.lua'), 'local mod = tweakloom.mod { name = "Kit" }\n');
  for (let attempt = 0; attempt < 40 && !changes.length; attempt++) await wait(50);
  assert.deepEqual(changes, [{ titleId: 'fiction', modId: 'kit' }]);
});
