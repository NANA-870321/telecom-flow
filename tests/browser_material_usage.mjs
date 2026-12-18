// Fixture-only check: actual material usage entry, variance and completion reminder.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/material-usage');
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
  const site=boot.sites.find(s=>s.project_id && !(s.material_usages||[]).length) || boot.sites[0];
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Network.clearBrowserCache');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=ledger]')"),'shell');
  await click('button[data-view=ledger]');await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>0"),'ledger');
  await ev(`(()=>{const i=document.querySelector('#keyword-filter');i.value=${JSON.stringify(site.name)};i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait(()=>ev(`!!document.querySelector('tr[data-site-row="${site.id}"]')`),'site row');
  await click(`tr[data-site-row="${site.id}"] .record-name`);await wait(()=>ev("document.querySelector('#site-drawer').open"),'drawer');
  check(await ev("!!document.querySelector('#site-material-usage')"),'site drawer has actual material usage section');
  check(await ev("parseFloat(getComputedStyle(document.querySelector('#site-material-usage')).scrollMarginTop)>=180"),'usage jump reserves the sticky drawer header');
  check(await ev("(()=>{const h=document.querySelector('#site-material-usage');const n=h.closest('[data-node-editor=materials]');const s=n&&n.querySelector('.material-node-settings');return !!n && n.contains(h) && !!h.querySelector('[data-action=open-material-usage]') && (!s || h.getBoundingClientRect().bottom<=s.getBoundingClientRect().top+2);})()"),'actual material usage sits inside the materials node above manual settings');
  await click('[data-action=open-material-usage]');await wait(()=>ev("document.querySelector('#material-usage-dialog').open"),'usage dialog');
  await ev("(()=>{const n=document.querySelector('#usage-material-name');n.value='光';n.dispatchEvent(new Event('input',{bubbles:true}));})()");
  await wait(()=>ev("document.querySelectorAll('#usage-suggest .usage-suggest-item').length>0"),'material suggestions');
  check(await ev("document.querySelectorAll('#usage-suggest .usage-suggest-item').length>0"),'typing a material name shows catalog suggestions');
  await click('#usage-suggest .usage-suggest-item');
  const suggested=await ev("(()=>({name:document.querySelector('#usage-material-name').value,spec:document.querySelector('#usage-spec').value,unit:document.querySelector('#usage-unit').value,hidden:document.querySelector('#usage-suggest').hidden}))()");
  check(suggested.name&&suggested.unit&&suggested.hidden,'clicking a suggestion fills name/spec/unit and closes the panel');
  await ev("(()=>{const set=(id,v)=>{document.querySelector(id).value=v;};set('#usage-material-name','测试光缆');set('#usage-spec','GYTA-24');set('#usage-unit','米');set('#usage-quantity','120.5');set('#usage-date','2026-11-19');})()");
  await click('[data-action=save-material-usage]');await wait(()=>ev("!document.querySelector('#material-usage-dialog').open"),'usage saved');
  await wait(async()=>((await api('/api/sites/'+site.id)).site.material_usages||[]).length>=1,'usage persisted');
  check(await ev("document.querySelectorAll('.usage-row').length>=1"),'saved usage appears in the drawer');
  check(await ev("!!document.querySelector('.usage-variance')"),'variance is flagged against requisition');
  check(await ev("(()=>{const text=document.querySelector('.usage-variance').textContent;return !/\d+\.\d{4,}/.test(text)&&!/(^|\D)0\.000(\D|$)/.test(text);})()"),'variance numbers use at most three decimals and integers stay integers');
  await click('[data-action=edit-material-usage]');await wait(()=>ev("!!document.querySelector('.usage-row.is-editing')"),'usage edit row');
  await ev("(()=>{const q=document.querySelector('.usage-row.is-editing [data-usage-draft=quantity]');q.value='121';q.dispatchEvent(new Event('input',{bubbles:true}));})()");
  await click('.usage-row.is-editing [data-action=save-material-usage-row]');
  await wait(async()=>((await api('/api/sites/'+site.id)).site.material_usages||[])[0]?.quantity==='121','usage edit persisted');
  check(await ev("!!document.querySelector('.usage-row .usage-view') && !document.querySelector('.usage-row.is-editing')"),'edited usage returns to read-only row');
  check(await ev("document.querySelector('.usage-row .usage-view').textContent.includes('121')"),'edited quantity appears in the row');
  if(await ev("!!document.querySelector('[data-action=mark-material-design-change]')")){
    await click('[data-action=mark-material-design-change]');
    await wait(async()=>((await api('/api/sites/'+site.id)).site.design_change_status&&(await api('/api/sites/'+site.id)).site.design_change_status!=='na'),'design change marked');
    check(true,'marking the usage variance flags the site for design change');
  }
  const usageId=await ev("document.querySelector('.usage-row').dataset.usageId");
  await ev("window.confirm=()=>true");await click(`[data-action=delete-material-usage][data-usage-id="${usageId}"]`);await wait(async()=>((await api('/api/sites/'+site.id)).site.material_usages||[]).length===0,'usage deleted');
  check(true,'actual usage rows can be deleted');
  const original=site;
  await ev("(()=>{const e=document.querySelector('#site-actual_completed_at');e.value='2026-11-19';e.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await wait(async()=>((await api('/api/sites/'+site.id)).site.actual_completed_at)==='2026-11-19','actual date saved');
  await ev("document.querySelector('[data-action=close-site]').click()");await wait(()=>ev("!document.querySelector('#site-drawer').open"),'closed');
  await wait(()=>ev(`!!document.querySelector('tr[data-site-row="${site.id}"] .record-name')`),'site row after close');
  await click(`tr[data-site-row="${site.id}"] .record-name`);await wait(()=>ev("document.querySelector('#site-drawer').open"),'reopen');
  check(await ev("!!document.querySelector('.usage-alert')"),'completion without confirmed usage shows a reminder');
  await api('/api/sites/'+site.id,'PATCH',{actual_completed_at:original.actual_completed_at||'',design_change_status:original.design_change_status||'na',design_change_note:original.design_change_note||''});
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
