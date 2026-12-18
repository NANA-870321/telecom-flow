import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE='http://127.0.0.1:8767';
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/ledger-query');
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'452c5fda-4e0f-4ac9-a73d-2a5b9ce2c28f';
const report={status:'running',started_at:new Date().toISOString(),checks:[],errors:[]};
let ws,session,target,next=0;
const calls=new Map();
const key=s=>typeof s==='string'?path.win32.normalize(s).toLowerCase():'';
function check(ok,label,detail){if(!ok)throw Error('CHECK FAILED '+label+(detail===undefined?'':' '+JSON.stringify(detail)));report.checks.push(label);console.log('PASS '+label);}
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,timer=setTimeout(()=>{calls.delete(id);reject(Error('CDP timeout '+method));},25000);calls.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
async function ev(expression){const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value;}
async function wait(fn,label,timeout=20000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);}
const qcount=()=>ev("performance.getEntriesByType('resource').filter(e=>e.name.includes('/api/sites/query')).length");
const rows=()=>ev("document.querySelectorAll('.site-ledger-table tbody tr').length");
try{
  await fs.mkdir(OUT,{recursive:true});
  const boot=await fetch(BASE+'/api/bootstrap').then(r=>r.json());
  if(key(boot.meta.db_path)!==key(EXPECTED_DB)||boot.meta.schema_version!==5)throw Error('fixture guard failed');
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('dedicated Chrome UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session&&m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:BASE+'/?v=ledgerq'});await wait(()=>ev("!!document.querySelector('.nav-item[data-view=ledger]')"),'app ready');
  await wait(()=>ev("Number(document.querySelector('.nav-item[data-view=ledger] .nav-count')?.textContent||0)>1000"),'data loaded');
  await ev("document.querySelector('.nav-item[data-view=ledger]').click()");
  await wait(async()=>await rows()>0,'first page');await new Promise(r=>setTimeout(r,300));
  check(await qcount()>=1,'ledger fetches /api/sites/query');
  const total=await ev("Number(document.querySelector('.panel-heading .count-pill')?.textContent.replace(/,/g,'')||0)");
  check(total>1000,'server total is used',total);
  const first=await ev("document.querySelector('.site-ledger-table tbody tr .record-name')?.textContent.trim()");
  await ev("document.querySelector('[data-page=\"2\"]').click()");await wait(()=>ev("document.querySelector('.pagination .number')?.textContent.trim().startsWith('2 /')"),'page 2');
  await wait(async()=>await rows()>0,'page 2 rows');await new Promise(r=>setTimeout(r,200));
  check(await qcount()>=2,'page 2 issues a second query');
  const second=await ev("document.querySelector('.site-ledger-table tbody tr .record-name')?.textContent.trim()");
  check(first!==second,'page 2 shows different rows',{first,second});
  await ev("(()=>{const i=document.querySelector('#keyword-filter');i.value='君盛嘉苑';i.dispatchEvent(new Event('input',{bubbles:true}));})()");
  await wait(()=>ev("document.querySelector('.panel-heading .count-pill')?.textContent.trim()==='2'"),'keyword filtered total');
  check(await ev("[...document.querySelectorAll('.site-ledger-table tbody tr .record-name')].every(e=>e.textContent.includes('君盛嘉苑'))"),'keyword filter applied server-side');
  await ev("document.querySelector('#keyword-filter').value='';document.querySelector('#keyword-filter').dispatchEvent(new Event('input',{bubbles:true}))");
  await new Promise(r=>setTimeout(r,500));
  await send('Page.navigate',{url:BASE+'/?v=ledgerclient&ledger=client'});await wait(()=>ev("!!document.querySelector('.nav-item[data-view=ledger]')"),'client ready');await wait(()=>ev("Number(document.querySelector('.nav-item[data-view=ledger] .nav-count')?.textContent||0)>1000"),'client data');
  await ev("document.querySelector('.nav-item[data-view=ledger]').click()");await wait(async()=>await rows()>0,'client rows');
  check(await qcount()===0,'ledger=client bypasses the query API');
  check(report.errors.length===0,'no uncaught JavaScript exceptions');
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;
}catch(error){report.status='failed';report.failure=String(error.stack||error);throw error;}
finally{await fs.mkdir(OUT,{recursive:true});await fs.writeFile(path.join(OUT,'ui.json'),JSON.stringify(report,null,2));console.log(JSON.stringify({status:report.status,checks:report.checks.length,errors:report.errors.length}));if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});if(ws)ws.close();}
