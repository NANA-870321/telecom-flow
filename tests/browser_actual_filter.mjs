// Fixture-only check: actual-completion filter (date / range / empty / not-empty).
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/actual-filter');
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
const total=()=>ev("(()=>{const m=document.querySelector('.panel-footer')?.textContent.match(/([0-9][0-9,]*)/);return m?Number(m[1].replace(/,/g,'')):-1;})()");
const waitTotal=(n)=>wait(()=>ev(`(()=>{const m=document.querySelector('.panel-footer')?.textContent.match(/([0-9][0-9,]*)/);return m?Number(m[1].replace(/,/g,''))===${n}:false})()`),`total ${n}`);
try{
  await fs.mkdir(OUT,{recursive:true});
  boot=await api('/api/bootstrap');validateBoot(boot);
  const dates=boot.sites.map(s=>String(s.actual_completed_at||'').slice(0,10));
  const withDate=dates.filter(Boolean), emptyCount=dates.filter(v=>!v).length;
  const freq=new Map();for(const d of withDate)freq.set(d,(freq.get(d)||0)+1);
  const [pickDate,pickCount]=[...freq.entries()].sort((a,b)=>b[1]-a[1])[0];
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:900,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=ledger]')"),'shell');
  await click('button[data-view=ledger]');await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>0"),'ledger');
  check(await ev("!!document.querySelector('#actual-mode')"),'actual-completion filter is present');
  const rowLayout=await ev("(()=>{const row=document.querySelector('.ledger-filters');const fields=[...row.querySelectorAll('.ledger-filter-field')];return {height:Math.round(row.getBoundingClientRect().height),tops:[...new Set(fields.map(f=>Math.round(f.getBoundingClientRect().top)))],fields:fields.length,scroll:row.scrollWidth<=row.clientWidth+2};})()");
  check(rowLayout.height<90&&rowLayout.fields===8&&rowLayout.scroll&&Math.max(...rowLayout.tops)-Math.min(...rowLayout.tops)<=2,'all ledger filters stay on a single row',rowLayout);
  await click('#type-filter-trigger');await wait(()=>ev("!document.querySelector('[data-multi-kind=ledger-type] .multi-menu').hidden"),'type menu open');
  const typeMenu=await ev("(()=>{const menu=document.querySelector('[data-multi-kind=ledger-type] .multi-menu');const row=document.querySelector('.ledger-filters');const rect=menu.getBoundingClientRect();return {height:Math.round(rect.height),bottom:Math.round(rect.bottom),rowBottom:Math.round(row.getBoundingClientRect().bottom),overflow:getComputedStyle(row).overflow,options:menu.querySelectorAll('.multi-option').length};})()");
  check(typeMenu.height>150&&typeMenu.bottom>typeMenu.rowBottom&&typeMenu.overflow==='visible'&&typeMenu.options>=2,'engineering type dropdown floats outside the filter row',typeMenu);
  await click('#type-filter-trigger');
  const allTotal=await total();
  await ev("(()=>{const s=document.querySelector('#actual-mode');s.value='notempty';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await wait(()=>ev("document.querySelector('#actual-mode').value==='notempty'"),'notempty applied');await waitTotal(withDate.length);
  check((await total())===withDate.length,'不为空 shows exactly sites with an actual date',{ui:await total(),expected:withDate.length});
  await ev("(()=>{const s=document.querySelector('#actual-mode');s.value='empty';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await wait(()=>ev("document.querySelector('#actual-mode').value==='empty'"),'empty applied');await waitTotal(emptyCount);
  check((await total())===emptyCount,'空 shows exactly sites without an actual date',{ui:await total(),expected:emptyCount});
  await ev("(()=>{const s=document.querySelector('#actual-mode');s.value='on';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await wait(()=>ev("!!document.querySelector('#actual-date')"),'date input visible');
  await ev(`(()=>{const i=document.querySelector('#actual-date');i.value=${JSON.stringify(pickDate)};i.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await wait(()=>ev(`document.querySelector('#actual-date')?.value===${JSON.stringify(pickDate)}`),'date applied');await waitTotal(pickCount);
  check((await total())===pickCount,'指定日期 filters to that exact date',{ui:await total(),expected:pickCount,date:pickDate});
  await ev("(()=>{const s=document.querySelector('#actual-mode');s.value='range';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await wait(()=>ev("!!document.querySelector('#actual-from')&&!!document.querySelector('#actual-to')"),'range inputs visible');
  const sorted=[...freq.keys()].sort();
  const from=sorted[0],to=sorted[sorted.length-1];
  const rangeCount=dates.filter(v=>v&&v>=from&&v<=to).length;
  await ev(`(()=>{const f=document.querySelector('#actual-from');f.value=${JSON.stringify(from)};f.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await wait(()=>ev(`document.querySelector('#actual-from')?.value===${JSON.stringify(from)}`),'from applied');
  await ev(`(()=>{const t=document.querySelector('#actual-to');t.value=${JSON.stringify(to)};t.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await wait(()=>ev(`document.querySelector('#actual-to')?.value===${JSON.stringify(to)}`),'to applied');await waitTotal(rangeCount);
  check((await total())===rangeCount,'时间段 filters inclusively',{ui:await total(),expected:rangeCount,from,to});
  await click('[data-action=reset-filters]');
  await wait(()=>ev("document.querySelector('#actual-mode').value==='all'"),'reset');await waitTotal(allTotal);
  check((await total())===allTotal,'重置筛选 restores all sites');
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
