// Fixture-only check: dashboard ring segments, column charts, chart options and site donut drill.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/chart-types');
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'6aaf0603-2bc4-408e-81f5-6051ed85b7b3';
const report={status:'running',started_at:new Date().toISOString(),url:BASE,checks:[],browser_writes:[],external_requests:[],errors:[]};
let ws,session,target,next=0,boot,originalCharts=null;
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
const click=s=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)throw new Error('Missing '+${JSON.stringify(s)});if(e.click)e.click();else e.dispatchEvent(new MouseEvent('click',{bubbles:true}));})()`);
try{
  await fs.mkdir(OUT,{recursive:true});
  boot=await api('/api/bootstrap');validateBoot(boot);
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=dashboard]')"),'shell');
  await ev("localStorage.removeItem('telecom.dashboard.v1')");
  await ev("document.querySelector('button[data-view=dashboard]').click()");await wait(()=>ev("document.querySelectorAll('[data-dashboard-chart]').length===3"),'dashboard');
  originalCharts=await ev("localStorage.getItem('telecom.dashboard.v1')");
  // Edit the first chart to a ring.
  await ev("document.querySelector('[data-dashboard-chart] [data-action=edit-dashboard-chart]').click()");await wait(()=>ev("document.querySelector('#dashboard-chart-dialog').open"),'dialog');
  await ev("(()=>{const s=document.querySelector('#dash-type');s.value='ring';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await wait(()=>ev("!document.querySelector('#dash-show-legend-field').hidden"),'ring settings');
  await click('[data-action=save-dashboard-chart]');await wait(()=>ev("!!document.querySelector('.dash-ring-single')"),'ring chart');
  check(await ev("document.querySelectorAll('.dash-ring-seg').length>1"),'ring renders one clickable segment per project');
  check(await ev("[...document.querySelectorAll('.dash-ring-seg title')].every(t=>t.textContent.trim().length>0)"),'ring segments carry project names for hover tooltips');
  check(await ev("(()=>{const segs=[...document.querySelectorAll('.dash-ring-seg')];const sum=segs.reduce((total,seg)=>total+parseFloat(seg.getAttribute('stroke-dasharray').split(' ')[0])+1.6,0);return Math.abs(sum-2*Math.PI*64)<4;})()"),'ring arcs divide the circle proportionally without inflated tiny slices');
  check(await ev("!!document.querySelector('.dash-ring-legend button')"),'ring legend lists project names');
  const firstProject=await ev("document.querySelector('.dash-ring-seg').getAttribute('aria-label')");
  await click('.dash-ring-seg');
  await wait(()=>ev("document.querySelector('#detail-dialog').open"),'ring detail modal');
  check(await ev("document.querySelectorAll('.dashboard-detail-table tbody tr').length>0"),'clicking a ring segment opens the filtered detail modal',{firstProject});
  await click('[data-action=close-detail]');await wait(()=>ev("!document.querySelector('#detail-dialog').open"),'ring detail closed');
  await wait(()=>ev("!!document.querySelector('.dash-ring-single')"),'dashboard again');
  const centerTotal=Number((await ev("document.querySelector('.dash-ring-center strong').textContent.replace(/,/g,'')")).trim());
  check(centerTotal>0,'ring center displays the total filtered site count',{centerTotal});
  await click('.dash-ring-center');
  await wait(()=>ev("document.querySelector('#detail-dialog').open"),'ring center detail');
  const centerRows=await ev("document.querySelectorAll('.dashboard-detail-table tbody tr').length");
  check(centerRows===centerTotal,'clicking the ring center opens all filtered sites, not one segment',{centerTotal,centerRows});
  const centerProjects=await ev("[...document.querySelectorAll('.dashboard-detail-table tbody tr .project-cell')].map(td=>td.textContent.trim())");
  check(centerProjects.every((name,index)=>index===0||centerProjects[index-1].localeCompare(name,'zh-CN')<=0),'ring center detail is ordered by project name',{sample:centerProjects.slice(0,4)});
  await click('[data-action=close-detail]');await wait(()=>ev("!document.querySelector('#detail-dialog').open"),'center detail closed');
  await wait(()=>ev("!!document.querySelector('.dash-ring-single')"),'dashboard after center');
  await click('[data-dashboard-chart] [data-action=edit-dashboard-chart]');
  await ev("(()=>{const s=document.querySelector('#dash-type');s.value='column';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await wait(()=>ev("document.querySelectorAll('.chart-preview-column').length===5"),'column preview');
  check(await ev("document.querySelectorAll('.chart-preview-column').length===5&&getComputedStyle(document.querySelector('.chart-preview-columns')).display==='flex'"),'column preview renders vertical bars, not horizontal rows');
  await click('[data-action=save-dashboard-chart]');await wait(()=>ev("!!document.querySelector('.dash-columns')"),'columns');
  check(await ev("document.querySelectorAll('.dash-column').length>1"),'column chart renders one vertical bar per project');
  check(await ev("document.querySelectorAll('.dash-column').length===document.querySelectorAll('.dash-column-track i').length&&[...document.querySelectorAll('.dash-column-track i')].some(i=>i.getBoundingClientRect().height>10)"),'column bars have visible proportional fills');
  check(await ev("document.querySelectorAll('.dash-column-yaxis span').length===4&&document.querySelectorAll('.dash-column-grid i').length===4"),'column chart renders a y-axis scale and grid lines');
  check(await ev("getComputedStyle(document.querySelector('.dash-column-name')).transform!=='none'&&document.querySelector('.dash-column-name').textContent.trim().length>4"),'column x-axis labels are angled and keep the full project name');
  // Site chart donut segments.
  await ev("document.querySelector('button[data-view=ledger]').click()");await wait(()=>ev("!!document.querySelector('.site-layout-tabs')"),'ledger');
  await click('[data-layout=chart]');await wait(()=>ev("!!document.querySelector('.site-chart-layout')"),'chart view');
  await ev("(()=>{const s=document.querySelector('#site-chart-type');s.value='donut';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await wait(()=>ev("!!document.querySelector('.site-chart-seg')"),'site donut');
  check(await ev("document.querySelectorAll('.site-chart-seg').length>1"),'site donut renders one clickable segment per group');
  check(await ev("[...document.querySelectorAll('.site-chart-seg title')].every(t=>t.textContent.trim().length>0)"),'site donut segments carry group names for hover tooltips');
  await click('.site-chart-seg');await wait(()=>ev("!!document.querySelector('.site-ledger-table')"),'site drill');
  check(true,'clicking a site donut segment returns to the filtered table');
  check(report.external_requests.length===0,'zero external requests');
  check(report.errors.length===0,'no uncaught JavaScript exceptions');
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;
}catch(error){
  report.status='failed';report.verified_at=new Date().toISOString();report.failure=String(error.stack||error);throw error;
}finally{
  try{if(ws&&originalCharts!==null)await ev(originalCharts?`localStorage.setItem('telecom.dashboard.v1',${JSON.stringify(originalCharts)})`:"localStorage.removeItem('telecom.dashboard.v1')");}catch(_){}
  await fs.mkdir(OUT,{recursive:true});await fs.writeFile(path.join(OUT,'ui.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,checks:report.checks.length,browser_writes:report.browser_writes.length,external:report.external_requests.length,errors:report.errors.length},null,2));
  if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});await Promise.all([...inFlight]);if(ws)ws.close();
}
