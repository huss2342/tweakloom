'use strict';
// Authored native runtime/journal/Lua driver. No renderer, provider or game.
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const readline = require('node:readline');
const {createHash,generateKeyPairSync,sign} = require('node:crypto');
const {performance} = require('node:perf_hooks');
const runtime = require('../../../launcher/desktop/runtime-owner.cjs');
const recovery = require('../../../launcher/desktop/runtime-recovery.cjs');
const custody = require('../../../launcher/desktop/profile-custody.cjs');
const directory = process.argv[2], scenario = process.argv[3];
assert.equal(process.argv.length, 4);
assert(path.isAbsolute(directory));
assert(['lifecycle', 'restart-recovery', 'apply-loss', 'recovery-handoff-loss', 'recovery-restore-loss', 'recovery-release-loss', 'signed-admission', 'wrong-program', 'damaged-journal', 'foreign-generation'].includes(scenario));
const profile = path.join(directory, 'profile');
const release = '11111111-1111-1111-1111-111111111111';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const controls = ['unlimited-jump', 'unlimited-lung'];
const source = `return {
 on_start=function(snapshot) assert(snapshot['unlimited-jump']==false and snapshot['unlimited-lung']==false); return {} end,
 on_set=function(id,value,snapshot) return {{binding=id,value=value}} end,
 on_stop=function(snapshot) return {} end
}`;
const program = {abi:'tweakloom-lua54-v1',release_id:release.replaceAll('-',''),source_sha256:digest(Buffer.from(source)),source,
  document:{schema_version:1,controls:controls.map(id=>({id,label:id,description:'',required_benefits:[],bindings:[id],value:{kind:'toggle',default:false}})),
    bindings:controls.map(id=>({id,value:{kind:'toggle',default:false}}))}};
const context = {game_id:'fixture-rain-world',game_build:'fixture-build-42',permitted_modes:['single-player-offline'],subject_id:'3'.repeat(32),deployment_id:'d'.repeat(64)};
let revision=0;
const authority = (ms=30000) => ({release_id:program.release_id,subject_id:context.subject_id,deployment_id:context.deployment_id,
  revision:++revision,grants:[],expires_at_mono_ms:performance.now()+ms});
const lines=readline.createInterface({input:process.stdin,crlfDelay:Infinity});
const input=lines[Symbol.asyncIterator]();
const children=[],owners=[],recoveries=[],cleanups=[];
const spawn=childProcess.spawn;
childProcess.spawn=function(...args) {
  const child=Reflect.apply(spawn,this,args);
  const item={child,image:args[0],closed:false};
  item.finished=new Promise(resolve=>child.once('close',(code,signal)=>{item.closed=true;item.code=code;item.signal=signal;resolve();}));
  children.push(item); return child;
};
async function deadline(promise,ms=18000) {
  let timer;
  try {return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Owned fixture deadline')),ms);})]);}
  finally {clearTimeout(timer);}
}
function emit(event,details={}) {process.stdout.write(JSON.stringify({event,...details})+'\n');}
async function advance() {const next=await deadline(input.next(),10000);assert.equal(next.done,false);assert.equal(next.value,'continue');}
async function action(owner,value) {const ticket=await owner.prepare(value,authority());await owner.commit(ticket,authority());}
async function ordinaryFree() {
  phase='ordinary-profile-reacquire';
  const executable=path.join(directory,'tweakloom-profile-custodian.exe');
  const settings=custody.createProfileCustody({executable,sha256:digest(await fs.readFile(executable))});
  const lease=await deadline(custody.acquireProfileCustody(settings,profile,{purpose:'mutation'}));await lease.release();
  for(const child of children) {await deadline(child.finished);assert.equal(child.closed,true);}
  emit('ordinary-free');
}
async function excludedProfile() {
  const executable=path.join(directory,'tweakloom-profile-custodian.exe');
  const settings=custody.createProfileCustody({executable,sha256:digest(await fs.readFile(executable))});
  await assert.rejects(custody.acquireProfileCustody(settings,profile,{purpose:'mutation'}),error=>error.code==='profile_unresolved');
}
async function journalSnapshot() {
  const result={};
  for(const name of ['runtime-custody.journal-header','runtime-custody.checkpoint-0','runtime-custody.checkpoint-1']) {
    try {result[name]=digest(await fs.readFile(path.join(profile,name)));}
    catch(error) {if(error.code!=='ENOENT')throw error;}
  }
  assert(Object.hasOwn(result,'runtime-custody.journal-header'));return result;
}
function signedPackage() {
  const metadata=`schema_version = 1\n[trainer]\nid = "fixture-main"\ngame_id = "fixture-rain-world"\nversion = "1.2.3"\nruntime = "lua"\nentrypoint = "src/main.lua"\n[compatibility]\nplatform = "steam"\nsupported_builds = ["fixture-build-42"]\n[execution]\nabi = "tweakloom-lua54-v1"\ncontrols = "controls.json"\n`;
  const entries=[{name:'controls.json',data:Buffer.from(JSON.stringify(program.document))},
    {name:'manifest.toml',data:Buffer.from(metadata)},{name:'src/main.lua',data:Buffer.from(source)}];
  const fingerprint=createHash('sha256');
  for(const entry of entries) {
    const length=Buffer.alloc(8);length.writeBigUInt64BE(BigInt(entry.data.length));
    fingerprint.update(Buffer.from(entry.name));fingerprint.update(Buffer.from([0]));fingerprint.update(length);fingerprint.update(entry.data);fingerprint.update(Buffer.from([0]));
  }
  const archive=require('../../../launcher/tests/fixtures/zip.cjs').makeZip(entries);
  // These signed assertions describe an authored fixture, never real QA/publication.
  const document={manifest_schema_version:2,
    source_revision:{schema_version:1,git_commit:'a'.repeat(40),git_object_format:'sha1',workspace_path:'Labs/Fictional',inputs_sha256:'b'.repeat(64)},
    build_environment:{python:'3.15.0',implementation:'cpython',platform:'win32',trainerctl:'0.1.0',cryptography:'fixture',zlib:'fixture'},
    release_id:program.release_id,game_id:'fixture-rain-world',trainer_id:'fixture-main',trainer_version:'1.2.3',game_build:'fixture-build-42',
    source_fingerprint:fingerprint.digest('hex'),test_fingerprint:'c'.repeat(64),policy_revision:'d'.repeat(64),archive_sha256:digest(archive),
    qa_id:'1'.repeat(32),qa_evidence_sha256:'e'.repeat(64),test_run_id:'2'.repeat(32),permitted_modes:['single-player-offline'],
    changelog:'Authored fictional local fixture; no provider, game, QA or release approval.',created_utc:'2026-11-20T12:34:56Z',signature_algorithm:'Ed25519'};
  const pair=generateKeyPairSync('ed25519');
  const raw=pair.publicKey.export({type:'spki',format:'der'}).subarray(-32),signer=digest(raw);
  const manifest=Buffer.from(JSON.stringify(document)),signature=sign(null,manifest,pair.privateKey);
  const selected={game_id:document.game_id,title:'Fictional admission',summary:'Owned local test',genre:'Adventure',release_id:release,
    trainer_id:document.trainer_id,trainer_version:document.trainer_version,game_build:document.game_build,
    permitted_modes:document.permitted_modes,archive_sha256:document.archive_sha256,manifest_sha256:digest(manifest),archive_bytes:archive.length,channel:'stable',revision:7};
  const settings=require('../../../launcher/desktop/downloads.cjs').downloadSettings({
    TWEAKLOOM_PUBLISHER_KEYS:JSON.stringify({[signer]:raw.toString('base64')}),
    TWEAKLOOM_DOWNLOAD_BASE:'https://storage.example.invalid/fixture-bucket'},true);
  const grant=()=>({release_id:release,game_id:selected.game_id,channel:'stable',revision:7,archive_sha256:selected.archive_sha256,
    manifest_sha256:selected.manifest_sha256,archive_bytes:archive.length,manifest_base64:manifest.toString('base64'),
    signature_base64:signature.toString('base64'),signer_sha256:signer,url:'https://storage.example.invalid/fixture-bucket/unused-local-fixture',expires_in:60});
  return {archive,entries,document,manifest,signature,signer,selected,settings,grant};
}
async function signedAdmission(config) {
  phase='signed-installation';
  const fixture=signedPackage();
  const trusted={...require('../../../launcher/desktop/download-trust.cjs').verifyGrant(fixture.grant(),fixture.selected,fixture.settings.keys),signer_sha256:fixture.signer};
  const bundle=await require('../../../launcher/desktop/bundle.cjs').verifyBundleArchive(fixture.archive,trusted.document,{includeEntries:true});
  const executable=path.join(directory,'tweakloom-profile-custodian.exe');
  const capability=custody.createProfileCustody({executable,sha256:digest(await fs.readFile(executable))});
  const store=require('../../../launcher/desktop/install-store.cjs').createInstallStore(profile,{custody:capability});
  await (await store.prepare(fixture.selected,{archive:fixture.archive,trusted,entries:bundle.entries})).commit();
  const https=require('node:https'),tls=require('node:tls');
  const certificate=await fs.readFile(path.join(__dirname,'../../../launcher/tests/fixtures/localhost-test.crt'));
  const key=await fs.readFile(path.join(__dirname,'../../../launcher/tests/fixtures/localhost-test-key.txt'));
  const authorities=tls.getCACertificates('default');tls.setDefaultCACertificates([...authorities,certificate.toString()]);
  cleanups.push(async()=>tls.setDefaultCACertificates(authorities));
  let downloads=0,runtimes=0;const failures=[];
  const token='fictional-owned-peer-admission-token',subject='33333333-3333-4333-8333-333333333333',providerSession='44444444-4444-4444-8444-444444444444';
  const server=https.createServer({cert:certificate,key},async(request,response)=>{
    try {
      assert.equal(request.headers.authorization,'Bearer '+token);assert.equal(request.headers.cookie,undefined);
      const chunks=[];let length=0;
      for await(const chunk of request) {length+=chunk.length;assert(length<=4096);chunks.push(chunk);}
      const body=length?JSON.parse(Buffer.concat(chunks)):undefined;response.setHeader('Content-Type','application/json');response.setHeader('Cache-Control','no-store');
      if(request.method==='GET'&&request.url==='/v1/me') {
        response.end(JSON.stringify({data:{subject,plan_id:'free',benefits:[],membership_expires_at:null}}));
      } else if(request.method==='POST'&&request.url===`/v1/releases/${release}/download`) {
        assert.deepEqual(body,{channel:'stable',revision:7});downloads++;response.end(JSON.stringify({data:fixture.grant()}));
      } else if(request.method==='POST'&&request.url===`/v1/releases/${release}/runtime`) {
        assert.equal(body.game_id,'fixture-rain-world');assert.equal(body.game_build,'fixture-build-42');assert.equal(body.deployment_id,'d'.repeat(64));
        assert.equal(body.archive_sha256,fixture.selected.archive_sha256);assert.equal(body.manifest_sha256,fixture.selected.manifest_sha256);
        assert.equal(body.channel_revision,7);assert.equal(body.channel,'stable');assert.equal(body.mode,'single-player-offline');
        assert.match(body.nonce,/^[0-9a-f]{64}$/);assert(Number.isSafeInteger(body.request_seq)&&body.request_seq>runtimes);runtimes=body.request_seq;
        response.end(JSON.stringify({data:{...body,release_id:release,subject,session_id:providerSession,grants:[],valid_for_ms:30000}}));
      } else throw Error('Unexpected local authority request');
    } catch(error) {failures.push(error);response.writeHead(500);response.end('{"error":{"code":"internal_error"}}');}
  });
  server.on('tlsClientError',()=>{});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  cleanups.push(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));assert.deepEqual(failures,[]);});
  const origin=`https://127.0.0.1:${server.address().port}`;
  const protocol=require('../../../launcher/desktop/auth-protocol.cjs').createAuthProtocol({issuer:origin+'/auth/v1',publicKey:'sb_publishable_owned_peer_fixture',provider:'github',apiOrigin:origin});
  let stored={accessToken:token,refreshToken:'fictional-owned-peer-refresh-token',expiresAt:Math.floor(Date.now()/1000)+3600};
  const account=require('../../../launcher/desktop/auth-session.cjs').createAccountSession({configured:true,protocol,
    vault:{available:()=>true,load:async()=>stored,save:async value=>{stored=value;},clear:async()=>{stored=null;}}});
  cleanups.push(async()=>account.dispose());
  const nativeAuthority=require('../../../launcher/desktop/runtime-authority.cjs');
  const authority=await nativeAuthority.createRuntimeAuthority({account,release:fixture.selected,mode:'single-player-offline',deploymentId:'d'.repeat(64)});
  assert.equal(nativeAuthority.isRuntimeAuthorityForAccount(authority,account),true);cleanups.push(async()=>authority.dispose());
  const admission=require('../../../launcher/desktop/trainer-admission.cjs').createTrainerAdmission({settings:fixture.settings,account,
    catalog:{getCatalog:async()=>({status:'ready',items:[fixture.selected]})},directory:profile,installationStore:store,runtime:{owner:config,authority}});
  cleanups.push(async()=>{const result=await admission.drain();assert.equal(result.status,'closed');});
  phase='signed-native-admission';const session=await deadline(admission.open('fixture-rain-world',release));
  cleanups.push(async()=>session.close());await session.start();for(const control of controls)await session.set(control,true);
  assert.equal(downloads,2);assert(runtimes>=5);emit('applied');await advance();
  phase='signed-native-stop';await deadline(session.close());assert.deepEqual(await deadline(session.finished),{status:'closed'});
  emit('closed');await advance();await ordinaryFree();
}
let phase='configuration';
async function run() {
  const executable=path.join(directory,'tweakloom-rain-world-runtime-fixture.exe');
  const config=runtime.createRuntimeOwner({executable,sha256:digest(await fs.readFile(executable)),
    workerSha256:digest(await fs.readFile(path.join(directory,'tweakloom-trainer-host.exe')))});
  if(scenario==='signed-admission') {await signedAdmission(config);return;}
  phase='acquire';
  const owner=await deadline(runtime.acquireRuntimeOwner(config,profile,release)); owners.push(owner);
  phase='activate'; await owner.activate(program,context,authority());
  await action(owner,{kind:'start'});
  for(const control_id of controls) {
    if(scenario==='apply-loss' && control_id==='unlimited-lung') {
      emit('before-apply-loss'); await advance();
      await assert.rejects(action(owner,{kind:'set',control_id,value:true}),error=>error.code==='target_unavailable');
    } else await action(owner,{kind:'set',control_id,value:true});
  }
  emit(scenario==='apply-loss'?'apply-ack-lost':'applied'); await advance();
  if(scenario==='lifecycle') {
    phase='idle-renewal';
    for(let index=0;index<7;index++) {
      await owner.renew(authority(3000));
      await new Promise(resolve=>setTimeout(resolve,950));
    }
    emit('renewed'); await advance();
    phase='close'; await deadline(owner.close());
    assert.deepEqual(await deadline(owner.finished),{status:'closed'});
    emit('closed'); await advance();
  } else {
    phase='kill-original-owner';
    const original=children.filter(child=>child.image===executable);
    assert.equal(original.length,1); assert.equal(original[0].closed,false);
    assert.equal(original[0].child.kill('SIGKILL'),true);
    await deadline(original[0].finished,10000);
    assert.equal(runtime.isRuntimeOwnerRetired(owner),true);
    assert.deepEqual(await deadline(owner.finished),{status:'cleanup-unconfirmed'});
    emit('owner-retired'); await advance();
    phase='recovery';
    const config=recovery.createRuntimeRecovery({executable,sha256:digest(await fs.readFile(executable))});
    if(scenario==='damaged-journal') {
      const header=path.join(profile,'runtime-custody.journal-header'),original=await fs.readFile(header),damaged=Buffer.from(original);
      assert(damaged.length>32);damaged[damaged.length-1]^=1;await fs.writeFile(header,damaged,{flag:'r+'});
      const before=await journalSnapshot();
      await assert.rejects(deadline(recovery.acquireRuntimeRecovery(config,profile)),error=>error.code==='profile_unavailable');
      assert.deepEqual(await journalSnapshot(),before);await excludedProfile();emit('damaged-journal-retained');await advance();
      assert((await fs.readFile(header)).equals(damaged));await fs.writeFile(header,original,{flag:'r+'});
    }
    let reservation=await deadline(recovery.acquireRuntimeRecovery(config,profile)); recoveries.push(reservation);
    assert.equal(reservation.kind,'journal');
    if(scenario==='wrong-program') {
      const before=await journalSnapshot(),wrong=structuredClone(program);wrong.document.controls[0].label='Wrong original metadata';
      await assert.rejects(deadline(reservation.attach(wrong)),error=>error.code==='invalid_program');
      assert.deepEqual(await deadline(reservation.abandon()),{status:'cleanup-unconfirmed'});
      assert.equal(recovery.isRuntimeRecoveryRetired(reservation),true);assert.deepEqual(await journalSnapshot(),before);
      await excludedProfile();emit('wrong-program-retained');await advance();
      reservation=await deadline(recovery.acquireRuntimeRecovery(config,profile));recoveries.push(reservation);assert.equal(reservation.kind,'journal');
    }
    await deadline(reservation.attach(program)); emit('recovery-attached'); await advance();
    if(scenario==='foreign-generation') {
      phase='foreign-generation-cleanup';
      const before=revision;
      await assert.rejects(deadline(reservation.close()),error=>error.code==='runtime_cleanup_incomplete');
      await assert.rejects(deadline(reservation.retryCleanup()),error=>error.code==='runtime_cleanup_incomplete');
      assert.equal(revision,before);assert.equal(recovery.isRuntimeRecoveryRetired(reservation),false);
      assert.deepEqual(await deadline(reservation.abandon()),{status:'cleanup-unconfirmed'});
      assert.equal(recovery.isRuntimeRecoveryRetired(reservation),true);
      assert.deepEqual(await deadline(reservation.finished),{status:'cleanup-unconfirmed'});
      await excludedProfile();emit('foreign-generation-retained');await advance();
      for(const child of children) {await deadline(child.finished);assert.equal(child.closed,true);}
      emit('ordinary-unresolved');return;
    }
    if(scenario.startsWith('recovery-')) {
      phase='interrupted-recovery-close';
      const interrupted=reservation;
      const closing=reservation.close().then(()=>({success:true}),error=>({success:false,code:error.code}));
      emit('recovery-closing'); await advance();
      const records=children.filter(child=>child.image===executable);
      assert.equal(records.length,2);assert.equal(records[1].closed,false);
      assert.equal(records[1].child.kill('SIGKILL'),true);await deadline(records[1].finished,10000);
      const result=await deadline(closing);assert.equal(result.success,false);
      assert(['runtime_cleanup_unconfirmed','runtime_cleanup_incomplete'].includes(result.code));
      assert.deepEqual(await deadline(interrupted.finished),{status:'cleanup-unconfirmed'});
      assert.equal(recovery.isRuntimeRecoveryRetired(interrupted),true);
      emit('recovery-owner-retired');await advance();
      phase='successor-recovery';
      reservation=await deadline(recovery.acquireRuntimeRecovery(config,profile));recoveries.push(reservation);
      assert.equal(reservation.kind,'journal');await deadline(reservation.attach(program));
      emit('recovery-reattached');await advance();
      assert.deepEqual(await interrupted.finished,{status:'cleanup-unconfirmed'});
    }
    const before=revision;
    assert.deepEqual(await deadline(reservation.close()),{status:'closed',cleanup_kind:'released'});
    assert.equal(revision,before);
    assert.deepEqual(await deadline(reservation.finished),{status:'closed',cleanup_kind:'released'});
    emit('recovery-closed'); await advance();
    const scan=await deadline(recovery.acquireRuntimeRecovery(config,profile)); recoveries.push(scan);
    assert.equal(scan.kind,'no-record');assert.deepEqual(await deadline(scan.finished),{status:'no-record'});
  }
  await ordinaryFree();
}
void(async()=>{
  let okay=false;
  try {await run();okay=true;} catch(error) {emit('failed',{phase,code:typeof error.code==='string'?error.code:'fixture-failure'});}
  finally {
    for(const cleanup of cleanups.reverse()) await deadline(cleanup()).catch(()=>{okay=false;});
    for(const owner of owners) if(!runtime.isRuntimeOwnerRetired(owner)) await deadline(owner.close()).catch(()=>{okay=false;});
    for(const reservation of recoveries) if(!recovery.isRuntimeRecoveryRetired(reservation)) await deadline(reservation.abandon()).catch(()=>{okay=false;});
    for(const child of children) if(!child.closed) {okay=false;child.child.kill('SIGKILL');await deadline(child.finished,5000).catch(()=>{});}
    lines.close();childProcess.spawn=spawn;process.exitCode=okay?0:1;
  }
})();
