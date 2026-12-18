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
let session,target,next=0;const calls=new Map();let TOKEN='';
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,t=setTimeout(()=>reject(Error('timeout '+method)),20000);calls.set(id,{resolve,reject,t});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.t);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session&&m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);});
async function ev(expression){const out=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(out.exceptionDetails)throw Error(JSON.stringify(out.exceptionDetails));return out.result?.value;}
async function wait(fn,label,timeout=12000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);}
async function click(sel){await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)throw new Error('missing ${sel.replace(/'/g,"\\'")}');e.click();})()`);}
async function bootstrap(){return ev("fetch('/api/bootstrap',{cache:'no-store'}).then(r=>r.json())");}
async function patch(url,data){report.browser_writes++;return ev(`fetch(${JSON.stringify(url)},{method:'PATCH',headers:{'Content-Type':'application/json','X-Local-Token':${JSON.stringify(TOKEN)}},body:${JSON.stringify(JSON.stringify(data))}}).then(async r=>({ok:r.ok,body:await r.json()}))`);}
try{
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride',{width:1600,height:1000,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:BASE});
  await wait(()=>ev("document.querySelectorAll('#navigation .nav-item').length===13"),'shell');
  let boot=await bootstrap();
  TOKEN=boot.token;
  for(const p of boot.projects.filter(p=>p.focus))await patch('/api/projects/'+p.id,{focus:0});
  for(const s of boot.sites.filter(s=>s.focus))await patch('/api/sites/'+s.id,{focus:0});
  await send('Page.reload',{ignoreCache:true});
  await wait(()=>ev("document.querySelectorAll('#navigation .nav-item').length===13"),'reloaded after focus reset');
  boot=await bootstrap();TOKEN=boot.token;
  const matrixProjectCount=boot.projects.filter(p=>boot.sites.some(s=>s.project_id===p.id)).length+(boot.sites.some(s=>!s.project_id)?1:0);
  await ev("document.querySelector('.nav-item[data-view=overview]').click()");
  await wait(()=>ev("!!document.querySelector('.matrix.matrix-projects')"),'transposed overview');
  await wait(()=>ev(`document.querySelectorAll('.matrix.matrix-projects tbody tr').length===${matrixProjectCount}`),'project matrix rows');
  check(await ev("document.querySelectorAll('.matrix.matrix-projects thead th').length===12"),'overview defaults to projects x ten nodes plus row total');
  check(await ev(`document.querySelectorAll('.matrix.matrix-projects tbody tr').length===${matrixProjectCount}`),'transposed matrix has one row per project');
  check(await ev("document.querySelectorAll('.matrix.matrix-projects tbody tr:first-child [data-action=toggle-project-focus]').length===1"),'project rows expose a focus star');
  check(await ev("(()=>{const row=document.querySelector('.matrix.matrix-projects tbody tr:first-child');const cells=[...row.querySelectorAll('.matrix-number')].map(n=>Number(n.textContent)||0);const total=Number(row.querySelector('.matrix-total-number')?.textContent);return cells.length===10&&total===cells.reduce((a,b)=>a+b,0)})()"),'project row total sums its ten node cells');
  check(await ev("(()=>{const foot=document.querySelector('.matrix.matrix-projects tfoot .matrix-total-row');return !!foot&&foot.querySelectorAll('td .matrix-number').length===10&&!!foot.querySelector('.row-total-col .matrix-total-number')})()"),'matrix bottom total row shows all node totals and grand total');
  check(await ev("(()=>{const row=document.querySelector('.matrix.matrix-projects tbody tr:first-child');return !row.querySelector('.project-code')&&!row.querySelector('.project-count')&&row.getBoundingClientRect().height<=44})()"),'project row shows only the name in a compact row');
  check(await ev("document.body.textContent.includes('项目 × 节点')"),'overview labels the transposed orientation');
  await click('[data-action=toggle-overview-orientation]');
  await wait(()=>ev("!!document.querySelector('.matrix:not(.matrix-projects)')"),'node orientation');
  check(await ev("document.querySelectorAll('.matrix:not(.matrix-projects) tbody tr').length===10"),'orientation toggle restores ten node rows');
  await click('[data-action=toggle-overview-orientation]');
  await wait(()=>ev("!!document.querySelector('.matrix.matrix-projects')"),'transposed again');

  const projectId=await ev("document.querySelector('.matrix.matrix-projects tbody tr:first-child [data-action=toggle-project-focus]').dataset.projectId");
  await click('.matrix.matrix-projects tbody tr:first-child [data-action=toggle-project-focus]');
  await wait(()=>ev(`fetch('/api/bootstrap').then(r=>r.json()).then(b=>b.projects.find(p=>p.id===${JSON.stringify(projectId)})?.focus===1)`),'project focus saved');
  check(await ev("document.querySelector('.matrix.matrix-projects tbody tr:first-child [data-action=toggle-project-focus]').getAttribute('aria-pressed')==='true'"),'project star reflects saved focus');
  check(await ev("document.querySelector('.matrix.matrix-projects tbody tr:first-child').classList.contains('is-focused-project')"),'focused project row is highlighted');

  await ev("document.querySelector('.nav-item[data-view=today]').click()");
  await wait(()=>ev("!!document.querySelector('.today-focus-panel')"),'focus panel');
  check(await ev("document.querySelectorAll('.today-focus-panel .focus-row').length>=1"),'workbench lists focused project');
  check(await ev("document.querySelector('.today-focus-panel [data-action=daily-open-project],.today-focus-panel [data-action=open-site]')!==null"),'focused rows are actionable');
check(await ev("(()=>{const grid=document.querySelector('.today-priority-grid');if(!grid)return false;const t=grid.querySelector('.today-tasks').getBoundingClientRect();const f=grid.querySelector('.today-focus-panel').getBoundingClientRect();return t.left<f.left&&Math.abs(t.top-f.top)<8&&t.right<=f.left+2;})()"),'priority tasks sit left of the focus panel');

  await ev("document.querySelector('.nav-item[data-view=ledger]').click()");
  await wait(()=>ev("!!document.querySelector('.site-ledger-table')"),'ledger');
  const siteId=await ev("document.querySelector('.site-ledger-table tbody tr [data-action=toggle-site-focus]').dataset.siteId");
  const siteBefore=await ev(`fetch('/api/bootstrap',{cache:'no-store'}).then(r=>r.json()).then(b=>b.sites.find(s=>s.id===${JSON.stringify(siteId)}))`);
  const noteMarker='重点关注备注-'+Date.now();
  await patch('/api/sites/'+siteId,{notes:noteMarker});
  await click('.site-ledger-table tbody tr [data-action=toggle-site-focus]');
  await wait(()=>ev(`fetch('/api/bootstrap').then(r=>r.json()).then(b=>b.sites.find(s=>s.id===${JSON.stringify(siteId)})?.focus===1)`),'site focus saved');
  await ev("document.querySelector('.nav-item[data-view=today]').click()");
  await wait(()=>ev("!!document.querySelector('.today-focus-panel')"),'focus panel with site');
  check(await ev("document.querySelectorAll('.today-focus-panel .focus-row').length>=2"),'workbench lists focused project and site');
  check(await ev("document.querySelector('.today-focus-panel').textContent.includes('未设置负责人')||document.querySelector('.today-focus-panel').textContent.includes('下一项')"),'focused rows show owner or next node context');
  check(await ev(`[...document.querySelectorAll('.today-focus-panel .focus-row-note')].some(el=>el.textContent.includes(${JSON.stringify(noteMarker)}))`),'focused site shows its note');
  check(await ev(`(()=>{const el=[...document.querySelectorAll('.today-focus-panel .focus-row-note')].find(x=>x.textContent.includes(${JSON.stringify(noteMarker)}));if(!el)return false;const cs=getComputedStyle(el);return parseFloat(cs.fontSize)>=12&&cs.borderLeftWidth==='2px'&&cs.color!=='rgb(143, 161, 175)';})()`),'focused note is visually prominent');
  check(await ev(`(()=>{const note=[...document.querySelectorAll('.today-focus-panel .focus-row-note')].find(x=>x.textContent.includes(${JSON.stringify(noteMarker)}));if(!note)return false;const row=note.closest('.focus-row');const main=row.querySelector('.focus-row-main');const value=row.querySelector('.focus-row-value');const n=note.getBoundingClientRect(),m=main.getBoundingClientRect(),v=value.getBoundingClientRect();return n.left>=m.right-1&&n.right<=v.left+1&&n.width>=80;})()`),'note occupies its own column after the station');
  check(await ev("Math.max(...[...document.querySelectorAll('.today-focus-panel .focus-row')].map(row=>row.getBoundingClientRect().height))<=64"),'watchlist rows stay compact');

  await ev("document.querySelector('.nav-item[data-view=overview]').click()");
  await wait(()=>ev("!!document.querySelector('.matrix.matrix-projects')"),'overview for unfocus');
  await click(`.matrix.matrix-projects [data-action=toggle-project-focus][data-project-id="${projectId}"]`);
  await wait(()=>ev(`fetch('/api/bootstrap').then(r=>r.json()).then(b=>b.projects.find(p=>p.id===${JSON.stringify(projectId)})?.focus===0)`),'project unfocused');
  await ev("document.querySelector('.nav-item[data-view=today]').click()");
  await wait(()=>ev("!!document.querySelector('.today-focus-panel')"),'site-only focus panel');
  check(await ev("document.querySelector('.today-focus-grid').classList.contains('single')"),'site-only watchlist uses a single column');
  check(await ev("!document.querySelector('.today-focus-panel [data-action=daily-open-project]')"),'empty project column is removed');
  await ev("document.querySelector('.nav-item[data-view=ledger]').click()");
  await wait(()=>ev("!!document.querySelector('.site-ledger-table')"),'ledger for unfocus');
  await click(`.site-ledger-table [data-action=toggle-site-focus][data-site-id="${siteId}"]`);
  await wait(()=>ev(`fetch('/api/bootstrap').then(r=>r.json()).then(b=>b.sites.find(s=>s.id===${JSON.stringify(siteId)})?.focus===0)`),'site unfocused');
  await patch('/api/sites/'+siteId,{notes:siteBefore.notes||''});
  await ev("document.querySelector('.nav-item[data-view=today]').click()");
  await wait(()=>ev("!document.querySelector('.today-focus-panel')"),'empty focus panel removed');
  check(await ev("!document.querySelector('.today-focus-panel')"),'empty watchlist is hidden');
  report.status='passed';
}catch(error){report.error=error.message;throw error;}finally{report.errors=report.errors.map(x=>String(x.text||x.exception?.description||x));report.external=0;await fs.mkdir(path.join(ROOT,'test-artifacts','focus'),{recursive:true});await fs.writeFile(path.join(ROOT,'test-artifacts','focus','ui.json'),JSON.stringify(report,null,2));if(target)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});ws.close();}
console.log(JSON.stringify({status:report.status,checks:report.checks.length,writes:report.browser_writes,errors:report.errors.length},null,2));
