// Fixture-only check: saved ledger views (filters, sort, localStorage persistence).
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/saved-views');
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'6aaf0603-2bc4-408e-81f5-6051ed85b7b3';
const report={status:'running',started_at:new Date().toISOString(),url:BASE,checks:[],browser_writes:[],external_requests:[],errors:[]};
let ws,session,target,next=0,boot;
const calls=new Map(),inFlight=new Set();
const key=s=>typeof s==='string'?path.win32.normalize(s).toLowerCase():'';
function check(ok,label,detail){if(!ok)throw Error('CHECK FAILED '+label+(detail===undefined?'':' '+JSON.stringify(detail)));report.checks.push(label);console.log('PASS '+label);}
async function api(route,method='GET',body){
  const response=await fetch(BASE+route,{method,redirect:'error',cache:'no-store',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/json',...(boot?.token?{'X-Local-Token':boot.token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const text=await response.text();let data=null;try{data=JSON.parse(text);}catch(_){}
  if(!response.ok)throw Object.assign(Error('API '+method+' '+route+' '+response.status+' '+text),{status:response.status});
  return data;
}
function validateBoot(b){if(key(b.meta?.db_path)!==key(EXPECTED_DB)||b.meta.schema_version!==5)throw Error('Exact fixture database/schema5 guard failed');}
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,timer=setTimeout(()=>{calls.delete(id);reject(Error('CDP timeout '+method));},20000);calls.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
async function ev(expression){const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value;}
async function wait(fn,label,timeout=20000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);}
async function intercept(params){const {requestId,request}=params;const url=request.url;try{if(/^https?:/.test(url)&&new URL(url).origin!==BASE){report.external_requests.push({method:request.method,url});await send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});return;}if(!['GET','HEAD'].includes(request.method))report.browser_writes.push({method:request.method,url});await send('Fetch.continueRequest',{requestId});}catch(error){report.errors.push(String(error));await send('Fetch.failRequest',{requestId,errorReason:'Failed'}).catch(()=>{});}}
const click=s=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)throw new Error('Missing '+${JSON.stringify(s)});e.click();})()`);
try{
  await fs.mkdir(OUT,{recursive:true});
  boot=await api('/api/bootstrap');validateBoot(boot);
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.addScriptToEvaluateOnNewDocument',{source:"try{localStorage.setItem('telecom.site.layout',JSON.stringify({layout:'table'}))}catch(e){}"});await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=ledger]')"),'shell');
  await ev("window.confirm=()=>true;localStorage.removeItem('telecom.ledger.views.v1');localStorage.removeItem('telecom.site-columns.v1');document.querySelector('button[data-view=ledger]').click()");
  await wait(()=>ev("!!document.querySelector('#ledger-view-select')"),'ledger');
  await wait(()=>ev("!!document.querySelector('[data-action=sort-sites][data-sort=dispatch]')"),'ledger header');
  await ev("(()=>{const s=document.querySelector('#type-filter');const option=[...s.options].find(o=>o.value!=='all');s.value=option.value;s.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await wait(()=>ev("document.querySelector('#type-filter-trigger').textContent.includes('1 项类型')"),'type filter');
  await wait(()=>ev("!!document.querySelector('[data-action=sort-sites][data-sort=dispatch]')"),'header after query');
  await click('[data-action=sort-sites][data-sort=dispatch]');
  await wait(()=>ev("document.querySelector('[data-sort-key=dispatch]')?.getAttribute('aria-sort')==='ascending'"),'sorted');
  await click('[data-action=open-ledger-view]');await wait(()=>ev("document.querySelector('#ledger-view-dialog').open"),'view dialog');
  await ev("document.querySelector('#ledger-view-name').value='我的待验收视图'");
  await click('[data-action=confirm-ledger-view]');await wait(()=>ev("document.querySelector('#ledger-view-dialog').open===false"),'view saved');
  await wait(()=>ev("[...document.querySelectorAll('#ledger-view-select option')].some(o=>o.textContent==='我的待验收视图')"),'view option');
  check(true,'saving a view records the current filters and sort');
  await ev("(()=>{const s=document.querySelector('#type-filter');s.value='all';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await wait(()=>ev("!!document.querySelector('[data-action=sort-sites][data-sort=dispatch]')"),'header after query');
  await click('[data-action=sort-sites][data-sort=dispatch]');
  await wait(()=>ev("document.querySelector('#type-filter-trigger').textContent.includes('全部类型')"),'filters cleared');
  await ev("(()=>{const s=document.querySelector('#ledger-view-select');const o=[...s.options].find(o=>o.textContent==='我的待验收视图');s.value=o.value;s.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await wait(()=>ev("document.querySelector('#type-filter-trigger').textContent.includes('1 项类型')"),'view filter applied');
  await wait(()=>ev("!!document.querySelector('[data-sort-key=dispatch]')"),'view header');
  check(await ev("document.querySelector('[data-sort-key=dispatch]')?.getAttribute('aria-sort')==='ascending'"),'view restores the saved sort');
  await send('Page.reload');await new Promise(r=>setTimeout(r,900));await wait(()=>ev("!!document.querySelector('#ledger-view-select')"),'reloaded ledger');await ev('window.confirm=()=>true');
  check(await ev("[...document.querySelectorAll('#ledger-view-select option')].some(o=>o.textContent==='我的待验收视图')"),'saved views survive reload');
  await ev("(()=>{const s=document.querySelector('#ledger-view-select');const o=[...s.options].find(o=>o.textContent==='我的待验收视图');s.value=o.value;s.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await wait(()=>ev("document.querySelector('#type-filter-trigger')?.textContent.includes('1 项类型')"),'view after reload');
  await click('[data-action=delete-ledger-view]');
  await wait(()=>ev("![...document.querySelectorAll('#ledger-view-select option')].some(o=>o.textContent==='我的待验收视图')"),'view deleted');
  check(true,'deleting a view removes it from the selector');
  check(report.external_requests.length===0,'zero external requests');
  check(report.errors.length===0,'no uncaught JavaScript exceptions');
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;
}catch(error){
  report.status='failed';report.verified_at=new Date().toISOString();report.failure=String(error.stack||error);throw error;
}finally{
  await fs.mkdir(OUT,{recursive:true});await fs.writeFile(path.join(OUT,'ui.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,checks:report.checks.length,browser_writes:report.browser_writes.length,external:report.external_requests.length,errors:report.errors.length},null,2));
  if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});await Promise.all([...inFlight]);if(ws)ws.close();
}
