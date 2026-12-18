// Fixture-only check: manual column resizing for the daily usage report.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/usage-column-resize');
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'6aaf0603-2bc4-408e-81f5-6051ed85b7b3';
const report={status:'running',started_at:new Date().toISOString(),url:BASE,checks:[],browser_writes:[],external_requests:[],errors:[]};
let ws,session,target,next=0,boot,createdUsage=null;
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
  await wait(()=>ev("!!document.querySelector('button[data-view=usage]')&&document.readyState==='complete'"),'page reloaded');
}
async function intercept(params){const {requestId,request}=params;const url=request.url;try{if(/^https?:/.test(url)&&new URL(url).origin!==BASE){report.external_requests.push({method:request.method,url});await send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});return;}if(!['GET','HEAD'].includes(request.method))report.browser_writes.push({method:request.method,url});await send('Fetch.continueRequest',{requestId});}catch(error){report.errors.push(String(error));await send('Fetch.failRequest',{requestId,errorReason:'Failed'}).catch(()=>{});}}
const click=s=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)throw new Error('Missing '+${JSON.stringify(s)});e.click();})()`);
const widthsExpr="(()=>{const get=k=>Math.round(document.querySelector(`.usage-table th[data-col=${k}]`).getBoundingClientRect().width);return {date:get('date'),material:get('material'),spec:get('spec'),unit:get('unit'),quantity:get('quantity'),variance:get('variance'),sites:get('sites'),detail:get('detail')};})()";
try{
  await fs.mkdir(OUT,{recursive:true});
  boot=await api('/api/bootstrap');validateBoot(boot);
  const site=boot.sites.find(s=>s.project_id)||boot.sites[0];
  createdUsage=await api('/api/sites/'+site.id+'/material-usages','POST',{usage_date:new Date().toISOString().slice(0,10),material_name:'列宽测试光缆',spec:'GYTA-24',unit:'米',quantity:'10',status:'confirmed',note:'列宽测试'});
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:BASE});await wait(()=>ev("!!document.querySelector('button[data-view=usage]')"),'shell');
  await ev("localStorage.removeItem('telecom.usage-columns.v1')");await reloadAndWait();
  await click('button[data-view=usage]');await wait(()=>ev("!!document.querySelectorAll('.usage-table tbody tr').length&&!!document.querySelector('.usage-table th[data-col=material] .site-col-resize')"),'usage rows and resize handles');
  const before=await ev(widthsExpr);
  const rowBefore=await ev("Math.round(document.querySelector('.usage-table tbody tr').getBoundingClientRect().height)");
  const othersBefore={...before};delete othersBefore.material;
  const handle=await ev("(()=>{const h=document.querySelector('.usage-table th[data-col=material] .site-col-resize');const r=h.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()");
  await send('Input.dispatchMouseEvent',{type:'mousePressed',x:handle.x,y:handle.y,button:'left',clickCount:1});
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:handle.x+80,y:handle.y,button:'left',buttons:1});
  await send('Input.dispatchMouseEvent',{type:'mouseReleased',x:handle.x+80,y:handle.y,button:'left',clickCount:1});
  await new Promise(r=>setTimeout(r,300));
  const after=await ev(widthsExpr);
  const stored=await ev("JSON.parse(localStorage.getItem('telecom.usage-columns.v1')||'{}').material");
  check(after.material>before.material+50,'dragging widens the usage material column',{before,after});
  check(Object.keys(othersBefore).every(k=>Math.abs(after[k]-othersBefore[k])<1.5),'dragging one usage column keeps the other columns unchanged',{othersBefore,after});
  check(Number(stored)>0,'custom usage column width persisted in localStorage',stored);
  check(await ev("(()=>{const w=document.querySelector('.usage-table').closest('.table-wrap');return w.scrollWidth>w.clientWidth;})()"),'widening a usage column enables horizontal scrolling in the table wrap');
  const rowAfter=await ev("Math.round(document.querySelector('.usage-table tbody tr').getBoundingClientRect().height)");
  check(rowAfter>=rowBefore-1,'usage row height stays stable while widening a column',{rowBefore,rowAfter});
  await reloadAndWait();
  await click('button[data-view=usage]');await wait(()=>ev("!!document.querySelectorAll('.usage-table tbody tr').length"),'usage after reload');
  const persisted=await ev("Math.round(document.querySelector('.usage-table th[data-col=material]').getBoundingClientRect().width)");
  check(Math.abs(persisted-after.material)<2,'custom usage column width survives reload',{persisted,material:after.material});
  await ev("(()=>{const h=document.querySelector('.usage-table th[data-col=date] .site-col-resize');h.focus();h.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));})()");
  await new Promise(r=>setTimeout(r,200));
  const keyWidth=await ev("Math.round(document.querySelector('.usage-table th[data-col=date]').getBoundingClientRect().width)");
  check(keyWidth>before.date+5,'keyboard arrow right widens the usage date column',{keyWidth,before:before.date});
  check(await ev("Number(JSON.parse(localStorage.getItem('telecom.usage-columns.v1')||'{}').date)>0"),'keyboard-adjusted usage column width is persisted');
  await ev("document.querySelector('.usage-table th[data-col=material] .site-col-resize').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))");
  await new Promise(r=>setTimeout(r,250));
  check(await ev("!localStorage.getItem('telecom.usage-columns.v1')"),'double-click resets usage column widths');
  const reset=await ev(widthsExpr);
  check(Math.abs(reset.material-before.material)<2&&Math.abs(reset.date-before.date)<2,'double-click restores default usage column widths',{before,reset});
  check(await ev("[...document.querySelectorAll('.usage-table th[data-col]')].every(th=>!th.style.width)"),'reset clears inline usage column widths');
  check(report.external_requests.length===0,'zero external requests');
  check(report.errors.length===0,'no uncaught JavaScript exceptions');
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;
}catch(error){
  report.status='failed';report.verified_at=new Date().toISOString();report.failure=String(error.stack||error);throw error;
}finally{
  if(createdUsage?.usage?.id) await api('/api/material-usages/'+createdUsage.usage.id,'DELETE').catch(()=>{});
  await fs.mkdir(OUT,{recursive:true});await fs.writeFile(path.join(OUT,'ui.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,checks:report.checks.length,browser_writes:report.browser_writes.length,external:report.external_requests.length,errors:report.errors.length},null,2));
  if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});await Promise.all([...inFlight]);if(ws)ws.close();
}
