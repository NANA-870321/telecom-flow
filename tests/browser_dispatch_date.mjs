// Fixture-only check for the editable dispatch date column.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL for write-enabled test');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/dispatch-date');
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'6aaf0603-2bc4-408e-81f5-6051ed85b7b3';
const report={status:'running',started_at:new Date().toISOString(),url:BASE,checks:[],browser_writes:[],external_requests:[],errors:[]};
let ws,session,target,next=0,boot;
const calls=new Map(),inFlight=new Set(),owned=new Set();
const key=s=>typeof s==='string'?path.win32.normalize(s).toLowerCase():'';
function check(ok,label,detail){if(!ok)throw Error('CHECK FAILED '+label+(detail===undefined?'':' '+JSON.stringify(detail)));report.checks.push(label);console.log('PASS '+label);}
async function api(route,method='GET',body){
  if(!['GET','HEAD'].includes(method)){
    const allowed=(method==='POST'&&route==='/api/sites')||(['PATCH','DELETE'].includes(method)&&owned.has(route.split('/').pop()));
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
async function intercept(params){const {requestId,request}=params;const url=request.url;try{if(/^https?:/.test(url)&&new URL(url).origin!==BASE){report.external_requests.push({method:request.method,url});await send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});return;}if(!['GET','HEAD'].includes(request.method))report.browser_writes.push({method:request.method,url});await send('Fetch.continueRequest',{requestId});}catch(error){report.errors.push(String(error));await send('Fetch.failRequest',{requestId,errorReason:'Failed'}).catch(()=>{});}}
const click=s=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)throw new Error('Missing '+${JSON.stringify(s)});e.click();})()`);
try{
  await fs.mkdir(OUT,{recursive:true});
  boot=await api('/api/bootstrap');validateBoot(boot);
  const stamp=Date.now().toString().slice(-6);
  const name=`派单日期测试-${stamp}`;
  const {site}=await api('/api/sites','POST',{name,code:`DISP-${stamp}`,dispatch_date:'2026-11-03',initiation_date:'2026-11-04',notes:'派单日期测试'});
  owned.add(site.id);
  check(site.dispatch_date==='2026-11-03'&&site.initiation_date==='2026-11-04','API stores dispatch and initiation dates');
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=ledger]')"),'shell');
  await click('button[data-view=ledger]');await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>0"),'rows');
  await ev(`(()=>{const i=document.querySelector('#keyword-filter');i.value=${JSON.stringify(name)};i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait(()=>ev(`!!document.querySelector('tbody tr[data-site-row="${site.id}"]')`),'site row');
  const heads=await ev("[...document.querySelectorAll('.site-ledger-table thead th')].slice(0,3).map(e=>e.textContent.trim())");
  check(JSON.stringify(heads)===JSON.stringify(['派单日期','立项日期','工程类型']),'dispatch and initiation dates are the first two ledger columns',heads);
  check(await ev(`document.querySelector('tbody tr[data-site-row="${site.id}"] [data-col=dispatch]').textContent.trim()`+`==='2026-11-03'`),'ledger row shows the dispatch date');
  check(await ev(`document.querySelector('tbody tr[data-site-row="${site.id}"] [data-col=initiation]').textContent.trim()`+`==='2026-11-04'`),'ledger row shows the initiation date');
  await ev(`document.querySelector('tbody tr[data-site-row="${site.id}"] .record-name').click()`);
  await wait(()=>ev("document.querySelector('#site-drawer').open"),'drawer');
  check(await ev("document.querySelector('#site-dispatch_date')?.type==='text'&&document.querySelector('#site-dispatch_date')?.value==='2026-11-03'"),'drawer exposes the editable dispatch date as a text field');
  check(await ev("document.querySelector('#site-initiation_date')?.type==='text'&&document.querySelector('#site-initiation_date')?.value==='2026-11-04'"),'drawer exposes the editable initiation date as a text field');
  await ev("(()=>{const e=document.querySelector('#site-dispatch_date');e.value='2026-11-09';e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await ev("(()=>{const e=document.querySelector('#site-initiation_date');e.value='2026-11-05';e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));})()");
  let saved='',savedInit='';
  for(let i=0;i<60;i++){const current=(await api('/api/sites/'+site.id)).site;saved=current.dispatch_date;savedInit=current.initiation_date;if(saved==='2026-11-09'&&savedInit==='2026-11-05')break;await new Promise(r=>setTimeout(r,150));}
  check(saved==='2026-11-09'&&savedInit==='2026-11-05','edited dispatch and initiation dates persist');
  await click('#site-drawer [data-action=close-site]');
  await wait(()=>ev(`document.querySelector('tbody tr[data-site-row="${site.id}"] [data-col=dispatch]')?.textContent.trim()==='2026-11-09'&&document.querySelector('tbody tr[data-site-row="${site.id}"] [data-col=initiation]')?.textContent.trim()==='2026-11-05'`),'ledger cells reflect the edited dates');
  check(true,'ledger cells update after editing');
  check(await ev("!!document.querySelector('#initiation-mode')"),'ledger exposes the initiation date filter');
  await ev("(()=>{const e=document.querySelector('#initiation-mode');e.value='on';e.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await wait(()=>ev("!!document.querySelector('#initiation-date')"),'initiation date filter input');
  await ev("(()=>{const e=document.querySelector('#initiation-date');e.value='2026-11-05';e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await wait(()=>ev(`!!document.querySelector('tbody tr[data-site-row="${site.id}"]')`),'initiation filtered row');
  check(true,'ledger filters by initiation date');
  await ev("(()=>{const e=document.querySelector('#initiation-mode');e.value='all';e.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await click('button[data-action=new-site]');
  await wait(()=>ev("!!document.querySelector('#create-initiation_date')"),'create initiation input');
  check(await ev("document.querySelector('#create-type')?.value===''"),'new site form defaults engineering type to blank');
  check(await ev("document.querySelector('#create-initiation_date')?.required===false"),'new site form allows blank initiation date');
  await ev(`(()=>{const n=document.querySelector('#create-name');n.value='立项创建测试-${stamp}';const c=document.querySelector('#create-code');c.value='INIT-${stamp}';})()`);
  await click('#create-submit');
  await wait(()=>ev("document.querySelector('#site-drawer').open&&document.querySelector('#site-drawer')?.textContent.includes('立项创建测试')"),'created site drawer');
  check(await ev("document.querySelector('#site-initiation_date')?.value===''&&document.querySelector('#site-type')?.value===''"),'new site keeps blank type and blank initiation date');
  const createdName='立项创建测试-'+stamp;
  const created=(await api('/api/bootstrap')).sites.find(item=>item.name===createdName);
  check(!!created,'created site appears in bootstrap');
  check(created?.type===''&&created?.initiation_date==='','created site stores blank type and blank initiation date');
  if(created)owned.add(created.id);
  await click('#site-drawer [data-action=close-site]');
  await click('button[data-action=new-site]');
  await wait(()=>ev("!!document.querySelector('#create-name')"),'duplicate create form');
  await ev(`(()=>{const n=document.querySelector('#create-name');n.value=${JSON.stringify(createdName)};const c=document.querySelector('#create-code');c.value='DUP-UI-${stamp}';})()`);
  await click('#create-submit');
  await wait(()=>ev("!document.querySelector('#create-error').hidden"),'duplicate name error message');
  check(await ev("document.querySelector('#create-dialog').open&&/已存在|重复/.test(document.querySelector('#create-error').textContent)"),'duplicate site name shows an error and does not create');
  await click('#create-dialog [data-action=close-create]');
  let duplicateStatus=0,duplicateMessage='';
  try{await api('/api/sites','POST',{name:createdName,code:'DUP-'+stamp,initiation_date:'2026-11-07'});}catch(error){duplicateStatus=error.status||0;duplicateMessage=String(error.message||'');}
  check(duplicateStatus>=400&&/已存在|重复/.test(duplicateMessage),'duplicate site name is rejected',{duplicateStatus});
  const projectId=created?.project_id||null;
  const sharedCode='JOIN-'+stamp;
  const first=await api('/api/sites','POST',{name:'联合编码校验甲-'+stamp,code:sharedCode,project_id:projectId,type:''});
  owned.add(first.site.id);
  let comboStatus=0,comboMessage='';
  try{await api('/api/sites','POST',{name:'联合编码校验乙-'+stamp,code:sharedCode,project_id:projectId,type:''});}catch(error){comboStatus=error.status||0;comboMessage=String(error.message||'');}
  check(comboStatus>=400&&/该项目下站点编码已存在/.test(comboMessage),'duplicate project plus site code is rejected',{comboStatus});
  await api('/api/sites/'+first.site.id,'DELETE');
  await api('/api/sites/'+created.id,'DELETE');
  check(!(await api('/api/sites/'+created.id).catch(()=>null)),'created site cleaned up');
  check(await ev(`[...document.querySelectorAll('.site-ledger-table thead .th-sort')].some(b=>b.dataset.sort==='dispatch')`),'dispatch date column is sortable');
  check(report.external_requests.length===0,'zero external requests');
  check(report.errors.length===0,'no uncaught JavaScript exceptions');
  await api('/api/sites/'+site.id,'DELETE');
  check(!(await api('/api/sites/'+site.id).catch(()=>null)),'test site cleaned up');
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;
}catch(error){
  report.status='failed';report.verified_at=new Date().toISOString();report.failure=String(error.stack||error);throw error;
}finally{
  await fs.mkdir(OUT,{recursive:true});await fs.writeFile(path.join(OUT,'ui.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,verified_at:report.verified_at,checks:report.checks.length,browser_writes:report.browser_writes.length,external:report.external_requests.length,errors:report.errors.length},null,2));
  if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});await Promise.all([...inFlight]);if(ws)ws.close();
}
