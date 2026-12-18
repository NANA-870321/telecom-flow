// Fixture-only checks: bulk site edit (incl. manual construction company) and bulk requisition status.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL for write-enabled test');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/bulk-edit');
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'6aaf0603-2bc4-408e-81f5-6051ed85b7b3';
const report={status:'running',started_at:new Date().toISOString(),url:BASE,checks:[],browser_writes:[],external_requests:[],errors:[]};
let ws,session,target,next=0,boot;
const calls=new Map(),inFlight=new Set(),ownedSites=new Set(),ownedDocs=new Set();
const key=s=>typeof s==='string'?path.win32.normalize(s).toLowerCase():'';
function check(ok,label,detail){if(!ok)throw Error('CHECK FAILED '+label+(detail===undefined?'':' '+JSON.stringify(detail)));report.checks.push(label);console.log('PASS '+label);}
async function api(route,method='GET',body){
  if(!['GET','HEAD'].includes(method)){
    const id=route.split('/').pop();
    const allowed=(method==='POST'&&['/api/sites','/api/materials/documents','/api/sites/bulk-update','/api/materials/documents/bulk-status'].includes(route))||(['PATCH','DELETE'].includes(method)&&(ownedSites.has(id)||ownedDocs.has(id)));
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
  const stamp=Date.now().toString().slice(-6),prefix='BULK-'+stamp;
  const project=boot.projects[0];
  const created=[];
  for(const suffix of ['A','B']){const {site}=await api('/api/sites','POST',{name:prefix+'站点'+suffix,code:prefix+'-'+suffix});ownedSites.add(site.id);created.push(site);}
  const docA=(await api('/api/materials/documents','POST',{id:crypto.randomUUID(),number:prefix+'-DOC-A',channel:'paper',mode:'physical',status:'draft',date:'',person:'',project_id:null,formal_confirmed:false,notes:'',lines:[{id:crypto.randomUUID(),material_name:'光缆',spec:'G.652D|GYTS|24芯',unit:'KM',quantity:'1',actual_quantity:null,allocations:[{id:crypto.randomUUID(),site_id:created[0].id,quantity:'1'}]}]})).document;
  const docB=(await api('/api/materials/documents','POST',{id:crypto.randomUUID(),number:prefix+'-DOC-B',channel:'paper',mode:'physical',status:'draft',date:'',person:'',project_id:null,formal_confirmed:false,notes:'',lines:[]})).document;
  ownedDocs.add(docA.id);ownedDocs.add(docB.id);
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=ledger]')"),'shell');

  // ---- site bulk edit ----
  await click('button[data-view=ledger]');await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>0"),'ledger');
  await ev(`(()=>{const i=document.querySelector('#keyword-filter');i.value=${JSON.stringify(prefix)};i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait(()=>ev(`document.querySelectorAll('tbody tr[data-site-row]').length===2`),'two fixture sites');
  await click('[data-action=toggle-bulk-sites-edit]');
  await wait(()=>ev("!!document.querySelector('[data-bulk-site]')"),'bulk checkboxes');
  await click('[data-action=select-bulk-filtered]');
  await wait(()=>ev("document.querySelector('#bulk-count')?.textContent==='2'"),'all filtered selected');
  check(true,'bulk mode can select every filtered site at once');
  await click('[data-action=bulk-preview]');
  await wait(()=>ev("document.querySelector('#detail-dialog').open"),'bulk preview');
  check(await ev("document.querySelectorAll('.dashboard-detail-table tbody tr').length===2"),'bulk preview lists every selected site');
  await click('[data-action=close-detail]');await wait(()=>ev("!document.querySelector('#detail-dialog').open"),'bulk preview closed');
  for(const s of created)await ev(`(()=>{const b=document.querySelector('[data-bulk-site="${s.id}"]');b.checked=true;b.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await wait(()=>ev("document.querySelector('#bulk-count')?.textContent==='2'"),'two selected');
  await click('[data-action=open-bulk-edit-sites]');
  await wait(()=>ev("document.querySelector('#bulk-edit-sites-dialog').open"),'bulk dialog open');
  check(await ev("(()=>{const cb=document.querySelector('[data-bulk-edit-toggle=problem_status]');cb.checked=true;cb.dispatchEvent(new Event('change',{bubbles:true}));return !document.getElementById('problem_status').disabled;})()"),'checking a bulk field enables its editor');
  await ev("(()=>{const tick=(name,value)=>{const cb=document.querySelector(`[data-bulk-edit-toggle=${name}]`);cb.checked=true;cb.dispatchEvent(new Event('change',{bubbles:true}));const input=document.getElementById(name);input.value=value;input.dispatchEvent(new Event('input',{bubbles:true}));};tick('type','批量类型');tick('construction_company','批量施工队');tick('dispatch_date','2026-11-11');tick('problem_status','problem');const nt=document.querySelector('[data-bulk-edit-toggle=nodes]');nt.checked=true;nt.dispatchEvent(new Event('change',{bubbles:true}));document.querySelector('#node-key').value='safety';document.querySelector('#node-status').value='done';tick('project_id'," + JSON.stringify(project.id) + ");})()");
  await click('[data-action=submit-bulk-edit-sites]');
  await wait(()=>ev("!document.querySelector('#bulk-edit-sites-dialog').open"),'bulk edit applied');
  let updated=[];
  for(let i=0;i<60;i++){updated=await Promise.all(created.map(s=>api('/api/sites/'+s.id)));if(updated.every(r=>r.site.type==='批量类型'&&r.site.construction_company==='批量施工队'&&r.site.dispatch_date==='2026-11-11'&&r.site.problem_status==='problem'&&r.site.project_id===project.id))break;await new Promise(r=>setTimeout(r,150));}
  check(updated.every(r=>r.site.type==='批量类型'&&r.site.construction_company==='批量施工队'&&r.site.dispatch_date==='2026-11-11'&&r.site.problem_status==='problem'&&r.site.project_id===project.id),'bulk site update persists all five fields');
  check(updated.every(r=>r.site.nodes?.safety?.status==='done'),'bulk node status update persists for every selected site');
  await wait(()=>ev(`(()=>{const r=document.querySelector('tbody tr[data-site-row="${created[0].id}"]');return !!r&&r.querySelector('[data-testid=site-construction-company]')?.textContent.includes('批量施工队')&&r.querySelector('.dispatch-cell')?.textContent.trim()==='2026-11-11';})()`),'ledger reflects bulk edit');
  check(true,'ledger shows manual company and dispatch date after bulk edit');
  await click('[data-action=undo-bulk-edit]');
  let restored=[];
  for(let i=0;i<60;i++){restored=await Promise.all(created.map(s=>api('/api/sites/'+s.id)));if(restored.every(r=>r.site.type!=='批量类型'&&r.site.construction_company!=='批量施工队'&&r.site.nodes?.safety?.status!=='done'))break;await new Promise(r=>setTimeout(r,150));}
  check(restored.every(r=>r.site.type!=='批量类型'&&r.site.construction_company!=='批量施工队'&&r.site.nodes?.safety?.status!=='done'),'bulk edit can be undone to the previous field and node values');
  await click('button[data-view=ledger]');await wait(()=>ev("!!document.querySelector('#keyword-filter')"),'ledger after undo');
  await ev(`(()=>{const i=document.querySelector('#keyword-filter');i.value='';i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>0"),'ledger restored');

  // ---- material bulk status ----
  await click('button[data-view=materials]');await wait(()=>ev("document.querySelectorAll('tbody[data-material-document]').length>0"),'materials');
  await ev(`(()=>{const i=document.querySelector('#material-search');i.value=${JSON.stringify(prefix)};i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait(()=>ev(`document.querySelectorAll('tbody[data-material-document]').length===2`),'two fixture documents');
  await click('[data-material-action=toggle-bulk-docs]');
  await wait(()=>ev("!!document.querySelector('[data-bulk-document]')"),'document checkboxes');
  for(const doc of [docA,docB])await ev(`(()=>{const b=document.querySelector('[data-bulk-document="${doc.id}"]');b.checked=true;b.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await wait(()=>ev("document.querySelector('#bulk-doc-count')?.textContent==='2'"),'two documents selected');
  await click('[data-material-action=open-bulk-status]');
  await wait(()=>ev("document.querySelector('#material-bulk-status-dialog').open"),'status dialog open');
  await ev("(()=>{const s=document.querySelector('#material-bulk-status-value');s.value='requested';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await click('[data-material-action=submit-bulk-status]');
  await wait(()=>ev("!document.querySelector('#material-bulk-status-dialog').open||!!document.querySelector('#material-bulk-status-result ul')"),'bulk status processed');
  const afterA=(await api('/api/materials/documents/'+docA.id)).document,afterB=(await api('/api/materials/documents/'+docB.id)).document;
  check(afterA.status==='requested','eligible document status updated');
  check(afterB.status==='draft','ineligible document left unchanged');
  check(await ev("document.querySelector('#material-bulk-status-dialog').open&&!!document.querySelector('#material-bulk-status-result ul')"),'ineligible document failure reason is shown');
  check(report.external_requests.length===0,'zero external requests');
  check(report.errors.length===0,'no uncaught JavaScript exceptions');
  await ev("document.querySelector('#material-bulk-status-dialog').close()");
  for(const doc of [docA,docB])await api('/api/materials/documents/'+doc.id,'DELETE');
  for(const s of created)await api('/api/sites/'+s.id,'DELETE');
  check(true,'fixture records cleaned up');
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;
}catch(error){
  report.status='failed';report.verified_at=new Date().toISOString();report.failure=String(error.stack||error);throw error;
}finally{
  await fs.mkdir(OUT,{recursive:true});await fs.writeFile(path.join(OUT,'ui.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,verified_at:report.verified_at,checks:report.checks.length,browser_writes:report.browser_writes.length,external:report.external_requests.length,errors:report.errors.length},null,2));
  if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});await Promise.all([...inFlight]);if(ws)ws.close();
}
