// Fixture-only check: filtered material export uses the current UI filter exactly.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL for write-enabled test');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/material-export');
const DOWNLOADS=path.join(OUT,'downloads');
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'';
const report={status:'running',started_at:new Date().toISOString(),url:BASE,checks:[],browser_writes:[],external_requests:[],errors:[]};
let ws,session,target,next=0,boot;
const calls=new Map(),inFlight=new Set(),requests=[];
const key=s=>typeof s==='string'?path.win32.normalize(s).toLowerCase():'';
function check(ok,label,detail){if(!ok)throw Error('CHECK FAILED '+label+(detail===undefined?'':' '+JSON.stringify(detail)));report.checks.push(label);console.log('PASS '+label);}
async function api(route,method='GET',body){
  const response=await fetch(BASE+route,{method,redirect:'error',cache:'no-store',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/json',...(boot?.token?{'X-Local-Token':boot.token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const text=await response.text();let data=null;try{data=JSON.parse(text);}catch(_){}
  if(!response.ok)throw Object.assign(Error('API '+method+' '+route+' '+response.status+' '+text),{status:response.status});
  return data;
}
function validateBoot(b){if(key(b.meta?.db_path)!==key(EXPECTED_DB)||b.meta.schema_version!==5)throw Error('Exact fixture database/schema5 guard failed');}
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,timer=setTimeout(()=>{calls.delete(id);reject(Error('CDP timeout '+method));},18000);calls.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
async function ev(expression){const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value;}
async function wait(fn,label,timeout=25000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);}
const click=s=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)throw new Error('Missing '+${JSON.stringify(s)});if(e.disabled)throw new Error('Disabled '+${JSON.stringify(s)});e.click();})()`);
const fill=(s,v,event='input')=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)throw new Error('Missing '+${JSON.stringify(s)});e.focus();e.value=${JSON.stringify(v)};e.dispatchEvent(new Event(${JSON.stringify(event)},{bubbles:true}));})()`);
const choose=(s,v)=>fill(s,v,'change');
const line=(spec,quantity)=>({id:randomUUID(),material_name:'光缆',spec,unit:'KM',quantity,actual_quantity:null,allocations:[]});
async function makeDoc(number,status,lines){
  const id=randomUUID();await api('/api/materials/documents','POST',{id});
  const current=(await api('/api/materials/documents/'+id)).document;
  return (await api('/api/materials/documents/'+id,'PATCH',{version:current.version,number,channel:'paper',mode:'physical',status,date:'2026-12-16',person:'导出筛选测试',lines})).document;
}
try{
  await fs.rm(DOWNLOADS,{recursive:true,force:true});await fs.mkdir(DOWNLOADS,{recursive:true});
  boot=await api('/api/bootstrap');validateBoot(boot);
  const run='EXP-MAT-'+Date.now().toString(36);
  const a=await makeDoc(run+'-A','received',[line('24芯','1')]);
  const b=await makeDoc(run+'-B','draft',[line('48芯','2')]);
  const version=await fetch(CDP+'/json/version').then(r=>r.json());
  if(!version.webSocketDebuggerUrl.endsWith(EXPECTED_BROWSER)&&EXPECTED_BROWSER)throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Network.requestWillBeSent'){const url=m.params.request.url;if(/^https?:/.test(url)&&new URL(url).origin!==BASE)report.external_requests.push({method:m.params.request.method,url});requests.push({url,method:m.params.request.method,postData:m.params.request.postData||''});if(!['GET','HEAD'].includes(m.params.request.method)&&/^https?:/.test(url))report.browser_writes.push({method:m.params.request.method,url});}if(m.method==='Fetch.requestPaused'){const p=send('Fetch.continueRequest',{requestId:m.params.requestId}).catch(e=>report.errors.push(String(e)));inFlight.add(p);p.finally(()=>inFlight.delete(p));}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:DOWNLOADS},null);
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=materials]')"),'shell');
  await click('button[data-view=materials]');await wait(()=>ev(`!!document.querySelector('[data-material-document="${b.id}"]')`),'materials loaded');
  await fill('#material-search',run);
  await wait(()=>ev("document.querySelectorAll('[data-material-document]').length===2"),'keyword isolates two documents');
  check(await ev("document.querySelectorAll('[data-material-document]').length===2"),'keyword filter isolates the two test documents');
  await choose('#material-status-filter','received');
  await wait(()=>ev(`!!document.querySelector('[data-material-document="${a.id}"]')&&!document.querySelector('[data-material-document="${b.id}"]')`),'status filter isolates received document');
  check(await ev("document.querySelectorAll('[data-material-document]').length===1"),'status filter leaves one exportable document');
  check(await ev("document.querySelector('[data-testid=materials-export]').textContent.includes('（1）')"),'export button reflects filtered count');
  await click('[data-testid=materials-export]');
  await wait(async()=>{const names=await fs.readdir(DOWNLOADS);return names.some(n=>n.endsWith('.csv'));},'filtered CSV download');
  const csvName=(await fs.readdir(DOWNLOADS)).find(n=>n.endsWith('.csv'));
  const csv=await fs.readFile(path.join(DOWNLOADS,csvName),'utf8');
  check(csv.includes(a.number),'filtered CSV contains the matching document');
  check(!csv.includes(b.number),'filtered CSV excludes the document filtered out by status');
  const exportRequest=requests.filter(r=>r.url.endsWith('/api/materials/export')&&r.method==='POST').at(-1);
  check(!!exportRequest,'export uses POST /api/materials/export');
  let body=null;try{body=JSON.parse(exportRequest.postData||'{}');}catch(_){}
  check(Array.isArray(body?.doc_ids)&&body.doc_ids.length===1&&body.doc_ids[0]===a.id,'export request carries only the filtered document ID');
  check(report.external_requests.length===0,'zero external requests');
  check(report.errors.length===0,'no uncaught JavaScript exceptions');
  await Promise.all([a,b].map(d=>api('/api/materials/documents/'+d.id,'DELETE')));
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;
}catch(error){
  report.status='failed';report.verified_at=new Date().toISOString();report.failure=String(error.stack||error);throw error;
}finally{
  await fs.mkdir(OUT,{recursive:true});await fs.writeFile(path.join(OUT,'ui.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,verified_at:report.verified_at,checks:report.checks.length,browser_writes:report.browser_writes.length,external:report.external_requests.length,errors:report.errors.length},null,2));
  if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});await Promise.all([...inFlight]);if(ws)ws.close();
}
