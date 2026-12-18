// Fixture-only check: completion queue strip and inline cell editing.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/completion-inline');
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
const openCell=(siteId,field)=>ev(`(()=>{const c=document.querySelector('tr[data-site-row="${siteId}"] [data-inline-field="${field}"]');if(!c)throw new Error('missing cell');c.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));return !!c.querySelector('input,select');})()`);
const editAndBlur=(siteId,field,value)=>ev(`(()=>{const c=document.querySelector('tr[data-site-row="${siteId}"] [data-inline-field="${field}"]');if(!c)throw new Error('missing inline cell');const e=c.querySelector('.date-text')||c.querySelector('input,select');if(!e)throw new Error('missing inline input: '+c.innerHTML);e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));e.dispatchEvent(new Event('blur'));})()`);
try{
  await fs.mkdir(OUT,{recursive:true});
  boot=await api('/api/bootstrap');validateBoot(boot);
  const emptyDispatch=boot.sites.filter(s=>!String(s.dispatch_date||'').trim()).length;
  let sample=boot.sites.find(s=>!String(s.dispatch_date||'').trim());
  let original=null;
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:950,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=ledger]')"),'shell');
  await click('button[data-view=ledger]');await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>0"),'ledger');
  check(await ev("!!document.querySelector('.completion-strip')"),'completion strip is present above filters');
  check(await ev(`Number(document.querySelector('[data-action=completion-filter][data-kind=dispatch] strong').textContent)===${emptyDispatch}`),'completion strip counts missing dispatch dates',{expected:emptyDispatch});
  await click('[data-action=completion-filter][data-kind=dispatch]');
  await wait(()=>ev("document.querySelector('[data-kind=dispatch]').getAttribute('aria-pressed')==='true'"),'dispatch filter active');
  await wait(()=>ev("document.querySelectorAll('.site-ledger-table tbody tr[data-site-row]').length>0"),'dispatch rows');
  const rowsEmpty=await ev("[...document.querySelectorAll('.site-ledger-table tbody tr[data-site-row]')].every(r=>{const c=r.querySelector('[data-inline-field=dispatch_date]');return !c||!c.textContent.trim()||c.textContent.trim()==='—';})");
  check(rowsEmpty,'dispatch queue only shows rows with empty dispatch date');
  const visibleId=await ev("document.querySelector('tbody tr[data-site-row]')?.dataset.siteRow");
  sample=boot.sites.find(s=>s.id===visibleId);
  if(!sample){const live=await api('/api/sites/'+visibleId);sample=live.site;}
  original={dispatch_date:sample.dispatch_date||'',type:sample.type||'',problem_status:sample.problem_status||'unknown',project_id:sample.project_id||null,construction_company:sample.construction_company||''};
  check(await openCell(sample.id,'dispatch_date'),'double-click opens date editor');
  check(await ev("!document.querySelector('#site-drawer').open"),'double-click does not open the site drawer');
  await editAndBlur(sample.id,'dispatch_date','2026-01-15');
  await wait(async()=>{const d=await api('/api/sites/'+sample.id);return d.site.dispatch_date==='2026-01-15';},'dispatch saved');
  check(true,'inline dispatch date persists');
  // type + company + problem inline
  await click('[data-action=completion-filter][data-kind=all]');
  await wait(()=>ev("document.querySelector('[data-kind=dispatch]').getAttribute('aria-pressed')==='false'"),'queue cleared');
  await ev(`(()=>{const i=document.querySelector('#keyword-filter');i.value=${JSON.stringify(sample.name)};i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait(()=>ev(`!!document.querySelector('tr[data-site-row="${sample.id}"]')`),'sample row found');
  await openCell(sample.id,'type');
  await editAndBlur(sample.id,'type','行内测试类型');
  await wait(async()=>{const d=await api('/api/sites/'+sample.id);return d.site.type==='行内测试类型';},'type saved');
  check(true,'inline engineering type persists');
  await new Promise(r=>setTimeout(r,250));
  await openCell(sample.id,'problem_status');
  await wait(()=>ev(`!!document.querySelector('tr[data-site-row="${sample.id}"] [data-inline-field=problem_status] select')`),'problem editor');
  await ev(`(()=>{const c=document.querySelector('tr[data-site-row="${sample.id}"] [data-inline-field=problem_status]');const e=c.querySelector('select');e.value='problem';e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await wait(async()=>{const d=await api('/api/sites/'+sample.id);return d.site.problem_status==='problem';},'problem saved');
  check(true,'inline problem status persists');
  // project inline on an unassigned row
  const unassigned=boot.sites.find(s=>!s.project_id);
  const unassignedOriginalProject=unassigned.project_id||null;
  await click('button[data-view=unassigned]');await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>0"),'unassigned');
  await ev(`(()=>{const i=document.querySelector('#keyword-filter');i.value=${JSON.stringify(unassigned.name)};i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait(()=>ev(`!!document.querySelector('tr[data-site-row="${unassigned.id}"]')`),'unassigned row found');
  await openCell(unassigned.id,'project_id');
  await ev(`(()=>{const c=document.querySelector('tr[data-site-row="${unassigned.id}"] [data-inline-field=project_id]');const e=c.querySelector('select');e.value=${JSON.stringify(boot.projects[0].id)};e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await wait(async()=>{const d=await api('/api/sites/'+unassigned.id);return d.site.project_id===boot.projects[0].id;},'project saved');
  check(true,'inline project assignment persists');
  // cleanup fixture fields
  await api('/api/sites/'+sample.id,'PATCH',{dispatch_date:original.dispatch_date,type:original.type,problem_status:original.problem_status});
  await api('/api/sites/'+unassigned.id,'PATCH',{project_id:unassignedOriginalProject});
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
