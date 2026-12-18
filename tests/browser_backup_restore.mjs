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
const boot=await fetch(BASE+'/api/bootstrap').then(r=>r.json());
const token=boot.token;
async function api(pathname,method='GET',body){const response=await fetch(BASE+pathname,{method,headers:{'Accept':'application/json','Content-Type':'application/json','X-Local-Token':token},body:method==='GET'?undefined:JSON.stringify(body||{})});const data=await response.json().catch(()=>({}));if(!response.ok)throw Error(data.error||('HTTP '+response.status));return data;}
const site=boot.sites[0];
const originalName=site.name;
const ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
let session,target,next=0;const calls=new Map();
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,t=setTimeout(()=>reject(Error('timeout '+method)),25000);calls.set(id,{resolve,reject,t});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.t);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session&&m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);});
async function ev(expression){const out=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(out.exceptionDetails)throw Error(JSON.stringify(out.exceptionDetails));return out.result?.value;}
async function wait(fn,label,timeout=20000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);}
async function click(sel){await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)throw new Error('missing ${sel.replace(/'/g,"\\'")}');e.click();})()`);}
try{
  const snapshot=await api('/api/backup','POST',{});
  report.browser_writes++;
  const backupName=path.basename(snapshot.path);
  check(/^\d{8}-\d{6}-[0-9a-f]{32}$/.test(backupName),'API created a named local backup');
  await api('/api/sites/'+site.id,'PATCH',{version:site.version,name:originalName+'（恢复测试）'});
  report.browser_writes++;
  check((await api('/api/sites/'+site.id)).site.name.endsWith('（恢复测试）'),'site changed after the snapshot');

  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride',{width:1480,height:1000,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:BASE});
  await wait(()=>ev("document.querySelectorAll('#navigation .nav-item').length===13"),'shell');
  await click('button[data-view=data]');
  await wait(()=>ev("!!document.querySelector('#restore-backup-select')"),'data page');
  await wait(()=>ev(`[...document.querySelectorAll('#restore-backup-select option')].some(o=>o.value===${JSON.stringify(backupName)})`),'backup listed');
  check(await ev("document.querySelectorAll('#restore-backup-select option').length>0"),'data page lists local backups');
  await wait(()=>ev("!!document.querySelector('.onedrive-backup-panel') && !!document.querySelector('.backup-import-panel')"),'backup import panels');
  check(await ev("!!document.querySelector('#import-backup-file') && document.querySelector('#import-backup-file').accept.includes('.zip')"),'data page exposes ZIP import');
  check(await ev("!!document.querySelector('[data-action=import-backup-zip]') && !!document.querySelector('[data-action=refresh-onedrive]')"),'data page exposes OneDrive refresh and ZIP restore actions');
  await ev(`(()=>{window.confirm=()=>true;const e=document.querySelector('#restore-backup-select');e.value=${JSON.stringify(backupName)};})()`);
  await click('[data-action=restore-backup]');
  report.browser_writes++;
  await wait(async()=>{const current=await fetch(BASE+'/api/sites/'+site.id,{headers:{'X-Local-Token':token}}).then(r=>r.json());return current.site.name===originalName;},'site restored');
  check(true,'restore returns the site to the snapshot value');
  await wait(()=>ev("document.querySelector('[data-view=data]')?.classList.contains('active')"),'data page after reload');
  await wait(()=>ev("document.querySelectorAll('#restore-backup-select option').length>0"),'backup list reloaded');
  const backups=await api('/api/backups?limit=10');
  check(backups.backups.length>=2,'restore creates a safety backup');
  check(backups.backups.some(item=>item.name!==backupName),'a newer safety backup is present');
  check(report.errors.length===0,'no JavaScript errors during restore');
  report.status='passed';
} catch(error){report.error=error.message;throw error;}
finally{
  if(target)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});
  ws.close();
  await fs.mkdir(path.join(ROOT,'test-artifacts','backup-restore'),{recursive:true});
  await fs.writeFile(path.join(ROOT,'test-artifacts','backup-restore','ui.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify(report,null,2));
}
