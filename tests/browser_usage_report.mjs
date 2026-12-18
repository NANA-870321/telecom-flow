// Fixture-only check: daily actual material usage report.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/usage-report');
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
try{
  await fs.mkdir(OUT,{recursive:true});
  boot=await api('/api/bootstrap');validateBoot(boot);
  const site=boot.sites.find(s=>s.project_id)||boot.sites[0];
  for(const item of boot.sites)for(const usage of (item.material_usages||[]))if(usage.material_name==='日报测试光缆')await api('/api/material-usages/'+usage.id,'DELETE');
  const created=await api('/api/sites/'+site.id+'/material-usages','POST',{usage_date:new Date().toISOString().slice(0,10),material_name:'日报测试光缆',spec:'GYTA-24',unit:'米',quantity:'88.5',status:'confirmed',note:'日报测试'});
  const allUsageCount=(await api('/api/bootstrap')).sites.reduce((sum,item)=>sum+(item.material_usages||[]).length,0);
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=usage]')"),'shell');
  await click('button[data-view=usage]');await wait(()=>ev("!!document.querySelector('.usage-table')"),'usage report');
  check(await ev("!!document.querySelector('#usage-from')&&!!document.querySelector('#usage-to')&&!!document.querySelector('#usage-scope')"),'usage report has date and scope filters');
  check(await ev("document.querySelector('#usage-from').value===''&&document.querySelector('#usage-to').value===''"),'usage report date filters default empty');
  check(await ev("!!document.querySelector('[data-action=usage-reset]')"),'usage report has reset filters button');
  check(await ev("Number(document.querySelector('.usage-summary-strip strong').textContent)==="+JSON.stringify(allUsageCount)),'usage report shows all records by default');
  check(await ev("[...document.querySelectorAll('.usage-table tbody tr')].some(row=>row.textContent.includes('日报测试光缆')&&row.textContent.includes('88.5'))"),'usage report shows the actual daily quantity');
  check(await ev("document.querySelector('.usage-summary-strip').textContent.includes('条用料')"),'usage report shows summary counts');
  check(await ev("document.querySelector('.usage-summary-strip').textContent.includes('个差异站点')"),'usage report shows variance site count');
  await wait(()=>ev("!!document.querySelector('.usage-table .usage-variance-flag')"),'usage variance badge',8000);
  check(await ev("/([1-9]\\d*) 个差异站点/.test(document.querySelector('.usage-summary-strip').textContent)"),'usage summary counts at least one variance site');
  check(await ev("[...document.querySelectorAll('.usage-table tbody tr')].some(row=>row.textContent.includes('日报测试光缆')&&row.querySelector('.usage-variance-flag'))"),'usage report marks the material variance group');
  await ev("document.querySelector('#usage-variance-only').click()");await new Promise(r=>setTimeout(r,400));
  check(await ev("[...document.querySelectorAll('.usage-table tbody tr')].length>0&&[...document.querySelectorAll('.usage-table tbody tr')].every(row=>row.querySelector('.usage-variance-flag'))"),'variance-only filter keeps just flagged groups');
  await ev("document.querySelector('#usage-variance-only').click()");await new Promise(r=>setTimeout(r,400));
  await ev("document.querySelector('#usage-material').focus()");
  for(const char of '日报测试光缆'){await send('Input.insertText',{text:char});await new Promise(r=>setTimeout(r,260));}
  const typed=await ev("document.querySelector('#usage-material').value");
  check(typed==='日报测试光缆',`usage material search accepts multiple Chinese characters (${typed})`);
  check(await ev("[...document.querySelectorAll('.usage-table tbody tr')].every(row=>row.textContent.includes('日报测试'))"),'material keyword filters the usage report');
  await ev("(()=>{const i=document.querySelector('#usage-material');i.value='';i.dispatchEvent(new Event('input',{bubbles:true}));})()");await new Promise(r=>setTimeout(r,300));
  await ev("document.querySelector('#usage-project-trigger').click()");await wait(()=>ev("!document.querySelector('[data-multi-kind=usage-project] .multi-menu').hidden"),'usage project menu');
  await ev("document.querySelector('[data-multi-kind=usage-project] [data-multi-action=clear]').click()");await new Promise(r=>setTimeout(r,250));
  await ev("document.querySelector('#usage-project-trigger').click()");await new Promise(r=>setTimeout(r,150));
  await ev("document.querySelector('#usage-project-trigger').click()");await new Promise(r=>setTimeout(r,150));
  await ev(`(()=>{const box=document.querySelector('[data-multi-kind=usage-project] input[data-multi-value="${site.project_id}"]');if(box&&!box.checked)box.click();})()`);await new Promise(r=>setTimeout(r,400));
  check(await ev("document.querySelector('[data-multi-kind=usage-project] input:checked').dataset.multiValue==="+JSON.stringify(site.project_id)+"&&document.querySelector('#usage-project-trigger').textContent.includes('1 个项目')"),'usage report project filter supports multi-select project names');
  check(await ev("!!document.querySelector('.usage-table tbody tr')"),'project filter keeps matching usage rows');
  await ev("document.querySelector('[data-multi-kind=usage-project] [data-multi-action=all]').click()");await new Promise(r=>setTimeout(r,250));
  const exportButton=await ev("!!document.querySelector('[data-action=export-usage]')");check(exportButton,'usage report exposes an export-detail button');
  await click('[data-action=export-usage]');await new Promise(r=>setTimeout(r,300));
  check(await ev("document.body.textContent.includes('已导出')"),'exporting the filtered usage detail reports success');
  await ev("document.querySelector('#usage-project-trigger').click()");await ev("document.querySelector('[data-multi-kind=usage-project] [data-multi-action=all]').click()");await new Promise(r=>setTimeout(r,250));
  await ev("document.querySelector('[data-action=usage-range][data-days=\"7\"]').click()");await new Promise(r=>setTimeout(r,250));
  check(await ev("document.querySelector('#usage-from').value!==''&&document.querySelector('#usage-to').value!==''"),'quick date range fills usage date filters');
  await click('[data-action=usage-reset]');await new Promise(r=>setTimeout(r,250));
  check(await ev("document.querySelector('#usage-from').value===''&&document.querySelector('#usage-to').value===''&&document.querySelector('#usage-material').value===''&&document.querySelector('#usage-scope').value==='all'&&document.querySelector('#usage-project-trigger').textContent.includes('全部项目')&&!document.querySelector('#usage-variance-only').checked"),'reset filters clears usage filters');
  check(await ev("!!document.querySelector('.usage-sites li [data-action=usage-site]')&&!document.querySelector('.usage-sites summary')"),'daily group shows site details directly without folding');
  check(await ev("!!document.querySelector('.usage-sites li .usage-variance-flag')"),'site detail flags the variance');
  check(await ev("(()=>{const w=document.querySelector('.usage-table').closest('.table-wrap');return w.scrollWidth<=w.clientWidth+1;})()"),'usage table fits within the panel without horizontal overflow');
  check(await ev("(()=>{const row=document.querySelector('.usage-sites li');const cell=row.closest('td').getBoundingClientRect();return [...row.children].every(c=>c.getBoundingClientRect().right<=cell.right+1);})()"),'site detail values stay inside the site-detail column');
  await api('/api/material-usages/'+created.usage.id,'DELETE');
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
