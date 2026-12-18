import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const base=process.env.TEST_URL||'http://127.0.0.1:8767';
const shots=path.join(ROOT,'test-artifacts','screenshots');
const screenshotOnly=process.argv.includes('--screenshot-only');
if(!screenshotOnly&&base!=='http://127.0.0.1:8767')throw new Error('Business-writing browser checks are fixture8767 only');
await fs.mkdir(shots,{recursive:true});
const version=await fetch('http://127.0.0.1:9225/json/version').then(r=>r.json());
const ws=new WebSocket(version.webSocketDebuggerUrl);
await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
let next=0,session;
const pending=new Map(),exceptions=[],requests=[],checks=[];
ws.addEventListener('message',event=>{
  const message=JSON.parse(event.data);
  if(message.id){const p=pending.get(message.id);if(p){pending.delete(message.id);clearTimeout(p.timeout);message.error?p.reject(new Error(JSON.stringify(message.error))):p.resolve(message.result||{});}}
  else if(message.sessionId===session){
    if(message.method==='Runtime.exceptionThrown')exceptions.push(message.params.exceptionDetails);
    if(message.method==='Network.requestWillBeSent')requests.push(message.params.request.url);
  }
});
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next;const timeout=setTimeout(()=>{pending.delete(id);reject(new Error('CDP timeout '+method));},15000);pending.set(id,{resolve,reject,timeout});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
async function evaluate(expression){const out=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(out.exceptionDetails)throw new Error(JSON.stringify(out.exceptionDetails));return out.result?.value;}
async function waitFor(fn,label,timeout=12000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw new Error('Timeout: '+label);}
const ready=()=>evaluate("document.querySelectorAll('#navigation .nav-item').length===13");
const readSite=async id=>(await fetch(base+'/api/sites/'+id).then(r=>r.json())).site;
async function screenshot(name){const out=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await fs.writeFile(path.join(shots,name),Buffer.from(out.data,'base64'));}
function check(value,label,detail){if(!value)throw new Error('CHECK FAILED: '+label+(detail!==undefined?' '+JSON.stringify(detail):''));checks.push(label);console.log('PASS '+label);}
const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw new Error('Missing element: '+${JSON.stringify(selector)});e.click();return true;})()`);
const change=(selector,value,event='change')=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw new Error('Missing edit: '+${JSON.stringify(selector)});e.focus();e.value=${JSON.stringify(value)};e.dispatchEvent(new Event(${JSON.stringify(event)},{bubbles:true}));return true;})()`);
let targetId;
try {
  const health=await fetch(base+'/api/health').then(r=>r.json());check(health.app==='telecom-flow','local service health');
  targetId=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;
  session=(await send('Target.attachToTarget',{targetId,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Browser.grantPermissions',{origin:base,permissions:['clipboardReadWrite','clipboardSanitizedWrite']}).catch(()=>{});
  await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1060,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:base});await waitFor(ready,'dashboard bootstrap');await click('button[data-view=overview]');await waitFor(()=>evaluate("!!document.querySelector('table.matrix')"),'overview matrix');await click('[data-action=toggle-overview-orientation]');await waitFor(()=>evaluate("!!document.querySelector('table.matrix:not(.matrix-projects)')"),'node matrix');
  check(await evaluate("!!window.AppIcons?.icon"),'shared icon module loaded');
  const boot=await fetch(base+'/api/bootstrap').then(r=>r.json());
  check(boot.sites.filter(s=>s.source_records?.length).length===392 && boot.projects.length>=21,'all392 original sourced records and projects retained alongside isolated fixture additions');
  check(await evaluate("[...document.querySelectorAll('#navigation .nav-item')].map(e=>e.dataset.view).join(',')==='today,overview,daily,reminders,design,dashboard,usage,memos,ledger,unassigned,materials,credentials,data'"),'left navigation groups overview, daily, reminders, dashboard and usage before ledger, materials and data');
  check(await evaluate("document.querySelectorAll('#navigation .nav-separator').length===1&&document.querySelector('#navigation .nav-item[data-view=ledger]').previousElementSibling?.classList.contains('nav-separator')"),'left navigation separator sits before the ledger group');
  const activeNodes=boot.nodes;
  check(activeNodes.length===10&&await evaluate("document.querySelectorAll('table.matrix tbody tr').length")===activeNodes.length,'all ten active UI nodes rendered, including installation');
  check(await evaluate("document.documentElement.scrollWidth<=innerWidth+1"),'1440 layout has no page-level horizontal overflow');
  await screenshot('01-dashboard.png');
  await send('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});
  check(await evaluate("document.documentElement.scrollWidth<=innerWidth+1"),'1280 layout contains matrix scroll');
  await screenshot('02-dashboard-1280.png');
  await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1060,deviceScaleFactor:1,mobile:false});
  const initialSummary=await fetch(base+'/api/summary').then(r=>r.json());
  const matrixNumber=()=>evaluate("Number(document.querySelector('[data-action=matrix-detail][data-node=acceptance][data-project=all]').textContent)");
  check(await matrixNumber()===initialSummary.nodes.acceptance.pending,'acceptance matrix equals database pending count');
  await click('[data-action=matrix-detail][data-node=acceptance][data-project=all]');
  check(await evaluate("document.querySelector('#detail-dialog').open"),'matrix number opens exact detail');
  check(await evaluate("document.querySelectorAll('#detail-body tbody tr').length")===initialSummary.nodes.acceptance.pending,'drilldown count equals listed records');
  await click('[data-action=close-detail]');
  await click('[data-mode=unknown]');
  check(await matrixNumber()===initialSummary.nodes.acceptance.unknown,'unknown remains a distinct statistics mode');
  await click('[data-mode=pending]');
  for(const view of ['ledger','unassigned','reminders','data']){
    await click(`button[data-view=${view}]`);
    check(await evaluate("document.querySelector('#main-content h1').textContent.length>0"),'navigation '+view);
    if(view==='ledger')await screenshot('03-ledger.png');
    if(view==='data')check(await evaluate("document.querySelector('#db-path').textContent.includes('D:')"),'database path is on D drive');
  }
  if(screenshotOnly){
    await click('button[data-view=ledger]');
    await click('[data-action=open-site]');
    await evaluate("document.querySelector('#node-acceptance-status').scrollIntoView({block:'center'})");
    await screenshot('04-node-editor.png');
    await click('[data-action=close-site]');
    await click('button[data-view=data]');
    await screenshot('05-local-data.png');
  }
  if(!screenshotOnly){
    await click('button[data-view=overview]');
    await click('[data-action=new-site]');
    const testName='浏览器核验-自动保存-'+Date.now();
    await change('#create-name',testName,'input');await change('#create-initiation_date','2026-11-01','change');await click('#create-submit');
    await waitFor(()=>evaluate("document.querySelector('#site-drawer').open"),'new station editor');
    const created=(await fetch(base+'/api/bootstrap').then(r=>r.json())).sites.find(s=>s.name===testName);
    check(Boolean(created)&&Object.keys(created.nodes).length===10&&Object.hasOwn(created.nodes,'installation'),'legacy API compatibility: UI creation still persists ten node slots including installation history');
    check(await evaluate("document.querySelectorAll('[data-node-field=status]').length===10&&document.querySelectorAll('[data-node-field=note]').length===10&&document.querySelectorAll('[data-node-field=date]').length===8&&!document.querySelector('#node-resources-date,#node-archive-date')"),'new station editor exposes ten status/note and eight date controls, resource/archive dates absent');
    const id=created.id;
    await change('#node-acceptance-status','done');
    await waitFor(async()=>(await readSite(id)).nodes.acceptance.status==='done','immediate state autosave');
    await waitFor(async()=>await matrixNumber()===initialSummary.nodes.acceptance.pending,'matrix refresh after autosave');
    check(true,'state autosave updates matrix after database commit');
    await change('#node-acceptance-status','in_progress');
    await waitFor(async()=>(await readSite(id)).nodes.acceptance.status==='in_progress','reopen without approval');
    // Seed a LEGACY deadline through the fixture API, then prove remaining UI edits preserve it.
    if(!(await fetch(base+'/api/bootstrap').then(r=>r.json())).meta.db_path.includes('test-artifacts'))throw new Error('Not fixture DB');
    const legacyInstallation={status:'in_progress',date:'2026-08-01',due_date:'2000-01-01',note:'legacy-installation-保留'};
    const seeded=await fetch(base+'/api/sites/'+id,{method:'PATCH',headers:{'Content-Type':'application/json','X-Local-Token':boot.token},body:JSON.stringify({nodes:{acceptance:{due_date:'2000-01-01'},installation:legacyInstallation}})});if(!seeded.ok)throw new Error('Fixture legacy deadline seed failed');
    const installationPreserved=site=>Object.entries(legacyInstallation).every(([field,value])=>site.nodes.installation?.[field]===value);
    check(await evaluate("[...document.querySelectorAll('[data-node-field=due_date]')].map(e=>e.dataset.node).join(',')==='completion,acceptance,settlement'"),'deadline editor restored only for completion, acceptance and settlement');
    await change('#node-acceptance-date','2026-09-02');
    await change('#site-actual_completed_at','2026-09-01');
    await waitFor(async()=>{const s=await readSite(id);return s.nodes.acceptance.due_date==='2000-01-01'&&s.nodes.acceptance.date==='2026-09-02'&&s.actual_completed_at==='2026-09-01';},'handling and physical dates autosave without clearing legacy deadline');
    await change('#node-acceptance-due_date','2000-01-02');
    await waitFor(async()=>(await readSite(id)).nodes.acceptance.due_date==='2000-01-02','due date editor saves the deadline');
    check((await readSite(id)).nodes.acceptance.date==='2026-09-02','editing the deadline keeps the handling date');
    check((await readSite(id)).nodes.completion.status==='not_started','physical completion does not auto-complete reporting');
    await change('#node-acceptance-note','第一段','input');await change('#node-acceptance-note','第二段是最后输入，关闭也保存','input');
    await click('[data-action=close-site]');
    await waitFor(async()=>(await readSite(id)).nodes.acceptance.note==='第二段是最后输入，关闭也保存','flush on drawer close');
    check(true,'latest debounced text survives immediate drawer close');
    await click('button[data-view=ledger]');await change('#keyword-filter',testName,'input');
    await waitFor(()=>evaluate("document.querySelectorAll('#main-content [data-action=open-site]').length===2"),'filter new station');
    await click('[data-action=open-site]');
    check(await evaluate("document.querySelector('#node-acceptance-note').value")==='第二段是最后输入，关闭也保存','editor reopens persisted note');
    check(installationPreserved(await readSite(id)),'editing and reopening other active nodes preserve all four installation fields');
    const project=boot.projects[0];await change('#site-project-name',project.name,'input');
    await waitFor(async()=>(await readSite(id)).project_id===project.id,'direct project reassignment');
    check(await evaluate("(()=>{const code=document.querySelector('#site-project-code');return code.value===" + JSON.stringify(project.code) + " && code.readOnly})()"),'project code auto-matches from project name and is read-only');
    await click('[data-action=copy-project-code]');
    await waitFor(()=>evaluate("document.querySelector('[data-action=copy-project-code]').dataset.copied===" + JSON.stringify(project.code) + ""),'project code copy result');
    check(true,'project code copy action exposes the matched code');
    await change('#site-project-name','','input');
    await waitFor(async()=>(await readSite(id)).project_id===null,'clear project');
    check(await evaluate("document.querySelector('#site-project-code').value===''"),'clearing project clears the code');
    await waitFor(()=>evaluate("!!document.querySelector('#site-project-options:not([hidden]) .site-project-option')"),'project suggestion menu');
    check(await evaluate(`(()=>{const menu=document.querySelector('#site-project-options');const opts=[...menu.querySelectorAll('.site-project-option')];const first=opts[0];const style=getComputedStyle(first);return opts.length===${boot.projects.length} && first.querySelector('.site-project-option-name').textContent===${JSON.stringify(boot.projects[0].name)} && style.whiteSpace!=='nowrap' && parseFloat(style.paddingTop)<=6;})()`),'project suggestions show full names with compact spacing');
    await click('.site-project-option');
    await waitFor(async()=>(await readSite(id)).project_id===boot.projects[0].id,'choose project suggestion');
    check(await evaluate("document.querySelector('#site-project-code').value===" + JSON.stringify(boot.projects[0].code)),'choosing a project suggestion fills the code');
    check(true,'project reassignment and unassignment preserve same record');
    await send('Network.setBlockedURLs',{urls:[base+'/api/sites/'+id]});
    await change('#node-acceptance-note','模拟失败后重试的文字','input');
    await waitFor(()=>evaluate("document.querySelector('#drawer-save-state').textContent.includes('保存失败')"),'failed autosave signal');
    check((await readSite(id)).nodes.acceptance.note!=='模拟失败后重试的文字','failed save never pretends database success');
    await send('Network.setBlockedURLs',{urls:[]});await click('#drawer-retry');
    await waitFor(async()=>(await readSite(id)).nodes.acceptance.note==='模拟失败后重试的文字','retry saves retained draft');
    check(true,'retry persists retained failed draft');
    await screenshot('04-node-editor.png');
    const fixture=path.join(ROOT,'test-artifacts','browser-attachment.txt');await fs.writeFile(fixture,'Local browser attachment test / 本地资料');
    const documentNode=(await send('DOM.getDocument')).root.nodeId;
    const inputNode=(await send('DOM.querySelector',{nodeId:documentNode,selector:'#attachment-file'})).nodeId;
    await send('DOM.setFileInputFiles',{nodeId:inputNode,files:[fixture]});
    await waitFor(async()=>(await readSite(id)).attachments.length===1,'local attachment upload');
    check(true,'browser file selection saves attachment locally');
    await click('[data-action=close-site]');
    await click('button[data-view=reminders]');
    check(await evaluate("document.querySelector('#main-content').textContent.includes("+JSON.stringify(testName)+")"),'manually-set past deadline appears in reminders');
    check(await evaluate("!!document.querySelector('#main-content [data-node-row=installation]')"),'active installation reminder is rendered for its saved overdue date');
    check(installationPreserved(await readSite(id)),'autosave retry attachment and close preserve installation status date deadline and note');
    await click('button[data-view=data]');await click('[data-action=backup]');
    await waitFor(()=>evaluate("Boolean(document.querySelector('.backup-result'))"),'backup completion');
    check(await evaluate("document.querySelector('.backup-result').textContent.includes('D:')"),'UI backup returns actual D drive path');
    await send('Page.reload',{ignoreCache:true});
    await waitFor(()=>evaluate("Boolean(document.querySelector('#db-path'))"),'reload data page');
    const after=await fetch(base+'/api/bootstrap').then(r=>r.json());
    check(after.sites.length===boot.sites.length+1&&after.sites.find(s=>s.id===id).nodes.acceptance.note==='模拟失败后重试的文字','reload preserves saved record with no duplicate creation');
  }
  await evaluate("scrollTo(0,0)");
  await evaluate("localStorage.removeItem('telecom.ledger.pageSize.v2')");
  await click('button[data-view=ledger]');
  await waitFor(()=>evaluate("document.querySelectorAll('.site-ledger-table tbody tr').length===20"),'ledger default twenty rows');
  check(await evaluate("(()=>{const w=document.querySelector('.site-ledger-wrap').getBoundingClientRect();return document.querySelectorAll('.site-ledger-table tbody tr').length===20&&w.top<=470&&w.height>=500})()"),'ledger defaults to 20 rows with compact top chrome',await evaluate("(()=>{const w=document.querySelector('.site-ledger-wrap').getBoundingClientRect();return {top:w.top,height:w.height,bottom:w.bottom,rows:document.querySelectorAll('.site-ledger-table tbody tr').length,inner:innerHeight,mainPad:getComputedStyle(document.querySelector('main')).paddingTop,anc:document.querySelector('.site-ledger-wrap').parentElement.parentElement.parentElement.tagName}})()"));
  await evaluate("(()=>{const s=document.querySelector('#ledger-page-size');s.value='40';s.dispatchEvent(new Event('change',{bubbles:true}));return true})()");
  await waitFor(()=>evaluate("document.querySelectorAll('.site-ledger-table tbody tr').length===40"),'ledger forty rows');
  check(await evaluate("(()=>{const f=document.querySelector('.panel-footer').getBoundingClientRect();const w=document.querySelector('.site-ledger-wrap').getBoundingClientRect();return f.bottom<=innerHeight&&w.bottom<=f.top+2})()"),'ledger pagination stays visible with the filter bar');
  check(await evaluate("(()=>{const s=document.querySelector('#ledger-page-size');return s&&[...s.options].map(o=>o.value).join(',')==='20,40,60,100'})()"),'ledger page size offers 20/40/60/100');
  await evaluate("(()=>{const s=document.querySelector('#ledger-page-size');s.value='20';s.dispatchEvent(new Event('change',{bubbles:true}));return true})()");
  await waitFor(()=>evaluate("document.querySelectorAll('.site-ledger-table tbody tr').length===20"),'ledger twenty rows');
  check(await evaluate("document.querySelectorAll('.site-ledger-table tbody tr').length===20&&localStorage.getItem('telecom.ledger.pageSize.v2')==='20'"),'ledger page size changes and persists row count');
  await evaluate("(()=>{const s=document.querySelector('#ledger-page-size');s.value='40';s.dispatchEvent(new Event('change',{bubbles:true}));return true})()");
  check(exceptions.length===0,'no uncaught JavaScript exceptions');
  const external=requests.filter(url=>/^https?:/.test(url)&&!url.startsWith(base+'/')&&url!==base);
  check(external.length===0,'all page requests are local; no external asset/API requests');
  const report={status:'passed',verified_at:new Date().toISOString(),url:base,browser:version.Browser,checks,screenshots:shots,requests:requests.length,external_requests:external,uncaught_exceptions:exceptions};
  await fs.writeFile(path.join(ROOT,'test-artifacts','browser-validation.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify(report,null,2));
} finally {
  if(targetId)await send('Target.closeTarget',{targetId},null).catch(()=>{});
  ws.close();
}
