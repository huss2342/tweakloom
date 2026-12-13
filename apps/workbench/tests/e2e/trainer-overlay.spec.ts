import { test, expect } from '@playwright/test';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Actual overlay assets in Chromium; authored bridge only, no native/game effects.
test.use({ launchOptions: { args: ['--mute-audio'] } });
test.beforeEach(async ({page}) => {
  await page.addInitScript(() => {
    (window as any).repeatRequests=[];
    (window as any).tweakloomOverlay={close(){},onData(callback:any){(window as any).emitOverlay=callback;},
      async setAutoRepeat(request:any){(window as any).repeatRequests.push(request);
        if((window as any).repeatFails)throw new Error('fictional save failure');return {seconds:request.seconds};},
      async setValue(request:any){(window as any).request=request;return new Promise((resolve,reject)=>{(window as any).settle={resolve,reject};});}};
  });
  await page.goto(pathToFileURL(path.resolve('shell/overlay.html')).href);
});
const emit=async(page:any,value:number|null,canSet=true,status='accepted')=>page.evaluate(({value,canSet,status}:any)=>{
  (window as any).emitOverlay({title:'Fictional game',trainerStatus:'Engine-reported',controls:[
    {id:'ref:1:health',name:'Health',type:'toggle',shortcut:'Num1',value,canSet,status}]});
},{value,canSet,status});

test('nonbinary reported values remain unknown and failed request can be retried',async({page})=>{
  await emit(page,2);
  const control=page.getByRole('checkbox',{name:'Health · Outcome unknown'});
  await expect(control).toHaveAttribute('aria-checked','mixed');
  await control.click();await expect(control).toBeDisabled();
  await page.evaluate(()=>(window as any).settle.reject(new Error('fictional rejection')));
  await expect(control).toBeEnabled();await expect(control).toHaveText('Outcome unknown');
  await control.click();await expect(control).toBeDisabled();
  await emit(page,1);
  await expect(page.getByRole('checkbox',{name:'Health · On'})).toHaveAttribute('aria-checked','true');
});
test('late rejection cannot reenable a newer disconnected overlay control',async({page})=>{
  await emit(page,0);await page.getByRole('checkbox',{name:'Health · Off'}).click();
  await emit(page,null,false,'unknown');
  await page.evaluate(()=>(window as any).settle.reject(new Error('late fictional rejection')));
  await expect(page.getByRole('checkbox',{name:'Health · Outcome unknown'})).toBeDisabled();
  await expect(page.getByRole('checkbox')).toHaveAttribute('aria-checked','mixed');
});
test('numeric overlay observations display values instead of binary On or Off',async({page})=>{
  for(const value of [1,2.5,null]){
    await page.evaluate(value=>(window as any).emitOverlay({title:'Fictional game',trainerStatus:'Engine-reported',controls:[
      {id:'ref:1:speed',name:'Speed',type:'slider',shortcut:'',value,canSet:false,status:value===null?'unknown':'accepted'}]}),value);
    const control=page.getByRole('button',{name:'Speed · '+(value===null?'Outcome unknown':String(value)),exact:true});
    await expect(control).toBeDisabled();await expect(control).toHaveText(value===null?'Outcome unknown':String(value));
  }
});
test('one-shot controls offer auto-repeat with running, waiting and paused states',async({page})=>{
  const show=(autoRepeat:any,extra:any[]=[])=>page.evaluate(({autoRepeat,extra}:any)=>(window as any).emitOverlay({
    title:'Fictional game',trainerStatus:'Trainer connected',controls:[
      {id:'ref:1:add-hp',name:'Add 1K HP',type:'button',shortcut:'F3',value:null,canSet:true,status:'accepted',autoRepeat},
      ...extra]}),{autoRepeat,extra});
  await show({seconds:1,state:'running',lastOutcome:'accepted'},
    [{id:'ref:1:god',name:'God Mode',type:'toggle',shortcut:'F1',value:null,canSet:false,status:'unknown',autoRepeat:null}]);
  const select=page.getByRole('combobox',{name:'Auto-repeat Add 1K HP'});
  await expect(select).toHaveValue('1');
  await expect(page.locator('[data-control-id="ref:1:add-hp"] .repeat-state')).toHaveText('Auto · 1s');
  await expect(page.locator('[data-control-id="ref:1:add-hp"] .repeat-state')).toHaveAttribute('title','Last run accepted');
  await expect(page.locator('[data-control-id="ref:1:god"] select')).toHaveCount(0);
  await select.selectOption('5');
  await expect(select).toBeDisabled();
  expect(await page.evaluate(()=>(window as any).repeatRequests)).toEqual([{controlId:'ref:1:add-hp',seconds:5}]);
  await show({seconds:5,state:'waiting',lastOutcome:null});
  await expect(page.locator('.repeat-state')).toHaveText('Auto · waits for trainer');
  await expect(page.getByRole('combobox',{name:'Auto-repeat Add 1K HP'})).toBeEnabled();
  await show({seconds:5,state:'paused',lastOutcome:'rejected'});
  await expect(page.locator('.repeat-state')).toHaveText('Paused after repeated rejections');
  await page.getByRole('button',{name:'Resume auto-repeat Add 1K HP'}).click();
  expect(await page.evaluate(()=>(window as any).repeatRequests.at(-1))).toEqual({controlId:'ref:1:add-hp',seconds:5});
  // A focused interval menu survives per-run updates; rows refresh once it loses focus.
  await show({seconds:5,state:'running',lastOutcome:'accepted'});
  const menu=page.getByRole('combobox',{name:'Auto-repeat Add 1K HP'});
  await menu.focus();
  await page.evaluate(()=>{(window as any).focusedMenu=document.activeElement;});
  await page.evaluate(()=>(window as any).emitOverlay({title:'Fictional game',trainerStatus:'Trainer connected',controls:[
    {id:'ref:1:add-hp',name:'Add 1K HP',type:'button',shortcut:'F3',value:null,canSet:true,status:'rejected',
      autoRepeat:{seconds:5,state:'running',lastOutcome:'rejected'}}]}));
  expect(await page.evaluate(()=>(window as any).focusedMenu===document.activeElement
    && (window as any).focusedMenu.isConnected)).toBe(true);
  await expect(page.locator('.repeat-state')).toHaveAttribute('title','Last run accepted');
  await page.locator('#overlay-title').click();
  await expect(page.locator('.repeat-state')).toHaveAttribute('title','Last run rejected');
  await show({seconds:null,state:'off',lastOutcome:null});
  await page.evaluate(()=>{(window as any).repeatFails=true;});
  await page.getByRole('combobox',{name:'Auto-repeat Add 1K HP'}).selectOption('2');
  await expect(page.locator('#trainer-status')).toHaveText('Auto-repeat could not be saved. Check Tweakloom.');
  await expect(page.getByRole('combobox',{name:'Auto-repeat Add 1K HP'})).toHaveValue('');
  await expect(page.getByRole('combobox',{name:'Auto-repeat Add 1K HP'})).toBeEnabled();
});
