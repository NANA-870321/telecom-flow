import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const base=process.env.TEST_URL||'http://127.0.0.1:8767';
const output=path.join(ROOT,'test-artifacts');
await fs.mkdir(output,{recursive:true});
const version=await fetch('http://127.0.0.1:9225/json/version').then(r=>r.json());
const ws=new WebSocket(version.webSocketDebuggerUrl);
await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
let session,next=0,targetId;
const calls=new Map(),errors=[],requests=[],checks=[];
ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const call=calls.get(m.id);if(call){clearTimeout(call.timeout);calls.delete(m.id);m.error?call.reject(new Error(JSON.stringify(m.error))):call.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails);if(m.method==='Network.requestWillBeSent')requests.push({url:m.params.request.url,method:m.params.request.method});}});
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next;const timeout=setTimeout(()=>{calls.delete(id);reject(new Error('CDP timeout '+method));},12000);calls.set(id,{resolve,reject,timeout});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
async function evaluate(expression){const out=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(out.exceptionDetails)throw new Error(JSON.stringify(out.exceptionDetails));return out.result?.value;}
async function waitFor(predicate,label,timeout=10000){const end=Date.now()+timeout;while(Date.now()<end){if(await predicate())return;await new Promise(r=>setTimeout(r,80));}throw new Error('Timeout: '+label);}
function check(ok,label){if(!ok)throw new Error('CHECK FAILED: '+label);checks.push(label);console.log('PASS '+label);}
const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw new Error('Missing '+${JSON.stringify(selector)});e.click();return true;})()`);
const type=(selector,value)=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw new Error('Missing input');e.focus();e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('input',{bubbles:true}));return true;})()`);
const pickerOpen=()=>evaluate("Boolean(document.querySelector('#project-picker')?.getClientRects().length)");
async function openPicker(){if(!await pickerOpen())await click('#project-filter');await waitFor(pickerOpen,'project picker open');}
async function escapePicker(){await send('Page.bringToFront');await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await waitFor(async()=>!await pickerOpen(),'project picker dismissed');}
async function selectScope(ids){await openPicker();await click('[data-project-action=clear]');for(const id of ids)await click(`input[data-project-option="${id}"]`);check(await pickerOpen(),'selection remains open while checking multiple projects');}
const pending=status=>status==='not_started'||status==='in_progress';
const matches=(site,scope)=>scope==='all'||scope.includes(site.project_id||'unassigned');
let boot;
function counts(scope,mode){const sites=boot.sites.filter(s=>matches(s,scope));return Object.fromEntries(boot.nodes.map(n=>[n.id,sites.filter(s=>mode==='pending'?pending(s.nodes[n.id].status):s.nodes[n.id].status===mode).length]));}
async function verifyMatrix(scope,mode='pending'){
  const actual=await evaluate("Object.fromEntries([...document.querySelectorAll('button[data-action=matrix-detail][data-project=all]')].map(e=>[e.dataset.node,Number(e.textContent)]))");
  const expected=counts(scope,mode);
  check(JSON.stringify(actual)===JSON.stringify(expected),mode+' totals match the union of selected projects');
  const columns=await evaluate("[...document.querySelectorAll('table.matrix tbody tr:first-child button[data-action=matrix-detail]')].map(e=>e.dataset.project).filter(id=>id!=='all')");
  const allowed=scope==='all'?['unassigned',...boot.projects.map(p=>p.id)]:['unassigned',...boot.projects.map(p=>p.id)].filter(id=>scope.includes(id));
  check(JSON.stringify(columns)===JSON.stringify(allowed),'matrix shows exactly selected project columns in stable order');
}
async function screenshot(name){const shot=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await fs.writeFile(path.join(output,name),Buffer.from(shot.data,'base64'));}
try {
  boot=await fetch(base+'/api/bootstrap').then(r=>r.json());
  check(boot.projects.length>=2,'at least two projects available for real-data test');
  targetId=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;
  session=(await send('Target.attachToTarget',{targetId,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride',{width:1600,height:1000,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:base});
  await waitFor(()=>evaluate("document.querySelectorAll('#navigation .nav-item').length===13"),'shell loaded');
  await click('button[data-view=overview]');
  await waitFor(()=>evaluate("Boolean(document.querySelector('button#project-filter'))"),'multi-select frontend loaded');
  await click('[data-action=toggle-overview-orientation]');
  await waitFor(()=>evaluate("Boolean(document.querySelector('table.matrix:not(.matrix-projects)'))"),'node matrix for filters');
  await openPicker();
  check(await evaluate("document.querySelector('#project-search')?.tagName==='INPUT'"),'project search is available');
  check(await evaluate("document.querySelectorAll('input[data-project-option]:checked').length")===boot.projects.length+1,'default all includes every project and unassigned');
  const ranked=[...boot.projects].sort((a,b)=>{const score=p=>boot.sites.filter(s=>s.project_id===p.id).reduce((n,s)=>n+Object.values(s.nodes).filter(x=>pending(x.status)).length,0);return score(b)-score(a);});
  const selected=ranked.slice(0,2).map(p=>p.id);
  await selectScope(selected);await verifyMatrix(selected);
  const chosenSites=boot.sites.filter(s=>matches(s,selected));
  check(await evaluate("Number(document.querySelector('.stat-value').textContent.replace(/[^0-9]/g,''))")===chosenSites.length,'overview record card follows multi-project scope');
  check(await evaluate("document.querySelector('#project-filter').textContent.includes('2')"),'trigger shows selected project count');
  await type('#project-search',ranked[0].code||ranked[0].name);
  const visibleOptions=await evaluate("[...document.querySelectorAll('input[data-project-option]')].filter(e=>e.getClientRects().length).map(e=>e.dataset.projectOption)");
  check(visibleOptions.includes(ranked[0].id)&&!visibleOptions.includes(ranked[1].id),'project search filters options without changing scope');
  await verifyMatrix(selected);
  await type('#project-search','__no_project_matches_12345__');
  check(await evaluate("[...document.querySelectorAll('input[data-project-option]')].filter(e=>e.getClientRects().length).length")===0,'search has an honest empty state');
  await type('#project-search','');
  await click('input[data-project-option=unassigned]');
  const withUnassigned=[...selected,'unassigned'];
  await verifyMatrix(withUnassigned);
  await screenshot('multi-project-picker.png');
  await escapePicker();
  check(await evaluate("document.activeElement.id==='project-filter'"),'Escape returns keyboard focus to project trigger');
  const node=boot.nodes.find(n=>counts(withUnassigned,'pending')[n.id]>0)||boot.nodes[0];
  await click(`[data-action=matrix-detail][data-node="${node.id}"][data-project=all]`);
  const expectedDetails=boot.sites.filter(s=>matches(s,withUnassigned)&&pending(s.nodes[node.id].status)).map(s=>s.id).sort();
  const actualDetails=await evaluate("[...document.querySelectorAll('#detail-body tbody tr[data-site-row]')].map(e=>e.dataset.siteRow).sort()");
  check(JSON.stringify(actualDetails)===JSON.stringify(expectedDetails),'drilldown contains the same selected union with no duplicates');
  await click('[data-action=close-detail]');
  await click(`[data-action=matrix-detail][data-node="${node.id}"][data-project="${selected[0]}"]`);
  const expectedSingle=boot.sites.filter(s=>s.project_id===selected[0]&&pending(s.nodes[node.id].status)).map(s=>s.id).sort();
  const actualSingle=await evaluate("[...document.querySelectorAll('#detail-body tbody tr[data-site-row]')].map(e=>e.dataset.siteRow).sort()");
  check(JSON.stringify(actualSingle)===JSON.stringify(expectedSingle),'single project drilldown stays within that column after multi-select');
  await click('[data-action=close-detail]');
  for(const mode of ['unknown','done','pending']){await click(`[data-mode=${mode}]`);await verifyMatrix(withUnassigned,mode);}
  await openPicker();await click('[data-project-action=clear]');
  await verifyMatrix([]);
  check(await evaluate("Number(document.querySelector('.stat-value').textContent.replace(/[^0-9]/g,''))")===0,'clear means zero selected records, never falls back to all');
  await click('[data-project-action=all]');await verifyMatrix('all');
  check(await evaluate("document.querySelectorAll('input[data-project-option]:checked').length")===boot.projects.length+1,'select all restores all options including unassigned');
  await escapePicker();
  await selectScope(selected);await escapePicker();
  await click('[data-action=new-site]');
  check(await evaluate("document.querySelector('#create-project').value===''"),'new site with several selected projects defaults to unassigned');
  check(await evaluate("document.querySelector('#create-project').multiple===false"),'new site project assignment stays single-select');
  await click('[data-action=close-create]');
  await selectScope([selected[0]]);await escapePicker();
  await click('[data-action=new-site]');
  check(await evaluate("document.querySelector('#create-project').value")===selected[0],'new site defaults to the one selected real project');
  await click('[data-action=close-create]');
  await click('button[data-view=ledger]');
  await selectScope(selected);await escapePicker();
  const pageSize=Number(await evaluate("document.querySelector('#ledger-page-size').value"))||20;
  const expectedRows=Math.min(pageSize,chosenSites.length);
  await waitFor(async()=>{const ids=await evaluate("[...document.querySelectorAll('#main-content tbody tr[data-site-row]')].map(e=>e.dataset.siteRow)");return ids.length===expectedRows&&ids.every(id=>chosenSites.some(s=>s.id===id));},'ledger rows honor the multi-project filter');
  const rowIds=await evaluate("[...document.querySelectorAll('#main-content tbody tr[data-site-row]')].map(e=>e.dataset.siteRow)");
  check(rowIds.every(id=>chosenSites.some(s=>s.id===id))&&rowIds.length===expectedRows,'ledger rows honor the multi-project filter');
  check(await evaluate("Number(document.querySelector('#main-content .panel-titlebar .count-pill').textContent.replace(/[^0-9]/g,''))")===chosenSites.length,'ledger total matches selected project union');
  if(rowIds.length){await click('[data-action=open-site]');check(await evaluate("!!document.querySelector('#site-project-name')&&document.querySelector('#site-project-code').readOnly"),'existing station project assignment uses separate single-project name and code fields');await click('[data-action=close-site]');}
  await click('button[data-view=reminders]');await selectScope(selected);await escapePicker();
  check(await evaluate("document.querySelector('#project-filter').textContent.includes('2')"),'reminders use the same multi-select component');
  await click('button[data-view=overview]');await openPicker();
  const rect=await evaluate("(()=>{const r=document.querySelector('#main-content h1').getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()");
  await send('Input.dispatchMouseEvent',{type:'mousePressed',x:rect.x,y:rect.y,button:'left',clickCount:1});await send('Input.dispatchMouseEvent',{type:'mouseReleased',x:rect.x,y:rect.y,button:'left',clickCount:1});
  await waitFor(async()=>!await pickerOpen(),'outside click dismiss');check(true,'outside click closes the project picker');
  await send('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});
  await selectScope(withUnassigned);
  check(await evaluate("document.documentElement.scrollWidth<=innerWidth+1"),'1280 viewport has no page-level horizontal overflow');
  check(await evaluate("(()=>{const r=document.querySelector('#project-picker').getBoundingClientRect();return r.left>=0&&r.right<=innerWidth+1&&r.top>=0&&r.bottom<=innerHeight+1})()"),'picker stays inside viewport and is not clipped by matrix panel');
  await screenshot('multi-project-picker-1280.png');
  const writes=requests.filter(r=>!['GET','HEAD'].includes(r.method));
  const external=requests.filter(r=>/^https?:/.test(r.url)&&!r.url.startsWith(base+'/')&&r.url!==base);
  check(writes.length===0,'filtering and new-site preview make no business-data writes');
  check(external.length===0,'no external asset or API requests');check(errors.length===0,'no uncaught JavaScript errors');
  const report={status:'passed',verified_at:new Date().toISOString(),url:base,browser:version.Browser,checks,selected_projects:selected,record_count:boot.sites.length,request_count:requests.length,business_writes:writes,external_requests:external,uncaught_exceptions:errors};
  await fs.writeFile(path.join(output,'multiselect-validation.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify(report,null,2));
} finally {if(targetId)await send('Target.closeTarget',{targetId},null).catch(()=>{});ws.close();}
