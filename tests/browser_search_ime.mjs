// Fixture-only check: Chinese IME composition must not be interrupted by filter re-renders.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/search-ime');
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'6aaf0603-2bc4-408e-81f5-6051ed85b7b3';
const report={status:'running',started_at:new Date().toISOString(),url:BASE,checks:[],external_requests:[],errors:[]};
let ws,session,target,next=0;
const calls=new Map(),inFlight=new Set();
const key=s=>typeof s==='string'?path.win32.normalize(s).toLowerCase():'';
function check(ok,label,detail){if(!ok)throw Error('CHECK FAILED '+label+(detail===undefined?'':' '+JSON.stringify(detail)));report.checks.push(label);console.log('PASS '+label);}
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,timer=setTimeout(()=>{calls.delete(id);reject(Error('CDP timeout '+method));},18000);calls.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
async function ev(expression){const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value;}
async function wait(fn,label,timeout=20000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);}
async function intercept(params){const {requestId,request}=params;const url=request.url;try{if(/^https?:/.test(url)&&new URL(url).origin!==BASE){report.external_requests.push({method:request.method,url});await send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});return;}await send('Fetch.continueRequest',{requestId});}catch(error){report.errors.push(String(error));await send('Fetch.failRequest',{requestId,errorReason:'Failed'}).catch(()=>{});}}
try{
  await fs.mkdir(OUT,{recursive:true});
  const boot=await fetch(BASE+'/api/bootstrap').then(r=>r.json());
  const keyword=boot.sites[0].name.slice(0,10);const partial=keyword.slice(0,4);
  if(key(boot.meta.db_path)!==key(EXPECTED_DB)||boot.meta.schema_version!==5)throw Error('Exact fixture guard failed');
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=ledger]')"),'shell');
  await ev("document.querySelector('button[data-view=ledger]').click()");
  await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>0"),'ledger rows');
  const total=await ev("document.querySelectorAll('tbody tr[data-site-row]').length");
  check(total>0,'ledger rows present');
  await ev("(()=>{const i=document.querySelector('#keyword-filter');i.value='';i.dispatchEvent(new Event('input',{bubbles:true}));})()");
  await new Promise(r=>setTimeout(r,300));
  await ev("(()=>{const i=document.querySelector('#keyword-filter');i.dataset.imeMarker='1';i.focus();})()");
  await ev(`(()=>{const i=document.querySelector('#keyword-filter');i.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true,data:''}));i.value=${JSON.stringify(partial)};i.dispatchEvent(new InputEvent('input',{bubbles:true,isComposing:true,data:${JSON.stringify(partial)}}));})()`);
  await new Promise(r=>setTimeout(r,350));
  check(await ev("document.querySelector('#keyword-filter')?.dataset.imeMarker==='1'"),'search input survives an in-composition keystroke');
  check(await ev(`document.querySelector('#keyword-filter')?.value===${JSON.stringify(partial)}`),'composed text stays in the same input');
  check(await ev("document.activeElement?.id==='keyword-filter'"),'search input keeps focus during composition');
  await ev(`(()=>{const i=document.querySelector('#keyword-filter');i.value=${JSON.stringify(keyword)};i.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:${JSON.stringify(keyword)}}));i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>0&&document.querySelectorAll('tbody tr[data-site-row]').length<"+total+"&&document.querySelector('#keyword-filter')?.value==="+JSON.stringify(keyword)),'filtered rows after composition');
  check(await ev(`document.querySelector('#keyword-filter')?.value===${JSON.stringify(keyword)}`),'committed keyword is kept after re-render');
  check(await ev("document.activeElement?.id==='keyword-filter'"),'focus returns to the search input after filtering');
  await ev("(()=>{const i=document.querySelector('#keyword-filter');i.value='';i.dispatchEvent(new Event('input',{bubbles:true}));})()");
  await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length==="+total),'rows restored');
  check(await ev("document.querySelector('#keyword-filter')?.value===''"),'clearing the keyword restores the full list');
  check(report.external_requests.length===0,'zero external requests');
  check(report.errors.length===0,'no uncaught JavaScript exceptions');
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;
}catch(error){
  report.status='failed';report.verified_at=new Date().toISOString();report.failure=String(error.stack||error);throw error;
}finally{
  await fs.mkdir(OUT,{recursive:true});await fs.writeFile(path.join(OUT,'ui.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,verified_at:report.verified_at,checks:report.checks.length,external:report.external_requests.length,errors:report.errors.length},null,2));
  if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});await Promise.all([...inFlight]);if(ws)ws.close();
}
