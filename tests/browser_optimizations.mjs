import fs from 'node:fs/promises';
import path from 'node:path';
const ROOT=path.resolve('.');
const BASE='http://127.0.0.1:8767';
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'';
const report={status:'failed',checks:[],browser_writes:0,external:0,errors:[]};
const checks=[];function check(ok,label,detail={}){if(!ok)throw new Error('CHECK FAILED '+label+' '+JSON.stringify(detail));checks.push(label);report.checks=checks;}
const version=await fetch(CDP+'/json/version').then(r=>r.json());
if(EXPECTED_BROWSER&&!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
const ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
let session,target,next=0;const calls=new Map();
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,t=setTimeout(()=>reject(Error('timeout '+method)),20000);calls.set(id,{resolve,reject,t});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.t);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session&&m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);});
async function ev(expression){const out=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(out.exceptionDetails)throw Error(JSON.stringify(out.exceptionDetails));return out.result?.value;}
async function wait(fn,label,timeout=12000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);}
async function click(sel){await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)throw new Error('missing ${sel.replace(/'/g,"\\'")}');e.click();})()`);}
try{
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride',{width:1480,height:1000,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:BASE});
  await wait(()=>ev("document.querySelectorAll('#navigation .nav-item').length===13"),'shell');
  await ev("localStorage.removeItem('telecom.dashboard.v1');localStorage.removeItem('telecom.site-columns.v1');localStorage.removeItem('telecom.site.density.v1')");
  await send('Page.reload',{ignoreCache:true});await wait(()=>ev("document.querySelectorAll('#navigation .nav-item').length===13"),'reloaded');await wait(()=>ev("!!document.querySelector('.today-kpis')"),'today ready');
  check(await ev("document.querySelector('.nav-item.active')?.dataset.view==='today'"),'today workbench is the default landing');
  check(await ev("document.querySelector('.page-head h1')?.textContent.trim()==='每日工作台'"),'unified daily workbench title renders');
  check(await ev("document.querySelectorAll('#navigation .nav-item:not([hidden])').length===12"),'daily report is folded into the visible workbench navigation');
  check(await ev("getComputedStyle(document.querySelector('#navigation .nav-item[data-view=daily]')).display==='none'"),'legacy daily route is hidden from navigation');
  check(await ev("document.querySelectorAll('.today-kpi').length===5"),'today shows five attention KPIs');
  const todayOrder=await ev("[...document.querySelectorAll('.today-priority-grid,.today-grid,.today-project-panel')].map(n=>n.className)");
  check(todayOrder.length===3&&todayOrder[2].includes('today-project-panel'),'project progress risk sits at the bottom of the workbench',{todayOrder});
  check(await ev("!document.querySelector('.today-trend')"),'low-value completion trend panel removed');
  check(await ev("document.querySelectorAll('.today-gaps button').length===4"),'today shows four data-gap shortcuts');
  check(await ev("document.querySelectorAll('#today-project-table thead th').length===9"),'unified page exposes project, owner, sites, unfinished sites and five gap columns');
  check(await ev("document.querySelectorAll('#today-project-table thead th')[3].textContent.trim()==='未完成站点'"),'unfinished-site column is labelled explicitly');
  check(await ev("[...document.querySelectorAll('#today-project-table tbody tr')].every(row=>Number(row.dataset.unfinished)>=0)"),'each project row carries its unique unfinished-site count');
  await wait(()=>ev("document.querySelectorAll('.today-task').length>0"),'today priority tasks');
  check(await ev("(()=>{const el=document.querySelector('.today-task-list');const s=getComputedStyle(el);const task=[...el.querySelectorAll('.today-task')];return s.display==='block'&&s.columnCount==='2'&&task.length>0&&task.every(t=>{const h=t.getBoundingClientRect().height;return h>=36&&h<=46;});})()"),'priority tasks use compact two-column rows');
  check(await ev("(()=>{const task=document.querySelector('.today-task');if(!task)return false;const node=task.querySelector('.today-task-node');const cols=getComputedStyle(task).gridTemplateColumns.split(' ').length;const h=task.getBoundingClientRect().height;return !!node&&node.textContent.trim().length>0&&!task.querySelector('.today-task-main small')&&cols===5&&h>=36&&h<=46;})()"),'priority task shows node in its own column with no subtitle and compact height');
  const firstTask=await ev("document.querySelector('.today-task')?.dataset.site||''");
  if(firstTask){await click('.today-task');await wait(()=>ev("document.querySelector('#site-drawer').open"),'task opens drawer');
    check(await ev("!!document.querySelector('.drawer-summary')"),'site drawer has a sticky summary');
    check(await ev("!!document.querySelector('.drawer-summary-actions [data-action=drawer-jump-unfinished]')"),'drawer summary exposes jump to unfinished node');
    await click('[data-action=drawer-close]');await wait(()=>ev("!document.querySelector('#site-drawer').open"),'drawer closed');
  }
  await click('button[data-view=dashboard]');await wait(()=>ev("document.querySelectorAll('.dash-chart').length===3"),'dashboard charts');
  check(await ev("document.querySelectorAll('[data-dashboard-chart=dash-supervision] .dash-bar-row').length===9"),'dashboard defaults to top eight plus other');
  check(await ev("!![...document.querySelectorAll('[data-dashboard-chart=dash-supervision] .dash-bar-name')].find(e=>e.textContent.startsWith('其他 '))"),'dashboard aggregates tail into other');
  await click('[data-dashboard-chart=dash-supervision] [data-action=edit-dashboard-chart]');await wait(()=>ev("document.querySelector('#dashboard-chart-dialog').open"),'chart dialog');
  await ev("(()=>{const e=document.querySelector('#dash-topn');e.value='5';e.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await click('[data-action=save-dashboard-chart]');await wait(()=>ev("!document.querySelector('#dashboard-chart-dialog').open"),'topn saved');
  check(await ev("document.querySelectorAll('[data-dashboard-chart=dash-supervision] .dash-bar-row').length===6"),'topN five produces five projects plus other');
  await click('[data-dashboard-chart=dash-supervision] .dash-bar-row:last-child');
  await wait(()=>ev("document.querySelector('#detail-dialog').open"),'other detail');
  check(await ev("document.querySelector('#detail-title').textContent.includes('其他 ')") ,'other row drilldown title names the group');
  await click('[data-action=close-detail]');await wait(()=>ev("!document.querySelector('#detail-dialog').open"),'detail closed');
  await click('button[data-view=ledger]');await wait(()=>ev("!!document.querySelector('.site-ledger-table')"),'ledger');
  await ev("document.querySelector('.ledger-col-details summary').click()");
check(await ev("document.querySelectorAll('[data-site-col-toggle]').length===14"),'ledger exposes a fourteen-column chooser');
  await ev("(()=>{const b=document.querySelector('[data-site-col-toggle=notes]');b.checked=false;b.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await wait(()=>ev("document.querySelector('.site-ledger-table').dataset.hiddenCols.includes('notes')"),'notes hidden state');
  check(await ev("getComputedStyle(document.querySelector('.site-ledger-table th[data-col=notes]')).display==='none'"),'hidden column header disappears');
  check(await ev("getComputedStyle(document.querySelector('.site-ledger-table tbody td[data-col=notes]')).display==='none'"),'hidden column cells disappear');
  await ev("(()=>{const b=document.querySelector('[data-site-col-toggle=notes]');b.checked=true;b.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await ev("document.querySelector('.ledger-col-details summary').click()");
  await click('[data-action=toggle-site-density]');await wait(()=>ev("document.querySelector('.site-ledger-table').classList.contains('density-compact')"),'compact density');
  check(await ev("getComputedStyle(document.querySelector('.site-ledger-table tbody td')).paddingTop==='4px'"),'compact density tightens cells');
  await click('[data-action=toggle-site-density]');
  await click('[data-action=toggle-advanced-filters]');await wait(()=>ev("document.querySelector('.ledger-filters').classList.contains('is-advanced-hidden')"),'advanced collapsed');
  check(await ev("document.querySelectorAll('.ledger-filters [data-advanced]').length>=3"),'advanced filters are grouped');
  await click('[data-action=toggle-advanced-filters]');
  await click('button[data-view=data]');await wait(()=>ev("!!document.querySelector('.activity-list')"),'data activity');
  check(await ev("document.body.textContent.includes('最近变更')&&!!document.querySelector('.activity-list')"),'data page exposes recent change history');
  await click('button[data-view=overview]');await wait(()=>ev("!!document.querySelector('table.matrix')"),'overview after unified workbench');
  check(await ev("document.querySelectorAll('.stats-grid .stat-card').length===4"),'overview keeps four source summary cards');
  check(await ev("Math.max(...[...document.querySelectorAll('.stats-grid .stat-card')].map(card=>card.getBoundingClientRect().height))<115"),'overview summary cards use compact height');
  check(await ev("[...document.querySelectorAll('.stats-grid .stat-symbol')].every(el=>getComputedStyle(el).display==='none')"),'overview summary cards drop oversized icons');
  await click('button[data-view=materials]');await wait(()=>ev("!!document.querySelector('[data-testid=materials-page]')"),'materials page');
  await wait(()=>ev("document.querySelectorAll('.material-counts .stat-card').length===5"),'materials summary cards');
  check(await ev("Math.max(...[...document.querySelectorAll('.material-counts .stat-card')].map(card=>card.getBoundingClientRect().height))<115"),'materials summary cards use the same compact height');
  check(await ev("[...document.querySelectorAll('.material-counts .stat-symbol')].every(el=>getComputedStyle(el).display==='none')"),'materials summary cards drop oversized icons');
  check(report.errors.length===0,'no uncaught JavaScript exceptions');
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=checks.length;
}catch(error){report.failure=String(error.stack||error);throw error;}
finally{if(target)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});ws.close();}
await fs.mkdir(path.join(ROOT,'test-artifacts/optimizations'),{recursive:true});
await fs.writeFile(path.join(ROOT,'test-artifacts/optimizations/ui.json'),JSON.stringify(report,null,2));
console.log(JSON.stringify({status:report.status,checks:checks.length}));
