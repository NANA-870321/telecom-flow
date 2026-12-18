// Fixture-only check: requisition allocations can point at an off-ledger construction site.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL for write-enabled test');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/external-allocations');
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'6aaf0603-2bc4-408e-81f5-6051ed85b7b3';
const report={status:'running',started_at:new Date().toISOString(),url:BASE,checks:[],browser_writes:[],external_requests:[],errors:[]};
let ws,session,target,next=0,boot;
const calls=new Map(),inFlight=new Set(),owned=new Set();
const key=s=>typeof s==='string'?path.win32.normalize(s).toLowerCase():'';
function check(ok,label,detail){if(!ok)throw Error('CHECK FAILED '+label+(detail===undefined?'':' '+JSON.stringify(detail)));report.checks.push(label);console.log('PASS '+label);}
async function api(route,method='GET',body){
  if(!['GET','HEAD'].includes(method)){
    const allowed=(method==='POST'&&['/api/materials/documents','/api/sites'].includes(route))||(['PATCH','DELETE'].includes(method)&&owned.has(route.split('/').pop()));
    if(!allowed)throw Error('Forbidden fixture write '+method+' '+route);
  }
  const response=await fetch(BASE+route,{method,redirect:'error',cache:'no-store',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/json',...(boot?.token?{'X-Local-Token':boot.token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const text=await response.text();let data=null;try{data=JSON.parse(text);}catch(_){}
  if(!response.ok)throw Object.assign(Error('API '+method+' '+route+' '+response.status+' '+text),{status:response.status});
  return data;
}
function validateBoot(b){if(key(b.meta?.db_path)!==key(EXPECTED_DB)||b.meta.schema_version!==5)throw Error('Exact fixture database/schema5 guard failed');}
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,timer=setTimeout(()=>{calls.delete(id);reject(Error('CDP timeout '+method));},18000);calls.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
async function ev(expression){const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value;}
async function wait(fn,label,timeout=20000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);}
async function intercept(params){const {requestId,request}=params;const url=request.url;try{if(/^https?:/.test(url)&&new URL(url).origin!==BASE){report.external_requests.push({method:request.method,url});await send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});return;}if(!['GET','HEAD'].includes(request.method))report.browser_writes.push({method:request.method,url});await send('Fetch.continueRequest',{requestId});}catch(error){report.errors.push(String(error));await send('Fetch.failRequest',{requestId,errorReason:'Failed'}).catch(()=>{});}}
const click=s=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)throw new Error('Missing '+${JSON.stringify(s)});e.click();})()`);
try{
  await fs.mkdir(OUT,{recursive:true});
  boot=await api('/api/bootstrap');validateBoot(boot);
  const siteCountBefore=boot.sites.length;
  const stamp=Date.now().toString().slice(-6);
  const number=`EXT-${stamp}`;
  const externalName=`外部施工-西王站-${stamp}`;
  const {document}=await api('/api/materials/documents','POST',{id:crypto.randomUUID(),number,channel:'paper',mode:'physical',status:'draft',date:'',person:'外部测试',project_id:null,formal_confirmed:false,notes:'台账外站点记录测试',lines:[{id:crypto.randomUUID(),material_name:'光缆',spec:'G.652D|GYTS|24芯',unit:'KM',quantity:'2',actual_quantity:null,allocations:[{id:crypto.randomUUID(),site_id:null,quantity:'2',external_site_name:externalName,external_site_team:'施工二队',external_site_project:'转交施工项目X',external_site_code:'EXT-01',external_site_note:'已转交'}]}]});
  owned.add(document.id);
  check(document.lines[0].allocations[0].external_site_name===externalName,'API stores the off-ledger site name');
  const afterCreate=await api('/api/bootstrap');
  check(afterCreate.sites.length===siteCountBefore,'creating an external allocation does not add a site to the ledger');
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=materials]')"),'shell');
  await click('button[data-view=materials]');await wait(()=>ev("document.querySelectorAll('tbody[data-material-document]').length>0"),'ledger');
  await ev(`(()=>{const i=document.querySelector('#material-search');i.value=${JSON.stringify(number)};i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait(()=>ev(`!!document.querySelector('tbody[data-material-document="${document.id}"]')`),'document row');
  const rowText=await ev(`document.querySelector('tbody[data-material-document="${document.id}"]').textContent`);
  check(rowText.includes('台账外')&&rowText.includes(externalName),'material ledger shows the off-ledger site with a 台账外 tag');
  check(rowText.includes('施工二队')&&rowText.includes('转交施工项目X'),'ledger shows the receiving team and project');
  check(await ev(`document.querySelectorAll('[data-testid=material-external-site]').length>0`),'external site cell is addressable for tests');
  await ev(`document.querySelector('tbody[data-material-document="${document.id}"] .record-name').click()`);
  await wait(()=>ev("document.querySelector('#material-drawer').open"),'drawer');
  check(await ev(`document.querySelector('[data-allocation-field="external_site_name"]')?.value===${JSON.stringify(externalName)}`),'drawer shows the external site name');
  check(await ev(`!document.querySelector('.material-allocation.is-external .material-external-fields').hidden`),'external field group is visible for an external allocation');
  await ev(`(()=>{const i=document.querySelector('[data-allocation-field="external_site_team"]');i.value='施工三队(已接手)';i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  let savedTeam='';
  for(let i=0;i<60;i++){const cur=await api('/api/materials/documents/'+document.id);savedTeam=cur.document.lines[0].allocations[0].external_site_team||'';if(savedTeam==='施工三队(已接手)')break;await new Promise(r=>setTimeout(r,150));}
  check(savedTeam==='施工三队(已接手)','edited team persists to the database',savedTeam);
  await ev("document.querySelector('[data-testid=material-add-external-allocation]').click()");
  await wait(()=>ev("document.querySelectorAll('[data-allocation-id]').length===2"),'external allocation row added');
  check(await ev("(()=>{const rows=[...document.querySelectorAll('[data-allocation-id]')];const r=rows[rows.length-1];return r.classList.contains('is-external')&&!r.querySelector('.material-external-fields').hidden;})()"),'the unified button creates an editable off-ledger row');
  await ev("(()=>{const rows=[...document.querySelectorAll('[data-allocation-id]')];const r=rows[rows.length-1];const n=r.querySelector('[data-allocation-field=external_site_name]');n.value='外部施工-按钮';n.dispatchEvent(new Event('input',{bubbles:true}));})()");
  let buttonName='';
  for(let i=0;i<60;i++){const cur=await api('/api/materials/documents/'+document.id);buttonName=(cur.document.lines[0].allocations[1]||{}).external_site_name||'';if(buttonName==='外部施工-按钮')break;await new Promise(r=>setTimeout(r,150));}
  check(buttonName==='外部施工-按钮','off-ledger row from the button persists',buttonName);
  await ev("document.querySelector('[data-material-action=add-allocation]').click()");
  await wait(()=>ev("document.querySelectorAll('[data-allocation-id]').length===3"),'third allocation added');
  await ev("(()=>{const rows=[...document.querySelectorAll('[data-allocation-id]')];rows[rows.length-1].querySelector('[data-material-action=pick-site]').click();})()");
  await wait(()=>ev("!document.querySelector('#material-site-picker').hidden"),'picker for the third allocation');
  await ev("document.querySelector('#material-site-options [data-site-id=\"__external__\"]').click()");
  await new Promise(r=>setTimeout(r,300));
  check(await ev("(()=>{const rows=[...document.querySelectorAll('[data-allocation-id]')];const r=rows[rows.length-1];return r.classList.contains('is-external')&&!r.querySelector('.material-external-fields').hidden;})()"),'choosing the picker option opens the off-ledger fields');
  await ev("(()=>{const rows=[...document.querySelectorAll('[data-allocation-id]')];const r=rows[rows.length-1];const n=r.querySelector('[data-allocation-field=external_site_name]');n.value='外部施工-新站';n.dispatchEvent(new Event('input',{bubbles:true}));})()");
  let secondName='';
  for(let i=0;i<60;i++){const cur=await api('/api/materials/documents/'+document.id);secondName=(cur.document.lines[0].allocations[2]||{}).external_site_name||'';if(secondName==='外部施工-新站')break;await new Promise(r=>setTimeout(r,150));}
  check(secondName==='外部施工-新站','second off-ledger allocation persists from the picker flow',secondName);
  await ev("document.querySelector('#material-drawer').close()");
  await ev(`(()=>{const i=document.querySelector('#material-search');i.value='施工三队';i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait(()=>ev(`!!document.querySelector('tbody[data-material-document="${document.id}"]')`),'keyword search finds the external team');
  check(true,'external team keyword finds the requisition');
  check(report.external_requests.length===0,'zero external requests');
  check(report.errors.length===0,'no uncaught JavaScript exceptions');
  await api('/api/materials/documents/'+document.id,'DELETE');
  const afterDelete=await api('/api/bootstrap');
  check(afterDelete.sites.length===siteCountBefore&&!(await api('/api/materials/documents/'+document.id).catch(()=>null)),'cleanup leaves no site or document behind');
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;
}catch(error){
  report.status='failed';report.verified_at=new Date().toISOString();report.failure=String(error.stack||error);throw error;
}finally{
  await fs.mkdir(OUT,{recursive:true});await fs.writeFile(path.join(OUT,'ui.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,verified_at:report.verified_at,checks:report.checks.length,browser_writes:report.browser_writes.length,external:report.external_requests.length,errors:report.errors.length},null,2));
  if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});await Promise.all([...inFlight]);if(ws)ws.close();
}
