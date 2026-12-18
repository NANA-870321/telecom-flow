// Read-only production check: single/bulk delete controls exist, ask for confirmation,
// and cancelling leaves every record intact (zero writes).
import fs from 'node:fs/promises';
import path from 'node:path';
const CDP='http://127.0.0.1:9225',BASE='http://127.0.0.1:8766';
const boot=await fetch(BASE+'/api/bootstrap').then(r=>r.json());
const material=await fetch(BASE+'/api/materials/bootstrap').then(r=>r.json());
if(!boot.meta.db_path.includes('通信工程流程管理平台')||String(boot.meta.schema_version)!=='5')throw new Error('Wrong production DB');
const version=await fetch(CDP+'/json/version').then(r=>r.json());
const ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
let session,target,next=0;const calls=new Map();const errors=[],writes=[],external=[];const checks=[];
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,t=setTimeout(()=>reject(Error('timeout '+method)),15000);calls.set(id,{resolve,reject,t});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.t);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const {requestId,request}=m.params;const fail=()=>send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'}).catch(()=>{});if(/^https?:/.test(request.url)&&new URL(request.url).origin!==BASE){external.push(request.url);fail();}else if(['GET','HEAD'].includes(request.method)){send('Fetch.continueRequest',{requestId}).catch(()=>{});}else{writes.push({method:request.method,url:request.url});fail();}}}});
async function ev(x){const r=await send('Runtime.evaluate',{expression:x,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value;}
async function wait(fn,label){const end=Date.now()+15000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,80));}throw Error('Timeout '+label);}
function check(ok,label){if(!ok)throw Error('CHECK FAILED '+label);checks.push(label);console.log('PASS '+label);}
const click=s=>ev(`document.querySelector(${JSON.stringify(s)}).click()`);
try{
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Page.addScriptToEvaluateOnNewDocument',{source:"window.__confirms=[];window.confirm=message=>{window.__confirms.push(String(message));return false;};"});
  await send('Emulation.setDeviceMetricsOverride',{width:1600,height:1000,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:BASE});await wait(()=>ev("!!document.querySelector('button[data-view=ledger]')"),'shell');
  await click('button[data-view=ledger]');await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>0"),'ledger rows');
  check(await ev("!!document.querySelector('[data-action=toggle-bulk-sites]')"),'site ledger offers bulk delete');
  check(await ev("document.querySelectorAll('.site-ledger-table thead .th-sort').length>=9"),'installed site headers expose sort buttons');
  await ev("document.querySelector('.site-ledger-table thead .th-sort[data-sort=name]').click()");await new Promise(r=>setTimeout(r,200));check(await ev("document.querySelector('.site-ledger-table thead th[data-sort-key=name]').getAttribute('aria-sort')==='ascending'"),'installed site sorting sets aria-sort without writes');
  await click('[data-action=toggle-bulk-sites]');
  check(await ev("document.querySelectorAll('[data-bulk-site]').length>0&&!!document.querySelector('[data-action=delete-bulk-sites]')"),'site bulk mode shows checkboxes and a delete action');
  const beforeSites=boot.sites.length;
  await click('[data-action=exit-bulk-sites]');
  check(await ev("!document.querySelector('[data-bulk-site]')"),'leaving bulk mode restores the normal ledger');
  const site=boot.sites.find(s=>!s.project_id)||boot.sites[0];
  await ev(`(()=>{const i=document.querySelector('#keyword-filter');i.value=${JSON.stringify(site.name)};i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait(()=>ev(`!!document.querySelector('tbody tr[data-site-row="${site.id}"]')`),'site row');
  await ev(`document.querySelector('tbody tr[data-site-row="${site.id}"] .record-name').click()`);
  await wait(()=>ev("document.querySelector('#site-drawer').open"),'site drawer');
  check(await ev("!document.querySelector('#site-delete').hidden"),'installed site drawer offers delete');
  await click('#site-delete');
  await wait(()=>ev("(window.__confirms||[]).length>0"),'site delete asks for confirmation');
  check(await ev("(window.__confirms[0]||'').includes('备份')"),'site delete confirmation mentions the automatic backup');
  check(await ev("document.querySelector('#site-drawer').open"),'cancelling the confirmation keeps the record open');
  const stillThere=await fetch(BASE+'/api/sites/'+site.id).then(r=>r.ok).catch(()=>false);
  check(stillThere,'cancelled site delete leaves the record in the database');
  await click('#site-drawer [data-action=close-site]');
  await click('button[data-view=materials]');await wait(()=>ev("document.querySelectorAll('tbody[data-material-document]').length===173"),'material ledger');
  check(await ev("!!document.querySelector('[data-material-action=toggle-bulk-docs]')"),'material page offers bulk delete');
  await click('[data-material-action=toggle-bulk-docs]');
  check(await ev("document.querySelectorAll('[data-bulk-document]').length>0&&!!document.querySelector('[data-material-action=delete-bulk-docs]')"),'material bulk mode shows checkboxes and a delete action');
  await click('[data-material-action=exit-bulk-docs]');
  check(await ev("!document.querySelector('[data-bulk-document]')"),'leaving material bulk mode restores the list');
  const doc=material.documents.find(d=>d.number==='SL-SD-20251020617');
  await ev(`(()=>{const i=document.querySelector('#material-search');i.value=${JSON.stringify(doc.number)};i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait(()=>ev(`!!document.querySelector('tbody[data-material-document="${doc.id}"] .record-name')`),'doc row');
  await ev(`document.querySelector('tbody[data-material-document="${doc.id}"] .record-name').click()`);
  await wait(()=>ev("document.querySelector('#material-drawer').open"),'material drawer');
  check(await ev("!document.querySelector('#material-delete').hidden"),'installed material drawer offers delete');
  await click('#material-delete');
  await wait(()=>ev("(window.__confirms||[]).length>1"),'material delete asks for confirmation');
  check(await ev("(window.__confirms[1]||'').includes('备份')"),'material delete confirmation mentions the automatic backup');
  const docStill=await fetch(BASE+'/api/materials/documents/'+doc.id).then(r=>r.ok).catch(()=>false);
  check(docStill,'cancelled material delete leaves the document in the database');
  check(await ev("document.querySelector('#material-drawer').open"),'cancelled material delete keeps the drawer open');
  await click('#material-drawer [data-material-action=close]');
  check(writes.length===0,'production deletion check made zero business writes');
  check(external.length===0,'zero external requests');
  check(errors.length===0,'no uncaught exceptions');
  const report={status:'passed',verified_at:new Date().toISOString(),url:BASE,checks,writes,external,errors};
  await fs.mkdir('D:/DSH_workspace/日常对话/telecom-flow/test-artifacts/deletion',{recursive:true});
  await fs.writeFile('D:/DSH_workspace/日常对话/telecom-flow/test-artifacts/deletion/production.json',JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,checks:checks.length,writes:writes.length,external:external.length,errors:errors.length},null,2));
}finally{if(target)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});ws.close();}
