// Fixture-only check: editable project-gap dashboard charts with drill-down.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/dashboard');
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
let excludedProjectIds=new Set();let effectiveSiteCount=0;
const expected=(metric)=>{
  const node=metric;
  return boot.projects.filter(project=>!excludedProjectIds.has(project.id)).map(project=>{
    const sites=boot.sites.filter(site=>site.project_id===project.id);
    const missing=sites.filter(site=>(site.nodes?.[node]?.status||'unknown')!=='done').length;
    return {id:project.id,name:project.name,total:sites.length,missing};

  }).filter(row=>row.total>0&&row.missing>0);
};
const metricMissingTotal=(metric, filters={})=>boot.sites.filter(s=>{
  if(!s.project_id||excludedProjectIds.has(s.project_id))return false;
  if(filters.project && filters.project!=='all' && s.project_id!==filters.project)return false;
  if(filters.type && filters.type!=='all' && String(s.type||'').trim()!==filters.type)return false;
  if(filters.company && filters.company!=='all' && String(s.construction_company||'').trim()!==filters.company)return false;
  if(filters.node && filters.node!=='all'){
    const st=s.nodes?.[filters.node]?.status||'unknown';
    if(filters.nodeState==='done' && st!=='done')return false;
    if(filters.nodeState==='pending' && st==='done')return false;
  }
  const actual=String(s.actual_completed_at||'').slice(0,10);
  if(filters.actualMode==='empty' && actual)return false;
  if(filters.actualMode==='notempty' && !actual)return false;
  return true;
}).filter(s=>(s.nodes?.[metric]?.status||'unknown')!=='done').length;
const siteCount=(filters={})=>boot.sites.filter(s=>{
  if(!s.project_id)return false;
  const explicitProject=filters.project&&filters.project!=='all'?filters.project:'';
  if(excludedProjectIds.has(s.project_id)&&s.project_id!==explicitProject)return false;
  if(filters.project && filters.project!=='all' && s.project_id!==filters.project)return false;
  if(filters.type && filters.type!=='all' && String(s.type||'').trim()!==filters.type)return false;
  if(filters.company && filters.company!=='all' && String(s.construction_company||'').trim()!==filters.company)return false;
  if(filters.node && filters.node!=='all'){const st=s.nodes?.[filters.node]?.status||'unknown';if(filters.nodeState==='done'&&st!=='done')return false;if(filters.nodeState==='pending'&&st==='done')return false;}
  const actual=String(s.actual_completed_at||'').slice(0,10);
  if(filters.actualMode==='empty'&&actual)return false;
  if(filters.actualMode==='notempty'&&!actual)return false;
  return true;
}).length;
try{  await fs.mkdir(OUT,{recursive:true});
  boot=await api('/api/bootstrap');validateBoot(boot);
  excludedProjectIds=new Set(boot.projects.filter(project=>String(project.name||'').trim()==='未立项').map(project=>project.id));
  effectiveSiteCount=siteCount({});
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=dashboard]')"),'shell');
  await ev("window.confirm=()=>true;localStorage.removeItem('telecom.dashboard.v1');localStorage.removeItem('telecom.dashboard.filters.v1')");await send('Page.reload',{ignoreCache:true});await new Promise(r=>setTimeout(r,1200));
  await wait(()=>ev("!!document.querySelector('button[data-view=dashboard]')"),'shell reset');
  await click('button[data-view=dashboard]');
  await wait(()=>ev("document.querySelectorAll('[data-dashboard-chart]').length===3"),'three default charts');
  check(await ev("[...document.querySelectorAll('[data-dashboard-chart]')].map(c=>c.querySelector('h4').textContent).join('|')==='未进行数字监理|未验收测试|未归档'"),'default charts cover supervision, acceptance and archive');
  check(await ev("document.querySelectorAll('.kpi-card').length===4&&document.querySelectorAll('.kpi-card .kpi-track span').length===4"),'KPI strip renders four metric cards');
  check(await ev("!document.querySelector('#slicer-project')&&!document.querySelector('#slicer-type')&&!document.querySelector('.dashboard-slicer')"),'dashboard has no global slicer');
  check(await ev(`document.querySelector('.kpi-card.blue .kpi-foot').textContent.includes('${effectiveSiteCount} 个有效站点')`),'project KPI reports effective sites excluding the placeholder project',{expected:effectiveSiteCount});
  check(await ev("document.querySelector('.page-head p').textContent.includes('不含“未立项”')||document.querySelector('.page-head p').textContent.includes('有效站点')"),'dashboard scope note explains the effective-site basis');
  check(await ev("!document.querySelector('.dashboard-grid').textContent.includes('未立项')"),'dashboard charts do not include the placeholder project');
  await click('[data-dashboard-chart=dash-supervision] [data-action=edit-dashboard-chart]');
  await wait(()=>ev("document.querySelector('#dashboard-chart-dialog').open"),'project picker dialog');
  const selectableProjectCount=boot.projects.filter(project=>String(project.name||'').trim()!=='未立项').length;
  const placeholderProjectId=boot.projects.find(project=>String(project.name||'').trim()==='未立项')?.id;
  check(await ev(`document.querySelectorAll('#dash-project-options input[data-dash-project-option]').length===${boot.projects.length}`),'dashboard project picker lists every project name',{expected:boot.projects.length});
  check(await ev("document.querySelectorAll('#dash-project-options input[data-dash-project-option]:checked').length")==selectableProjectCount,'placeholder project starts unchecked while all real projects are selected',{expected:selectableProjectCount});
  if(placeholderProjectId)check(await ev("document.querySelector('#dash-project-options').textContent.includes('未立项')"),'placeholder project is selectable in the picker');
  await click('[data-action=close-dashboard-chart]');await wait(()=>ev("!document.querySelector('#dashboard-chart-dialog').open"),'project picker closed');
  check(await ev(`Number(document.querySelector('.kpi-card.amber .kpi-value').textContent.replace(/[^0-9]/g,''))===${metricMissingTotal('supervision',{})}`),'KPI numbers cover all assigned sites');
  check(await ev("document.querySelectorAll('[data-dashboard-chart=dash-supervision] .dash-bars').length===1"),'default supervision chart is a horizontal project ranking');
  const visibleRows = rows => rows.length>8 ? 9 : rows.length;
  const supervision=expected('supervision');
  check(await ev(`document.querySelectorAll('[data-dashboard-chart=dash-supervision] .dash-bar-row').length===${visibleRows(supervision)}`),'supervision chart only lists projects with unfinished sites',{expected:supervision.length});
  for(const [metric,chartId] of [['acceptance','dash-acceptance'],['archive','dash-archive']]){const rows=expected(metric);check(await ev(`document.querySelectorAll('[data-dashboard-chart=${chartId}] .dash-bar-row').length===${visibleRows(rows)}`),chartId+' lists exactly the projects with unfinished sites',{expected:rows.length});}
  const fullProject=boot.projects.find(project=>!excludedProjectIds.has(project.id)&&(()=>{const sites=boot.sites.filter(s=>s.project_id===project.id);return sites.length>0&&sites.every(s=>(s.nodes?.supervision?.status||'unknown')==='done');})());
  if(fullProject)check(!(await ev(`document.querySelector('[data-dashboard-chart=dash-supervision]').textContent.includes(${JSON.stringify(fullProject.name)})`)),'fully completed project is hidden from the supervision chart');
  const first=supervision[0];
  await click('[data-dashboard-chart=dash-supervision] .dash-bar-row');
  await wait(()=>ev("document.querySelector('#detail-dialog').open"),'dashboard detail dialog');
  check(await ev(`document.querySelector('#detail-title').textContent.includes(${JSON.stringify(first.name)})`),'clicking a chart bar opens a filtered detail modal, not the ledger');
  check(await ev("document.querySelectorAll('.dashboard-detail-table tbody tr').length>0"),'detail modal lists the matching sites');
  check(await ev("[...document.querySelectorAll('#detail-dialog .dashboard-detail-table thead th')].slice(2,4).map(th=>th.textContent).join('|')==='节点状态|办理日期'"),'node-filtered detail shows the filtered node state and date');
  const detailStatus=await ev("document.querySelector('#detail-dialog .dashboard-detail-table tbody tr td:nth-child(3)').textContent.trim()");
  const detailSiteId=await ev("document.querySelector('#detail-dialog .dashboard-detail-table tbody tr').dataset.siteRow");
  const detailSite=boot.sites.find(site=>site.id===detailSiteId);
  const detailStatusKey=detailSite?.nodes?.supervision?.status||'unknown';
  check(detailStatus==={unknown:'待核对',not_started:'未开始',in_progress:'办理中',done:'已完成'}[detailStatusKey],'node detail status is the site actual node status',{ui:detailStatus,expected:detailStatusKey});
  check(await ev("document.querySelector('#detail-dialog .dashboard-detail-table tbody tr td:nth-child(4)').textContent.trim()==='—'"),'unfinished node detail leaves the handling date empty');
  check(!(await ev("document.querySelector('button[data-view=ledger]').classList.contains('active')")),'chart click keeps the dashboard active');
  await click('[data-action=close-detail]');await wait(()=>ev("!document.querySelector('#detail-dialog').open"),'detail closed');
  await click('[data-dashboard-chart=dash-supervision] [data-action=edit-dashboard-chart]');
  await wait(()=>ev("document.querySelector('#dashboard-chart-dialog').open"),'edit dialog');
  await ev("(()=>{document.querySelector('#dash-title').value='测试监理缺口';document.querySelector('#dash-type').value='number';})()");
  await click('[data-action=save-dashboard-chart]');
  await wait(()=>ev("!document.querySelector('#dashboard-chart-dialog').open"),'chart saved');
  const totalMissing=supervision.reduce((sum,row)=>sum+row.missing,0);
  check(await ev("document.querySelector('[data-dashboard-chart=dash-supervision] h4').textContent==='测试监理缺口'"),'chart title editable');
  check(await ev(`Number(document.querySelector('[data-dashboard-chart=dash-supervision] .dash-number strong').textContent.replace(/[^0-9]/g,''))===${totalMissing}`),'number chart total matches per-project unfinished sites');
  const openEditAndSet = async (values) => {
    await click('[data-dashboard-chart=dash-supervision] [data-action=edit-dashboard-chart]');
    await wait(()=>ev("document.querySelector('#dashboard-chart-dialog').open"),'filter dialog');
    await ev(`(()=>{const project=${JSON.stringify(values.project||'all')};const trigger=document.querySelector('#dash-project-trigger');trigger.click();document.querySelector('[data-dash-project-action=clear]').click();if(project&&project!=='all'){const box=document.querySelector(\`#dash-project-options input[value="\${project}"]\`);if(box)box.click();}else{document.querySelector('[data-dash-project-action=all]').click();}trigger.click();const set=(id,v)=>{const e=document.querySelector(id);if(e)e.value=v;};const setMulti=(kind,v)=>{const trig=document.getElementById('dash-'+kind+'-trigger');trig.click();document.querySelector('[data-chart-multi-action=clear][data-chart-multi='+kind+']').click();if(v&&v!=='all'){const box=[...document.querySelectorAll('#dash-'+kind+'-options input')].find(x=>x.value===v);if(box)box.click();}else{document.querySelector('[data-chart-multi-action=all][data-chart-multi='+kind+']').click();}trig.click();};setMulti('type',${JSON.stringify(values.type||'all')});setMulti('company',${JSON.stringify(values.company||'all')});set('#dash-node',${JSON.stringify(values.node||'all')});set('#dash-node-state',${JSON.stringify(values.nodeState||'all')});set('#dash-actual-mode',${JSON.stringify(values.actualMode||'all')});set('#dash-actual-date',${JSON.stringify(values.actualDate||'')});set('#dash-actual-from',${JSON.stringify(values.actualFrom||'')});set('#dash-actual-to',${JSON.stringify(values.actualTo||'')});document.querySelector('#dash-actual-mode').dispatchEvent(new Event('change',{bubbles:true}));document.querySelector('#dash-node').dispatchEvent(new Event('change',{bubbles:true}));})()`);
    const previewCount=await ev("Number((document.querySelector('.chart-preview-number strong')||{}).textContent?.replace(/[^0-9]/g,'')||0)");
    await click('[data-action=save-dashboard-chart]');
    await wait(()=>ev("!document.querySelector('#dashboard-chart-dialog').open"),'filter saved');
    return previewCount;
  };
  const numberTotal = () => ev("Number(document.querySelector('[data-dashboard-chart=dash-supervision] .dash-number strong').textContent.replace(/[^0-9]/g,''))");
  const sampleType = boot.sites.find(s=>s.project_id && (s.nodes?.supervision?.status||'unknown')!=='done' && String(s.type||'').trim())?.type.trim();
  const previewProject=await openEditAndSet({project:supervision[0].id});
  check(previewProject===supervision[0].total,'live preview follows the project filter before saving',{ui:previewProject,expected:supervision[0].total});
  const projectTotal=siteCount({project:supervision[0].id});
  check(await numberTotal()===projectTotal,'project filter narrows chart data',{ui:await numberTotal(),expected:projectTotal});
  await click('[data-dashboard-chart=dash-supervision] [data-action=edit-dashboard-chart]');await wait(()=>ev("document.querySelector('#dashboard-chart-dialog').open"),'multi project dialog');
  await ev("document.querySelector('#dash-project-trigger').click();document.querySelector('[data-dash-project-action=clear]').click();const boxes=[...document.querySelectorAll('#dash-project-options input[data-dash-project-option]')].slice(0,2);boxes.forEach(box=>box.click());document.querySelector('#dash-project-trigger').click();");
  await click('[data-action=save-dashboard-chart]');await wait(()=>ev("!document.querySelector('#dashboard-chart-dialog').open"),'multi project saved');
  const multiTotal=supervision.slice(0,2).reduce((sum,row)=>sum+siteCount({project:row.id}),0);
  check(await numberTotal()===multiTotal,'per-chart project filter supports selecting multiple projects',{ui:await numberTotal(),expected:multiTotal});
  await openEditAndSet({type:sampleType});
  check(await numberTotal()===siteCount({type:sampleType}),'engineering type filter narrows chart data',{ui:await numberTotal(),expected:siteCount({type:sampleType})});
  await click('[data-dashboard-chart=dash-supervision] .dash-number');
  await wait(()=>ev("document.querySelector('#detail-dialog').open"),'filtered detail modal');
  check(await ev("document.querySelectorAll('.dashboard-detail-table tbody tr').length>0"),'number card opens the filtered detail modal');
  check(await ev("document.querySelector('#detail-title').textContent.includes('测试监理缺口')"),'detail modal title names the chart');
  await click('[data-action=close-detail]');await wait(()=>ev("!document.querySelector('#detail-dialog').open"),'filtered detail closed');
  await openEditAndSet({actualMode:'empty'});
  check(await numberTotal()===siteCount({actualMode:'empty'}),'actual completion empty filter narrows chart data',{ui:await numberTotal(),expected:siteCount({actualMode:'empty'})});
  await click('[data-dashboard-chart=dash-supervision] .dash-number');
  await wait(()=>ev("document.querySelector('#detail-dialog').open"),'actual empty detail');
  check(await ev("[...document.querySelectorAll('#detail-dialog .dashboard-detail-table thead th')].slice(2,3).map(th=>th.textContent).join('')==='现场完工'"),'actual-only detail shows the site actual completion column');
  check(await ev("[...document.querySelectorAll('#detail-dialog .dashboard-detail-table tbody tr td:nth-child(3)')].every(td=>td.textContent.trim()==='—')"),'actual-empty detail leaves every completion date empty');
  await click('[data-action=close-detail]');await wait(()=>ev("!document.querySelector('#detail-dialog').open"),'actual empty detail closed');
  await openEditAndSet({actualMode:'notempty'});
  check(await numberTotal()===siteCount({actualMode:'notempty'}),'actual completion not-empty filter narrows chart data',{ui:await numberTotal(),expected:siteCount({actualMode:'notempty'})});
  await click('[data-dashboard-chart=dash-supervision] .dash-number');
  await wait(()=>ev("document.querySelector('#detail-dialog').open"),'actual notempty detail');
  check(await ev("[...document.querySelectorAll('#detail-dialog .dashboard-detail-table tbody tr td:nth-child(3)')].every(td=>/^\\d{4}-\\d{2}-\\d{2}$/.test(td.textContent.trim()))"),'actual-not-empty detail shows each site actual completion date');
  await click('[data-action=close-detail]');await wait(()=>ev("!document.querySelector('#detail-dialog').open"),'actual notempty detail closed');
  await openEditAndSet({node:'supervision',nodeState:'done'});
  check(await numberTotal()===siteCount({node:'supervision',nodeState:'done'}),'completed node filter narrows chart data',{ui:await numberTotal(),expected:siteCount({node:'supervision',nodeState:'done'})});
  if(await numberTotal()>0){await click('[data-dashboard-chart=dash-supervision] .dash-number');await wait(()=>ev("document.querySelector('#detail-dialog').open"),'completed node detail');check(await ev("[...document.querySelectorAll('#detail-dialog .dashboard-detail-table tbody tr td:nth-child(3) .badge')].every(badge=>badge.textContent.trim()==='已完成')"),'completed node detail marks every row done');const dates=await ev("[...document.querySelectorAll('#detail-dialog .dashboard-detail-table tbody tr td:nth-child(4)')].map(td=>td.textContent.trim())");check(dates.some(text=>text!=='—'),'completed node detail shows completion dates',{dates:dates.slice(0,3)});await click('[data-action=close-detail]');await wait(()=>ev("!document.querySelector('#detail-dialog').open"),'completed node detail closed');}
  await openEditAndSet({node:'start',nodeState:'pending'});
  check(await numberTotal()===siteCount({node:'start',nodeState:'pending'}),'selected node drives chart count',{ui:await numberTotal(),expected:siteCount({node:'start',nodeState:'pending'})});
  await openEditAndSet({});
  check(await numberTotal()===siteCount({}),'clearing chart filters restores the full total',{ui:await numberTotal(),expected:siteCount({})});
  if(placeholderProjectId){
    await openEditAndSet({project:placeholderProjectId});
    const placeholderTotal=siteCount({project:placeholderProjectId});
    check(placeholderTotal>0&&await numberTotal()===placeholderTotal,'placeholder project can be selected explicitly for reporting',{ui:await numberTotal(),expected:placeholderTotal});
    await click('[data-dashboard-chart=dash-supervision] .dash-number');
    await wait(()=>ev("document.querySelector('#detail-dialog').open"),'placeholder detail');
    check(await ev("document.querySelector('#detail-title').textContent.includes('未立项')"),'placeholder detail title names 未立项');
    await click('[data-action=close-detail]');await wait(()=>ev("!document.querySelector('#detail-dialog').open"),'placeholder detail closed');
    await openEditAndSet({});
  }
  await send('Page.reload');await new Promise(r=>setTimeout(r,900));await wait(()=>ev("!!document.querySelector('button[data-view=dashboard]')"),'reloaded');
  await ev("window.confirm=()=>true");
  await click('button[data-view=dashboard]');await wait(()=>ev("!!document.querySelector('[data-dashboard-chart=dash-supervision]')"),'dashboard after reload');
  check(await ev("document.querySelector('[data-dashboard-chart=dash-supervision] h4').textContent==='测试监理缺口'"),'chart edits persist after reload');
  await click('[data-action=new-dashboard-chart]');await wait(()=>ev("document.querySelector('#dashboard-chart-dialog').open"),'new chart dialog');
  check(await ev("!!document.querySelector('#dash-metric-label')&&!document.querySelector('#dash-metric')"),'chart editor uses filters plus a free-text subtitle, with no fixed statistic metric');
  check(await ev("document.querySelector('#dash-metric-label').value===''"),'new chart statistic content defaults empty');
  await ev("(()=>{document.querySelector('#dash-title').value='归档缺口测试';document.querySelector('#dash-metric-label').value='归档自由内容';document.querySelector('#dash-node').value='archive';document.querySelector('#dash-node-state').value='pending';document.querySelector('#dash-type').value='bar';})()");
  await click('[data-action=save-dashboard-chart]');await wait(()=>ev("document.querySelectorAll('[data-dashboard-chart]').length===4"),'chart added');
  check(await ev("[...document.querySelectorAll('[data-dashboard-chart]')].some(c=>c.textContent.includes('归档缺口测试')&&c.textContent.includes('归档自由内容')&&c.querySelector('.dash-bars'))"),'new bar chart uses archive data and free-text label');
  const addedId=await ev("[...document.querySelectorAll('[data-dashboard-chart]')].find(c=>c.textContent.includes('归档缺口测试')).dataset.dashboardChart");
  await click(`[data-dashboard-chart="${addedId}"] [data-action=delete-dashboard-chart]`);
  await wait(()=>ev("document.querySelectorAll('[data-dashboard-chart]').length===3"),'chart deleted');
  await click('[data-action=reset-dashboard]');
  await wait(()=>ev("document.querySelector('[data-dashboard-chart=dash-supervision] h4')?.textContent==='未进行数字监理'"),'defaults restored');
  check(await ev("localStorage.getItem('telecom.dashboard.v1')===null"),'reset clears stored dashboard layout');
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
