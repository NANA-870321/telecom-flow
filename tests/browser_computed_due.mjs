// Fixture-only check: computed deadlines (no write-back) and reminder integration.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/computed-due');
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'6aaf0603-2bc4-408e-81f5-6051ed85b7b3';
const report={status:'running',started_at:new Date().toISOString(),url:BASE,checks:[],browser_writes:[],external_requests:[],errors:[]};
let ws,session,target,next=0,boot,docs,dueDoc;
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
const addDays=(iso,days)=>{const d=new Date(iso+'T12:00:00');d.setDate(d.getDate()+days);return d.toISOString().slice(0,10);};
const materialDate=siteId=>{
  const dates=[];
  for(const doc of docs){if(!(doc.lines||[]).some(line=>(line.allocations||[]).some(a=>a.site_id===siteId)))continue;const value=String(doc.date||doc.created_at||'').slice(0,10);if(value)dates.push(value);}
  return dates.sort()[0]||'';
};
const st=(site,node)=>site.nodes?.[node]?.status||'unknown';
try{
  await fs.mkdir(OUT,{recursive:true});
  boot=await api('/api/bootstrap');validateBoot(boot);
  docs=(await api('/api/materials/bootstrap')).documents||[];
  const supervisionSite=boot.sites.find(s=>st(s,'supervision')!=='done'&&s.project_id);
  const plusDays=(iso,days)=>{const d=new Date(iso+'T12:00:00');d.setDate(d.getDate()+days);return d.toISOString().slice(0,10);};
  const todayIso=new Date().toISOString().slice(0,10);
  const stamp=Date.now();
  if(supervisionSite){
    const created=await api('/api/materials/documents','POST',{
      id:crypto.randomUUID(),number:'TEST-DUE-'+stamp,channel:'paper',mode:'physical',status:'requested',
      date:'2026-01-02',received_date:'2026-11-20',person:'测试',
      lines:[{id:crypto.randomUUID(),material_name:'测试收料',spec:'DUE-'+stamp,unit:'根',quantity:'1',actual_quantity:null,
        allocations:[{id:crypto.randomUUID(),site_id:supervisionSite.id,quantity:'1'}]}]
    });
    dueDoc=created.document;
  }
  const installationSite=boot.sites.find(s=>st(s,'supervision')==='done'&&st(s,'installation')!=='done'&&!s.nodes?.acceptance?.date&&plusDays(s.nodes.supervision.date,1)<=plusDays(todayIso,7));
  const settlementSite=boot.sites.find(s=>st(s,'settlement')!=='done'&&s.nodes?.acceptance?.date);
  check(!!supervisionSite&&!!installationSite&&!!settlementSite,'fixture has data for all three computed deadline rules');
  const expected={
    supervision:{site:supervisionSite,node:'supervision',date:addDays('2026-11-20',7),label:'数字监理'},
    installation:{site:installationSite,node:'installation',date:addDays(installationSite.nodes.supervision.date,1),label:'安装单'},
    settlement:{site:settlementSite,node:'settlement',date:addDays(settlementSite.nodes.acceptance.date,7),label:'结算报审'},
  };
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:950,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=reminders]')"),'shell');
  await wait(()=>ev("!!document.querySelector('button[data-view=reminders]')"),'shell');
  await click('button[data-view=reminders]');await wait(()=>ev("!!document.querySelector('#due-filter')"),'reminders');
  await ev("(()=>{const s=document.querySelector('#due-filter');s.value='all';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await wait(()=>ev("document.querySelector('#due-filter').value==='all'"),'due all');
  for(const rule of [expected.supervision, expected.settlement]){
    await ev(`(()=>{const i=document.querySelector('#keyword-filter');i.value=${JSON.stringify(rule.site.name)};i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await wait(()=>ev(`!!document.querySelector('.panel:not(.reminder-rules) tr[data-site-row="${rule.site.id}"]')`),'reminder row');
    const text=await ev(`(()=>{const rows=[...document.querySelectorAll('.panel:not(.reminder-rules) tr[data-site-row="${rule.site.id}"]')];return rows.map(r=>r.textContent).join(' | ');})()`);
    check(text.includes(rule.label)&&text.includes(rule.date)&&text.includes('自动'),rule.label+' computed due appears in reminders with auto marker',{expected:rule.date,text:text.slice(0,200)});
    if(rule.node==='supervision')check(text.includes('领回实物')&&!text.includes('物资申领单'),'supervision due basis uses receipt date, not requisition date',{text:text.slice(0,220)});
  }
  // installation deadline is carried as a ledger risk flag (the rule reminder already lists it)
  await click('button[data-view=ledger]');await wait(()=>ev("!!document.querySelector('.site-ledger-table')"),'ledger');
  await ev(`(()=>{const i=document.querySelector('#keyword-filter');i.value=${JSON.stringify(expected.installation.site.name)};i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait(()=>ev(`!!document.querySelector('tr[data-site-row="${expected.installation.site.id}"]')`),'installation ledger row');
  const flagTitle=await ev(`document.querySelector('tr[data-site-row="${expected.installation.site.id}"] [data-testid=deadline-flag]')?.getAttribute('title')||''`);
  check(flagTitle.startsWith('安装单')&&flagTitle.includes(expected.installation.date),'installation computed deadline appears as a ledger risk flag',{expected:expected.installation.date,flagTitle});
  for(const rule of Object.values(expected)){
    const fresh=(await api('/api/sites/'+rule.site.id)).site;
    check(!(fresh.nodes?.[rule.node]?.due_date),rule.label+' computed deadline is not written back to the node');
  }
  check(report.external_requests.length===0,'zero external requests');
  check(report.errors.length===0,'no uncaught JavaScript exceptions');
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;
}catch(error){
  report.status='failed';report.verified_at=new Date().toISOString();report.failure=String(error.stack||error);throw error;
}finally{
  try{if(dueDoc)await api('/api/materials/documents/'+dueDoc.id,'DELETE');}catch(_){}
  await fs.mkdir(OUT,{recursive:true});await fs.writeFile(path.join(OUT,'ui.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,checks:report.checks.length,browser_writes:report.browser_writes.length,external:report.external_requests.length,errors:report.errors.length},null,2));
  if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});await Promise.all([...inFlight]);if(ws)ws.close();
}
