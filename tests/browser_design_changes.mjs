// Fixture-only check: design-change aggregation page and inline processing.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/design-page');
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'6aaf0603-2bc4-408e-81f5-6051ed85b7b3';
const report={status:'running',started_at:new Date().toISOString(),url:BASE,checks:[],browser_writes:[],external_requests:[],errors:[]};
let ws,session,target,next=0,boot,original=null,originalTicket=null;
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
  const site=boot.sites.find(s=>s.project_id && (s.design_change_status||'na')==='na');
  original={status:site.design_change_status||'na',date:site.design_change_date||'',note:site.design_change_note||''};
  await api('/api/sites/'+site.id,'PATCH',{design_change_status:'not_started',design_change_date:'2026-11-19',design_change_note:'用料差异自动汇总测试'});
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=design]')"),'shell');
  await click('button[data-view=design]');await wait(()=>ev("!!document.querySelector('.design-page')"),'design page');
  check(await ev(`!!document.querySelector('tr[data-design-site="${site.id}"]')`),'marked site appears in the design-change page');
  check(await ev("document.querySelector('.design-stat strong').textContent!=='0'"),'design page shows a pending count');
  const headers=await ev(`JSON.stringify([...document.querySelectorAll('.design-table thead th')].map(t=>t.textContent.trim()))`);
  check(!headers.includes('完成时限')&&!headers.includes('预计费用'),'design page drops the due/cost columns');
  check(await ev(`(()=>{const c=document.querySelector('.design-site-cell');return !!c&&getComputedStyle(c).whiteSpace==='normal'&&!c.querySelector('.record-code');})()`),'site cell wraps long names without the code subtitle');
  check(await ev(`document.querySelectorAll('.design-table thead th[data-col]').length===7&&document.querySelectorAll('.design-table thead .site-col-resize').length===7`),'design table exposes column resize handles');
  await ev(`(()=>{localStorage.removeItem('telecom.design-columns.v1');const th=document.querySelector('.design-table thead th[data-col=site]');const h=th.querySelector('.site-col-resize');const r=h.getBoundingClientRect();const x=r.x+4,y=r.y+4;h.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button:0,clientX:x,clientY:y,pointerId:7}));document.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,clientX:x+60,clientY:y}));document.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));})()`);
  const designWidths=await ev(`(()=>{const saved=JSON.parse(localStorage.getItem('telecom.design-columns.v1')||'{}');return JSON.stringify({site:saved.site,applied:document.querySelector('.design-table thead th[data-col=site]').style.width});})()`);
  const dw=JSON.parse(designWidths);
  check(dw.site>100&&dw.applied===dw.site+'px','design table column width drags, applies, and persists');
  await ev(`(()=>{const th=document.querySelector('.design-table thead th[data-col=site]');const r=th.getBoundingClientRect();const x=r.x+4,y=r.y+4;th.querySelector('.site-col-resize').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button:0,clientX:x,clientY:y,pointerId:8}));document.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,clientX:x-40,clientY:y}));document.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));localStorage.removeItem('telecom.design-columns.v1');})()`);
  await ev(`(()=>{const s=document.querySelector('[data-design-page-status="${site.id}"]');s.value='in_progress';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await wait(async()=>((await api('/api/sites/'+site.id)).site.design_change_status==='in_progress'),'status updated');
  check(true,'status can be updated from the design-change page');
  await ev(`(()=>{const n=document.querySelector('[data-design-page-note="${site.id}"]');n.value='统一处理备注';n.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await wait(async()=>((await api('/api/sites/'+site.id)).site.design_change_note==='统一处理备注'),'note updated');
  check(true,'note can be updated from the design-change page');
  await click('[data-action=design-filter][data-filter=done]');await wait(()=>ev("document.querySelector('[data-action=design-filter][data-filter=done]').classList.contains('is-active')"),'done filter');
  check(true,'design-change status filters work');
  await click('[data-action=design-filter][data-filter=active]');await wait(()=>ev("document.querySelector('[data-action=design-filter][data-filter=active]').classList.contains('is-active')"),'active filter');
  const bootSite=boot.sites.find(s=>s.id===site.id);
  originalTicket={...(bootSite?.design_ticket||{owner:'',due_date:'',cost:'',ticket_no:''})};
  await ev(`(()=>{const o=document.querySelector('[data-design-page-owner="${site.id}"]');o.value='测试负责人';o.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await wait(async()=>((await api('/api/sites/'+site.id)).site.design_ticket?.owner==='测试负责人'),'ticket owner updated');
  check(true,'ticket owner can be edited from the design-change page');
  await api('/api/sites/'+encodeURIComponent(site.id)+'/design-ticket','PATCH',{due_date:'2020-01-01'});
  check((await api('/api/sites/'+site.id)).site.design_ticket?.due_date==='2020-01-01','ticket due updated');
  await send('Page.navigate',{url:BASE});await wait(()=>ev("!!document.querySelector('button[data-view=design]')"),'shell reloaded');
  await click('button[data-view=design]');await wait(()=>ev("!!document.querySelector('.design-page')"),'design page reloaded');
  await wait(()=>ev(`!!document.querySelector('tr[data-design-site="${site.id}"].is-overdue')`),'overdue class');
  check(true,'active ticket with a past due date marks the row overdue');
  await api('/api/sites/'+encodeURIComponent(site.id)+'/design-ticket','PATCH',{cost:'1234.5'});
  const mergedTicket=(await api('/api/sites/'+site.id)).site.design_ticket;
  check(mergedTicket?.owner==='测试负责人'&&mergedTicket?.due_date==='2020-01-01'&&Number(mergedTicket?.cost)===1234.5,'single-field ticket patches merge without wiping other fields');
  await click(`tr[data-design-site="${site.id}"] .record-name`);await wait(()=>ev("document.querySelector('#site-drawer').open"),'drawer');
  check(true,'design-change row opens the site drawer');
  await wait(()=>ev("!!document.querySelector('[data-design-editor=design] [data-ticket-field=ticket_no]')"),'drawer ticket fields');
  check(await ev("(()=>{const f=document.querySelector('[data-ticket-field=owner]');return f&&f.value==='测试负责人';})()"),'drawer shows the ticket owner');
  await ev(`(()=>{const n=document.querySelector('[data-ticket-field=ticket_no]');n.value='BG-TEST-001';n.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await wait(async()=>((await api('/api/sites/'+site.id)).site.design_ticket?.ticket_no==='BG-TEST-001'),'ticket_no updated from drawer');
  check(true,'ticket number can be edited from the drawer design-change card');
  await ev(`(()=>{const d=document.querySelector('[data-ticket-field=due_date]');d.value='2099-01-01';d.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await wait(async()=>((await api('/api/sites/'+site.id)).site.design_ticket?.due_date==='2099-01-01'),'due cleared overdue');
  await click('[data-action=drawer-close]');await wait(()=>ev("!document.querySelector('#site-drawer').open"),'drawer closed');
  await click(`tr[data-design-site="${site.id}"] .record-name`);await wait(()=>ev("document.querySelector('#site-drawer').open"),'drawer reopened');
  check(await ev("!document.querySelector('[data-design-editor=design] .node-editor-state').textContent.includes('已逾期')"),'moving the due date into the future clears the overdue flag');
  check(report.external_requests.length===0,'zero external requests');
  check(report.errors.length===0,'no uncaught JavaScript exceptions');
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;
}catch(error){
  report.status='failed';report.verified_at=new Date().toISOString();report.failure=String(error.stack||error);throw error;
}finally{
  try{if(boot&&original!==null)await api('/api/sites/'+site.id,'PATCH',{design_change_status:original.status,design_change_date:original.date,design_change_note:original.note});}catch(_){}
  try{if(boot&&originalTicket)await api('/api/sites/'+encodeURIComponent(site.id)+'/design-ticket','PATCH',originalTicket);}catch(_){}
  await fs.mkdir(OUT,{recursive:true});await fs.writeFile(path.join(OUT,'ui.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,checks:report.checks.length,browser_writes:report.browser_writes.length,external:report.external_requests.length,errors:report.errors.length},null,2));
  if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});await Promise.all([...inFlight]);if(ws)ws.close();
}
