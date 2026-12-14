'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { fixtureTempDirectory } = require('./fixture-temp.cjs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createNativePreparation } = require('../desktop/trainer-native-runtime.cjs');
const {wasNotStarted}=require('../desktop/trainer-launch-proof.cjs');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const native = () => { const bytes = Buffer.alloc(512); bytes.write('MZ'); bytes.writeUInt32LE(128, 60);
  bytes.writeUInt32LE(0x4550,128); bytes.writeUInt16LE(0x8664,132); bytes.writeUInt16LE(0x2000,150); bytes.writeUInt16LE(0x20b,152); return bytes; };
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(fixtureTempDirectory(),'tweakloom-native-runtime-'));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  const put = async (relative, bytes) => { const file=path.join(root,relative); await fs.mkdir(path.dirname(file),{recursive:true}); await fs.writeFile(file,bytes); return file; };
  for(const relative of ['app/maintenance/python/python.exe','tools/trainer_plan.py','tools/trainer_target.py']) await put(relative,'trusted fixture');
  const rows=[];
  for(const stem of ['tophat_service','TrainerLibPlugin','TrainerLib','CELib']) for(const architecture of ['x64','x86']) {
    const bytes=native(); if(architecture==='x86'){bytes.writeUInt16LE(0x14c,132);bytes.writeUInt16LE(0x10b,152);}
    rows.push({name:stem+'_'+architecture+'.dll',architecture,bytes:bytes.length,sha256:hash(bytes)});
  }
  const bundle=hash(Buffer.from(JSON.stringify(rows.map(row=>({architecture:row.architecture,bytes:row.bytes,name:row.name,sha256:row.sha256})))));
  for(const row of rows) { row.path=`data/library/_runtime/trainerlib/${bundle}/${row.name}`; const bytes=native(); if(row.architecture==='x86'){bytes.writeUInt16LE(0x14c,132);bytes.writeUInt16LE(0x10b,152);} await put(row.path,bytes); }
  await put('data/library/_runtime/trainerlib/current.json',JSON.stringify({schema:1,bundle}));
  await put(`data/library/_runtime/trainerlib/${bundle}/manifest.json`,JSON.stringify({schema:1,bundle,files:rows}));
  const binary=await put('data/library/games/1/1/binaries/Trainer_1_fixture.dll',native());
  const plan={ok:true,schemaVersion:1,titleId:'fixture-game',variantId:'1',loader:'trainerlib',trainerId:'1',hosting:{mode:'external',activationFlags:16},
    binary:{path:path.relative(root,binary).split(path.sep).join('/'),sha256:hash(native()),architecture:'x64',size:512},
    version:{supportedVersions:[42]},controls:[{id:'ref:1:health',target:'health',name:'Health',type:'toggle'}],initialVars:['health']};
  const target={ok:true,schemaVersion:1,titleId:plan.titleId,variantId:'1',processId:1234,creationTime:'134123456789012345',gameVersion:42,supportedVersion:true,architecture:'x64'};
  const exe=await put('app/native/x64/tweakloom-trainerlib-host-x64.exe',native());
  const bootstrapName='tweakloom-trainerlib-bootstrap-x64.dll';
  await put('app/native/x64/'+bootstrapName,native());
  await put('app/native/x64/receipt.json',JSON.stringify({schema:2,architecture:'x64',filename:path.basename(exe),sha256:hash(native()),
    guardian:{kill_on_job_close:true,active_process_limit:1,child_creation_restricted:true},
    dependency_pins:{retained_until_exit:true,verified_before_service_load:true},target_identity:{retained_until_exit:true,verified_before_service_load:true},
    in_process:{supported:true,bootstrap_filename:bootstrapName,bootstrap_sha256:hash(native()),bootstrap_bytes:native().length,
      bootstrap_export:'TweakloomStartService',target_resident_until_game_exit:true,reinjection_rejected:true,
      remote_arguments_retained:true,artifact_pins_retained_in_target:true,target_never_job_member:true,target_never_terminated:true}}));
  const calls=[], children=[];
  const runTool=async (tool,args)=>{calls.push({tool,args});return structuredClone(tool==='trainer_plan.py'?plan:target);};
  const spawn=(...args)=>{ const child=new EventEmitter(); child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();
    child.kill=()=>{child.emit('exit',1,null);return true;}; child.stdin.once('finish',()=>child.emit('exit',0,null)); children.push({child,args});return child; };
  const prepare=createNativePreparation({root,runTool,spawn});
  return {root,put,plan,target,rows,bundle,prepare,calls,children,runTool,spawn};
}
test('prepares exact project-local selected runtime, pins all selected DLLs and revalidates target before spawn',async t=>{
  const f=await fixture(t); const context=await f.prepare('fixture-game','1'); assert.equal(context.target.creationTime,f.target.creationTime);
  const host=await context.launch({port:12345,clientId:'fixture-client',trainerSessionId:'fixture-session'});
  assert.equal(f.calls.filter(c=>c.tool==='trainer_target.py').length,2);
  const [exe,args,opts]=f.children[0].args;
  assert.ok(exe.startsWith(path.join(f.root,'.workbench/native-sessions')+path.sep));
  assert.equal(path.basename(exe),'tweakloom-trainerlib-host-x64.exe');
  assert.equal(args.filter(v=>v==='--pin').length,4); assert.ok(args.includes('--target'));
  assert.equal(args.at(-1),f.target.creationTime); assert.equal(opts.env.PATH,''); assert.equal(opts.env.SYNC_UPSTREAM_TOKEN,undefined);
  const closed=host.close(); await closed; await context.finish({clean:true,snapshot:{phase:'closed'}});
  const journal=JSON.parse(await fs.readFile(path.join(f.root,'.workbench/native-sessions/current.json'),'utf8')); assert.equal(journal.clean,true);
});
test('wrong engine bytes fail before any native spawn',async t=>{
  const f=await fixture(t); await fs.appendFile(path.join(f.root,f.rows[0].path),'tamper');
  await assert.rejects(f.prepare('fixture-game','1'),e=>e.code==='RUNTIME_INVALID'); assert.equal(f.children.length,0);
});
test('a managed DLL is read only from its own verified object path',async t=>{
  const f=await fixture(t);
  const modId='dp-'+'a'.repeat(40);
  const relative=`data/library/_datapacks/objects/${'b'.repeat(64)}/trainer/${modId}/binaries/fixture.dll`;
  f.plan.modId=modId;
  await assert.rejects(f.prepare('fixture-game','1',{modId}),error=>error.code==='TOOL_FAILED');
  f.plan.binary.path=relative;
  await f.put(relative,native());
  const context=await f.prepare('fixture-game','1',{modId});
  const host=await context.launch({port:12345,clientId:'fixture-client',trainerSessionId:'fixture-session'});
  assert.ok(f.children[0].args[1].includes(path.join(f.root,relative)));
  await host.close();
  await context.finish({clean:true,snapshot:{phase:'closed'}});
});
test('changed PID birth after preparation fails before native spawn',async t=>{
  const f=await fixture(t); const context=await f.prepare('fixture-game','1');f.target.creationTime='134123456789012346';
  await assert.rejects(context.launch({port:123,clientId:'x',trainerSessionId:'y'}),e=>e.code==='TARGET_CHANGED' && wasNotStarted(e));assert.equal(f.children.length,0);
});
test('untrusted selectors and outside DLL paths never reach spawn',async t=>{
  const f=await fixture(t); await assert.rejects(f.prepare('../escape','1')); f.plan.binary.path='../outside.dll';
  await assert.rejects(f.prepare('fixture-game','1'));assert.equal(f.children.length,0);
});
test('previous unclean journal blocks same live process, while different incarnation is eligible',async t=>{
  const f=await fixture(t); const journal={schema:1,clean:false,processId:f.target.processId,creationTime:f.target.creationTime,titleId:'fixture-game',variantId:'1'};
  await f.put('.workbench/native-sessions/current.json',JSON.stringify(journal));
  await assert.rejects(f.prepare('fixture-game','1'),e=>e.code==='PREVIOUS_SESSION_UNCERTAIN');
  f.target.creationTime='134123456789012347'; assert.ok(await f.prepare('fixture-game','1'));
});
test('unsafe runtime parent rejected before session output directories are created',async t=>{
  const f=await fixture(t);const outside=await fs.mkdtemp(path.join(fixtureTempDirectory(),'tweakloom-native-outside-'));t.after(()=>fs.rm(outside,{recursive:true,force:true}));
  await fs.rm(path.join(f.root,'.workbench'),{recursive:true,force:true});await fs.symlink(outside,path.join(f.root,'.workbench'),process.platform==='win32'?'junction':'dir');
  await assert.rejects(f.prepare('fixture-game','1')); assert.deepEqual(await fs.readdir(outside),[]);
});
test('an unclean process journal survives a later clean session for another game incarnation',async t=>{
  const f=await fixture(t), firstTarget=structuredClone(f.target);
  const first=await f.prepare('fixture-game','1');const host=await first.launch({port:123,clientId:'a',trainerSessionId:'a'});
  await host.close();await first.finish({clean:false,snapshot:{phase:'cleanup-required'}});
  f.target.processId++;
  const second=await f.prepare('fixture-game','1');const other=await second.launch({port:124,clientId:'b',trainerSessionId:'b'});
  await other.close();await second.finish({clean:true,snapshot:{phase:'closed'}});
  Object.assign(f.target,firstTarget);
  await assert.rejects(f.prepare('fixture-game','1'),e=>e.code==='PREVIOUS_SESSION_UNCERTAIN');
});
test('a post-spawn child error cannot claim retirement before actual exit',async t=>{
  const f=await fixture(t), context=await f.prepare('fixture-game','1');
  const host=await context.launch({port:123,clientId:'a',trainerSessionId:'a'});
  const child=f.children[0].child;child.pid=4321;child.stdin.removeAllListeners('finish');
  let exited=false;host.exited.then(()=>{exited=true;});child.emit('error',new Error('owned kill failed'));
  await new Promise(resolve=>setImmediate(resolve));assert.equal(exited,false);
  const closed=host.close();child.emit('exit',0,null);assert.equal((await closed).retired,true);
});
test('portable publication cannot substitute a different helper after preparation',async t=>{
  const f=await fixture(t),context=await f.prepare('fixture-game','1');
  await fs.writeFile(path.join(f.root,'app/native/x64/tweakloom-trainerlib-host-x64.exe'),'replacement build');
  const host=await context.launch({port:123,clientId:'a',trainerSessionId:'a'});
  assert.equal(hash(await fs.readFile(f.children[0].args[0])),hash(native()));await host.close();
});

test('game-host mode uses a captured own bootstrap and never silently selects external execution',async t=>{
  const f=await fixture(t);f.plan.hosting={mode:'game',activationFlags:0};
  const context=await f.prepare('fixture-game','1');
  await fs.writeFile(path.join(f.root,'app/native/x64/tweakloom-trainerlib-bootstrap-x64.dll'),'replacement build');
  const host=await context.launch({port:123,clientId:'a',trainerSessionId:'a'});
  const args=f.children[0].args[1],index=args.indexOf('--bootstrap');
  assert.ok(args.includes('--in-process'));assert.ok(index>0);
  assert.equal(hash(await fs.readFile(args[index+1])),hash(native()));
  assert.ok(args[index+1].startsWith(path.join(f.root,'.workbench/native-sessions')+path.sep));
  assert.equal(args[args.indexOf('--bootstrap-sha256')+1],hash(native()));
  assert.equal(args.at(-1),f.target.creationTime);await host.close();
});

test('absent or contradictory host mode and stealth flags fail before native spawn',async t=>{
  const f=await fixture(t);
  for(const hosting of [undefined,{mode:'external',activationFlags:0},{mode:'game',activationFlags:16},
    {mode:'game',activationFlags:1},{mode:'external',activationFlags:18},
    {mode:'game',activationFlags:4},{mode:'external',activationFlags:24}]){
    f.plan.hosting=hosting;
    await assert.rejects(f.prepare('fixture-game','1'),e=>e.code==='HOSTING_UNSUPPORTED');
  }
  assert.equal(f.children.length,0);
});

test('target-resident bootstrap requires a fresh game incarnation even after acknowledged cleanup',async t=>{
  const f=await fixture(t);f.plan.hosting={mode:'game',activationFlags:0};
  const context=await f.prepare('fixture-game','1');const host=await context.launch({port:123,clientId:'a',trainerSessionId:'a'});
  await host.close();await context.finish({clean:true,snapshot:{phase:'closed'}});
  await assert.rejects(f.prepare('fixture-game','1'),e=>e.code==='GAME_RESTART_REQUIRED');
  f.target.creationTime='134123456789012349';assert.ok(await f.prepare('fixture-game','1'));
});

test('a proven pre-spawn publication failure cannot leave a false target-residency claim',async t=>{
  const f=await fixture(t);f.plan.hosting={mode:'game',activationFlags:0};
  const context=await f.prepare('fixture-game','1'),original=fs.rename;
  let failed=false;
  t.mock.method(fs,'rename',async(...args)=>{
    if(!failed&&args[1]===path.join(f.root,'.workbench/native-sessions/current.json')){
      failed=true;throw Object.assign(new Error('fictional journal failure'),{code:'EACCES'});
    }
    return original(...args);
  });
  await assert.rejects(context.launch({port:123,clientId:'a',trainerSessionId:'a'}),wasNotStarted);
  assert.equal(f.children.length,0);
  await context.finish({clean:true,snapshot:{phase:'failed'}});
  const journal=JSON.parse(await fs.readFile(path.join(f.root,'.workbench/native-sessions/current.json'),'utf8'));
  assert.equal(journal.targetResident,false);assert.equal(journal.clean,true);
  assert.ok(await f.prepare('fixture-game','1'));
});

// Fictional bundled interpreter speaking trainer_target.py --session: line 1 is
// {plan,target}; only the fixed stdin line "recheck" yields a second snapshot.
function interpreter(f,{first,recheck,toolTimeoutMs}={}) {
  const spawned=[];
  const spawnTool=(exe,args,options)=>{
    const child=new EventEmitter(),record={exe,args,options,input:'',killed:false};
    child.stdin=new PassThrough();child.stdout=new PassThrough();child.exitCode=null;child.signalCode=null;
    const end=()=>{if(child.exitCode!==null)return;child.exitCode=0;child.stdout.end();setImmediate(()=>child.emit('close',0,null));};
    child.kill=()=>{record.killed=true;end();return true;};
    child.stdin.on('data',chunk=>{record.input+=chunk;
      if(record.input==='recheck\n')child.stdout.write(JSON.stringify(recheck?recheck():f.target)+'\n');});
    child.stdin.on('finish',end);
    setImmediate(()=>{const line=first?first():JSON.stringify({plan:f.plan,target:f.target})+'\n';
      if(line===null)end();else child.stdout.write(line);});
    spawned.push(record);return child;
  };
  return {spawned,prepare:createNativePreparation({root:f.root,spawn:f.spawn,spawnTool,toolTimeoutMs})};
}
const timings=async f=>JSON.parse(await fs.readFile(path.join(f.root,'.workbench/native-sessions/start-timings.json'),'utf8'));

test('one bundled interpreter per start: plan and target first, fresh recheck just before spawn',async t=>{
  const f=await fixture(t),tools=interpreter(f);
  const context=await tools.prepare('fixture-game','1');
  assert.equal(tools.spawned.length,1);const [record]=tools.spawned;
  assert.equal(record.exe,path.join(f.root,'app/maintenance/python/python.exe'));
  assert.deepEqual(record.args,['-I','-S',path.join(f.root,'tools/trainer_target.py'),
    '--title','fixture-game','--variant','1','--root',f.root,'--session']);
  assert.equal(record.options.env.PATH,'');assert.equal(record.input,'');
  const host=await context.launch({port:123,clientId:'a',trainerSessionId:'a'});
  assert.equal(record.input,'recheck\n');assert.equal(tools.spawned.length,1);assert.equal(f.children.length,1);
  assert.equal(f.calls.length,0);
  await host.close();await context.finish({clean:true,snapshot:{phase:'closed'}});
});
test('a changed same-interpreter recheck fails before native spawn',async t=>{
  const f=await fixture(t),tools=interpreter(f,{recheck:()=>({...f.target,creationTime:'134123456789012346'})});
  const context=await tools.prepare('fixture-game','1');
  await assert.rejects(context.launch({port:123,clientId:'a',trainerSessionId:'a'}),e=>e.code==='TARGET_CHANGED'&&wasNotStarted(e));
  assert.equal(f.children.length,0);
});
test('malformed, partial or absent interpreter output fails closed and retires the interpreter',async t=>{
  const f=await fixture(t);
  for(const first of [()=>'not json\n',()=>JSON.stringify(f.target)+'\n',
    ()=>JSON.stringify({plan:f.plan,target:f.target,extra:true})+'\n',()=>JSON.stringify({plan:f.plan,target:f.target}),()=>null]){
    const tools=interpreter(f,{first,toolTimeoutMs:200});
    await assert.rejects(tools.prepare('fixture-game','1'),e=>e.code==='TOOL_FAILED');
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(tools.spawned.length,1);assert.equal(tools.spawned[0].input,'');
  }
  // A silent interpreter is killed at its deadline, never left running.
  const silent=interpreter(f,{first:()=>'',toolTimeoutMs:50});
  await assert.rejects(silent.prepare('fixture-game','1'),e=>e.code==='TOOL_FAILED');
  assert.equal(silent.spawned[0].killed,true);
  assert.equal(f.children.length,0);
});
test('start timings record fixed phase names and durations only, for ready and failed starts',async t=>{
  const f=await fixture(t);let tools=interpreter(f);
  const context=await tools.prepare('fixture-game','1');
  const host=await context.launch({port:123,clientId:'a',trainerSessionId:'a'});
  await context.recordTimings({outcome:'ready',totalMs:12.5,phases:[{phase:'prepare',ms:3},{phase:'C:\\private',ms:1},{phase:'ready',ms:'x'}]});
  let saved=await timings(f);
  assert.equal(saved.outcome,'ready');assert.equal(saved.totalMs,12.5);assert.deepEqual(saved.phases,[{phase:'prepare',ms:3}]);
  assert.deepEqual(saved.details.map(row=>row.phase),['prepare.plan','prepare.target','prepare.journal','prepare.runtime',
    'prepare.trainer','prepare.host','launch.wait','launch.recheck','launch.files','launch.spawn']);
  assert.ok(saved.details.every(row=>Number.isFinite(row.ms)&&row.ms>=0));
  const text=JSON.stringify(saved);assert.ok(!text.includes(f.root)&&!text.includes(String(f.target.processId)));
  await host.close();await context.finish({clean:true,snapshot:{phase:'closed'}});
  tools=interpreter(f,{first:()=>JSON.stringify({plan:f.plan,target:{ok:false,schemaVersion:1,error:{code:'GAME_NOT_RUNNING',message:'x'}}})+'\n'});
  await assert.rejects(tools.prepare('fixture-game','1'),e=>e.code==='GAME_NOT_RUNNING');
  saved=await timings(f);
  assert.equal(saved.outcome,'GAME_NOT_RUNNING');assert.deepEqual(saved.details.map(row=>row.phase),['prepare.plan','prepare.target']);
});
