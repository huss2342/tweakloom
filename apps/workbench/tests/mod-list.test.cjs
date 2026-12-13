'use strict';

// Arrange and the game page share ModList (library-controls.js):
// the page order, the "My setup" value that keeps it, and moves across sections.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../../src/trainerctl/ui/library-controls.js'), 'utf8');
const sandbox = vm.createContext({ window: {} });
vm.runInContext(source, sandbox);
const ModList = sandbox.window.TweakloomModList;
// Plain copies: values made in the sandbox carry its own prototypes.
const plain = value => JSON.parse(JSON.stringify(value));
const row = (id, category, extra = {}) => ({ id, category, favorite: false, hidden: false, ...extra });
const ids = sections => plain(sections).map(section => [section.label, section.ids]);

test('without a setup the order is the library page: sections by shown size, then name; favorites first', () => {
  const rows = [row('a', 'Player'), row('b', 'World'), row('c', 'Player', { favorite: true }), row('d', 'World'),
    row('e', 'Items'), row('f', 'World', { hidden: true }), row('g', 'Abilities')];
  assert.deepEqual(ids(ModList.order(rows)), [
    ['Player', ['c', 'a']], ['World', ['b', 'd', 'f']], ['Abilities', ['g']], ['Items', ['e']]]);
  // Hidden controls never decide a section's place: hiding one does not reorder the page.
  const hidden = rows.map(item => item.id === 'b' || item.id === 'd' ? { ...item, hidden: true } : item);
  assert.deepEqual(ids(ModList.order(hidden)).map(([label]) => label), ['Player', 'Abilities', 'Items', 'World']);
});

test('a setup is order and sections only: controls it does not name follow, in a section of the same name', () => {
  const rows = [row('a', 'Player'), row('b', 'World'), row('c', 'Player'), row('new', 'Items'), row('late', 'World')];
  const setup = { view: 'setup', sections: [
    { id: 's1', label: 'World', controls: [{ id: 'c' }, { id: 'b' }] },
    { id: 's2', label: 'Mine', controls: [{ id: 'ref:9:other-store' }, { id: 'ref:1:gone' }, { id: 'a' }, { id: 'a' }] },
    { id: 's3', label: 'Empty', controls: [] }] };
  const sections = plain(ModList.order(rows, setup));
  // Other stores' and missing IDs keep their place; a repeated ID counts once; empty sections drop.
  assert.deepEqual(sections, [
    { id: 's1', label: 'World', ids: ['c', 'b', 'late'] },
    { id: 's2', label: 'Mine', ids: ['ref:9:other-store', 'ref:1:gone', 'a'] },
    { id: null, label: 'Items', ids: ['new'] }]);
});

test('moves step within a section and across its edges; the first and last control stop', () => {
  const sections = [{ id: 's1', label: 'A', ids: ['a', 'b'] }, { id: 's2', label: 'B', ids: ['c'] }];
  assert.deepEqual(ids(ModList.move(sections, 'b', -1)), [['A', ['b', 'a']], ['B', ['c']]]);
  assert.deepEqual(ids(ModList.move(sections, 'b', 1)), [['A', ['a']], ['B', ['b', 'c']]]);
  // The only control of a section joins the previous one; the empty section goes.
  assert.deepEqual(ids(ModList.move(sections, 'c', -1)), [['A', ['a', 'b', 'c']]]);
  assert.equal(ModList.move(sections, 'a', -1), null);
  assert.equal(ModList.move(sections, 'c', 1), null);
  assert.equal(ModList.move(sections, 'nowhere', 1), null);
  assert.equal(ModList.move(sections, 'a', 2), null);
  // The input is never changed.
  assert.deepEqual(ids(sections), [['A', ['a', 'b']], ['B', ['c']]]);
});

test('a drop lands before or after a control, or first in a section; a drop in place changes nothing', () => {
  const sections = [{ id: 's1', label: 'A', ids: ['a', 'b', 'c'] }, { id: 's2', label: 'B', ids: ['d'] }];
  assert.deepEqual(ids(ModList.place(sections, 'a', { target: 'c', after: true })), [['A', ['b', 'c', 'a']], ['B', ['d']]]);
  assert.deepEqual(ids(ModList.place(sections, 'c', { target: 'd' })), [['A', ['a', 'b']], ['B', ['c', 'd']]]);
  assert.deepEqual(ids(ModList.place(sections, 'd', { into: 0 })), [['A', ['d', 'a', 'b', 'c']]]);
  assert.equal(ModList.place(sections, 'a', { target: 'b' }), null);
  assert.equal(ModList.place(sections, 'b', { target: 'b' }), null);
  assert.equal(ModList.place(sections, 'a', { into: 7 }), null);
  assert.equal(ModList.place(sections, 'a', { target: 'gone' }), null);
});

test('a new section follows its control’s section; rename and removal keep the rest', () => {
  const sections = [{ id: 's1', label: 'A', ids: ['a', 'b'] }, { id: 's2', label: 'B', ids: ['c'] }];
  const split = plain(ModList.split(sections, 'a', 'Run\nfirst'));
  assert.deepEqual(split, [{ id: 's1', label: 'A', ids: ['b'] }, { id: null, label: 'Run first', ids: ['a'] },
    { id: 's2', label: 'B', ids: ['c'] }]);
  assert.deepEqual(ids(ModList.rename(sections, 1, 'Later')), [['A', ['a', 'b']], ['Later', ['c']]]);
  assert.deepEqual(ids(ModList.without(sections, 'c')), [['A', ['a', 'b']]]);
  assert.equal(ModList.split(sections, 'gone', 'X'), null);
});

test('the saved setup stores stable IDs only, keeps valid section IDs and respects the store limits', () => {
  const sections = [{ id: 's2', label: ' Mine ', ids: ['ref:1:a', 'own:demo:b'] }, { id: null, label: '', ids: ['ref:1:c'] },
    { id: 's2', label: 'Again', ids: ['ref:1:d'] }, { id: 'x9', label: 'Odd', ids: ['ref:1:e'] }, { id: 's7', label: 'Gone', ids: [] }];
  assert.deepEqual(plain(ModList.toSetup(sections)), { view: 'setup', sections: [
    { id: 's2', label: 'Mine', controls: [{ id: 'ref:1:a' }, { id: 'own:demo:b' }] },
    { id: 's1', label: 'General', controls: [{ id: 'ref:1:c' }] },
    { id: 's3', label: 'Again', controls: [{ id: 'ref:1:d' }] },
    { id: 's4', label: 'Odd', controls: [{ id: 'ref:1:e' }] }] });
  const many = Array.from({ length: 33 }, (_, at) => ({ id: null, label: 'S' + at, ids: ['ref:1:' + at] }));
  assert.equal(ModList.toSetup(many), null);
  assert.equal(ModList.toSetup([{ id: null, label: 'A', ids: Array.from({ length: 513 }, (_, at) => 'ref:1:' + at) }]), null);
  assert.equal(ModList.toSetup([{ id: null, label: 'A', ids: ['x'] }, { id: null, label: 'B', ids: ['x'] }]), null);
  assert.equal(ModList.toSetup([{ id: null, label: 'A', ids: Array.from({ length: 512 }, (_, at) => 'ref:1:' + at) }]).sections[0]
    .controls.length, 512);
  // Labels are cut to the store's 60 characters.
  assert.equal(ModList.toSetup([{ id: null, label: 'x'.repeat(70), ids: ['a'] }]).sections[0].label, 'x'.repeat(60));
});

test('a setup made from the list order reads back as the same list', () => {
  const rows = [row('a', 'Player'), row('b', 'World'), row('c', 'Player'), row('d', 'Items')];
  const sections = ModList.move(ModList.order(rows), 'b', -1);
  const setup = ModList.toSetup(sections);
  assert.deepEqual(ids(ModList.order(rows, setup)), ids(sections));
});
