// Fixture-only check: requisition Excel import (template + upload -> draft documents as needs_review).
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL for write-enabled test');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/material-import');
const FILE=process.env.IMPORT_FILE||path.join(OUT,'import.xlsx');
const STAMP=process.env.IMPORT_STAMP||'TEST';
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
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,timer=setTimeout(()=>{calls.delete(id);reject(Error('CDP timeout '+method));},18000);calls.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
async function ev(expression){const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value;}
async function wait(fn,label,timeout=25000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);}
async function intercept(params){const {requestId,request}=params;const url=request.url;try{if(/^https?:/.test(url)&&new URL(url).origin!==BASE){report.external_requests.push({method:request.method,url});await send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});return;}if(!['GET','HEAD'].includes(request.method))report.browser_writes.push({method:request.method,url});await send('Fetch.continueRequest',{requestId});}catch(error){report.errors.push(String(error));await send('Fetch.failRequest',{requestId,errorReason:'Failed'}).catch(()=>{});}}
const click=s=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)throw new Error('Missing '+${JSON.stringify(s)});e.click();})()`);
try{
  await fs.mkdir(OUT,{recursive:true});
  boot=await api('/api/bootstrap');validateBoot(boot);
  const siteCountBefore=boot.sites.length;
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('DOM.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=materials]')"),'shell');
  await click('button[data-view=materials]');await wait(()=>ev("document.querySelectorAll('tbody[data-material-document]').length>0"),'ledger');
  check(await ev("!!document.querySelector('[data-testid=materials-import-documents]')"),'materials page exposes 批量导入申领单据');
  await click('[data-testid=materials-import-documents]');
  await wait(()=>ev("document.querySelector('#material-import-dialog').open"),'import dialog opens');
  check(await ev("document.querySelector('[data-testid=material-import-template-link]')?.getAttribute('href')==='/api/materials/import-template'"),'dialog links the requisition Excel template');
  const doc=await send('DOM.getDocument',{depth:1});
  const node=(await send('DOM.querySelector',{nodeId:doc.root.nodeId,selector:'#material-import-file'})).nodeId;
  await send('DOM.setFileInputFiles',{nodeId:node,files:[FILE]});
  check(await ev("document.querySelector('#material-import-file').files.length===1"),'workbook attached');
  await click('#material-import-submit');
  await wait(()=>ev("document.querySelector('#material-import-result').textContent.includes('成功导入 2 张单据')"),'import reports two documents',60000);
  const docs=(await api('/api/materials/bootstrap')).documents.filter(d=>String(d.number||'').startsWith('IMP-'+STAMP));
  check(docs.length===2,'two requisitions exist after import');
  const a=docs.find(d=>d.number.endsWith('-A')),b=docs.find(d=>d.number.endsWith('-B'));
  check(!!a&&a.status==='needs_review'&&a.lines.length===2,'document A keeps two material lines as needs_review');
  check(!!a&&a.lines.some(l=>l.allocations.some(x=>x.external_site_name==='外部施工-测试站'&&x.external_site_team==='施工三队'&&x.external_site_project==='转交项目')),'external allocation imported');
  check(!!a&&a.lines.some(l=>l.allocations.some(x=>x.site_id)),'ledger site allocation resolved by site code');
  check(!!b&&b.lines.length===1&&b.status==='needs_review','document B imported as a single-line needs_review');
  const after=await api('/api/bootstrap');
  check(after.sites.length===siteCountBefore,'import creates no site records');
  check(report.external_requests.length===0,'zero external requests');
  check(report.errors.length===0,'no uncaught JavaScript exceptions');
  for(const d of docs)await api('/api/materials/documents/'+d.id,'DELETE').catch(async()=>{const resp=await fetch(BASE+'/api/materials/documents/'+d.id,{method:'DELETE',headers:{'X-Local-Token':boot.token}});if(!resp.ok)throw Error('cleanup failed '+resp.status);});
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;
}catch(error){
  report.status='failed';report.verified_at=new Date().toISOString();report.failure=String(error.stack||error);throw error;
}finally{
  await fs.mkdir(OUT,{recursive:true});await fs.writeFile(path.join(OUT,'ui.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,verified_at:report.verified_at,checks:report.checks.length,browser_writes:report.browser_writes.length,external:report.external_requests.length,errors:report.errors.length},null,2));
  if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});await Promise.all([...inFlight]);if(ws)ws.close();
}
