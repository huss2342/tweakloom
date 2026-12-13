(() => {
'use strict';
// Appearance picker shared by the library and dashboard pages. In the desktop app the
// saved choice belongs to the main process (desktop/appearance.cjs) and the preload
// applies it to <html> before first paint; this script only shows the picker and
// sends the choice. In a plain browser the choice lasts for this browser profile only.
const THEMES = [
  ['tweakloom', 'Tweakloom', 'Green slate and mint'],
  ['midnight', 'Midnight', 'True black for OLED'],
  ['light', 'Light', 'Bright, for daylight'],
  ['ember', 'Ember', 'Charcoal and ember'],
  ['arctic', 'Arctic', 'Slate and ice blue'],
];
const ACCENTS = [['theme', 'Theme color'], ['mint', 'Mint'], ['ice', 'Ice'], ['violet', 'Violet'], ['rose', 'Rose']];
const DEFAULTS = Object.freeze({ theme: 'tweakloom', accent: 'theme', matchArt: true });
const LOCAL_KEY = 'tweakloom.appearance';
const root = document.documentElement;
const bridge = window.tweakloomAppearance;
const live = !!bridge && typeof bridge.get === 'function' && typeof bridge.set === 'function';
const themeIds = new Set(THEMES.map(([id]) => id));
const accentIds = new Set(ACCENTS.map(([id]) => id));

function valid(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join(',') === 'accent,matchArt,theme'
    && themeIds.has(value.theme) && accentIds.has(value.accent) && typeof value.matchArt === 'boolean';
}

function apply(value) {
  root.setAttribute('data-tl-theme', value.theme);
  root.setAttribute('data-tl-accent', value.accent);
  root.setAttribute('data-tl-art', value.matchArt ? 'on' : 'off');
}

function fromRoot() {
  const value = { theme: root.getAttribute('data-tl-theme'), accent: root.getAttribute('data-tl-accent'),
    matchArt: root.getAttribute('data-tl-art') !== 'off' };
  return valid(value) ? value : { ...DEFAULTS };
}

function readLocal() {
  try {
    const value = JSON.parse(window.localStorage.getItem(LOCAL_KEY) || 'null');
    return valid(value) ? value : null;
  } catch { return null; }
}

function writeLocal(value) {
  try { window.localStorage.setItem(LOCAL_KEY, JSON.stringify(value)); return true; } catch { return false; }
}

let current = fromRoot();
if (!live) {
  const saved = readLocal();
  if (saved) current = saved;
  apply(current);
}

const host = document.querySelector('.sidebar-bottom');
if (!host) return;
const make = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};
const icon = () => {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M12 3a9 9 0 1 0 0 18c1.2 0 1.8-.8 1.8-1.7 0-.5-.2-.9-.5-1.2-.3-.3-.5-.7-.5-1.2 0-1 .8-1.7 1.7-1.7H16a5 5 0 0 0 5-5c0-4-4-7.2-9-7.2Z'
    + 'M7.5 12.5h.01M9.5 8h.01M14.5 8h.01');
  svg.append(path);
  return svg;
};

const opener = make('button', 'appearance-open');
opener.type = 'button';
opener.id = 'appearance-open';
opener.setAttribute('aria-haspopup', 'dialog');
opener.setAttribute('aria-controls', 'appearance-dialog');
const openerName = make('span', 'appearance-current');
opener.append(icon(), make('span', 'appearance-label', 'Appearance'), openerName);
host.prepend(opener);

const dialog = make('dialog', 'appearance-dialog');
dialog.id = 'appearance-dialog';
dialog.setAttribute('aria-labelledby', 'appearance-title');
const head = make('div', 'appearance-head');
const title = make('h2', '', 'Appearance');
title.id = 'appearance-title';
const close = make('button', 'appearance-close button ghost', 'Done');
close.type = 'button';
head.append(title, close);

function group(name, legendText, cls, options, build) {
  const set = make('fieldset', cls);
  set.append(make('legend', '', legendText));
  const inputs = options.map((option) => {
    const label = make('label', cls.replace(/s$/, ''));
    const input = make('input');
    input.type = 'radio';
    input.name = name;
    input.value = option[0];
    label.append(input, ...build(option));
    set.append(label);
    return input;
  });
  return { set, inputs };
}

const themes = group('tl-theme', 'Theme', 'theme-options', THEMES, ([id, name, note]) => {
  const swatch = make('span', 'theme-swatch');
  swatch.dataset.swatch = id;
  swatch.setAttribute('aria-hidden', 'true');
  swatch.append(make('span', 'swatch-side'), make('span', 'swatch-card'), make('span', 'swatch-accent'));
  const text = make('span', 'theme-text');
  text.append(make('span', 'theme-name', name), make('span', 'theme-note', note));
  return [swatch, text];
});
const accents = group('tl-accent', 'Accent color', 'accent-options', ACCENTS, ([id, name]) => {
  const dot = make('span', 'accent-dot');
  dot.dataset.accent = id;
  dot.setAttribute('aria-hidden', 'true');
  return [dot, make('span', 'accent-name', name)];
});
const art = make('label', 'art-option');
const artInput = make('input');
artInput.type = 'checkbox';
artInput.id = 'appearance-match-art';
const artText = make('span', 'art-text');
const artHint = make('span', 'art-hint',
  'Each game page takes on the colors of its cover art, unless you chose an accent color.');
artHint.id = 'appearance-art-hint';
artInput.setAttribute('aria-describedby', artHint.id);
artText.append(make('span', 'art-name', 'Match game art'), artHint);
art.append(artInput, artText);
const status = make('p', 'appearance-status');
status.setAttribute('role', 'status');
const scope = make('p', 'appearance-scope', live ? 'Applies to every Tweakloom window and is kept after restart.'
  : 'Applies to pages opened in this browser.');
const panel = make('div', 'appearance-panel');
panel.append(head, themes.set, accents.set, art, scope, status);
dialog.append(panel);
document.body.append(dialog);

function show(value) {
  themes.inputs.forEach((input) => { input.checked = input.value === value.theme; });
  accents.inputs.forEach((input) => { input.checked = input.value === value.accent; });
  artInput.checked = value.matchArt;
  openerName.textContent = THEMES.find(([id]) => id === value.theme)[1];
}

let pending = 0;
let busy = 0;
let confirmed = current;
async function choose(next) {
  if (!valid(next)) return;
  current = next;
  apply(next);
  show(next);
  status.textContent = '';
  if (!live) {
    if (!writeLocal(next)) status.textContent = 'This browser blocks saved settings. The theme applies until you close this page.';
    return;
  }
  const ticket = ++pending;
  busy += 1;
  try {
    const saved = await bridge.set(next);
    if (!valid(saved)) throw new Error('Invalid appearance');
    confirmed = saved;
    if (ticket !== pending) return;
    current = saved;
  } catch {
    if (ticket !== pending) return;
    current = confirmed;
    status.textContent = 'Appearance couldn’t be saved. Try again.';
  } finally {
    busy -= 1;
  }
  if (ticket !== pending) return;
  apply(current);
  show(current);
}

const selected = () => ({
  theme: themes.inputs.find((input) => input.checked)?.value || current.theme,
  accent: accents.inputs.find((input) => input.checked)?.value || current.accent,
  matchArt: artInput.checked,
});
dialog.addEventListener('change', () => void choose(selected()));
opener.addEventListener('click', () => {
  show(current);
  status.textContent = '';
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  (themes.inputs.find((input) => input.checked) || themes.inputs[0]).focus();
});
close.addEventListener('click', () => {
  if (typeof dialog.close === 'function') dialog.close();
  else dialog.removeAttribute('open');
  opener.focus();
});
// A click on the backdrop (outside the panel) closes the picker, like Escape.
dialog.addEventListener('click', (event) => {
  if (event.target === dialog) close.click();
});
show(current);

if (live) {
  // The first read never overrides a choice made while it was in flight.
  const accept = (value) => {
    if (!valid(value) || busy || pending) return;
    current = confirmed = value;
    show(value);
  };
  try {
    if (typeof bridge.onChanged === 'function') {
      const unsubscribe = bridge.onChanged((value) => {
        if (!valid(value)) return;
        confirmed = value;
        if (busy) return;
        current = value;
        show(value);
      });
      window.addEventListener('beforeunload', () => {
        try { if (typeof unsubscribe === 'function') unsubscribe(); } catch { /* owner cleans up */ }
      }, { once: true });
    }
    Promise.resolve(bridge.get()).then(accept, () => {});
  } catch { /* the preload already applied the saved theme */ }
}
})();
