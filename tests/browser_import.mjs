// Fixture-only end-to-end check: Excel template download + bulk site import through the UI.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL for write-enabled import test');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/import-sites');
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'6aaf0603-2bc4-408e-81f5-6051ed85b7b3';
const meta=JSON.parse(await fs.readFile(path.join(OUT,'fixture.json'),'utf8'));
const report={status:'running',started_at:new Date().toISOString(),url:BASE,checks:[],browser_writes:[],external_requests:[],errors:[]};
let ws,session,target,next=0,boot;
const calls=new Map(),inFlight=new Set(),owned=new Set();
const key=s=>typeof s==='string'?path.win32.normalize(s).toLowerCase():'';
function check(ok,label,detail){if(!ok)throw Error('CHECK FAILED '+label+(detail===undefined?'':' '+JSON.stringify(detail)));report.checks.push(label);console.log('PASS '+label);}
async function api(route,method='GET',body){
  if(!['GET','HEAD'].includes(method)){
    const allowed=(method==='POST'&&route==='/api/sites/import')||(method==='DELETE'&&owned.has(route.split('/').pop()));
    if(!allowed)throw Error('Forbidden fixture write '+method+' '+route);
  }
  const response=await fetch(BASE+route,{method,redirect:'error',cache:'no-store',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/json',...(boot?.token?{'X-Local-Token':boot.token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const text=await response.text();let data=null;try{data=JSON.parse(text);}catch(_){}
  if(!response.ok)throw Object.assign(Error('API '+method+' '+route+' '+response.status+' '+text),{status:response.status});
  return data;
}
function validateBoot(b){if(key(b.meta?.db_path)!==key(EXPECTED_DB)||b.meta.schema_version!==5)throw Error('Exact fixture database/schema5 guard failed');}
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,timer=setTimeout(()=>{calls.delete(id);reject(Error('CDP timeout '+method));},18000);calls.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
async function ev(expression){const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value;}
async function wait(fn,label,timeout=20000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);}
async function intercept(params){
  const {requestId,request}=params;const url=request.url;
  try{
    if(/^https?:/.test(url)&&new URL(url).origin!==BASE){report.external_requests.push({method:request.method,url});await send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});return;}
    if(['GET','HEAD'].includes(request.method)||(request.method==='POST'&&new URL(url).pathname==='/api/sites/import')||(request.method==='DELETE'&&new URL(url).pathname.startsWith('/api/sites/'))){if(!['GET','HEAD'].includes(request.method))report.browser_writes.push({method:request.method,url});await send('Fetch.continueRequest',{requestId});return;}
    report.browser_writes.push({method:request.method,url});await send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});
  }catch(error){report.errors.push('intercept '+String(error));await send('Fetch.failRequest',{requestId,errorReason:'Failed'}).catch(()=>{});}
}
const click=s=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)throw new Error('Missing '+${JSON.stringify(s)});e.click();})()`);
try{
  await fs.mkdir(OUT,{recursive:true});
  boot=await api('/api/bootstrap');validateBoot(boot);
  const template=await fetch(BASE+'/api/sites/import-template',{cache:'no-store'});
  check(template.ok,'template download succeeds');
  check((template.headers.get('content-type')||'').includes('spreadsheetml'),'template is served as an xlsx file');
  const bytes=Buffer.from(await template.arrayBuffer());
  check(bytes.length>2000&&bytes[0]===0x50&&bytes[1]===0x4b,'template payload is a valid zip-based workbook');
  await fs.writeFile(path.join(OUT,'downloaded-template.xlsx'),bytes);
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('DOM.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=ledger]')"),'shell');
  await click('button[data-view=ledger]');await wait(()=>ev("!!document.querySelector('[data-testid=import-sites]')"),'ledger with import button');
  await click('[data-testid=import-sites]');await wait(()=>ev("document.querySelector('#import-sites-dialog').open"),'import dialog opens');
  check(await ev("document.querySelector('[data-testid=import-template-link]').getAttribute('href')==='/api/sites/import-template'"),'dialog links the downloadable template');
  const node=await send('Runtime.evaluate',{expression:"document.querySelector('#import-sites-file')"});
  await send('DOM.setFileInputFiles',{files:[meta.file],objectId:node.result.objectId});
  check(await ev("document.querySelector('#import-sites-file').files.length===1"),'workbook attached to the file input');
  await click('#import-sites-submit');
  await wait(()=>ev("document.querySelector('#import-sites-result').textContent.includes('成功新增 2 个站点')"),'import reports two created sites');
  const after=await api('/api/bootstrap');
  const created=after.sites.filter(s=>meta.names.includes(s.name));
  check(created.length===2,'both imported sites exist in the database',created.length);
  for(const site of created)owned.add(site.id);
  check(created.every(s=>s.project_id&&s.nodes&&Object.keys(s.nodes).length===10),'imported sites carry project and ten workflow nodes');
  const duplicateBytes=await fs.readFile(meta.file);
  const dupResponse=await fetch(BASE+'/api/sites/import',{method:'POST',headers:{'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','X-Local-Token':boot.token},body:duplicateBytes});
  const dup=await dupResponse.json();
  check(dupResponse.ok&&dup.created_count===0&&dup.skipped_count===2,'re-importing the same workbook skips both duplicate rows',{created:dup.created_count,skipped:dup.skipped_count});
  const again=await api('/api/bootstrap');
  check(again.sites.filter(s=>meta.names.includes(s.name)).length===2,'duplicates do not create extra sites');
  await click('[data-action=close-import-sites]');await wait(()=>ev("!document.querySelector('#import-sites-dialog').open"),'dialog closes');
  for(const site of created)await api('/api/sites/'+site.id,'DELETE');
  check((await api('/api/bootstrap')).sites.filter(s=>meta.names.includes(s.name)).length===0,'test sites cleaned up');
  check(report.external_requests.length===0,'zero external requests');
  check(report.errors.length===0,'no uncaught JavaScript exceptions');
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;
}catch(error){
  report.status='failed';report.verified_at=new Date().toISOString();report.failure=String(error.stack||error);throw error;
}finally{
  await fs.mkdir(OUT,{recursive:true});await fs.writeFile(path.join(OUT,'ui.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,verified_at:report.verified_at,checks:report.checks.length,browser_writes:report.browser_writes.length,external:report.external_requests.length,errors:report.errors.length},null,2));
  if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});await Promise.all([...inFlight]);if(ws)ws.close();
}
