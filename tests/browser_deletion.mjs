// Fixture-only verification for single and bulk deletion on the site ledger and material page.
// Creates its own sites/documents; never touches the 392 sourced records.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL for write-enabled deletion test');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUTPUT=path.join(ROOT,'test-artifacts/deletion');
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'6aaf0603-2bc4-408e-81f5-6051ed85b7b3';
const prefix='DELETE-'+Date.now()+'-';
const report={status:'running',started_at:new Date().toISOString(),url:BASE,created:{sites:[],documents:[]},checks:[],browser_writes:[],blocked_writes:[],external_requests:[],errors:[]};
let ws,session,target,next=0,boot;
const calls=new Map(),inFlight=new Set(),owned=new Set();
const key=s=>typeof s==='string'?path.win32.normalize(s).toLowerCase():'';
function check(ok,label,detail){if(!ok)throw Error('CHECK FAILED '+label+(detail===undefined?'':' '+JSON.stringify(detail)));report.checks.push(label);console.log('PASS '+label);}
async function api(route,method='GET',body){
  if(!['GET','HEAD'].includes(method)){
    const allowed=(method==='POST'&&['/api/sites','/api/materials/documents'].includes(route))||(method==='DELETE'&&owned.has(route.split('/').pop()))||(method==='POST'&&['/api/sites/delete-batch','/api/materials/documents/delete-batch'].includes(route))||(method==='PATCH'&&owned.has(route.split('/').pop()));
    if(!allowed)throw Error('Forbidden fixture write '+method+' '+route);
  }
  const response=await fetch(BASE+route,{method,redirect:'error',cache:'no-store',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/json',...(boot?.token?{'X-Local-Token':boot.token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const text=await response.text();let data=null;try{data=JSON.parse(text);}catch(_){}
  if(!response.ok)throw Object.assign(Error('API '+method+' '+route+' '+response.status+' '+text),{status:response.status});
  return data;
}
function validateBoot(b){if(key(b.meta?.db_path)!==key(EXPECTED_DB)||b.meta.schema_version!==5)throw Error('Exact fixture database/schema5 guard failed '+JSON.stringify(b.meta));}
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,timer=setTimeout(()=>{calls.delete(id);reject(Error('CDP timeout '+method));},18000);calls.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
async function ev(expression){const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value;}
async function wait(fn,label,timeout=20000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,80));}throw Error('Timeout '+label);}
async function intercept(params){
  const {requestId,request}=params;const url=request.url;
  try{
    if(/^https?:/.test(url)&&new URL(url).origin!==BASE){report.external_requests.push({method:request.method,url});await send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});return;}
    if(['GET','HEAD','POST','PATCH','DELETE'].includes(request.method)){if(!['GET','HEAD'].includes(request.method))report.browser_writes.push({method:request.method,url});await send('Fetch.continueRequest',{requestId});return;}
    report.blocked_writes.push({method:request.method,url});await send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});
  }catch(error){report.errors.push('intercept '+String(error));await send('Fetch.failRequest',{requestId,errorReason:'Failed'}).catch(()=>{});}
}
const click=s=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)throw new Error('Missing '+${JSON.stringify(s)});e.click();})()`);
const type=(s,v)=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(s)});e.value=${JSON.stringify(v)};e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
const siteExists=async id=>{try{await api('/api/sites/'+id);return true;}catch(_){return false;}};
const docExists=async id=>{try{const d=await api('/api/materials/documents/'+id);return !!d.document;}catch(_){return false;}};
async function navigate(view){await click(`button[data-view=${view}]`);await new Promise(r=>setTimeout(r,300));}
try{
  await fs.mkdir(OUTPUT,{recursive:true});
  boot=await api('/api/bootstrap');validateBoot(boot);
  const created=[];
  for(const suffix of ['单删站点','批删甲','批删乙','占用站点']){
    const {site}=await api('/api/sites','POST',{name:prefix+suffix,code:prefix+suffix,notes:'删除测试专用'});
    created.push(site);owned.add(site.id);report.created.sites.push(site.id);
  }
  const [singleSite,bulkA,bulkB,blockedSite]=created;
  // A material document that allocates the blocked site, so deletion must be refused.
  const docNumber=prefix+'占用单据';
  const {document:occupied}=await api('/api/materials/documents','POST',{id:crypto.randomUUID(),number:docNumber,channel:'paper',mode:'physical',status:'draft',date:'',person:'删除测试',project_id:null,formal_confirmed:false,notes:'删除阻塞测试',lines:[{id:crypto.randomUUID(),material_name:'光缆',spec:'G.652D|GYTS|24芯',unit:'KM',quantity:'1',actual_quantity:null,allocations:[{id:crypto.randomUUID(),site_id:blockedSite.id,quantity:'1'}]}]});
  owned.add(occupied.id);report.created.documents.push(occupied.id);
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');report.browser=version.Browser;report.browser_uuid=EXPECTED_BROWSER;
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Page.addScriptToEvaluateOnNewDocument',{source:"window.confirm=()=>true;try{window.__DELETE_UNDO_MS=800}catch(e){}"});
  await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("document.querySelectorAll('#navigation .nav-item').length===13"),'navigation');
  await wait(()=>ev("!!document.querySelector('.today-kpis')"),'today ready');
  // Single site deletion from the drawer.
  await navigate('ledger');
  await type('#keyword-filter',singleSite.name);
  await wait(()=>ev(`!!document.querySelector('tbody tr[data-site-row="${singleSite.id}"]')`),'single site row');
  await ev(`document.querySelector('tbody tr[data-site-row="${singleSite.id}"] .record-name').click()`);
  await wait(()=>ev("document.querySelector('#site-drawer').open"),'site drawer');
  check(await ev("!document.querySelector('#site-delete').hidden"),'site drawer shows the delete action');
  await click('#site-delete');
  await wait(()=>ev("!document.querySelector('#site-drawer').open"),'drawer closes after delete');
  await wait(async()=>!(await siteExists(singleSite.id)),'single site commit after undo window');
  check(!(await siteExists(singleSite.id)),'single site removed from the database');
  await type('#keyword-filter','');
  // Blocked deletion: the site is referenced by a material allocation.
  await type('#keyword-filter',blockedSite.name);
  await wait(()=>ev(`!!document.querySelector('tbody tr[data-site-row="${blockedSite.id}"]')`),'blocked site row');
  await ev(`document.querySelector('tbody tr[data-site-row="${blockedSite.id}"] .record-name').click()`);
  await wait(()=>ev("document.querySelector('#site-drawer').open"),'blocked drawer');
  await click('#site-delete');
  await wait(()=>ev("(document.querySelector('#toast')?.textContent||'').includes('物资分配')"),'blocked site shows a clear reason');
  check(await siteExists(blockedSite.id),'site referenced by a material allocation is not deleted');
  await wait(()=>ev("document.querySelector('#site-drawer').open"),'blocked delete keeps the drawer open');
  check(await ev("document.querySelector('#site-drawer').open"),'blocked delete keeps the drawer open');
  await click('#site-drawer [data-action=close-site]');
  await type('#keyword-filter',prefix);
  await wait(()=>ev('document.querySelectorAll("tbody tr[data-site-row]").length>=2'),'filtered rows for bulk mode');
  // Bulk site deletion via the selection mode.
  await click('[data-action=toggle-bulk-sites]');
  await wait(()=>ev("!!document.querySelector('[data-bulk-site]')"),'site bulk mode shows checkboxes');
  for(const site of [bulkA,bulkB]){
    await ev(`(()=>{const box=document.querySelector('[data-bulk-site="${site.id}"]');if(!box)throw new Error('missing bulk checkbox');box.click();})()`);
  }
  check(await ev("document.querySelector('#bulk-count').textContent.trim()==='2'"),'bulk selection counts two sites');
  await click('[data-action=delete-bulk-sites]');
  await wait(async()=>!(await siteExists(bulkA.id))&&!(await siteExists(bulkB.id)),'bulk commit after undo window');
  await wait(()=>ev("!document.querySelector('[data-action=delete-bulk-sites]')"),'bulk bar closes after deletion');
  check(!(await siteExists(bulkA.id))&&!(await siteExists(bulkB.id)),'both selected sites are deleted');
  // Material document single deletion from its drawer.
  await navigate('materials');
  await wait(()=>ev("!!document.querySelector('#material-search')&&document.querySelectorAll('tbody[data-material-document]').length>0"),'materials page');
  await type('#material-search',docNumber);
  await wait(()=>ev(`!!document.querySelector('tbody[data-material-document="${occupied.id}"] .record-name')`),'material doc row');
  await ev(`document.querySelector('tbody[data-material-document="${occupied.id}"] .record-name').click()`);
  await wait(()=>ev("document.querySelector('#material-drawer').open"),'material drawer');
  check(await ev("!document.querySelector('#material-delete').hidden"),'material drawer shows the delete action');
  await click('#material-delete');
  await wait(()=>ev("!document.querySelector('#material-drawer').open"),'material drawer closes');
  check(!(await docExists(occupied.id)),'single material document deleted with its lines and allocations');
  // Bulk material deletion.
  await type('#material-search','');
  const bulkDocs=[];
  for(const suffix of ['批删单据甲','批删单据乙']){
    const {document}=await api('/api/materials/documents','POST',{id:crypto.randomUUID(),number:prefix+suffix,channel:'paper',mode:'physical',status:'draft',date:'',person:'删除测试',project_id:null,formal_confirmed:false,notes:'批量删除测试',lines:[{id:crypto.randomUUID(),material_name:'光缆',spec:'G.652D|GYTS|24芯',unit:'KM',quantity:'2',actual_quantity:null,allocations:[]}]});
    owned.add(document.id);report.created.documents.push(document.id);bulkDocs.push(document);
  }
  await send('Page.navigate',{url:BASE});await wait(()=>ev("!!document.querySelector('button[data-view=materials]')"),'shell after reload');
  await navigate('materials');
  await wait(()=>ev("document.querySelectorAll('tbody[data-material-document]').length>0"),'material list after reload');
  await click('[data-material-action=toggle-bulk-docs]');
  await wait(()=>ev("!!document.querySelector('[data-bulk-document]')"),'material bulk mode shows checkboxes');
  for(const doc of bulkDocs)await ev(`document.querySelector('[data-bulk-document="${doc.id}"]').click()`);
  check(await ev("document.querySelector('#bulk-doc-count').textContent.trim()==='2'"),'material bulk selection counts two documents');
  await click('[data-material-action=delete-bulk-docs]');
  await wait(()=>ev("!document.querySelector('[data-material-action=delete-bulk-docs]')"),'material bulk bar closes');
  check(!(await docExists(bulkDocs[0].id))&&!(await docExists(bulkDocs[1].id)),'both selected material documents are deleted');
  await api('/api/sites/'+blockedSite.id,'DELETE');
  check(!(await siteExists(blockedSite.id)),'blocked site becomes deletable after its allocation is removed');
  check(await ev("(document.querySelector('#toast')?.textContent||'').includes('备份')"),'deletion notices mention the automatic backup');
  check(report.blocked_writes.length===0,'no forbidden browser write was attempted',report.blocked_writes);
  check(report.external_requests.length===0,'zero external requests');
  check(report.errors.length===0,'no uncaught JavaScript exceptions');
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;
}catch(error){
  report.status='failed';report.verified_at=new Date().toISOString();report.failure=String(error.stack||error);if(session)await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false}).then(r=>fs.writeFile(path.join(OUTPUT,'failure.png'),Buffer.from(r.data,'base64'))).catch(()=>{});throw error;
}finally{
  await fs.mkdir(OUTPUT,{recursive:true});await fs.writeFile(path.join(OUTPUT,'fixture.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,verified_at:report.verified_at,checks:report.checks.length,browser_writes:report.browser_writes.length,blocked_writes:report.blocked_writes.length,external:report.external_requests.length,errors:report.errors.length},null,2));
  if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});await Promise.all([...inFlight]);if(ws)ws.close();
}
