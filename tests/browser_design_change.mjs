// Fixture-only check: optional design-change stage with 不涉及 default.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/design-change');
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
  const site=boot.sites.find(s=>s.design_change_status==='na')||boot.sites[0];
  const today=new Date().toISOString().slice(0,10);
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=ledger]')"),'shell');
  await click('button[data-view=ledger]');await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>0"),'ledger');
  await ev(`(()=>{const i=document.querySelector('#keyword-filter');i.value=${JSON.stringify(site.name)};i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait(()=>ev(`!!document.querySelector('tbody tr[data-site-row="${site.id}"]')`),'site row');
  await click(`tbody tr[data-site-row="${site.id}"] .record-name`);
  await wait(()=>ev("document.querySelector('#site-drawer').open&&!!document.querySelector('[data-design-editor]')"),'design card');
  check(await ev("document.querySelectorAll('[data-node-editor]').length===10"),'design change is a separate card, ten workflow nodes stay unchanged');
  check(await ev("document.querySelector('[data-design-editor] [data-field=design_change_status]').value==='na'"),'design change defaults to 不涉及');
  await ev(`(()=>{const s=document.querySelector('[data-design-editor] [data-field=design_change_status]');s.value='in_progress';s.dispatchEvent(new Event('change',{bubbles:true}));const d=document.querySelector('[data-design-editor] [data-field=design_change_date]');d.value=${JSON.stringify(today)};d.dispatchEvent(new Event('change',{bubbles:true}));const n=document.querySelector('[data-design-editor] [data-field=design_change_note]');n.value='变更单 BG-001';n.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  let saved=null;
  for(let i=0;i<60;i++){saved=(await api('/api/sites/'+site.id)).site;if(saved.design_change_status==='in_progress'&&saved.design_change_date===today&&saved.design_change_note==='变更单 BG-001')break;await new Promise(r=>setTimeout(r,150));}
  check(saved.design_change_status==='in_progress'&&saved.design_change_date===today&&saved.design_change_note==='变更单 BG-001','design change status/date/note persist');
  check(await ev("document.querySelector('[data-design-state]').textContent.includes('办理中')"),'drawer badge reflects the changed status');
  await click('#site-drawer [data-action=close-site]');
  await wait(()=>ev("!document.querySelector('#site-drawer').open"),'drawer closed');
  await wait(()=>ev(`(()=>{const r=document.querySelector('tbody tr[data-site-row="${site.id}"]');return !!(r&&r.querySelector('[data-testid=design-change-mark]'));})()`),'design marker');
  check(await ev(`(()=>{const r=document.querySelector('tbody tr[data-site-row="${site.id}"]');return r?.textContent.includes('设计变更 · 办理中');})()`),'ledger main-workflow cell shows the design-change marker');
  await click(`tbody tr[data-site-row="${site.id}"] .record-name`);
  await wait(()=>ev("document.querySelector('#site-drawer').open"),'drawer reopened');
  check(await ev("document.querySelector('[data-design-editor] [data-field=design_change_note]').value==='变更单 BG-001'"),'design change survives reopening');
  await ev("(()=>{const s=document.querySelector('[data-design-editor] [data-field=design_change_status]');s.value='na';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
  for(let i=0;i<60;i++){saved=(await api('/api/sites/'+site.id)).site;if(saved.design_change_status==='na')break;await new Promise(r=>setTimeout(r,150));}
  check(saved.design_change_status==='na','design change can return to 不涉及');
  await click('#site-drawer [data-action=close-site]');await wait(()=>ev("!document.querySelector('#site-drawer').open"),'closed again');
  check(!(await ev(`document.querySelector('tbody tr[data-site-row="${site.id}"]').textContent.includes('设计变更 ·')`)),'marker disappears when 不涉及');
  await api('/api/sites/'+site.id,'PATCH',{design_change_status:'na',design_change_date:'',design_change_note:''});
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
