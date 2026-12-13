'use strict';
const path = require('node:path');
const { createCatalogTool } = require('./trainer-native-runtime.cjs');
const messages = Object.freeze({
  GAME_LAUNCH_INVALID: 'Game launch metadata is unavailable. Refresh the library and try again.',
  GAME_LAUNCH_UNSUPPORTED: 'Start game currently supports installed Steam games.',
  GAME_NOT_INSTALLED: 'Selected game is not installed in Steam. Install it in Steam first.',
  GAME_INSTALL_UNCERTAIN: 'Installed game could not be matched uniquely. Check Steam and refresh your library.',
  GAME_LAUNCH_BUSY: 'A game launch request is already pending.',
  GAME_LAUNCH_FAILED: 'Steam could not open the game. Open Steam and try again.',
});
class GameLaunchError extends Error {
  constructor(code) { super(messages[code]); this.code = code; }
}
const fail = code => { throw new GameLaunchError(code); };
const appId = value => typeof value === 'string' && /^[1-9][0-9]{0,9}$/.test(value) && Number(value) <= 0xffffffff;
function createGameLauncher({ root, runTool, discover, openExternal }) {
  const project = path.resolve(root), tool = createCatalogTool(project, runTool);
  let busy = false;
  return async function startGame(selection, beforeOpen = async () => {}) {
    if (!selection || Object.getPrototypeOf(selection) !== Object.prototype
        || Object.keys(selection).sort().join(',') !== 'titleId,variantId'
        || typeof selection.titleId !== 'string' || selection.titleId.length > 128
        || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(selection.titleId)
        || typeof selection.variantId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(selection.variantId)) fail('GAME_LAUNCH_INVALID');
    if (busy) fail('GAME_LAUNCH_BUSY');
    busy = true;
    try {
      let plan;
      try { plan = await tool('trainer_plan.py', ['--game-launch', '--title', selection.titleId,
        '--variant', selection.variantId, '--root', project]); }
      catch { fail('GAME_LAUNCH_INVALID'); }
      if (plan?.ok === false && plan.error?.code === 'PLATFORM_UNSUPPORTED') fail('GAME_LAUNCH_UNSUPPORTED');
      if (plan?.ok !== true || plan.schemaVersion !== 1 || plan.titleId !== selection.titleId
          || plan.variantId !== selection.variantId || plan.platform !== 'steam'
          || !Array.isArray(plan.appIds) || !plan.appIds.length || plan.appIds.length > 32
          || !plan.appIds.every(appId) || new Set(plan.appIds).size !== plan.appIds.length) fail('GAME_LAUNCH_INVALID');
      let inventory;
      try { inventory = await discover(); } catch { fail('GAME_INSTALL_UNCERTAIN'); }
      if (inventory?.complete !== true || !Array.isArray(inventory.games)) fail('GAME_INSTALL_UNCERTAIN');
      const installed = plan.appIds.filter(id => inventory.games.some(game => game?.app_id === id));
      if (!installed.length) fail('GAME_NOT_INSTALLED');
      if (installed.length !== 1) fail('GAME_INSTALL_UNCERTAIN');
      await beforeOpen();
      // Only a numeric canonical Steam app ID reaches the external protocol.
      // Steam handles its own launch options. Resolution does not prove startup.
      try { await openExternal('steam://run/' + installed[0]); }
      catch { fail('GAME_LAUNCH_FAILED'); }
      return { status: 'requested' };
    } finally { busy = false; }
  };
}
module.exports = Object.freeze({ createGameLauncher, GameLaunchError });
