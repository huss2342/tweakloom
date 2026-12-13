'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');

// Views read pages that the local library tools already generated.
const VIEWS = Object.freeze([
  {
    id: 'catalog',
    label: 'Trainers',
    relative: path.join('mirror-catalog', 'browser.html'),
    fragment: 'games',
    accelerator: 'CmdOrCtrl+1',
  },
  {
    id: 'my-games',
    label: 'My Games',
    relative: path.join('mirror-catalog', 'browser.html'),
    fragment: 'my-games',
    accelerator: 'CmdOrCtrl+2',
  },
  {
    id: 'maps',
    label: 'Map Library',
    relative: path.join('mirror-catalog', 'browser.html'),
    fragment: 'maps',
    accelerator: 'CmdOrCtrl+3',
  },
  {
    id: 'my-maps',
    label: 'My Maps',
    relative: path.join('mirror-catalog', 'browser.html'),
    fragment: 'my-maps',
    accelerator: 'CmdOrCtrl+4',
  },
  {
    id: 'dashboard',
    label: 'Dashboard',
    relative: 'dashboard.html',
    accelerator: 'CmdOrCtrl+5',
  },
]);
const DEFAULT_VIEW = 'my-games';
const MANIFEST_RELATIVE = path.join('mirror-catalog', 'manifest.json');
const MAX_VIEW_BYTES = 256 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1 * 1024 * 1024;
const MAX_PROBE_BYTES = 4096;
// Generated dashboards link `#game%3A<id>`; a colon fragment is the only
// percent-escape a view may carry.
const FRAGMENT = /^[A-Za-z][A-Za-z0-9_:-]*(?:%3A[A-Za-z0-9_:-]*)*$/;
const HTML_START = /^\s*(<!doctype\s+html|<html[\s>])/i;

function view(id) {
  const found = VIEWS.find((entry) => entry.id === id);
  if (!found) throw new Error(`Unknown workbench view: ${id}`);
  return found;
}

function absoluteDirectory(value, label) {
  if (typeof value !== 'string' || value === '' || value.length > 4096)
    throw new Error(`${label} must be a non-empty path`);
  if (/[\x00-\x1f]/.test(value)) throw new Error(`${label} contains control characters`);
  if (!path.isAbsolute(value)) throw new Error(`${label} must be absolute`);
  return path.resolve(value);
}

function explicitRoot(argv, env) {
  const inline = argv.find(
    (entry) => typeof entry === 'string' && entry.startsWith('--workbench=')
  );
  const index = argv.indexOf('--workbench');
  const fromFlag = inline
    ? inline.slice('--workbench='.length)
    : index >= 0
      ? argv[index + 1]
      : undefined;
  const chosen = fromFlag !== undefined ? fromFlag : env.TWEAKLOOM_WORKBENCH_DIR;
  return chosen === undefined || chosen === '' ? null : absoluteDirectory(chosen, 'Workbench root');
}

function isWorkbenchRoot(candidate) {
  try {
    const stat = fs.lstatSync(candidate);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Walk upward from each start directory looking for a `.workbench` folder, so
 * the packaged executable finds the checkout it was launched from without a
 * hard-coded path or a renderer-supplied one.
 */
function discoverRoot(starts) {
  const seen = new Set();
  for (const start of starts) {
    let current;
    try {
      current = absoluteDirectory(start, 'Start directory');
    } catch {
      continue;
    }
    while (!seen.has(current)) {
      seen.add(current);
      const candidate = path.join(current, '.workbench');
      if (isWorkbenchRoot(candidate)) return candidate;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return null;
}

function resolveRoot(argv, env, starts) {
  const explicit = explicitRoot(argv, env);
  if (explicit) {
    if (!isWorkbenchRoot(explicit)) throw new Error(`Not a workbench directory: ${explicit}`);
    return explicit;
  }
  const discovered = discoverRoot(starts);
  if (!discovered)
    throw new Error('No .workbench directory found; pass --workbench <absolute path>.');
  return discovered;
}

/** Refuse anything that is not one real regular file inside the root. */
async function viewFile(root, id) {
  return localHtmlFile(root, view(id).relative);
}

async function localHtmlFile(root, relativeFile) {
  const resolvedRoot = path.resolve(root);
  if (path.relative(resolvedRoot, await fs.promises.realpath(resolvedRoot)) !== '')
    throw new Error('Redirected workbench root denied');
  const file = path.join(resolvedRoot, relativeFile);
  const relative = path.relative(resolvedRoot, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
    throw new Error('View escapes the workbench root');

  let current = resolvedRoot;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    const stat = await fs.promises.lstat(current);
    if (stat.isSymbolicLink()) throw new Error('Symlinked workbench path denied');
  }
  const stat = await fs.promises.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('View must be a single regular file');
  if (stat.size === 0 || stat.size > MAX_VIEW_BYTES) throw new Error('View size out of range');
  if (path.relative(file, await fs.promises.realpath(file)) !== '')
    throw new Error('Redirected workbench view denied');

  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const probe = Buffer.alloc(MAX_PROBE_BYTES);
    const { bytesRead } = await handle.read(probe, 0, MAX_PROBE_BYTES, 0);
    const head = probe.subarray(0, bytesRead).toString('utf8');
    if (!HTML_START.test(head)) throw new Error('View is not an HTML document');
    if (/<!ENTITY/i.test(head)) throw new Error('View declares XML entities');
  } finally {
    await handle.close();
  }
  return file;
}

/** Generated catalog and map pages that a loaded document may link to. */
async function catalogNavigation(root, url) {
  const target = await currentNavigation(root, url);
  if (!target || path.relative(root, target.file) === 'dashboard.html') return null;
  return target;
}

/** Revalidate the actual file/hash before native reload, including dashboard. */
async function currentNavigation(root, url) {
  if (typeof url !== 'string' || url.length > 8192) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'file:' || parsed.host || parsed.search) return null;
    const fragment = parsed.hash.slice(1);
    if (parsed.hash && !FRAGMENT.test(fragment)) return null;
    const file = fileURLToPath(parsed);
    if (pathToFileURL(file).href + parsed.hash !== url) return null;
    const relative = path.relative(path.resolve(root), file);
    const portable = relative.split(path.sep).join('/');
    const map = /^mirror-catalog\/maps\/[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*\.html$/.test(portable);
    if (!['mirror-catalog/browser.html', 'dashboard.html'].includes(portable) && !map) return null;
    return { file: await localHtmlFile(root, relative), fragment, map };
  } catch {
    return null;
  }
}

function navigationView(root, target) {
  if (path.relative(root, target.file) === 'dashboard.html') return 'dashboard';
  if (['my-games', 'maps', 'my-maps'].includes(target.fragment)) return target.fragment;
  if (target.map || target.fragment === 'games' || /^game(?::|%3A)/.test(target.fragment))
    return 'catalog';
  return DEFAULT_VIEW;
}

async function readManifest(root) {
  const file = path.join(path.resolve(root), MANIFEST_RELATIVE);
  try {
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_MANIFEST_BYTES) return null;
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

function catalogStatus(manifest) {
  if (!manifest || typeof manifest !== 'object') return { built: false };
  const counts = manifest.counts && typeof manifest.counts === 'object' ? manifest.counts : {};
  const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  const generated =
    typeof manifest.generated_utc === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(manifest.generated_utc)
      ? manifest.generated_utc
      : null;
  return {
    built: true,
    generated,
    schema: number(manifest.catalog_schema_version),
    titles: number(counts.titles),
    mods: number(counts.cheats),
    maps: number(counts.maps),
    trainers: number(counts.trainers),
    ownControls: number(counts.local_controls),
  };
}

/** Keep the native title aligned with its view label. */
function describe(target, _status, filePresent) {
  if (!filePresent) return `${target.label} — not generated yet`;
  return target.label;
}

/** `--view=catalog` opens straight to a view; anything else is the default. */
function initialView(argv) {
  const flag = argv.find((entry) => typeof entry === 'string' && entry.startsWith('--view='));
  if (!flag) return DEFAULT_VIEW;
  const requested = flag.slice('--view='.length);
  return VIEWS.some((entry) => entry.id === requested) ? requested : DEFAULT_VIEW;
}

/**
 * An explicit, absolute profile directory for isolated QA runs, so tests never
 * write into the owner's real AppData profile. The renderer cannot choose it.
 */
function userDataDirectory(value) {
  if (value === undefined || value === '') return null;
  return absoluteDirectory(value, 'User data directory');
}

function profileDirectory(root, explicit) {
  return userDataDirectory(explicit) ?? path.join(absoluteDirectory(root, 'Workbench root'), 'desktop-profile');
}

function isAllowedNavigation(file, url) {
  if (typeof url !== 'string' || url.length > 8192) return false;
  let base;
  try {
    base = pathToFileURL(file).href;
  } catch {
    return false;
  }
  if (url === base) return true;
  if (!url.startsWith(base + '#')) return false;
  return FRAGMENT.test(url.slice(base.length + 1));
}

function configuredHttps(value) {
  if (typeof value !== 'string' || value.length > 1024 ||
      !/^https:\/\/[^/]/.test(value) || /[\x00-\x20\x7f\s\\?#]/u.test(value)) return null;
  try {
    const url = new URL(value);
    return url.hostname && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function communityLinks(environment) {
  const requests = environment.TWEAKLOOM_GITHUB_ISSUES_URL;
  const github = typeof requests === 'string' && !/\s/.test(requests) &&
    /^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/issues\/?$/.test(requests)
    ? new URL(requests).href.replace(/\/$/, '') : null;
  const legacy = environment.TWEAKLOOM_LAUNCHER_REQUESTS_ENABLED === 'true'
    ? configuredHttps(environment.TWEAKLOOM_ACCOUNT_URL) : null;
  return Object.freeze({
    requests: github ?? (legacy && new URL('/account/requests', legacy).href),
    githubRequests: github !== null,
    donation: configuredHttps(environment.TWEAKLOOM_DONATION_URL)?.href ?? null,
  });
}

module.exports = Object.freeze({
  VIEWS,
  DEFAULT_VIEW,
  MAX_VIEW_BYTES,
  MAX_MANIFEST_BYTES,
  view,
  absoluteDirectory,
  discoverRoot,
  resolveRoot,
  viewFile,
  catalogNavigation,
  currentNavigation,
  navigationView,
  readManifest,
  catalogStatus,
  describe,
  initialView,
  userDataDirectory,
  profileDirectory,
  isAllowedNavigation,
  communityLinks,
});
