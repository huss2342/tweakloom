'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {installTrainerIpc}=require('../desktop/trainer-ipc.cjs');
const {ControllerError}=require('../desktop/trainer-controller.cjs');
function fixture(startGame){
  const root=path.resolve('fictional-project'),file=path.join(root,'mirror-catalog/browser.html');
  const frame={url:pathToFileURL(file).href+'#game:fixture'};const sent=[],calls=[],handlers=new Map();
  const contents={mainFrame:frame,isDestroyed:()=>false,getURL:()=>frame.url,send:(...args)=>sent.push(args)};
  const window={isDestroyed:()=>false,webContents:contents};let current=file,valid=true;
  const snapshot={schema:1,revision:1,generation:1,phase:'idle',titleId:null,variantId:null,ready:false,controls:[],error:null,cleanup:{required:false,restoration:'unverified'}};
  const controller=Object.fromEntries(['state','start','setValue','stop','stopGeneration'].map(name=>[name,async(...args)=>{calls.push([name,...args]);return snapshot;}]));
  const bridge=installTrainerIpc({ipcMain:{handle:(id,fn)=>handlers.set(id,fn)},root,getMainWindow:()=>window,getCurrentFile:()=>current,
    controller,startGame,validateCatalog:async()=>valid});
  return{root,file,frame,sent,calls,handlers,bridge,snapshot,controller,event:{sender:contents,senderFrame:frame},setCurrent:v=>{current=v;},setValid:v=>{valid=v;}};
}
test('only admitted catalog main frame can start or mutate canonical IDs',async()=>{
  const f=fixture(),start=f.handlers.get('tweakloom:trainer:start'),set=f.handlers.get('tweakloom:trainer:set-value');
  assert.deepEqual(await start(f.event,{titleId:'fixture-game',variantId:'1'}),f.snapshot);
  assert.deepEqual(await set(f.event,{controlId:'ref:1:health',value:1}),f.snapshot);
  for(const event of [{...f.event,sender:{}},{...f.event,senderFrame:{...f.frame}},{...f.event,senderFrame:null}])
    await assert.rejects(start(event,{titleId:'fixture-game',variantId:'1'}),/denied/i);
  assert.equal(f.calls.length,2);
  f.setCurrent(path.join(f.root,'map.html'));await assert.rejects(start(f.event,{titleId:'fixture-game',variantId:'1'}),/denied/i);
});
test('extra/raw path/PID/command options reject without side effects',async()=>{
  const f=fixture(),start=f.handlers.get('tweakloom:trainer:start'),set=f.handlers.get('tweakloom:trainer:set-value');
  for(const payload of [{titleId:'fixture',variantId:'1',processId:3},{titleId:'../outside',variantId:'1'},null,[],{titleId:'fixture',variantId:1}])await assert.rejects(start(f.event,payload));
  for(const payload of [{controlId:'ref:1:health',value:NaN},{controlId:'ref:1:health',value:1,path:'other'},null,{controlId:'../dll',value:1}])await assert.rejects(set(f.event,payload));
  await assert.rejects(f.handlers.get('tweakloom:trainer:stop')(f.event,'extra'));assert.equal(f.calls.length,0);
});
test('post-await authorization rechecked and broadcasts never go to map/other document',async()=>{
  const f=fixture();f.controller.start=async()=>{f.setValid(false);return f.snapshot;};
  await assert.rejects(f.handlers.get('tweakloom:trainer:start')(f.event,{titleId:'fixture',variantId:'1'}),/denied/i);
  assert.deepEqual(f.calls,[['stopGeneration',1]],'lost startup caller must retire only its own newly started session');
  f.bridge.publish(f.snapshot);assert.equal(f.sent.length,1);
  f.setCurrent(path.join(f.root,'other.html'));f.bridge.publish(f.snapshot);assert.equal(f.sent.length,1);
});
test('owned loaded catalog can always stop even if its backing file becomes unavailable',async()=>{
  const f=fixture();f.setValid(false);
  await assert.rejects(f.handlers.get('tweakloom:trainer:start')(f.event,{titleId:'fixture',variantId:'1'}),/denied/i);
  assert.deepEqual(await f.handlers.get('tweakloom:trainer:stop')(f.event),f.snapshot);
  assert.deepEqual(f.calls,[['stop']]);
});
test('fixed native error code survives Electron message-only exception serialization',async()=>{
  const f=fixture();f.controller.start=async()=>{throw new ControllerError('GAME_NOT_RUNNING',f.snapshot);};
  await assert.rejects(f.handlers.get('tweakloom:trainer:start')(f.event,{titleId:'fixture',variantId:'1'}),
    /\[TweakloomNative:GAME_NOT_RUNNING\] Start the selected game/);
});

test('Start game accepts only owned catalog selection and rechecks authorization before dispatch',async()=>{
  let opened=0, invalidate=false, f;
  const {createGameLauncher}=require('../desktop/game-launch.cjs');
  const launch=createGameLauncher({root:process.cwd(),runTool:async()=>({ok:true,schemaVersion:1,
    titleId:'fixture',variantId:'1',platform:'steam',appIds:['123']}),
    discover:async()=>{if(invalidate)f.setValid(false);return{complete:true,games:[{app_id:'123'}]};},
    openExternal:async()=>{opened++;}});
  f=fixture(launch);
  const start=f.handlers.get('tweakloom:trainer:start-game'),selection={titleId:'fixture',variantId:'1'};
  for(const event of [{...f.event,sender:{}},{...f.event,senderFrame:{...f.frame}}])await assert.rejects(start(event,selection));
  await assert.rejects(start(f.event,{...selection,url:'steam://run/456'}));
  assert.deepEqual(await start(f.event,selection),{status:'requested'});
  assert.equal(opened,1);assert.equal(f.calls.length,0,'game launch must not call trainer controller');
  invalidate=true;await assert.rejects(start(f.event,selection));assert.equal(opened,1);
});
test('several mods: start and stop name a mod, set-value carries mod: IDs and share',async()=>{
  const f=fixture(),start=f.handlers.get('tweakloom:trainer:start'),set=f.handlers.get('tweakloom:trainer:set-value'),stop=f.handlers.get('tweakloom:trainer:stop');
  await start(f.event,{titleId:'fixture',variantId:'1',engine:'own',modId:'field-kit'});
  await start(f.event,{titleId:'fixture',variantId:'1',modId:'store-trainer'});
  await set(f.event,{controlId:'mod:fixture_field-kit:0123456789abcdef01234567',value:1,share:true});
  await set(f.event,{controlId:'mod:fixture_lua-kit:0123456789abcdef01234567',value:1,hold:true,share:false});
  await stop(f.event,{modId:'field-kit'});
  await stop(f.event);
  assert.deepEqual(f.calls.map(call=>call[0]),['start','start','setValue','setValue','stop','stop']);
  assert.deepEqual(f.calls[4],['stop',{modId:'field-kit'}]);
  for(const payload of [{titleId:'fixture',variantId:'1',modId:'Bad_Mod'},{titleId:'fixture',variantId:'1',modId:'x'.repeat(49)},
    {titleId:'fixture',variantId:'1',modId:7}])await assert.rejects(start(f.event,payload));
  for(const payload of [{controlId:'mod:fixture:short',value:1},{controlId:'own:fixture:0123456789abcdef01234567',value:1},{controlId:'ref:1:health',value:1,share:'yes'}])
    await assert.rejects(set(f.event,payload));
  for(const args of [[{modId:'Bad'}],[{modId:'a',extra:1}],[{modId:'a'},{}],['a']])await assert.rejects(stop(f.event,...args));
  assert.equal(f.calls.length,6);
});
test('IN_USE carries the holder mod and control after the fixed message, and nothing else',async()=>{
  const f=fixture(),set=f.handlers.get('tweakloom:trainer:set-value');
  const holder='mod:fixture_field-kit:0123456789abcdef01234567';
  f.controller.setValue=async()=>{throw new ControllerError('IN_USE',f.snapshot,{modId:'field-kit',controlId:holder});};
  await assert.rejects(set(f.event,{controlId:'mod:fixture_lua-kit:0123456789abcdef01234567',value:1}),
    error=>error.message===`[TweakloomNative:IN_USE] Another running trainer changes this too. [holder:field-kit ${holder}]`);
  f.controller.setValue=async()=>{throw new ControllerError('IN_USE',f.snapshot,{modId:'Bad Mod',controlId:'C:/x'});};
  await assert.rejects(set(f.event,{controlId:'mod:fixture_lua-kit:0123456789abcdef01234567',value:1}),
    error=>error.message==='[TweakloomNative:IN_USE] Another running trainer changes this too.');
});
test('legacy added lane ID can stop and appear in conflicts but is not a folder ID', async()=>{
  const f=fixture(),start=f.handlers.get('tweakloom:trainer:start'),set=f.handlers.get('tweakloom:trainer:set-value'),stop=f.handlers.get('tweakloom:trainer:stop');
  await stop(f.event,{modId:'added:store-trainer'});
  await assert.rejects(stop(f.event,{modId:'added:other'}));
  await assert.rejects(start(f.event,{titleId:'fixture',variantId:'1',engine:'own',modId:'added:store-trainer'}));
  f.controller.setValue=async()=>{throw new ControllerError('IN_USE',f.snapshot,{modId:'added:store-trainer'});};
  await assert.rejects(set(f.event,{controlId:'mod:fixture_field-kit:0123456789abcdef01234567',value:1}),
    /\[holder:added:store-trainer\]$/);
  assert.deepEqual(f.calls,[['stop',{modId:'added:store-trainer'}]]);
});
