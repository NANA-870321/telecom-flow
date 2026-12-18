// Fixture-only check: daily briefing page counts, focus sections, and project drill-down.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/daily-summary');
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
const cols=['start','completion','acceptance','settlement','archive'];
try{
  await fs.mkdir(OUT,{recursive:true});
  boot=await api('/api/bootstrap');validateBoot(boot);
  const excludedProjects=new Set(boot.projects.filter(project=>String(project.name||'').trim()==='未立项').map(project=>project.id));
  const expected=new Map(boot.projects.filter(project=>!excludedProjects.has(project.id)).map(project=>[project.id,{id:project.id,name:project.name,total:0,gaps:{start:0,completion:0,acceptance:0,settlement:0,archive:0}}]));
  for(const site of boot.sites){
    if(!site.project_id||excludedProjects.has(site.project_id))continue;
    const row=expected.get(site.project_id);
    if(!row)continue;
    row.total+=1;
    for(const id of cols)if(site.nodes?.[id]?.status!=='done')row.gaps[id]+=1;
  }
  const expectedRows=[...expected.values()].filter(row=>cols.some(id=>row.gaps[id]>0));
  const totals={total:expectedRows.reduce((sum,row)=>sum+row.total,0),gaps:Object.fromEntries(cols.map(id=>[id,expectedRows.reduce((sum,row)=>sum+row.gaps[id],0)]))};
  const expectedDesign=boot.sites.filter(site=>(site.design_change_status||'na')!=='na'&&site.design_change_status!=='done').length;
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=daily]')"),'shell');
  await ev("document.querySelector('button[data-view=daily]').click()");
  await wait(()=>ev("!!document.querySelector('#daily-project-table')"),'daily page');
  await wait(()=>ev("document.querySelectorAll('.daily-focus-panel').length===2"),'focus panels');
  const page=await ev(`(()=>{
    const rows=[...document.querySelectorAll('tr[data-daily-project]')].map(tr=>({id:tr.dataset.dailyProject,name:tr.querySelector('td')?.textContent.trim(),total:Number(tr.dataset.dailySites),start:Number(tr.dataset.dailyStart),completion:Number(tr.dataset.dailyCompletion),acceptance:Number(tr.dataset.dailyAcceptance),settlement:Number(tr.dataset.dailySettlement),archive:Number(tr.dataset.dailyArchive)}));
    const kpis=[...document.querySelectorAll('.daily-kpi strong')].map(el=>Number(el.textContent.replace(/,/g,'')));
    const total=[...document.querySelectorAll('.daily-total-row td')].slice(2).map(el=>Number(el.textContent.replace(/,/g,'')));
    const dueCount=Number((document.querySelector('.daily-focus-panel .count-pill')?.textContent||'0').replace(/,/g,''));
    const buckets=[...document.querySelectorAll('.daily-bucket strong')].map(el=>Number((el.textContent||'0').replace(/,/g,'')));
    const designCount=Number((document.querySelectorAll('.daily-focus-panel .count-pill')[1]?.textContent||'0').replace(/,/g,''));
    return {date:document.querySelector('.daily-date-card strong')?.textContent.trim(),rows,kpis,total,headers:[...document.querySelectorAll('#daily-project-table thead th')].map(th=>th.textContent.trim()),kpiCount:document.querySelectorAll('.daily-kpi').length,dueCount,buckets,designCount,copy:!!document.querySelector('[data-action=daily-copy]'),trendDays:document.querySelectorAll('.daily-trend-day').length,trendEmpty:!!document.querySelector('.daily-trend-empty'),weekly:!!document.querySelector('[data-action=daily-weekly]'),duePanel:!!document.querySelector('[data-action=daily-go-reminders]'),designPanel:!!document.querySelector('[data-action=daily-go-design]'),ownerInputs:document.querySelectorAll('[data-daily-owner]').length};
  })()`);
  check(page.date===boot.meta.server_date,'daily page uses the server current date');
  check(page.rows.length===expectedRows.length,'only projects with unfinished nodes are listed; unassigned excluded',{actual:page.rows.length,expected:expectedRows.length});
  check(!page.rows.some(row=>row.id==='unassigned'),'unassigned pseudo-project is not counted');
  check(!page.rows.some(row=>row.name==='未立项'),'project named 未立项 is not counted');
  const byId=new Map(page.rows.map(row=>[row.id,row]));
  for(const row of expectedRows){
    const actual=byId.get(row.id);
    if(!actual)throw Error('Missing daily project row '+row.id);
    check(actual.total===row.total&&cols.every(id=>actual[id]===row.gaps[id]),'project gap counts match database: '+row.name,{actual,expected:row});
  }
  check(page.kpiCount===5&&page.headers.join('|')==='项目|负责人|站点|未开工|未完工|未验收测试|未结算报审|未归档','daily page exposes owner and all five gaps including 未归档',{headers:page.headers,kpis:page.kpiCount});
  check(page.ownerInputs===page.rows.length,'every daily project row has an editable owner field',{inputs:page.ownerInputs,rows:page.rows.length});
  check(cols.every((id,index)=>page.kpis[index]===totals.gaps[id]),'summary cards match node gaps',{kpis:page.kpis,totals});
  check(page.total[0]===totals.total&&cols.every((id,index)=>page.total[index+1]===totals.gaps[id]),'total row matches database',page.total);
  check(page.dueCount===page.buckets.reduce((a,b)=>a+b,0)&&page.buckets.length===3,'due-reminder buckets add up to the panel count',page.buckets);
  check(page.designCount===expectedDesign,'design-change reminder count matches active records',{actual:page.designCount,expected:expectedDesign});
  check(page.copy&&page.duePanel&&page.designPanel,'copy action and focus-section links are present');
  check((page.trendDays===7||page.trendEmpty)&&page.weekly,'weekly trend (bars or empty state) and weekly report action are present',{trendDays:page.trendDays,trendEmpty:page.trendEmpty,weekly:page.weekly});
  let ignoredSite=null;
  try{
    const beforeDue=Number((await ev("document.querySelector('.daily-focus-panel .count-pill')?.textContent||'0'")).replace(/,/g,''));
    await ev("document.querySelector('button[data-view=reminders]').click()");
    await wait(()=>ev("!!document.querySelector('.reminder-table')"),'reminders table');
    await ev("(()=>{const e=document.querySelector('#due-filter');e.value='all';e.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await new Promise(r=>setTimeout(r,300));
    ignoredSite=await ev("(()=>{const row=document.querySelector('.reminder-table tr[data-node-row]:not(.is-ignored)');if(!row)return null;const button=row.querySelector('[data-action=ignore-reminder]');if(!button)return null;return {id:row.dataset.siteRow,node:row.dataset.nodeRow,name:row.querySelector('.record-name')?.textContent.trim()||''};})()");
    check(ignoredSite&&ignoredSite.id&&ignoredSite.node,'an unignored node reminder is available for the ignore check',ignoredSite);
    await ev(`document.querySelector('.reminder-table tr[data-site-row="${ignoredSite.id}"][data-node-row="${ignoredSite.node}"] [data-action=ignore-reminder]').click()`);
    await wait(()=>ev(`!document.querySelector('.reminder-table tr[data-site-row="${ignoredSite.id}"][data-node-row="${ignoredSite.node}"]')`),'ignored reminder leaves the table');
    await ev("document.querySelector('button[data-view=daily]').click()");
    await wait(()=>ev("!!document.querySelector('#daily-project-table')"),'daily page after ignore');
    await wait(()=>ev("document.querySelectorAll('.daily-focus-panel').length===2"),'focus panels after ignore');
    const after=await ev(`(()=>({due:Number((document.querySelector('.daily-focus-panel .count-pill')?.textContent||'0').replace(/,/g,'')),present:document.querySelectorAll('.daily-focus-row [data-site="${ignoredSite.id}"]').length}))()`);
    check(after.due===beforeDue-1,'ignored reminder is removed from the daily due count',{before:beforeDue,after:after.due});
    check(after.present===0,'ignored reminder is absent from daily focus rows',{site:ignoredSite.name,rows:after.present});
  }finally{
    if(ignoredSite)await api(`/api/sites/${encodeURIComponent(ignoredSite.id)}`,'PATCH',{nodes:{[ignoredSite.node]:{overdue_ignored:false}}}).catch(error=>report.errors.push(String(error)));
  }
  const ownerProject=expectedRows[0];
  const ownerOriginal=String(boot.projects.find(project=>project.id===ownerProject.id)?.owner||'');
  try{
    await ev(`(()=>{const input=document.querySelector('[data-daily-owner][data-project-id="${ownerProject.id}"]');input.value='测试负责人';input.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await wait(async()=>{
      const bootNow=await api('/api/bootstrap');
      return bootNow.projects.find(project=>project.id===ownerProject.id)?.owner==='测试负责人';
    },'daily owner saved');
    check(await ev(`document.querySelector('[data-daily-owner][data-project-id="${ownerProject.id}"]').value==='测试负责人'`),'daily project owner saves inline');
  }finally{
    await api(`/api/projects/${encodeURIComponent(ownerProject.id)}`,'PATCH',{owner:ownerOriginal}).catch(error=>report.errors.push(String(error)));
  }
  const targetProject=boot.projects.find(project=>expectedRows.some(row=>row.id===project.id));
  await ev(`document.querySelector('[data-daily-project="${targetProject.id}"] .daily-project-link').click()`);
  await wait(()=>ev("!!document.querySelector('.site-ledger-table')"),'ledger drill-down');
  check(await ev(`document.querySelector('#project-filter .project-filter-label').textContent.includes(${JSON.stringify(targetProject.name)})`),'project name drills into the filtered ledger');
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
