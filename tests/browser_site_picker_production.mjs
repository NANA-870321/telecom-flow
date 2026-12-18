// Read-only production check: allocation site picker is searchable and never writes.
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
  const allocated=material.documents.find(d=>d.lines.some(l=>l.allocations.some(a=>a.site_id)));
  await ev(`(()=>{const i=document.querySelector('#material-search');i.value=${JSON.stringify(allocated.number)};i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait(()=>ev(`!!document.querySelector('tbody[data-material-document="${allocated.id}"] .record-name')`),'allocated doc');
  await ev(`document.querySelector('tbody[data-material-document="${allocated.id}"] .record-name').click()`);
  await wait(()=>ev("document.querySelector('#material-drawer').open&&!!document.querySelector('[data-material-action=pick-site]')"),'editor');
  await ev("document.querySelector('[data-material-action=pick-site]').click()");
  await wait(()=>ev("!document.querySelector('#material-site-picker').hidden&&document.querySelectorAll('#material-site-options .project-option').length>0"),'picker opens');
  const initial=await ev("document.querySelectorAll('#material-site-options .project-option').length");
  check(initial>0,'installed picker lists candidate sites');  check(await ev("(()=>{const p=document.querySelector('#material-site-picker');const r=p.getBoundingClientRect();if(r.width<50||r.height<50)return false;const el=document.elementFromPoint(r.left+r.width/2,r.top+Math.min(30,r.height/2));return !!el&&p.contains(el);})()"),'installed picker renders above the modal drawer and is hit-testable');
  const site=boot.sites.find(s=>s.name&&s.name.length>6);
  await ev(`(()=>{const input=document.getElementById('material-site-search');input.value=${JSON.stringify(site.name)};input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait(()=>ev("document.querySelectorAll('#material-site-options .project-option').length>0&&document.querySelectorAll('#material-site-options .project-option').length<"+initial),'keyword narrows the installed picker');
  check(await ev(`!!document.querySelector('#material-site-options [data-site-id="${site.id}"]')`),'installed picker finds the searched site');
  const image=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
  await fs.mkdir(PROD,{recursive:true});await fs.writeFile(path.join(PROD,'物资站点选择_搜索.png'),Buffer.from(image.data,'base64'));
  await send('Page.bringToFront');
  await ev("document.getElementById('material-site-search').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
  await wait(()=>ev("document.querySelector('#material-site-picker').hidden"),'Escape closes the picker without choosing');
  await ev("document.querySelector('#material-drawer [data-material-action=close]').click()");
  check(writes.length===0,'production picker check made zero business writes');
  check(external.length===0,'zero external requests');
  check(errors.length===0,'no uncaught exceptions');
  const report={status:'passed',verified_at:new Date().toISOString(),url:BASE,checks,writes,external,errors};
  await fs.mkdir('D:/DSH_workspace/日常对话/telecom-flow/test-artifacts/site-picker',{recursive:true});
  await fs.writeFile('D:/DSH_workspace/日常对话/telecom-flow/test-artifacts/site-picker/production.json',JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,checks:checks.length,writes:writes.length,external:external.length,errors:errors.length},null,2));
}finally{if(target)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});ws.close();}
