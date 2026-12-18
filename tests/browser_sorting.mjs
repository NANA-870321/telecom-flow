// Fixture-only verification for ledger and material sorting. Read-only: no writes.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUTPUT=path.join(ROOT,'test-artifacts/sorting');
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'6aaf0603-2bc4-408e-81f5-6051ed85b7b3';
const report={status:'running',started_at:new Date().toISOString(),url:BASE,checks:[],browser_writes:[],external_requests:[],errors:[]};
let ws,session,target,next=0,boot;
const calls=new Map(),inFlight=new Set();
const key=s=>typeof s==='string'?path.win32.normalize(s).toLowerCase():'';
function check(ok,label,detail){if(!ok)throw Error('CHECK FAILED '+label+(detail===undefined?'':' '+JSON.stringify(detail)));report.checks.push(label);console.log('PASS '+label);}
async function api(route){const response=await fetch(BASE+route,{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(15000)});if(!response.ok)throw Error('GET '+route+' '+response.status);return response.json();}
function validateBoot(b){if(key(b.meta?.db_path)!==key(EXPECTED_DB)||b.meta.schema_version!==5)throw Error('Exact fixture database/schema5 guard failed');}
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,timer=setTimeout(()=>{calls.delete(id);reject(Error('CDP timeout '+method));},18000);calls.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
async function ev(expression){const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value;}
async function wait(fn,label,timeout=15000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,80));}throw Error('Timeout '+label);}
async function intercept(params){
  const {requestId,request}=params;const url=request.url;
  try{
    if(/^https?:/.test(url)&&new URL(url).origin!==BASE){report.external_requests.push({method:request.method,url});await send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});return;}
    if(['GET','HEAD'].includes(request.method)){await send('Fetch.continueRequest',{requestId});return;}
    report.browser_writes.push({method:request.method,url});await send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});
  }catch(error){report.errors.push('intercept '+String(error));await send('Fetch.failRequest',{requestId,errorReason:'Failed'}).catch(()=>{});}
}
const click=s=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)throw new Error('Missing '+${JSON.stringify(s)});e.click();})()`);
const monotonic = (selector, dir) => ev(`(()=>{const names=[...document.querySelectorAll(${JSON.stringify(selector)})].map(e=>e.textContent.trim());const cmp=new Intl.Collator('zh-CN').compare;for(let i=1;i<names.length;i++){if(cmp(names[i-1],names[i])*${dir}>0)return false;}return true;})()`);
const sortButton = (table, key) => `.${table} thead .th-sort[data-sort=${key}]`;
try{
  await fs.mkdir(OUTPUT,{recursive:true});
  boot=await api('/api/bootstrap');validateBoot(boot);
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.addScriptToEvaluateOnNewDocument',{source:"try{localStorage.setItem('telecom.site.layout',JSON.stringify({layout:'table'}))}catch(e){}"});await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=ledger]')"),'shell');
  await click('button[data-view=ledger]');await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>0"),'ledger rows');
  await wait(()=>ev("!!document.querySelector('[data-action=sort-sites][data-sort=dispatch]')"),'ledger header');
  const siteSortButtons=await ev("[...document.querySelectorAll('.site-ledger-table thead .th-sort')].map(b=>b.dataset.sort)");
  check(['type','project','taskcode','name','company','main','resources','actual','problem','notes'].every(k=>siteSortButtons.includes(k)),'site ledger exposes sortable headers for every data column');
  check(await ev("!!document.querySelector('#ledger-sort-quick')"),'ledger exposes a quick sort selector');
  await ev("(()=>{const s=document.querySelector('#ledger-sort-quick');s.value='updated';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await wait(()=>ev("document.querySelector('#ledger-sort-quick')?.value==='updated'"),'quick sort applies');
  const updatedOrder=await ev("[...document.querySelectorAll('tbody tr[data-site-row]')].map(r=>r.dataset.siteRow)");
  const updatedMap=new Map(boot.sites.map(site=>[site.id,String(site.updated_at||'')]));
  const updatedValues=updatedOrder.map(id=>updatedMap.get(id)||'');
  check(updatedValues.every((value,index)=>index===0||String(updatedValues[index-1]).localeCompare(value)>=0),'recent-updated sort orders rows by updated_at descending',{first:updatedValues.slice(0,3)});
  await wait(()=>ev("!!document.querySelector('[data-action=sort-sites][data-sort=name]')"),'header after query');
  await click(sortButton('site-ledger-table','name'));
  await new Promise(r=>setTimeout(r,250));
  check(await monotonic('tbody tr[data-site-row] .record-name',1),'site names ascending');
  check(await ev("document.querySelector('.site-ledger-table thead th[data-sort-key=name]').getAttribute('aria-sort')==='ascending'"),'ascending sort sets aria-sort');
  await wait(()=>ev("!!document.querySelector('[data-action=sort-sites][data-sort=name]')"),'header after query');
  await click(sortButton('site-ledger-table','name'));
  await new Promise(r=>setTimeout(r,250));
  check(await monotonic('tbody tr[data-site-row] .record-name',-1),'second click sorts site names descending');
  check(await ev("document.querySelector('.site-ledger-table thead th[data-sort-key=name]').getAttribute('aria-sort')==='descending'"),'descending sort updates aria-sort');
  await click(sortButton('site-ledger-table','problem'));
  await new Promise(r=>setTimeout(r,250));
  check(await ev("document.querySelector('.site-ledger-table thead th[data-sort-key=problem]').getAttribute('aria-sort')==='ascending'"),'switching sort column starts ascending');
  check(await ev("(()=>{const badge=document.querySelector('tbody tr[data-site-row] [data-testid=site-problem-flag]');return !!badge&&badge.dataset.problemStatus==='problem';})()"),'problem sorting puts explicit problem sites first');
  check(await ev("document.querySelectorAll('tbody tr[data-site-row]').length<=40"),'sorting keeps the 40-row page size');
  // Materials
  await click('button[data-view=materials]');await wait(()=>ev("document.querySelectorAll('tbody[data-material-document]').length>0"),'material ledger');
  const docSortButtons=await ev("[...document.querySelectorAll('.material-table thead .th-sort')].map(b=>b.dataset.sort)");
  check(['status','document','material','requested','sites','date','engineering_type'].every(k=>docSortButtons.includes(k)),'material ledger exposes sortable headers for every data column');
  await click(sortButton('material-table','document'));
  await new Promise(r=>setTimeout(r,250));
  check(await monotonic('tbody[data-material-document] .material-ledger-document .record-name',1),'document numbers ascending on first click');
  check(await ev("document.querySelector('.material-table thead th[data-sort-key=document]').getAttribute('aria-sort')==='ascending'"),'material ascending aria-sort');
  await click(sortButton('material-table','document'));
  await new Promise(r=>setTimeout(r,250));
  check(await monotonic('tbody[data-material-document] .material-ledger-document .record-name',-1),'document numbers descending on second click');
  await click(sortButton('material-table','requested'));
  await new Promise(r=>setTimeout(r,250));
  check(await ev("document.querySelector('.material-table thead th[data-sort-key=requested]').getAttribute('aria-sort')==='ascending'"),'quantity sorting sets aria-sort');
  const quantities=await ev("JSON.stringify([...document.querySelectorAll('tbody[data-material-document]')].map(b=>{let total=0;for(const q of b.querySelectorAll('.material-ledger-quantity-value')){const t=q.textContent.trim();if(t!=='待核对'&&t!=='')total+=Number(t);}return total;}))").then(JSON.parse);
  let sorted=true;let last=-Infinity;
  for(const q of quantities){if(q<last)sorted=false;last=q;}
  check(sorted,'quantity column is non-decreasing after sorting');
  check(report.browser_writes.length===0,'sorting makes zero business writes',report.browser_writes);
  check(report.external_requests.length===0,'zero external requests');
  check(report.errors.length===0,'no uncaught JavaScript exceptions');
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;
}catch(error){
  report.status='failed';report.verified_at=new Date().toISOString();report.failure=String(error.stack||error);throw error;
}finally{
  await fs.mkdir(OUTPUT,{recursive:true});await fs.writeFile(path.join(OUTPUT,'fixture.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,verified_at:report.verified_at,checks:report.checks.length,browser_writes:report.browser_writes.length,external:report.external_requests.length,errors:report.errors.length},null,2));
  if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});await Promise.all([...inFlight]);if(ws)ws.close();
}
