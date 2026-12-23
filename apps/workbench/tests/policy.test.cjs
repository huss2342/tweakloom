'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { fixtureTempDirectory } = require('./fixture-temp.cjs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const policy = require('../desktop/policy.cjs');

test('community targets are optional and prefer the configured public issue tracker', () => {
  const legacy = { TWEAKLOOM_LAUNCHER_REQUESTS_ENABLED: 'true', TWEAKLOOM_ACCOUNT_URL: 'https://accounts.example.invalid/' };
  assert.deepEqual(policy.communityLinks({}), { requests: null, githubRequests: false, donation: null });
  assert.deepEqual(policy.communityLinks(legacy), {
    requests: 'https://accounts.example.invalid/account/requests', githubRequests: false, donation: null,
  });
  assert.deepEqual(policy.communityLinks({ ...legacy,
    TWEAKLOOM_GITHUB_ISSUES_URL: 'https://github.com/example/game-issues/issues/',
    TWEAKLOOM_DONATION_URL: 'https://support.example.invalid/tweakloom',
  }), {
    requests: 'https://github.com/example/game-issues/issues', githubRequests: true,
    donation: 'https://support.example.invalid/tweakloom',
  });
});

test('community settings ignore destinations outside the supported URL contract', () => {
  for (const value of ['http://github.com/example/project/issues', 'https://example.invalid/project/issues',
    'https://github.com/example/project/issues/new', 'https://github.com/example/project/issues?label=one']) {
    assert.equal(policy.communityLinks({ TWEAKLOOM_GITHUB_ISSUES_URL: value }).requests, null);
  }
  for (const value of ['http://support.example.invalid/', 'https://support.example.invalid/#account',
    'https://support.example.invalid/?campaign=abc', 'https:///support.example.invalid/']) {
    assert.equal(policy.communityLinks({ TWEAKLOOM_DONATION_URL: value }).donation, null);
  }
});

const PAGE = '<!doctype html><html lang="en"><head><title>t</title></head><body>ok</body></html>';
const MANIFEST = {
  catalog_schema_version: 2,
  generated_utc: '2026-11-06T17:50:43Z',
  counts: { titles: 3652, cheats: 64102, maps: 995, trainers: 4597, local_mods: 1, local_controls: 5 },
};

function fixture() {
  const root = fs.mkdtempSync(path.join(fixtureTempDirectory(), 'workbench-policy-'));
  const workbench = path.join(root, '.workbench');
  fs.mkdirSync(path.join(workbench, 'mirror-catalog'), { recursive: true });
  fs.writeFileSync(path.join(workbench, 'dashboard.html'), PAGE);
  fs.writeFileSync(path.join(workbench, 'mirror-catalog', 'browser.html'), PAGE);
  fs.writeFileSync(
    path.join(workbench, 'mirror-catalog', 'manifest.json'),
    JSON.stringify(MANIFEST)
  );
  return { root, workbench };
}

test('every declared view resolves to a real generated file', async () => {
  const { workbench } = fixture();
  for (const entry of policy.VIEWS) {
    const file = await policy.viewFile(workbench, entry.id);
    assert.equal(file, path.join(workbench, entry.relative));
    assert.ok(fs.readFileSync(file, 'utf8').includes('<!doctype html'));
  }
});

test('an unknown view id is refused before any path is built', () => {
  assert.throws(() => policy.view('../../etc/passwd'), /Unknown workbench view/);
  assert.throws(() => policy.view(''), /Unknown workbench view/);
});

test('the root is discovered by walking up to the checkout', () => {
  const { root, workbench } = fixture();
  const nested = path.join(root, 'apps', 'workbench', 'desktop');
  fs.mkdirSync(nested, { recursive: true });
  assert.equal(policy.discoverRoot([nested]), workbench);
  assert.equal(policy.discoverRoot([root]), workbench);
});

test('discovery stops instead of guessing when there is no workbench', () => {
  const empty = fs.mkdtempSync(path.join(fixtureTempDirectory(), 'workbench-empty-'));
  assert.equal(policy.discoverRoot([empty, path.join(empty, 'nope')]), null);
  assert.throws(
    () => policy.resolveRoot([], {}, [empty]),
    /No \.workbench directory found/
  );
});

test('an explicit --workbench flag wins and must be a real directory', () => {
  const { workbench } = fixture();
  const missing = path.join(workbench, 'absent');
  assert.equal(policy.resolveRoot(['--workbench', workbench], {}, []), workbench);
  assert.equal(
    policy.resolveRoot([], { TWEAKLOOM_WORKBENCH_DIR: workbench }, []),
    workbench
  );
  assert.throws(() => policy.resolveRoot(['--workbench', missing], {}, []), /Not a workbench directory/);
  assert.throws(() => policy.resolveRoot(['--workbench', 'relative'], {}, []), /must be absolute/);
  assert.throws(() => policy.resolveRoot(['--workbench', 'a\x00b'], {}, []), /control characters/);
});

test('a view that is not a single regular HTML file is refused', async () => {
  const { workbench } = fixture();
  const dashboard = path.join(workbench, 'dashboard.html');

  fs.rmSync(dashboard);
  await assert.rejects(() => policy.viewFile(workbench, 'dashboard'), /ENOENT|no such file/i);

  fs.mkdirSync(dashboard);
  await assert.rejects(() => policy.viewFile(workbench, 'dashboard'), /single regular file/);
  fs.rmSync(dashboard, { recursive: true });

  // A hard link makes nlink 2: the bytes are shared with something else.
  fs.writeFileSync(dashboard, PAGE);
  fs.linkSync(dashboard, path.join(workbench, 'dashboard-copy.html'));
  await assert.rejects(() => policy.viewFile(workbench, 'dashboard'), /single regular file/);
  fs.rmSync(path.join(workbench, 'dashboard-copy.html'));

  fs.writeFileSync(dashboard, '');
  await assert.rejects(() => policy.viewFile(workbench, 'dashboard'), /size out of range/);

  fs.writeFileSync(dashboard, 'MZ\x90\x00 not html at all');
  await assert.rejects(() => policy.viewFile(workbench, 'dashboard'), /not an HTML document/);

  fs.writeFileSync(dashboard, '<!DOCTYPE html [<!ENTITY x "y">]><html></html>');
  await assert.rejects(() => policy.viewFile(workbench, 'dashboard'), /XML entities/);
});

test('a redirected view directory is refused rather than followed', async () => {
  const { root, workbench } = fixture();
  // A junction needs no Windows privilege, unlike a file symlink, and Node
  // reports it through lstat exactly like a symlink.
  const outside = path.join(root, 'elsewhere');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'browser.html'), PAGE);
  const catalog = path.join(workbench, 'mirror-catalog');
  fs.rmSync(catalog, { recursive: true });
  fs.symlinkSync(outside, catalog, 'junction');
  await assert.rejects(
    () => policy.viewFile(workbench, 'catalog'),
    /Symlinked workbench path denied/
  );
});

test('a redirected workbench root is refused rather than followed', async () => {
  const { root } = fixture();
  const elsewhere = path.join(root, 'elsewhere-root');
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.symlinkSync(path.join(root, '.workbench'), path.join(elsewhere, '.workbench'), 'junction');
  await assert.rejects(
    () => policy.viewFile(path.join(elsewhere, '.workbench'), 'dashboard'),
    /Redirected workbench root denied/
  );
});

test('the initial view comes from a validated flag and defaults to My Games', () => {
  assert.equal(policy.initialView([]), 'my-games');
  assert.equal(policy.view('catalog').fragment, 'games');
  assert.equal(policy.initialView(['--view=catalog']), 'catalog');
  assert.equal(policy.initialView(['--view=maps']), 'maps');
  assert.equal(policy.initialView(['--view=dashboard']), 'dashboard');
  assert.equal(policy.initialView(['--view=downloads']), 'downloads');
  // An unvalidated id must never reach path building.
  assert.equal(policy.initialView(['--view=../../../etc']), 'my-games');
  assert.equal(policy.initialView(['--view=']), 'my-games');
  assert.equal(policy.initialView(['--view']), 'my-games');
  assert.equal(policy.initialView([null, 7, '--view=catalog']), 'catalog');
});

test('native navigation matches Trainers and the browser default at their exact hashes', async () => {
  const { workbench } = fixture();
  const browser = pathToFileURL(path.join(workbench, 'mirror-catalog', 'browser.html')).href;
  for (const [fragment, expected] of [
    ['', 'my-games'], ['#games', 'catalog'], ['#my-games', 'my-games'], ['#maps', 'maps'],
    ['#my-maps', 'my-maps'], ['#game:demo-game', 'catalog'],
    ['#game%3Ademo-game', 'catalog'], ['#unknown', 'my-games'],
  ]) {
    const target = await policy.currentNavigation(workbench, browser + fragment);
    assert.equal(policy.navigationView(workbench, target), expected);
  }
});

test('an explicit QA profile directory must be absolute and control-free', () => {
  assert.equal(policy.userDataDirectory(undefined), null);
  assert.equal(policy.userDataDirectory(''), null);
  assert.equal(
    policy.userDataDirectory(path.join(fixtureTempDirectory(), 'wb-profile')),
    path.resolve(path.join(fixtureTempDirectory(), 'wb-profile'))
  );
  assert.throws(() => policy.userDataDirectory('relative'), /must be absolute/);
  assert.throws(() => policy.userDataDirectory('C:\\a\x00b'), /control characters/);
});

test('each portable workspace owns its default desktop profile', () => {
  const first = path.join(fixtureTempDirectory(), 'Tweakloom original', '.workbench');
  const moved = path.join(fixtureTempDirectory(), 'Tweakloom moved # copy', '.workbench');
  assert.equal(policy.profileDirectory(first), path.join(first, 'desktop-profile'));
  assert.equal(policy.profileDirectory(moved), path.join(moved, 'desktop-profile'));
  assert.notEqual(policy.profileDirectory(first), policy.profileDirectory(moved));
  const explicit = path.join(fixtureTempDirectory(), 'explicit-qa-profile');
  assert.equal(policy.profileDirectory(first, explicit), explicit);
});

test('navigation is allowed only to the loaded file and its fragments', async () => {
  const { workbench } = fixture();
  const file = await policy.viewFile(workbench, 'dashboard');
  const base = pathToFileURL(file).href;
  assert.ok(policy.isAllowedNavigation(file, base));
  assert.ok(policy.isAllowedNavigation(file, `${base}#reference`));
  assert.ok(!policy.isAllowedNavigation(file, `${base}?x=1`));
  assert.ok(!policy.isAllowedNavigation(file, `${base}#`));
  assert.ok(!policy.isAllowedNavigation(file, 'https://example.com/'));
  assert.ok(!policy.isAllowedNavigation(file, pathToFileURL(path.join(workbench, 'mirror-catalog', 'browser.html')).href));
  assert.ok(!policy.isAllowedNavigation(file, null));
  assert.ok(!policy.isAllowedNavigation(file, 'x'.repeat(9000)));
});

test('catalog navigation admits only validated generated catalog and map HTML', async () => {
  const { workbench } = fixture();
  const map = path.join(workbench, 'mirror-catalog', 'maps', 'demo-game', 'world.html');
  fs.mkdirSync(path.dirname(map), { recursive: true });
  fs.writeFileSync(map, PAGE);
  assert.deepEqual(await policy.catalogNavigation(workbench, pathToFileURL(map).href),
    { file: map, fragment: '', map: true });
  const digest = 'a'.repeat(64);
  const canonicalMap = path.join(workbench, 'mirror-catalog', 'maps', 'source', `map-${digest}.html`);
  fs.mkdirSync(path.dirname(canonicalMap));
  fs.writeFileSync(canonicalMap, PAGE.replace('<!doctype html>',
    `<!DOCTYPE html>\r\n<!-- tweakloom-map-page ${'b'.repeat(32)} map-${digest} -->\r\n`));
  assert.deepEqual(await policy.catalogNavigation(workbench, pathToFileURL(canonicalMap).href),
    { file: canonicalMap, fragment: '', map: true });
  const browser = path.join(workbench, 'mirror-catalog', 'browser.html');
  assert.deepEqual(await policy.catalogNavigation(workbench, pathToFileURL(browser).href + '#game:demo-game'),
    { file: browser, fragment: 'game:demo-game', map: false });
  // The generated dashboard links game routes as #game%3A<id>; both spellings reach the same page.
  assert.deepEqual(await policy.catalogNavigation(workbench, pathToFileURL(browser).href + '#game%3Ademo-game'),
    { file: browser, fragment: 'game%3Ademo-game', map: false });
  for (const url of [pathToFileURL(path.join(workbench, 'dashboard.html')).href,
    pathToFileURL(map).href + '?query=1', pathToFileURL(map).href + '#bad%20fragment',
    pathToFileURL(browser).href + '#game%3Ademo game',
    'https://example.invalid/', 'file://server/share/map.html', null]) {
    assert.equal(await policy.catalogNavigation(workbench, url), null);
  }
  fs.writeFileSync(map, 'MZ not HTML');
  assert.equal(await policy.catalogNavigation(workbench, pathToFileURL(map).href), null);
  fs.writeFileSync(map, PAGE);
  fs.linkSync(map, map + '.copy');
  assert.equal(await policy.catalogNavigation(workbench, pathToFileURL(map).href), null);
});

test('catalog map navigation refuses junctions and missing pages', async () => {
  const { root, workbench } = fixture();
  const maps = path.join(workbench, 'mirror-catalog', 'maps');
  const outside = path.join(root, 'outside', 'demo-game');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'world.html'), PAGE);
  fs.symlinkSync(path.dirname(outside), maps, 'junction');
  assert.equal(await policy.catalogNavigation(workbench,
    pathToFileURL(path.join(maps, 'demo-game', 'world.html')).href), null);
  assert.equal(await policy.catalogNavigation(workbench,
    pathToFileURL(path.join(workbench, 'mirror-catalog', 'missing.html')).href), null);
});
