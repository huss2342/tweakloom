'use strict';
const path = require('node:path');
const policy = require('./policy.cjs');
const {GameLaunchError}=require('./game-launch.cjs');
const {ControllerError}=require('./trainer-controller.cjs');
const {isLaneId}=require('./trainer-group.cjs');
const CHANNELS = Object.freeze({state:'tweakloom:trainer:state',start:'tweakloom:trainer:start',
  startGame:'tweakloom:trainer:start-game',setValue:'tweakloom:trainer:set-value',stop:'tweakloom:trainer:stop',changed:'tweakloom:trainer:changed'});
const MOD_ID=value=>typeof value==='string' && value.length<=48 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
function exact(value, keys) {
  return value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).sort().join(',') === keys;
}
function installTrainerIpc({ipcMain,root,getMainWindow,getCurrentFile,controller,validateCatalog,
  getOverlayWindow=()=>null,canOverlaySet=()=>false,canStart=()=>true,startGame}) {
  const catalog=path.join(root,policy.view('catalog').relative);
  const allowed=event=>{
    const window=getMainWindow();
    return Boolean(window && !window.isDestroyed() && !window.webContents.isDestroyed()
      && event.sender===window.webContents && event.senderFrame===window.webContents.mainFrame
      && getCurrentFile()===catalog && policy.isAllowedNavigation(catalog,event.senderFrame?.url));
  };
  const validate=async event=>{
    if(!allowed(event))throw new Error('Native trainer request denied');
    const valid=validateCatalog ? await validateCatalog() : await policy.viewFile(root,'catalog')===catalog;
    if(!valid || !allowed(event))throw new Error('Native trainer request denied');
  };
  const overlayAllowed = (event, controlId) => {
    const window=getOverlayWindow();
    const url=require('node:url').pathToFileURL(path.join(__dirname,'../shell/overlay.html')).href;
    return Boolean(window && !window.isDestroyed() && !window.webContents.isDestroyed()
      && event.sender===window.webContents && event.senderFrame===window.webContents.mainFrame
      && event.senderFrame?.url===url && canOverlaySet(controlId));
  };
  for(const method of ['state','start','setValue','stop']) {
    ipcMain.handle(CHANNELS[method],async(event,...args)=>{
      if(method==='state') {
        if(args.length)throw new TypeError('Native trainer request takes no arguments');
      } else if(method==='stop') {
        // No argument stops every running mod; {modId} stops that mod only.
        if(args.length>1 || (args.length===1 && !(exact(args[0],'modId') && isLaneId(args[0].modId))))
          throw new TypeError('Native trainer stop request is invalid');
      } else {
        if(args.length!==1)throw new TypeError('Native trainer request requires one object');
        const value=args[0];
        // The selected store trainer is the default. Added trainers supply an engine and modId.
        if(method==='start' && (!['titleId,variantId','engine,titleId,variantId','modId,titleId,variantId',
            'engine,modId,titleId,variantId'].some(keys=>exact(value,keys))
          || (Object.hasOwn(value,'modId') && !MOD_ID(value.modId))
          || typeof value.titleId!=='string'
          || value.titleId.length>128 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.titleId)
          || typeof value.variantId!=='string' || !/^[1-9][0-9]{0,19}$/.test(value.variantId)
          || (Object.hasOwn(value,'engine') && !['trainerlib','own','ce'].includes(value.engine))))
          throw new TypeError('Native trainer selection is invalid');
        // hold is optional and boolean: a Lua trainer keeps a held value applied.
        // share is optional and boolean: write over another mod's change anyway.
        if(method==='setValue' && (!['controlId,value','controlId,hold,value','controlId,share,value',
            'controlId,hold,share,value'].some(keys=>exact(value,keys))
          || (Object.hasOwn(value,'hold') && typeof value.hold!=='boolean')
          || (Object.hasOwn(value,'share') && typeof value.share!=='boolean') || typeof value.controlId!=='string'
          || value.controlId.length>160 || !(/^ref:[1-9][0-9]{0,19}:[A-Za-z0-9:_-]+$/.test(value.controlId)
            || /^mod:[A-Za-z0-9_-]{1,80}:[0-9a-f]{24}$/.test(value.controlId))
          || typeof value.value!=='number' || !Number.isFinite(value.value)))throw new TypeError('Native control request is invalid');
      }
      const fromOverlay = method==='setValue' && overlayAllowed(event,args[0].controlId);
      if(method==='stop') {
        if(!allowed(event))throw new Error('Native trainer request denied');
      } else if(!fromOverlay) await validate(event);
      let snapshot;
      try {
        if (method === 'start' && !canStart()) {
          throw new ControllerError('DATAPACK_SYNC_ACTIVE', controller.state());
        }
        snapshot=await controller[method](...args);
      }
      catch(error) {
        // Electron serializes thrown Error messages but drops custom fields.
        // Carry only the controller's fixed public code/message across IPC.
        // IN_USE names the running mod (and its control) whose change is in
        // effect, as a trailing [holder:<modId> <controlId>] the renderer parses.
        if(error instanceof ControllerError && /^[A-Z_]{1,64}$/.test(error.code)) {
          const holder=error.code==='IN_USE' && isLaneId(error.detail?.modId)
            ? ` [holder:${error.detail.modId}${typeof error.detail.controlId==='string'
              && /^[A-Za-z0-9:_-]{1,160}$/.test(error.detail.controlId)?' '+error.detail.controlId:''}]` : '';
          throw new Error(`[TweakloomNative:${error.code}] ${error.message}${holder}`);
        }
        throw new Error('Native trainer request failed');
      }
      try {
        if(fromOverlay) {
          if(!overlayAllowed(event,args[0].controlId))throw new Error('Native trainer request denied');
        } else if(method==='stop') {
          if(!allowed(event))throw new Error('Native trainer request denied');
        } else await validate(event);
      } catch(denied) {
        if(method==='start')await controller.stopGeneration(snapshot.generation).catch(()=>{});
        throw denied;
      }
      return snapshot;
    });
  }
  ipcMain.handle(CHANNELS.startGame, async(event,...args)=>{
    if(args.length!==1 || !exact(args[0],'titleId,variantId'))throw new TypeError('Game selection is invalid');
    await validate(event);
    if(typeof startGame!=='function')throw new Error('Game launch unavailable');
    try {return await startGame(args[0],()=>validate(event));}
    catch(error) {
      if(error instanceof GameLaunchError)throw new Error(`[TweakloomNative:${error.code}] ${error.message}`);
      throw new Error('Game launch request failed');
    }
  });
  function publish(snapshot) {
    const window=getMainWindow();
    if(window && !window.isDestroyed() && !window.webContents.isDestroyed() && getCurrentFile()===catalog
      && policy.isAllowedNavigation(catalog,window.webContents.getURL()))window.webContents.send(CHANNELS.changed,snapshot);
  }
  return Object.freeze({publish,channels:CHANNELS});
}
module.exports=Object.freeze({installTrainerIpc,CHANNELS});
