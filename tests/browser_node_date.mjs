// Fixture-only check for workflow-node date-range filtering and site counts.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL for write-enabled test');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/node-date');
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'';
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
const change=(id,value)=>ev(`(()=>{const e=document.getElementById(${JSON.stringify(id)});if(!e)throw new Error('Missing '+${JSON.stringify(id)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
const valueOf=id=>ev(`(()=>{const e=document.getElementById(${JSON.stringify(id)});return e?.value??null;})()`);
try{
  await fs.mkdir(OUT,{recursive:true});
  boot=await api('/api/bootstrap');validateBoot(boot);
  const stamp=Date.now().toString().slice(-6);
  const prefix=`NDATE-${stamp}`;
  const createdAt=new Date().toISOString();
  const rows=[
    {suffix:'A',nodes:{safety:{status:'done',date:'2026-10-10'},start:{status:'not_started',date:'2026-10-20'}}},
    {suffix:'B',nodes:{safety:{status:'done',date:'2026-11-10'},start:{status:'in_progress',date:'2026-10-15'}}},
    {suffix:'C',nodes:{safety:{status:'unknown',date:''},start:{status:'done',date:'2026-12-01'}}},
    {suffix:'D',nodes:{safety:{status:'in_progress',date:'2026-10-15'},start:{status:'in_progress',date:'2026-11-20'}}},
  ];
  const sites={};
  for(const item of rows){
    const {site}=await api('/api/sites','POST',{name:`${prefix}-${item.suffix}`,code:`${prefix}-${item.suffix}`,notes:`节点日期范围测试 ${createdAt}`});
    owned.add(site.id);sites[item.suffix]=site;
    await api(`/api/sites/${site.id}`,'PATCH',{nodes:item.nodes});
  }
  const query=await api(`/api/sites/query?keyword=${encodeURIComponent(prefix)}&limit=100`);
  check(query.total===4,'fixture setup query returns four isolated sites',query.total);
  const ranged=await api(`/api/sites/query?keyword=${encodeURIComponent(prefix)}&limit=100&node_date_from=2026-10-01&node_date_to=2026-10-31`);
  check(ranged.total===3&&ranged.node_date_counts?.safety===2&&ranged.node_date_counts?.start===2,'API date range filters sites and returns per-node counts',{total:ranged.total,counts:ranged.node_date_counts});
  const safety=await api(`/api/sites/query?keyword=${encodeURIComponent(prefix)}&limit=100&node_date_from=2026-10-01&node_date_to=2026-10-31&node_id=safety&status=pending`);
  check(safety.total===1&&safety.node_status_counts?.all===2&&safety.node_status_counts?.done===1&&safety.node_status_counts?.pending===1,'API node/status/date composition and status counts',{total:safety.total,status:safety.node_status_counts});

  const version=await fetch(CDP+'/json/version').then(r=>r.json());
  if(EXPECTED_BROWSER&&!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=ledger]')"),'shell');
  await click('button[data-view=ledger]');await wait(()=>ev("!!document.querySelector('button[data-action=toggle-node-date]')"),'node date toggle');await click('button[data-action=toggle-node-date]');await wait(()=>ev("!!document.querySelector('#node-date-from')&&!!document.querySelector('.ledger-node-date-chip')"),'node date panel');
  check(await ev("(()=>{const f=document.querySelector('.node-filter-field');return !!f&&!!f.querySelector('#node-filter')&&!!f.querySelector('button[data-action=toggle-node-date]')&&!!f.querySelector('.ledger-node-date-panel')&&!document.querySelector('.ledger-bulk-actions button[data-action=toggle-node-date]');})()"),'node date filter is integrated into the flow-node filter field');
  await ev(`(()=>{const i=document.querySelector('#keyword-filter');i.value=${JSON.stringify(prefix)};i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length===4"),'keyword scoped rows');
  check(await ev("document.querySelector('#node-date-from')?.type==='text'&&document.querySelector('#node-date-from')?.classList.contains('date-text')&&document.querySelector('#node-date-to')?.type==='text'&&document.querySelector('#node-date-to')?.classList.contains('date-text')"),'node date range has manual date inputs');
  await change('node-date-from','2026-10-01');await change('node-date-to','2026-10-31');
  await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length===3"),'date range rows');
  check(await ev("!document.querySelector('tbody tr[data-site-row=\""+sites.C.id+"\"]')"),'site without a node date in the range is excluded');
  await wait(()=>ev("document.querySelector('[data-node-date-count=safety]')?.textContent.trim()==='2'&&document.querySelector('[data-node-date-count=start]')?.textContent.trim()==='2'"),'per-node date counts');
  check(true,'per-node date range counts are displayed');
  await click('[data-node=safety][data-action=ledger-node-pick]');
  await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length===2"),'safety date rows');
  check(await ev("document.querySelector('.ledger-node-summary [data-status=done] [data-count-value]')?.textContent.trim()==='1'&&document.querySelector('.ledger-node-summary [data-status=pending] [data-count-value]')?.textContent.trim()==='1'"),'selected node status summary respects date range');
  await change('status-filter','pending');
  await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length===1"),'status plus date rows');
  check(await ev(`!!document.querySelector('tbody tr[data-site-row="${sites.D.id}"]')`),'status filter composes with node date range');
  await change('status-filter','all');
  await click('[data-action=clear-node-date]');
  await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length===4"),'cleared date rows');
  check(await ev("document.querySelector('#node-date-from')?.value===''&&document.querySelector('#node-date-to')?.value===''&&document.querySelector('[data-node-date-count=safety]')?.textContent.trim()==='4'"),'clearing dates restores all site counts');
  await click('[data-node=safety][data-action=ledger-node-pick]');
  await wait(()=>ev("document.querySelector('#node-filter')?.value==='all'"),'chip clears node selection on second click');
  check(true,'clicking an active node chip toggles back to all nodes');
  await change('node-date-from','2026-10-01');await change('node-date-to','2026-10-31');
  await wait(()=>ev("document.querySelector('[data-node-date-count=safety]')?.textContent.trim()==='2'"),'dates set before reset');
  await click('[data-action=reset-filters]');
  await wait(()=>ev("!document.querySelector('#node-date-from')&&!document.querySelector('#node-date-to')&&document.querySelectorAll('tbody tr[data-site-row]').length>4"),'reset filters clears dates');
  check(true,'reset filters clears the node date range');
  await send('Emulation.setDeviceMetricsOverride',{width:375,height:900,deviceScaleFactor:1,mobile:false});
  check(await ev("document.documentElement.scrollWidth<=innerWidth+1&&[...document.querySelectorAll('.ledger-node-date-panel input,.ledger-node-date-chip')].every(e=>{const r=e.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth+1;})"),'node date controls fit narrow viewport without page overflow');
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});
  await send('Page.captureScreenshot',{format:'png'}).then(async r=>fs.writeFile(path.join(OUT,'node-date.png'),Buffer.from(r.data,'base64')));
  check(report.errors.length===0,'no uncaught JavaScript exceptions');
  await send('Page.navigate',{url:'about:blank'});
  await wait(()=>ev("document.readyState==='complete'"),'blank page');
  await send('Page.navigate',{url:BASE+'/#ledger'});
  await wait(()=>ev("!!document.querySelector('.ledger-summary-note')"));await wait(()=>ev("!!document.querySelector('button[data-action=toggle-node-date]')"),'summary node date toggle');await click('button[data-action=toggle-node-date]');await wait(()=>ev("!!document.querySelector('#node-date-from')"),'summary node date panel')
  await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>0"),'summary rows');
  await ev(`(()=>{const i=document.querySelector('#keyword-filter');i.value=${JSON.stringify(prefix)};i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length===4"),'summary keyword rows');
  await change('node-date-from','2026-10-01');await change('node-date-to','2026-10-31');
  await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length===3&&document.querySelector('[data-node-date-count=safety]')?.textContent.trim()==='2'&&document.querySelector('[data-node-date-count=start]')?.textContent.trim()==='2'"),'summary date counts');
  check(true,'summary mode gets per-node date counts from the server');
  check(report.errors.length===0,'no uncaught JavaScript exceptions in summary mode');
  for(const site of Object.values(sites)){await api('/api/sites/'+site.id,'DELETE');}
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;
}catch(error){
  report.status='failed';report.verified_at=new Date().toISOString();report.failure=String(error.stack||error);throw error;
}finally{
  await fs.mkdir(OUT,{recursive:true});await fs.writeFile(path.join(OUT,'ui.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,verified_at:report.verified_at,checks:report.checks.length,browser_writes:report.browser_writes.length,external:report.external_requests.length,errors:report.errors.length},null,2));
  if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});await Promise.all([...inFlight]);if(ws)ws.close();
}
