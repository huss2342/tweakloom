'use strict';

const bridge = window.tweakloomLinux;
const byId = id => document.getElementById(id);
const gameName = byId('game-name');
const gameList = byId('games-list');
const gameTitle = byId('game-title');
const modList = byId('mods');
const status = byId('status');
const error = byId('error');
const toolbar = ['save-game', 'add-mod', 'open-folder'].map(byId);
const messages = {
  GAME_NAME_TAKEN: 'There is already a game with that name.',
  INVALID_NAME: 'Enter a game name with up to 100 printable characters.',
  GAME_NOT_FOUND: 'This game could not be found in your workspace.',
  MOD_NOT_FOUND: 'This mod file could not be found.',
  UNSAFE_PATH: 'Tweakloom needs an ordinary local file or folder.',
  EMPTY_FILE: 'Choose a file that contains data.',
  FILE_TOO_LARGE: 'This file is too large to import.',
  STORAGE_UNAVAILABLE: 'Tweakloom could not write to its folder. Open it from a writable folder.',
  MOD_CHANGED: 'The tool has changed since it was imported. Import the current file before running it.',
  MOD_NOT_LAUNCHABLE: 'This mod is stored as a file. Run is available for compatible Linux x64 tools.',
  LAUNCH_FAILED: 'Tweakloom could not start the selected Linux tool.',
  OPEN_FAILED: 'Tweakloom could not open the game folder.',
  STORE_LIMIT: 'This workspace has reached its game or mod limit.',
  STORE_FAILED: 'Tweakloom could not read or save its workspace. Open it from a writable folder.',
};
let games = [];
let selected = '';
let busy = false;

function showError(code) {
  error.textContent = messages[code] ?? 'Tweakloom could not finish that action.';
  error.hidden = false;
}

function showGame() {
  const game = games.find(item => item.id === selected);
  byId('empty').hidden = Boolean(game);
  byId('game').hidden = !game;
  for (const option of gameList.querySelectorAll('button')) {
    option.setAttribute('aria-current', String(option.dataset.gameId === selected));
  }
  modList.replaceChildren();
  if (!game) return;

  gameTitle.textContent = game.name;
  byId('no-mods').hidden = Boolean(game.mods.length);
  for (const mod of game.mods) {
    const row = document.createElement('li');
    row.className = 'mod';
    const description = document.createElement('div');
    const title = document.createElement('p');
    title.className = 'mod-name';
    title.textContent = mod.name;
    const type = document.createElement('p');
    type.className = 'mod-type';
    type.textContent = mod.launchable ? 'Linux x64 tool' : 'Mod file';
    description.append(title, type);
    row.append(description);
    if (mod.launchable) {
      const launch = document.createElement('button');
      launch.textContent = 'Run';
      launch.type = 'button';
      launch.setAttribute('aria-label', `Run ${mod.name}`);
      launch.addEventListener('click', () => act(() => bridge.launchMod(game.id, mod.id), 'Tool started.'));
      row.append(launch);
    }
    modList.append(row);
  }
}

function setBusy(value) {
  busy = value;
  gameName.disabled = value;
  for (const button of [...toolbar, ...gameList.querySelectorAll('button'), ...modList.querySelectorAll('button')]) {
    button.disabled = value;
  }
}

async function reload(preferred) {
  const reply = await bridge.list();
  if (!reply?.ok) return showError(reply?.code);
  games = reply.games;
  selected = games.find(game => game.id === preferred)?.id ?? games[0]?.id ?? '';
  gameList.replaceChildren();
  for (const game of games) {
    const line = document.createElement('li');
    const choice = document.createElement('button');
    choice.type = 'button';
    choice.className = 'game-choice';
    choice.textContent = game.name;
    choice.dataset.gameId = game.id;
    choice.addEventListener('click', () => {
      selected = game.id;
      status.textContent = '';
      error.hidden = true;
      showGame();
    });
    line.append(choice);
    gameList.append(line);
  }
  showGame();
}

async function act(run, success, after) {
  if (busy) return;
  setBusy(true);
  status.textContent = '';
  error.hidden = true;
  try {
    const reply = await run();
    if (!reply?.ok) return showError(reply?.code);
    if (reply.canceled) return;
    if (after) await after(reply);
    status.textContent = success;
  } catch {
    showError();
  } finally {
    setBusy(false);
  }
}

if (bridge) {
  byId('add-game').addEventListener('submit', event => {
    event.preventDefault();
    void act(() => bridge.addGame(gameName.value.trim()), 'Game added.', async reply => {
      gameName.value = '';
      await reload(reply.id);
      gameTitle.focus();
    });
  });
  byId('add-mod').addEventListener('click', () => act(() => bridge.importMod(selected), 'Mod added.', () => reload(selected)));
  byId('open-folder').addEventListener('click', () => act(() => bridge.openFolder(selected), 'Mods folder opened.'));
  setBusy(true);
  void reload().catch(() => showError()).finally(() => setBusy(false));
} else {
  setBusy(true);
  showError('STORAGE_UNAVAILABLE');
}
