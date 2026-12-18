// Read-only production check: standard spec dropdown follows the material name in the installed app.
import fs from 'node:fs/promises';
import path from 'node:path';
const CDP='http://127.0.0.1:9225',BASE='http://127.0.0.1:8766';
const PROD='D:/DSH_workspace/通信工程流程管理平台';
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
try{
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1600,height:1000,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:BASE});await wait(()=>ev("!!document.querySelector('button[data-view=materials]')"),'shell');
  await ev("document.querySelector('button[data-view=materials]').click()");
  await wait(()=>ev("document.querySelectorAll('tbody[data-material-document]').length===173"),'ledger');
  await wait(()=>ev("window.MaterialsManager&&window.MaterialsManager.specs.items.length>=49"),'standard catalog loaded');
  const normalized=material.documents.find(d=>d.number==='SL-SD-20251020617');
  await ev(`(()=>{const input=document.querySelector('#material-search');input.value=${JSON.stringify(normalized.number)};input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait(()=>ev(`!!document.querySelector('tbody[data-material-document="${normalized.id}"] .record-name')`),'normalized doc');
  await ev(`document.querySelector('tbody[data-material-document="${normalized.id}"] .record-name').click()`);
  await wait(()=>ev("document.querySelector('#material-drawer').open&&document.querySelectorAll('[data-testid=material-line]').length>0"),'editor');
  const firstLine=normalized.lines.find(l=>l.material_name==='光缆');
  const looseLine=normalized.lines.find(l=>l.material_name!=='光缆'&&!l.spec);
  check(await ev(`(()=>{const line=[...document.querySelectorAll('[data-testid=material-line]')].find(a=>a.querySelector('[data-line-field=material_name]').value==='光缆');if(!line)return false;const s=line.querySelector('[data-line-field=spec]');return s.tagName==='SELECT'&&s.value===${JSON.stringify(firstLine.spec)};})()`),'installed cable line shows the standard spec dropdown with the saved spec selected');
  if(looseLine){
    check(await ev(`(()=>{const line=[...document.querySelectorAll('[data-testid=material-line]')].find(a=>a.querySelector('[data-line-field=material_name]').value===${JSON.stringify(looseLine.material_name)});if(!line)return false;const s=line.querySelector('[data-line-field=spec]');return s.tagName==='INPUT';})()`),'non-standard name keeps a free-text spec field');
  }
  check(await ev("[...document.querySelectorAll('[data-testid=material-line]')].filter(a=>a.querySelector('[data-line-field=material_name]').value==='光缆').every(a=>a.querySelector('[data-line-field=unit]').value==='KM')"),'installed cable unit stays KM');
  await ev("document.querySelector('#material-drawer [data-material-action=close]').click()");
  await wait(()=>ev("!document.querySelector('#material-drawer').open"),'editor closed');
  const custom=material.documents.find(d=>d.lines.some(l=>l.material_name==='室分设备'));
  if(custom){
    await ev(`(()=>{const input=document.querySelector('#material-search');input.value=${JSON.stringify(custom.number||'')};input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await wait(()=>ev(`!!document.querySelector('tbody[data-material-document="${custom.id}"] .record-name')`),'custom doc');
    await ev(`document.querySelector('tbody[data-material-document="${custom.id}"] .record-name').click()`);
    await wait(()=>ev("document.querySelector('#material-drawer').open"),'custom editor');
    check(await ev("(()=>{const line=[...document.querySelectorAll('[data-testid=material-line]')].find(a=>a.querySelector('[data-line-field=material_name]').value==='室分设备');if(!line)return false;const s=line.querySelector('[data-line-field=spec]');return s.tagName==='INPUT';})()"),'non-standard name keeps a free-text spec field');
    await ev("document.querySelector('#material-drawer [data-material-action=close]').click()");
    await wait(()=>ev("!document.querySelector('#material-drawer').open"),'custom editor closed');
  }
  const image=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
  await fs.writeFile(path.join(PROD,'物料规格下拉_正式.png'),Buffer.from(image.data,'base64'));
  check(writes.length===0,'production check made zero business writes');check(external.length===0,'zero external requests');check(errors.length===0,'no uncaught exceptions');
  const report={status:'passed',verified_at:new Date().toISOString(),url:BASE,checks,writes,external,errors};await fs.mkdir(path.join(PROD),{recursive:true});
  await fs.writeFile('D:/DSH_workspace/日常对话/telecom-flow/test-artifacts/material-specs/production-spec-input.json',JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,checks:checks.length,writes:writes.length,external:external.length,errors:errors.length},null,2));
}finally{if(target)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});ws.close();}
