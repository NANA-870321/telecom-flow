// Fixture-only check: manual site-ledger column resizing with auto row height, persistence and reset.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/site-column-resize');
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
async function reloadAndWait(){
  await send('Page.reload');
  await new Promise(r=>setTimeout(r,900));
  await wait(()=>ev("!!document.querySelector('button[data-view=ledger]')&&document.readyState==='complete'"),'page reloaded');
}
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
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:BASE});await wait(()=>ev("!!document.querySelector('button[data-view=ledger]')"),'shell');
  await click('button[data-view=ledger]');await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>0"),'ledger rows');
  await ev("localStorage.removeItem('telecom.site-columns.v1')");await reloadAndWait();
  await click('button[data-view=ledger]');await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>0"),'ledger again');
  const before=await ev("(()=>{const th=document.querySelector('.site-ledger-table th[data-col=name]');const row=document.querySelector('tbody tr[data-site-row]');return {width:th.getBoundingClientRect().width,height:row.getBoundingClientRect().height};})()");
  const otherWidths=()=>ev("(()=>{const get=k=>document.querySelector(`.site-ledger-table th[data-col=${k}]`).getBoundingClientRect().width;return {type:get('type'),project:get('project'),taskcode:get('taskcode'),company:get('company')};})()");
  const othersBefore=await otherWidths();
  const handle=await ev("(()=>{const h=document.querySelector('.site-ledger-table th[data-col=name] .site-col-resize');const r=h.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()");
  await send('Input.dispatchMouseEvent',{type:'mousePressed',x:handle.x,y:handle.y,button:'left',clickCount:1});
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:handle.x-120,y:handle.y,button:'left',buttons:1});
  await send('Input.dispatchMouseEvent',{type:'mouseReleased',x:handle.x-120,y:handle.y,button:'left',clickCount:1});
  await new Promise(r=>setTimeout(r,300));
  const after=await ev("(()=>{const th=document.querySelector('.site-ledger-table th[data-col=name]');const row=document.querySelector('tbody tr[data-site-row]');return {width:th.getBoundingClientRect().width,height:row.getBoundingClientRect().height,stored:JSON.parse(localStorage.getItem('telecom.site-columns.v1')||'{}').name};})()");
  check(after.width<before.width-60,'dragging narrows the site name column',{before,after});
  check(after.height>=before.height-0.5,'row height does not shrink when the name column is narrowed',{before,after});
  check(Number(after.stored)>0,'custom width persisted in localStorage',after.stored);
  const othersAfter=await otherWidths();
  check(Object.keys(othersBefore).every(key=>Math.abs(othersAfter[key]-othersBefore[key])<1.5),'dragging one column keeps every other column width unchanged',{othersBefore,othersAfter});
  await reloadAndWait();
  await click('button[data-view=ledger]');await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>0"),'ledger restored');
  const persisted=await ev("document.querySelector('.site-ledger-table th[data-col=name]').getBoundingClientRect().width");
  check(Math.abs(persisted-after.width)<2,'custom width survives reload',{persisted,after:after.width});
  await click('button[data-view=unassigned]');await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>=0&&!!document.querySelector('.site-ledger-table')"),'unassigned');
  const unassignedWidth=await ev("document.querySelector('.site-ledger-table th[data-col=name]').getBoundingClientRect().width");
  check(Math.abs(unassignedWidth-after.width)<2,'unassigned ledger shares the custom widths',{unassignedWidth});
  await ev("localStorage.setItem('telecom.site-columns.v1',JSON.stringify({dispatch:110,type:90,name:220}))");
  await reloadAndWait();
  await click('button[data-view=ledger]');await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>0"),'ledger after stale widths');
  const staleBefore=await otherWidths();
  const staleHandle=await ev("(()=>{const h=document.querySelector('.site-ledger-table th[data-col=name] .site-col-resize');const r=h.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()");
  await send('Input.dispatchMouseEvent',{type:'mousePressed',x:staleHandle.x,y:staleHandle.y,button:'left',clickCount:1});
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:staleHandle.x-60,y:staleHandle.y,button:'left',buttons:1});
  await send('Input.dispatchMouseEvent',{type:'mouseReleased',x:staleHandle.x-60,y:staleHandle.y,button:'left',clickCount:1});
  await new Promise(r=>setTimeout(r,300));
  const staleAfter=await otherWidths();
  check(Object.keys(staleBefore).every(key=>Math.abs(staleAfter[key]-staleBefore[key])<1.5),'stale pre-column-change widths are rebuilt so other columns stay fixed',{staleBefore,staleAfter});
  await click('[data-action=reset-site-columns]');
await wait(()=>ev("!document.querySelector('.site-ledger-table th[data-col=name]').style.width"),'reset widths');
  check(await ev("!localStorage.getItem('telecom.site-columns.v1')"),'reset clears stored widths');
  const managerInfo=await ev("(()=>{const th=document.querySelector('.site-ledger-table th[data-col=manager]');const rows=document.querySelectorAll('tbody tr[data-site-row]').length;return {head:th?.textContent.trim(),cells:document.querySelectorAll('tbody tr[data-site-row] td[data-col=manager]').length,rows};})()");
  check(managerInfo.head==='施工队长','ledger has a 施工队长 column',managerInfo);
  check(managerInfo.cells===managerInfo.rows,'every ledger row renders the 施工队长 cell',managerInfo);
  await click('tbody tr[data-site-row] .record-name');
  await wait(()=>ev("!!document.querySelector('[data-field=construction_manager]')"),'manager field in base info');
  check(await ev("document.querySelector('[data-field=construction_manager]').getAttribute('data-field')==='construction_manager'"),'base info contains an editable 施工队长 field');
  await click('[data-action=drawer-close]');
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
